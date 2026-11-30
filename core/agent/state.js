'use strict';
// core/agent/state.js — состояние «Отклика» одним вызовом (зеркало python/otklik/state.py).
//
// snapshot() отвечает на вопрос «что уже есть в базе»: приложения и их сторы,
// отзывы и период, вопросы с критериями и покрытием разметки, подборки,
// джобы, источники, сервер дашборда, токен LLM. Один вызов = вся картина
// для старта работы агентом.
//
// Все числа — SQL; server/token — файлы и env (не БД).

const fs = require('node:fs');
const path = require('node:path');

const { ROOT, dbOf, dbPath, tokenEnvName } = require('./env');
const envBootstrap = require('../env');
const agentQuery = require('./query');
const jobsDb = require('../db/jobs');

const SERVER_LOG_LINES = 5;

// --- сервер дашборда -----------------------------------------------------------------

// Жив ли сервер дашборда (pid-файл) + последние строки .server.log (там URL).
// root — корень скилла (по умолчанию корень библиотеки; тесты передают свой).
function serverStatus(opts = {}) {
  const rootDir = path.resolve(String(opts.root || ROOT));
  const pidFile = path.join(rootDir, '.server.pid');
  const logFile = path.join(rootDir, '.server.log');
  let pid = null;
  let alive = false;
  try {
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 0); // бросает, если процесса нет
      alive = true;
    }
  } catch (_) {
    alive = false;
  }
  let url = null;
  let logTail = null;
  if (fs.existsSync(logFile)) {
    try {
      const lines = fs.readFileSync(logFile, 'utf8').replace(/\s+$/, '').split('\n');
      const tail = lines.slice(-SERVER_LOG_LINES);
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        if (tail[i].includes('http://127.0.0.1')) {
          url = tail[i].trim();
          break;
        }
      }
      logTail = tail.join('\n');
    } catch (_) {
      logTail = null;
    }
  }
  return { running: alive, pid: alive ? pid : null, url, log_tail: logTail };
}

// --- токен LLM -------------------------------------------------------------------------

// Статус токена (каскад env → ELIZA_TOKEN → .env → opencode.json; бутстрап
// core/env уже выполнен при загрузке модуля). Секрет не раскрывается —
// только маска. Текст повторяет вывод `node cli.js token`.
function tokenStatus() {
  const name = tokenEnvName();
  const active = envBootstrap.state.tokenSource;
  const sources = [];
  if (active === 'env' && process.env[name]) {
    sources.push({ kind: 'env', label: `env ${name} (окружение)`, value: process.env[name], active: true });
  }
  if (process.env.ELIZA_TOKEN && name !== 'ELIZA_TOKEN') {
    sources.push({ kind: 'platon', label: 'env ELIZA_TOKEN (Платон)', value: process.env.ELIZA_TOKEN, active: active === 'platon' });
  }
  const fromFile = envBootstrap.readEnvFile(ROOT)[name];
  if (fromFile) sources.push({ kind: 'file', label: '.env пакета', value: fromFile, active: active === 'file' });
  const hit = envBootstrap.discoverTokenInOpencode();
  if (hit) {
    sources.push({
      kind: 'opencode',
      label: `opencode.json (провайдер «${hit.provider}»)`,
      value: hit.token,
      active: active === 'opencode',
    });
  }
  const lines = [`Токен LLM (${name}) — каскад источников:`];
  if (!sources.length) {
    lines.push('  ✗ не найден: ни env, ни .env, ни opencode.json');
    lines.push('  Разметка/цитаты/выводы LLM недоступны (sync и чтение работают без токена).');
    lines.push('  Чтобы сохранить: node cli.js token --set <ТОКЕН> — спросите токен у пользователя (обычно y1__).');
    return { found: false, text: lines.join('\n'), sources: [] };
  }
  for (const s of sources) {
    lines.push(
      `  ${s.active ? '✓' : '·'} ${s.label}: ${envBootstrap.maskSecret(s.value)}${s.active ? ' — действует' : ' (резерв)'}`
    );
  }
  return { found: sources.some((s) => s.active), text: lines.join('\n'), sources };
}

// --- джобы -------------------------------------------------------------------------------

// Джобы (очередь/история) структурированно. opts: {status, limit=20, db}.
function jobs(opts = {}) {
  const db = dbOf(opts);
  const limit = Number.isFinite(opts.limit) ? opts.limit : 20;
  return jobsDb.listJobs(db, { status: opts.status || undefined, limit });
}

// --- приложения / вопросы (агрегаты для снапшота) ------------------------------------------

// Приложения с агрегатами отзывов и синков (одним проходом SQL).
function appRows(db) {
  const apps = agentQuery.listApps({ db });
  const totals = new Map(
    db
      .prepare(
        `SELECT app_key, COUNT(*) AS reviews, MIN(review_date) AS date_min,
                MAX(review_date) AS date_max, COALESCE(SUM(is_edited), 0) AS edited,
                COALESCE(SUM(is_rating_only), 0) AS rating_only
         FROM reviews GROUP BY app_key`
      )
      .all()
      .map((r) => [r.app_key, r])
  );
  const annotated = new Map(
    db
      .prepare(
        `SELECT r.app_key AS app_key, COUNT(DISTINCT r.id) AS n
         FROM reviews r
         WHERE EXISTS (SELECT 1 FROM annotations a
                       WHERE a.review_id = r.id AND a.text_hash = r.text_hash)
         GROUP BY r.app_key`
      )
      .all()
      .map((r) => [r.app_key, r.n])
  );
  const out = [];
  for (const a of apps) {
    const t = totals.get(a.app_key) || {};
    const ann = annotated.get(a.app_key) ?? 0;
    const reviewsTotal = t.reviews ?? 0;
    const stores = a.stores.map((b) => {
      const st = db
        .prepare("SELECT * FROM sync_state WHERE app_key = ? AND store = ? AND country = 'RU'")
        .get(a.app_key, b.store) || null;
      return {
        ...b,
        store_reviews: db
          .prepare('SELECT COUNT(*) AS n FROM reviews WHERE app_key = ? AND store = ?')
          .get(a.app_key, b.store).n,
        watermark: st ? st.watermark : null,
        last_run_at: st ? st.last_run_at : null,
        last_status: st ? st.last_status : null,
        store_total: st ? st.last_total : null, // всего оценок в сторе
      };
    });
    out.push({
      app_key: a.app_key,
      name: a.name,
      developer: a.developer ?? null,
      is_default: Boolean(a.is_default),
      added_at: a.added_at ?? null,
      stores,
      reviews: reviewsTotal,
      annotated: ann,
      annotated_pct: agentQuery.pct(ann, reviewsTotal),
      date_min: t.date_min ?? null,
      date_max: t.date_max ?? null,
      edited: t.edited ?? 0,
      rating_only: t.rating_only ?? 0,
    });
  }
  return out;
}

// Вопросы: определение + критерии + покрытие разметки + gold + needs_human.
function questionRows(db, reviewsTotal) {
  const stats = new Map(
    agentQuery.getQuestionStats({ db }).questions.map((q) => [q.question_id, q])
  );
  const out = [];
  for (const q of agentQuery.listQuestions({ db })) {
    const st = stats.get(q.id) || {};
    const crit = agentQuery.questionCriteria(q);
    const annotated = st.annotated ?? 0;
    out.push({
      id: q.id,
      key: q.key,
      layer: q.layer,
      title: q.title,
      description: q.description ?? null,
      version: q.version,
      active: Boolean(q.active),
      min_confidence: q.min_confidence ?? null,
      items: (q.items || []).map((it) => ({
        item_key: it.item_key,
        jev_type: it.jev_type,
        instructions: it.instructions ?? null,
        values: crit.values[it.item_key] ?? null,
        score_levels: crit.scores[it.item_key] ?? null,
      })),
      has_examples: Boolean(q.examples_json),
      annotated,
      of: reviewsTotal,
      pct: agentQuery.pct(annotated, reviewsTotal),
      status: !annotated
        ? 'нет данных'
        : reviewsTotal && annotated >= reviewsTotal
          ? 'готово'
          : 'в процессе',
      needs_human: st.needs_human ?? 0,
      gold: st.gold ?? null,
    });
  }
  return out;
}

// Подборки: карточки с счётчиком прогонов и последним прогоном.
function selectionRows(db, limit = 20) {
  const sels = db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM selection_runs r WHERE r.selection_id = s.id) AS runs_count,
              (SELECT MAX(id) FROM selection_runs r WHERE r.selection_id = s.id) AS last_run_id
       FROM selections s ORDER BY s.id DESC LIMIT ?`
    )
    .all(limit);
  const out = [];
  for (const s of sels) {
    let last = null;
    if (s.last_run_id) {
      const r = db.prepare('SELECT * FROM selection_runs WHERE id = ?').get(s.last_run_id);
      if (r) {
        last = {
          run_id: r.id, run_date: r.run_date,
          matched: r.matched_count, scanned: r.scanned_count,
        };
      }
    }
    out.push({
      id: s.id, name: s.name, question_text: s.question_text,
      runs_count: s.runs_count, last_run: last,
      created_at: s.created_at,
    });
  }
  return out;
}

// --- snapshot -------------------------------------------------------------------------------

// Полное состояние базы для старта работы. Один вызов = вся картина:
// приложения/отзывы/вопросы/разметка/подборки/джобы/источники/сервер/токен.
// opts: {db, include_ui_state=true, token_check=true, root}.
function snapshot(opts = {}) {
  const db = dbOf(opts);
  const dbFile = dbPath();
  const reviewsTotal = db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n || 0;

  const annotatedReviews = db
    .prepare(
      `SELECT COUNT(DISTINCT r.id) AS n FROM reviews r
       WHERE EXISTS (SELECT 1 FROM annotations a
                     WHERE a.review_id = r.id AND a.text_hash = r.text_hash)`
    )
    .get().n || 0;
  const byStore = {};
  for (const r of db.prepare('SELECT store, COUNT(*) AS n FROM reviews GROUP BY store ORDER BY store').all()) {
    byStore[r.store] = r.n;
  }
  const period = db.prepare('SELECT MIN(review_date) AS date_min, MAX(review_date) AS date_max FROM reviews').get();
  const gaps = db
    .prepare(
      `SELECT q.key AS question_key, q.layer, COUNT(DISTINCT r.id) AS missing
       FROM reviews r
       JOIN questions q ON q.active = 1
       WHERE NOT EXISTS (
         SELECT 1 FROM annotations a
         WHERE a.review_id = r.id AND a.question_id = q.id AND a.text_hash = r.text_hash
       )
       GROUP BY q.id ORDER BY q.layer, q.key`
    )
    .all();
  const jobsRows = db
    .prepare(
      `SELECT id, type, status, progress_done, progress_total, error, created_at,
              started_at, finished_at
       FROM jobs ORDER BY id DESC LIMIT 10`
    )
    .all();
  const health = db.prepare('SELECT * FROM source_health ORDER BY source').all();
  const caps = {};
  for (const r of db
    .prepare('SELECT source, field, availability, note FROM source_capabilities ORDER BY source, field')
    .all()) {
    caps[r.source] = caps[r.source] || {};
    caps[r.source][r.field] = r.availability;
  }
  const quotesN = db.prepare('SELECT COUNT(*) AS n FROM quotes').get().n || 0;
  const reports = db
    .prepare('SELECT id, run_id, kind, path, created_at FROM reports ORDER BY id DESC LIMIT 5')
    .all();

  let dbSize = null;
  try {
    dbSize = fs.statSync(dbFile).size;
  } catch (_) {
    dbSize = null;
  }

  const snap = {
    api_version: agentQuery.API_VERSION,
    root: ROOT,
    db_path: dbFile,
    db_size_bytes: dbSize,
    server: serverStatus({ root: opts.root }),
    token: opts.token_check === false ? null : tokenStatus(),
    totals: {
      apps: db.prepare('SELECT COUNT(*) AS n FROM apps').get().n || 0,
      reviews: reviewsTotal,
      reviews_by_store: byStore,
      reviews_period: { from: period.date_min ?? null, to: period.date_max ?? null },
      annotated_reviews: annotatedReviews,
      annotation_gaps: Math.max(reviewsTotal - annotatedReviews, 0),
      annotations_rows: db.prepare('SELECT COUNT(*) AS n FROM annotations').get().n || 0,
      questions: db.prepare('SELECT COUNT(*) AS n FROM questions WHERE active = 1').get().n || 0,
      questions_gaps: Object.fromEntries(gaps.map((g) => [g.question_key, g.missing])),
      quotes: quotesN,
      selections: db.prepare('SELECT COUNT(*) AS n FROM selections').get().n || 0,
      runs: db.prepare('SELECT COUNT(*) AS n FROM selection_runs').get().n || 0,
      gold_labels: db.prepare('SELECT COUNT(*) AS n FROM gold_labels').get().n || 0,
    },
    apps: appRows(db),
    questions: questionRows(db, reviewsTotal),
    selections: selectionRows(db),
    jobs_recent: jobsRows,
    source_health: health,
    // source -> {field: available|never|partial}: что срезу доступно из источника
    capabilities: caps,
    reports_recent: reports,
  };
  if (opts.include_ui_state !== false) {
    const last = db
      .prepare('SELECT view, state_json, created_at FROM ui_state ORDER BY id DESC LIMIT 1')
      .get();
    snap.ui_state_last = last
      ? {
          view: last.view,
          created_at: last.created_at,
          state: agentQuery.trunc(last.state_json, 500),
        }
      : null;
  }
  return snap;
}

// --- brief -------------------------------------------------------------------------------------

// Компактная текстовая сводка состояния (для печати в чат без JSON).
function brief(snap) {
  const s = snap || snapshot();
  const t = s.totals;
  let gapNote = '';
  if (t.reviews && t.annotation_gaps) gapNote = ` (дыры: ${t.annotation_gaps})`;
  else if (t.reviews) gapNote = ' (полная)';
  const byStore = Object.entries(t.reviews_by_store)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ') || '—';
  const questionsLine = t.reviews
    ? ` | вопросов без полной разметки: ${s.questions.filter((q) => q.active && q.annotated < t.reviews).length}`
    : '';
  const periodFrom = (t.reviews_period.from || '?').slice(0, 10);
  const periodTo = (t.reviews_period.to || '?').slice(0, 10);
  const lines = [
    'Отклик — состояние базы',
    `  приложений: ${t.apps} | отзывов: ${t.reviews} (${byStore})`,
    `  период: ${periodFrom} … ${periodTo}`,
    `  разметка (по отзывам): покрыто ${t.annotated_reviews} из ${t.reviews}${gapNote}${questionsLine}`,
    `  вопросы: ${t.questions} активных | подборки: ${t.selections} | прогоны: ${t.runs} | цитаты: ${t.quotes}`,
    `  сервер дашборда: ${s.server.running ? `запущен ${s.server.url || ''}` : 'не запущен'}`,
    `  токен LLM: ${
      s.token ? (s.token.found ? 'найден' : 'НЕ найден (разметка/цитаты недоступны)') : 'не проверялся'
    }`,
  ];
  if (s.questions.length) {
    lines.push('  покрытие вопросов:');
    for (const q of s.questions) {
      if (!q.active) continue;
      const gold = q.gold
        ? `, gold: ${q.gold.matched}/${q.gold.gold_count} (${Math.round((q.gold.precision || 0) * 100)}%)`
        : '';
      const pctStr = q.pct === null || q.pct === undefined ? '—' : `${q.pct}%`;
      lines.push(`    [${q.layer}] ${q.key}: ${q.annotated}/${q.of} (${pctStr}) ${q.status}${gold}`);
    }
  }
  if (!t.reviews) {
    lines.push('  база пуста: начни со сценария 0 из SKILL.md (search_app/add_app → sync → profile)');
  }
  return lines.join('\n');
}

module.exports = {
  serverStatus,
  tokenStatus,
  jobs,
  snapshot,
  brief,
};
