'use strict';
// Отчёты (§9): markdown по прогону подборки + CSV-экспорт отзывов.
//
// Принцип: числа — ТОЛЬКО из SQL через QueryApi; LLM пишет только текст
// «Выводов» по ГОТОВЫМ агрегатам (числа в промпт передаются посчитанными,
// модель не считает и не выдумывает). Вызов LLM выключаем: withLLM=false —
// отчёт полностью офлайн (смоук-тесты без сети).
//
// Файлы пишутся в otklik/reports/ (runtime-данные, в .gitignore) и
// регистрируются в таблице reports (core/db/reports.js).

const fs = require('node:fs');
const path = require('node:path');

const query = require('../query/index');
const { diffRuns } = require('../query/selection');
const appsDb = require('../db/apps');
const goldDb = require('../db/gold');
const selectionsDb = require('../db/selections');
const runsDb = require('../db/runs');
const reportsDb = require('../db/reports');
const capabilitiesDb = require('../db/capabilities');
const { createDeepseek } = require('../annotate/deepseek');

// Каталог отчётов по умолчанию: <корень скилл-пакета>/reports
const REPORTS_DIR = path.resolve(__dirname, '..', '..', 'reports');

const arr = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : []);

// Процент для таблиц: 0.2 → '20.0%'
const fmtPct = (x) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(1)}%`);

// --- сегменты прогона (SQL) ---------------------------------------------------

// Сегменты matched-отзывов прогона: месяцы, сторы, версии + provenance-заметки
// (какие источники не отдают app_version — §7.2, предупреждение вместо тихих пустых срезов).
function runSegments(db, run_id) {
  const months = db
    .prepare(
      `SELECT strftime('%Y-%m', r.review_date) AS m, COUNT(*) AS n
       FROM selection_matches s JOIN reviews r ON r.id = s.review_id
       WHERE s.run_id = ? AND r.review_date IS NOT NULL
       GROUP BY m ORDER BY m`
    )
    .all(run_id);

  const stores = db
    .prepare(
      `SELECT r.store, COUNT(*) AS n
       FROM selection_matches s JOIN reviews r ON r.id = s.review_id
       WHERE s.run_id = ?
       GROUP BY r.store ORDER BY n DESC, r.store`
    )
    .all(run_id);

  const versions = db
    .prepare(
      `SELECT r.app_version, COUNT(*) AS n
       FROM selection_matches s JOIN reviews r ON r.id = s.review_id
       WHERE s.run_id = ? AND r.app_version IS NOT NULL AND r.app_version != ''
       GROUP BY r.app_version ORDER BY n DESC, r.app_version LIMIT 15`
    )
    .all(run_id);

  const noVersion = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM selection_matches s JOIN reviews r ON r.id = s.review_id
       WHERE s.run_id = ? AND (r.app_version IS NULL OR r.app_version = '')`
    )
    .get(run_id).n;

  // provenance: какие источники принесли отзывы без версии
  const sources = db
    .prepare(
      `SELECT DISTINCT r.source
       FROM selection_matches s JOIN reviews r ON r.id = s.review_id
       WHERE s.run_id = ?`
    )
    .all(run_id)
    .map((x) => x.source);
  const versionNotes = [];
  for (const source of sources) {
    const cap = capabilitiesDb.getCapabilities(db, source).find((c) => c.field === 'app_version');
    if (cap && cap.availability === 'never') {
      versionNotes.push(`источник ${source} не отдаёт app_version (${cap.note ?? 'never'})`);
    } else if (cap && cap.availability === 'partial') {
      versionNotes.push(`источник ${source} отдаёт app_version частично (${cap.note ?? 'partial'})`);
    }
  }

  return { months, stores, versions, noVersion, sources, versionNotes };
}

// --- LLM-выводы (выключаемый этап) --------------------------------------------

const CONCLUSIONS_SYSTEM_PROMPT = [
  'Ты пишешь раздел «Выводы» отчёта по отзывам мобильных приложений.',
  'Тебе переданы ГОТОВЫЕ агрегаты (счётчики, доли, таблицы тем, дифф прогонов).',
  'ЖЁСТКИЕ ПРАВИЛА:',
  '1. Не считай ничего сам и не приводи числа, которых нет в агрегатах.',
  '2. Опирайся только на переданные числа; проценты уже посчитаны.',
  '3. 3–6 пунктов, markdown-список «- …», по-русски, конкретно и по делу.',
  '4. Отметь самые большие темы, самые заметные изменения между прогонами и подозрительно малое покрытие, если оно есть.',
].join('\n');

// Вызов deepseek за текстом выводов. Агрегаты передаются готовыми — модель
// НЕ считает. strict json_schema {conclusions: string}.
async function llmConclusions(aggregates, deepseekOpts = {}) {
  const deepseek = createDeepseek(deepseekOpts);
  const schema = {
    type: 'object',
    properties: {
      conclusions: { type: 'string', description: 'Markdown-текст выводов: 3–6 пунктов списком' },
    },
    required: ['conclusions'],
    additionalProperties: false,
  };
  const res = await deepseek.chat(
    [
      { role: 'system', content: CONCLUSIONS_SYSTEM_PROMPT },
      { role: 'user', content: `Агрегаты отчёта (готовые числа, JSON):\n${JSON.stringify(aggregates)}` },
    ],
    { json_schema: { name: 'report_conclusions', schema }, max_tokens: 900, temperature: 0 }
  );
  return String(res.parsed?.conclusions ?? '').trim();
}

// --- markdown-отчёт -----------------------------------------------------------

// Собрать markdown-отчёт по прогону. ВСЕ числа — из SQL (QueryApi).
// opts: {withLLM = false, compare_run_id = null, deepseek = overrides}.
// withLLM=true — единственное место с сетью (текст «Выводов»); при ошибке
// LLM отчёт всё равно собирается, в «Выводах» пометка об ошибке.
// Возвращает Promise<string>.
async function buildReport(db, run_id, opts = {}) {
  const { withLLM = false, compare_run_id = null, deepseek = {} } = opts;
  const run = db.prepare('SELECT * FROM selection_runs WHERE id = ?').get(run_id);
  if (!run) throw new Error(`buildReport: прогон ${run_id} не найден`);
  const sel = selectionsDb.getSelection(db, run.selection_id);
  const params = sel?.params || {};
  const dateFrom = params.dateFrom ?? null;
  const dateTo = params.dateTo ?? null;
  const appNames = new Map(appsDb.listApps(db).map((a) => [a.app_key, a.name]));
  const appName = (k) => appNames.get(k) ?? k;

  const L = [];
  L.push(`# Отчёт по подборке «${sel?.name ?? `подборка ${run.selection_id}`}»`);
  L.push('');
  L.push(`- **Вопрос:** ${sel?.question_text ?? '—'}`);
  L.push(`- **Прогон:** #${run.id} от ${String(run.run_date ?? '').slice(0, 19).replace('T', ' ')}`);
  L.push(`- **Период параметров:** ${dateFrom ?? '—'} … ${dateTo ?? '—'}`);
  L.push(`- **Приложения:** ${arr(params.apps).map(appName).join(', ') || '—'}`);
  L.push(`- **api_version правила:** ${sel?.api_version ?? '—'}`);
  L.push('');

  // --- покрытие
  const cov = query.getCoverage(db, { apps: params.apps, dateFrom, dateTo });
  const annotatedTotal = cov.rows.reduce((s, r) => s + (r.annotated ?? 0), 0);
  const inScopeTotal = cov.rows.reduce((s, r) => s + (r.scanned ?? 0), 0);
  L.push('## Покрытие');
  L.push('');
  L.push(`- Найдено (попало в подборку): **${run.matched_count ?? 0}**`);
  L.push(`- Просмотрено (область правила): **${run.scanned_count ?? 0}**`);
  L.push(`- Размечено (актуальные аннотации): **${annotatedTotal} из ${inScopeTotal}** отзывов в области`);
  L.push('');

  // --- качество разметки (gold, P1.6): что измеримо — показываем честно
  const goldRows = goldDb.precisionPerQuestion(db);
  L.push('### Качество разметки (gold-эталон)');
  L.push('');
  if (goldRows.length) {
    L.push('Совпадение модельной разметки с эталонными метками (мини-выборка, размечена вручную):');
    L.push('');
    L.push('| Вопрос | Gold-меток | Совпало | Precision |');
    L.push('|---|---:|---:|---:|');
    for (const g of goldRows) {
      L.push(`| ${g.key} | ${g.gold_count} | ${g.matched} | ${g.precision == null ? '—' : (g.precision * 100).toFixed(1) + '%'} |`);
    }
    L.push('');
    L.push('_Оговорка: gold-выборка мала (десятки отзывов на вопрос) — precision индикативен, не является статистически строгой оценкой. Вопросы без gold-меток не входят в таблицу._');
  } else {
    L.push('_Gold-эталон пуст — точность разметки не измерена. Как создать: `node cli.js gold sample --questions k1,k2 --per 50` → разметить → `node cli.js gold import --file f.tsv`._');
  }
  L.push('');
  L.push('| Приложение | Стор | В базе (период) | Размечено | Всего в сторе |');
  L.push('|---|---|---:|---:|---:|');
  for (const row of cov.rows) {
    L.push(`| ${row.app_name} | ${row.store} | ${row.scanned} | ${row.annotated} | ${row.store_total ?? '—'} |`);
  }
  L.push('');
  L.push('_«Всего в сторе» — sync_state.last_total за всё время, не за период; «—» = источник тотал не отдаёт (см. capabilities)._');
  L.push('');

  // --- темы по приложениям (только вопросы подборки)
  const cmp = query.compareApps(db, {
    app_keys: arr(params.apps),
    question_ids: params.questions ?? [],
    dateFrom,
    dateTo,
  });
  L.push('## Состав тем (кластеров)');
  L.push('');
  // P2.10: из чего собраны темы прогона — вопрос × item + правило срабатывания
  // и режим сочетания вопросов (И/ИЛИ из canonicalParams).
  const matchMode = params.match === 'any' ? 'ИЛИ (любой из вопросов)' : 'И (все вопросы)';
  L.push(`Отзывы отбираются по режиму **${matchMode}**. Тема (кластер) = вопрос × пункт разметки; срабатывание пункта:`);
  L.push('');
  L.push('| Вопрос | Item | Тип пункта | Считается срабатыванием |');
  L.push('|---|---|---|---|');
  const seenQI = new Set();
  for (const t of cmp.questions) {
    const key = `${t.question_key}|${t.item_key}`;
    if (seenQI.has(key)) continue;
    seenQI.add(key);
    const rule = t.jev_type === 'noul' ? 'noul ≥ 0.5 (уверенность в «да»)'
      : t.jev_type === 'choice' ? 'выбрано конкретное значение (не «нет») — см. критерии вопроса'
      : `score: выбран уровень выше «нет проблемы»`;
    L.push(`| ${t.question_key} | ${t.item_key} | ${t.jev_type} | ${rule} |`);
  }
  L.push('');
  L.push('## Темы по приложениям');
  for (const app of cmp.apps) {
    L.push('');
    L.push(`### ${appName(app)}`);
    L.push('');
    L.push('| Вопрос | Отзывов | Сработило из размеченных | neg/mix/neu/pos |');
    L.push('|---|---:|---|---|');
    for (const t of cmp.questions) {
      const s = t.apps.find((a) => a.app_key === app);
      if (!s) continue;
      const sent = `${s.sentiment.negative}/${s.sentiment.mixed}/${s.sentiment.neutral}/${s.sentiment.positive}`;
      // P0.3: знаменатель рядом с долей — «12.3% (5 из 41)», а не голый процент
      const shareCell = s.annotated
        ? `${fmtPct(s.share)} (${s.count} из ${s.annotated})`
        : 'нет данных';
      L.push(`| ${t.question_key} | ${s.count} | ${shareCell} | ${sent} |`);
    }
  }
  L.push('');

  // --- сегменты
  const seg = runSegments(db, run_id);
  L.push('## Сегменты');
  L.push('');
  L.push('### По месяцам');
  L.push('');
  L.push('| Месяц | Отзывов |');
  L.push('|---|---:|');
  for (const m of seg.months) L.push(`| ${m.m} | ${m.n} |`);
  L.push('');
  L.push('### По сторам');
  L.push('');
  L.push('| Стор | Отзывов |');
  L.push('|---|---:|');
  for (const s of seg.stores) L.push(`| ${s.store} | ${s.n} |`);
  L.push('');
  L.push('### По версиям приложения');
  L.push('');
  if (seg.versions.length) {
    L.push('| Версия | Отзывов |');
    L.push('|---|---:|');
    for (const v of seg.versions) L.push(`| ${v.app_version} | ${v.n} |`);
    if (seg.noVersion) L.push(`| (без версии) | ${seg.noVersion} |`);
    L.push('');
    if (seg.versionNotes.length) {
      L.push(`_Замечание по возможностям источников: ${seg.versionNotes.join('; ')}._`);
    }
  } else {
    // поле недоступно из источников — явная пометка вместо тихого пустого среза (§7.2)
    L.push(`_Срез по версиям недоступен: у всех ${seg.noVersion} отзывов прогона нет app_version` +
      (seg.versionNotes.length ? ` (${seg.versionNotes.join('; ')})` : '') + '._');
  }
  L.push('');

  // --- топ-цитаты
  const quotes = query.getQuotesForRun(db, run_id, { limit: 10 });
  const quotesAll = query.getQuotesForRun(db, run_id, { limit: 1e6 });
  L.push('## Топ-цитаты');
  if (!quotes.length) {
    L.push('');
    L.push('_Цитаты не извлекались (этап цитат отключён или пуст)._');
  } else {
    // P2.10: указываем движок поиска цитат — модель + честная разбивка
    // дословных (validated=1) и фоллбэков полным текстом (validated=2).
    const verbatim = quotesAll.filter((q) => q.validated === 1).length;
    const fallback = quotesAll.filter((q) => q.validated === 2).length;
    const engines = [...new Set(quotesAll.map((q) => q.model).filter(Boolean))];
    L.push('');
    L.push(`_Движок цитат: ${engines.length ? 'семантический поиск моделью ' + engines.join(', ') : 'модель (имя не зафиксировано)'}; ` +
      `дословных — ${verbatim}, фоллбэк полным текстом — ${fallback}. Дословность проверена нормализованной подстрокой._`);
    L.push('');
    for (const q of quotes) {
      const text = String(q.quote).replace(/\s+/g, ' ').trim().slice(0, 300);
      const link = q.review_url ? `, [оригинал](${q.review_url})` : '';
      L.push(`- «${text}» — ${q.app_name}${link}`);
    }
  }
  L.push('');

  // --- повторяющиеся vs новые темы (если передан второй прогон)
  let diff = null;
  if (compare_run_id !== null && compare_run_id !== undefined) {
    diff = diffRuns(db, compare_run_id, run_id); // A = старый, B = текущий
    L.push(`## Повторяющиеся vs новые темы (сравнение с прогоном #${compare_run_id})`);
    L.push('');
    L.push(`Отзывы: совпали в обоих прогонах — **${diff.both.length}**, только в старом — ${diff.onlyA.length}, только в новом — ${diff.onlyB.length}.`);
    L.push('');
    if (diff.themes.length) {
      L.push('| Тема | Было | Стало | Δ | Статус |');
      L.push('|---|---:|---:|---:|---|');
      for (const t of diff.themes.slice(0, 15)) {
        L.push(`| ${t.question_key} | ${t.countA} | ${t.countB} | ${t.delta > 0 ? '+' : ''}${t.delta} | ${t.status_ru} |`);
      }
    } else {
      L.push('_Тем с изменениями нет._');
    }
    L.push('');
  }

  // --- выводы
  L.push('## Выводы');
  if (withLLM) {
    const aggregates = {
      selection: { name: sel?.name, question_text: sel?.question_text },
      coverage: {
        matched: run.matched_count,
        scanned: run.scanned_count,
        annotated: annotatedTotal,
        in_scope: inScopeTotal,
        by_store: cov.rows.map((r) => ({ app: r.app_name, store: r.store, scanned: r.scanned, annotated: r.annotated, store_total: r.store_total })),
      },
      topics: cmp.questions.map((t) => ({
        question: t.question_key,
        title: t.title,
        apps: t.apps.map((a) => ({ app: a.app_key, count: a.count, share: a.share, sentiment: a.sentiment })),
      })),
      segments: { months: seg.months, stores: seg.stores, versions: seg.versions, no_version: seg.noVersion },
      quotes: quotes.length,
      diff: diff
        ? {
            both: diff.both.length,
            only_old: diff.onlyA.length,
            only_new: diff.onlyB.length,
            themes: diff.themes.slice(0, 15).map((t) => ({ theme: t.question_key, was: t.countA, now: t.countB, status: t.status })),
          }
        : null,
    };
    try {
      const text = await llmConclusions(aggregates, deepseek);
      L.push('');
      L.push(text || '_LLM вернула пустой текст._');
    } catch (err) {
      // числа уже собраны — ошибка LLM не роняет отчёт
      L.push('');
      L.push(`_LLM-выводы недоступны (${err && err.message ? err.message : String(err)}). Числа выше — из SQL._`);
    }
  } else {
    L.push('');
    L.push('_Текст выводов не формировался (withLLM=false). Числа выше — из SQL._');
  }

  return `${L.join('\n')}\n`;
}

// --- сохранение ---------------------------------------------------------------

// Собрать отчёт, записать файл в otklik/reports/ и зарегистрировать в reports.
// Обновляет selection_runs.report_path. Возвращает {report_id, path, markdown}.
async function saveReport(db, run_id, opts = {}) {
  const dir = opts.dir || REPORTS_DIR;
  const markdown = await buildReport(db, run_id, opts);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = opts.compare_run_id ? `-vs-${opts.compare_run_id}` : '';
  const filePath = path.join(dir, `report-run-${run_id}${suffix}.md`);
  fs.writeFileSync(filePath, markdown, 'utf8');

  const report_id = reportsDb.addReport(db, { run_id, kind: 'md', path: filePath });
  const run = db.prepare('SELECT matched_count, scanned_count FROM selection_runs WHERE id = ?').get(run_id);
  if (run) runsDb.setRunCounts(db, run_id, run.matched_count, run.scanned_count, filePath);
  return { report_id, path: filePath, markdown };
}

// --- CSV -----------------------------------------------------------------------

// Экранирование ячейки CSV (RFC 4180): кавычки удваиваются, поля с
// запятыми/кавычками/переводами строк берутся в кавычки.
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// Строковое значение аннотации для CSV: noul → да/нет, choice → класс,
// score → число.
function annoValue(a, jev_type) {
  if (!a) return '';
  if (jev_type === 'noul') {
    return a.noul === null || a.noul === undefined ? '' : Number(a.noul) >= 0.5 ? 'да' : 'нет';
  }
  if (jev_type === 'choice') return a.choice === null || a.choice === undefined ? '' : String(a.choice);
  if (jev_type === 'score') return a.score === null || a.score === undefined ? '' : String(a.score);
  return '';
}

// CSV отзывов: app, store, date, rating, body, url + колонки вопросов
// (для вопросов с несколькими items — «key:item», для остальных — key).
// question_ids — ids/ключи (по умолчанию все активные вопросы).
// Возвращает текст CSV (без BOM — он добавляется при записи файла).
function buildCSV(db, reviews, question_ids) {
  const questions = query.resolveQuestions(db, question_ids);
  const columns = [];
  for (const q of questions) {
    for (const item of q.items) {
      columns.push({
        header: q.items.length > 1 ? `${q.key}:${item.item_key}` : q.key,
        question_id: q.id,
        item_key: item.item_key,
        jev_type: item.jev_type,
      });
    }
  }
  const annos = query.groupAnnosByReview(
    query.loadActualAnnotationsForReviews(db, reviews.map((r) => r.id), questions.map((q) => q.id))
  );

  const lines = [];
  lines.push(['app', 'store', 'date', 'rating', 'body', 'url', ...columns.map((c) => c.header)].map(csvEscape).join(','));
  for (const r of reviews) {
    const cells = [
      r.app_key,
      r.store,
      (r.review_date ?? '').slice(0, 10),
      r.rating ?? '',
      r.body ?? '',
      r.review_url ?? '',
    ];
    for (const c of columns) {
      const a = (annos.get(r.id) || []).find(
        (x) => x.question_id === c.question_id && x.item_key === c.item_key
      );
      cells.push(annoValue(a, c.jev_type));
    }
    lines.push(cells.map(csvEscape).join(','));
  }
  return `${lines.join('\n')}\n`;
}

// CSV отзывов прогона: файл в otklik/reports/ + строка в reports.
// Возвращает {path, rows, csv}. BOM в начале файла — чтобы Excel открыл UTF-8.
function exportCSV(db, run_id, { dir = REPORTS_DIR, question_ids } = {}) {
  const run = db.prepare('SELECT * FROM selection_runs WHERE id = ?').get(run_id);
  if (!run) throw new Error(`exportCSV: прогон ${run_id} не найден`);
  const sel = selectionsDb.getSelection(db, run.selection_id);
  const reviews = runsDb.getRunMatches(db, run_id);
  const csv = buildCSV(db, reviews, question_ids ?? sel?.params?.questions ?? []);

  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `reviews-run-${run_id}.csv`);
  fs.writeFileSync(filePath, `\ufeff${csv}`, 'utf8'); // BOM для Excel
  reportsDb.addReport(db, { run_id, kind: 'csv', path: filePath });
  return { path: filePath, rows: reviews.length, csv };
}

// CSV по фильтрам QueryApi (экспорт без агента, кнопка в дашборде).
// filters — как у query.getReviews (apps/stores/период/оценки/FTS).
// question_ids — какие вопросы колонками (по умолчанию все активные).
// Возвращает {csv, total}.
function exportCSVReviews(db, filters = {}, { question_ids } = {}) {
  const res = query.getReviews(db, { ...filters, limit: 1e9, offset: 0 });
  return { csv: buildCSV(db, res.rows, question_ids), total: res.total };
}

// --- обработчик джобы ---------------------------------------------------------

// Обработчик джобы report для core/jobs/runner.
// payload: {run_id, withLLM?, compare_run_id?, dir?}.
// fix5 S1: итог джобы — только {report_id, path} (markdown уже в файле,
// result_json не дублирует целиые отчёты).
function registerHandlers(db) {
  return {
    report: async (payload) => {
      const res = await saveReport(db, payload?.run_id, {
        withLLM: Boolean(payload?.withLLM),
        compare_run_id: payload?.compare_run_id ?? null,
        dir: payload?.dir,
      });
      return { report_id: res.report_id, path: res.path };
    },
  };
}

module.exports = {
  REPORTS_DIR,
  buildReport,
  saveReport,
  buildCSV,
  exportCSV,
  exportCSVReviews,
  csvEscape,
  llmConclusions,
  runSegments,
  registerHandlers,
};
