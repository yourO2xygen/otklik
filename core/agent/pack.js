'use strict';
// core/agent/pack.js — «готовый результат»: сборка всех материалов ответа
// одной функцией (зеркало python/otklik/pack.py).
//
// analysisPack(run_id) возвращает единый объект с:
// - что искали (подборка: вопрос, приложения, период, вопросы-правила);
// - покрытие (сколько нашлось / просмотрено / тоталы сторов);
// - по каждому приложению: сколько нашлось, доля, топ-темы;
// - распределение по вопросам-правилам + сентимент (на совпавших отзывах);
// - дословные цитаты с ссылками на оригиналы;
// - темы автокластеризации (themes_text=true; структуры ядра — кластеры);
// - путь к md-отчёту.
//
// Этого пакета хватает агенту для ответа пользователю: числа из SQL,
// цитаты дословные и проверенные, интерпретирует текст модель в чате.

const { dbOf } = require('./env');
const agentQuery = require('./query');
const selectionsAgent = require('./selections');

// Материалы ответа по прогону подборки. Все числа — из БД (SQL);
// цитаты — валидированные дословные подстроки; themes_text=true добавит
// автокластеризацию тем (структура selectionThemes: кластеры биграмм).
// opts: {run_id, quotes_limit=30, themes_limit=8, themes_text=false,
//        per_app_examples=0, db}.
function analysisPack(opts = {}) {
  const db = dbOf(opts);
  const runId = Number(opts.run_id);
  if (!Number.isInteger(runId)) throw new Error('analysis_pack: укажите числовой run_id');
  const quotesLimit = Number.isFinite(opts.quotes_limit) ? opts.quotes_limit : 30;
  const themesLimit = Number.isFinite(opts.themes_limit) ? opts.themes_limit : 8;
  const perAppExamplesLimit = Number.isFinite(opts.per_app_examples) ? opts.per_app_examples : 0;

  const run = selectionsAgent.getRun({ run_id: runId, db });
  if (!run) throw new Error(`analysis_pack: прогон #${runId} не найден (get_run)`);
  const sel = run.selection || {};
  const params = sel.params || {};
  const apps = params.apps || [];
  const qIds = params.questions || [];

  // покрытие области правила за её период
  const cov = agentQuery.getCoverage({
    apps,
    date_from: params.dateFrom,
    date_to: params.dateTo,
    db,
  }).rows;
  const covByApp = new Map();
  for (const r of cov) {
    if (!covByApp.has(r.app_key)) covByApp.set(r.app_key, { scanned: 0, store_totals: {} });
    const agg = covByApp.get(r.app_key);
    agg.scanned += r.scanned;
    if (r.store_total !== null && r.store_total !== undefined) {
      agg.store_totals[r.store] = r.store_total;
    }
  }

  const matchedByApp = new Map(
    db
      .prepare(
        `SELECT rv.app_key AS app_key, COUNT(*) AS n
         FROM selection_matches m JOIN reviews rv ON rv.id = m.review_id
         WHERE m.run_id = ? GROUP BY rv.app_key`
      )
      .all(run.id)
      .map((r) => [r.app_key, r.n])
  );

  const appsOut = apps.map((appKey) => {
    const a = db.prepare('SELECT app_key, name FROM apps WHERE app_key = ?').get(appKey);
    const agg = covByApp.get(appKey) || { scanned: 0, store_totals: {} };
    const m = matchedByApp.get(appKey) ?? 0;
    return {
      app_key: appKey,
      name: a ? a.name : appKey,
      matched: m,
      scanned: agg.scanned,
      share: agg.scanned ? Math.round((m / agg.scanned) * 10000) / 10000 : null,
      store_totals: agg.store_totals,
      examples: perAppExamples(db, run.id, appKey, perAppExamplesLimit),
    };
  });

  const matchedTotal = run.matched_count ?? 0;

  // распределение по вопросам-правилам на совпавших отзывах
  const topics = matchedTopicStats(db, run.id, qIds);

  // цитаты: валидированные сверху, с атрибутами отзыва
  const quotesRaw = agentQuery.getQuotesForRun({
    run_id: run.id,
    limit: Math.max(quotesLimit * 3, 60),
    db,
  });
  const quotes = [];
  for (const q of quotesRaw) {
    if (quotes.length >= quotesLimit) break;
    quotes.push({
      quote: q.quote,
      validated: Boolean(q.validated),
      app_key: q.app_key,
      app_name: q.app_name,
      review_id: q.review_id,
      rating: q.rating,
      review_date: q.review_date,
      review_url: q.review_url,
      question_id: q.question_id,
    });
  }

  const pack = {
    run_id: run.id,
    run_date: run.run_date,
    selection: {
      id: sel.id ?? null,
      name: sel.name ?? null,
      question_text: sel.question_text ?? null,
      params,
    },
    coverage: {
      matched: matchedTotal,
      scanned: run.scanned_count,
      share: run.scanned_count ? Math.round((matchedTotal / run.scanned_count) * 10000) / 10000 : null,
      store_totals: Object.fromEntries(
        cov.filter((r) => r.store_total !== null && r.store_total !== undefined).map((r) => [r.store, r.store_total])
      ),
    },
    apps: appsOut,
    topics,
    quotes,
    report_path: run.report_path ?? null,
  };
  if (opts.themes_text) {
    try {
      pack.themes = selectionsAgent.themes({ run_id: run.id, limit: themesLimit, db });
    } catch (e) {
      pack.themes = { error: `автокластеризация недоступна: ${e && e.message ? e.message : String(e)}` };
    }
  }
  return pack;
}

// Примеры отзывов приложения из прогона (компактные карточки).
function perAppExamples(db, runId, appKey, limit) {
  if (!limit) return [];
  const rows = db
    .prepare(
      `SELECT r.id, r.rating, r.title, r.body, r.review_date, r.review_url
       FROM selection_matches m JOIN reviews r ON r.id = m.review_id
       WHERE m.run_id = ? AND r.app_key = ?
       ORDER BY LENGTH(r.body) DESC LIMIT ?`
    )
    .all(runId, appKey, limit);
  for (const r of rows) {
    if (r.body && r.body.length > 400) r.body = `${r.body.slice(0, 400).replace(/\s+$/, '')}…`;
  }
  return rows;
}

// Тема-статистика именно по совпавшим отзывам прогона (не по всей области):
// count/share/distribution/сентимент на каждый question×item правила.
function matchedTopicStats(db, runId, questionIds) {
  const ids = db
    .prepare('SELECT review_id FROM selection_matches WHERE run_id = ?')
    .all(runId)
    .map((r) => r.review_id);
  if (!ids.length) return [];
  const questions = agentQuery.resolveQuestions(db, questionIds);
  if (!questions.length) return [];
  const annos = agentQuery.actualAnnotations({ review_ids: ids, question_ids: questions.map((q) => q.id), db });
  const sentimentMap = new Map();
  const sq = agentQuery.resolveSentimentQuestion(db);
  if (sq) {
    for (const a of agentQuery.actualAnnotations({ review_ids: ids, question_ids: [sq.id], db })) {
      if (a.jev_type === 'choice' && a.choice !== null && a.choice !== undefined) {
        sentimentMap.set(a.review_id, String(a.choice));
      }
    }
  }
  const byKey = new Map();
  for (const a of annos) {
    const key = `${a.question_id}|${a.item_key}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(a);
  }
  const out = [];
  for (const q of questions) {
    for (const item of q.items || []) {
      const rows = byKey.get(`${q.id}|${item.item_key}`) || [];
      const annotated = new Set(rows.map((a) => a.review_id));
      const triggered = new Set(rows.filter((a) => agentQuery.isTriggered(a)).map((a) => a.review_id));
      out.push({
        question_id: q.id,
        question_key: q.key,
        title: q.title,
        item_key: item.item_key,
        jev_type: item.jev_type,
        of_matched: ids.length,
        ...agentQuery.topicStatsOf(rows, annotated, triggered, item.jev_type, sentimentMap),
      });
    }
  }
  return out;
}

module.exports = { analysisPack };
