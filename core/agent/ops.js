'use strict';
// core/agent/ops.js — операции скилла: сбор отзывов, LLM-разметка, каталог,
// отчёты, экспорт, gold, дашборд, токен (зеркало python/otklik/ops.py).
//
// Мутации — прямые вызовы тех же внутренностей, что использует cli.js
// (скраперы сторов, annotate-пул, подборки, отчёты): мост bridge больше не
// нужен, мы уже в Node. Сеть/LLM: sync/search — сторы; profile/цитаты/выводы —
// токен LLM (проверяется до запросов, как requireApiToken в cli.js).
//
// «Тяжёлые» модули (сеть/клиенты) подключаем лениво внутри функций —
// требование библиотеки не тянет их в процесс (как в cli.js).

const fs = require('node:fs');
const path = require('node:path');

const { ROOT, dbOf, requireApiToken, tokenEnvName, OtklikError } = require('./env');
const envBootstrap = require('../env');
const jobsDb = require('../db/jobs');
const { asList, dedup } = require('./query');
const stateAgent = require('./state');
const selectionsAgent = require('./selections');

// --- сбор отзывов (sync) -----------------------------------------------------------

// Сбор отзывов из сторов (инкрементально по watermark). Для одного приложения:
// app='ключ'; для всей базы — all_apps=true (явная явность, как --all в CLI).
// deep=true — backfill без watermark; dry_run — только план.
//
// ВНИМАНИЕ: без pages синк идёт до упора (watermark/конец списка) —
// для НОВОГО приложения это вся доступная история (тысячи отзывов и
// минуты времени). Для быстрого свежего среза указывайте pages=2..4.
// opts: {app, all_apps, pages, store, adapter, deep, dry_run, db}.
// Возвращает {ok, dry_run, plan, results, sync_state} — факты из БД.
async function sync(opts = {}) {
  const db = dbOf(opts);
  const { syncPlan, syncAppStore } = require('../sources/sync');
  const appKey = opts.app ? String(opts.app) : null;
  const pages = opts.pages !== undefined ? Number(opts.pages) : undefined;
  if (pages !== undefined && (!Number.isFinite(pages) || pages < 1)) {
    throw new OtklikError('sync: pages — целое число ≥ 1');
  }
  if (appKey && opts.all_apps) throw new OtklikError('sync: all_apps несовместим с app (выберите одно)');

  const { apps: appList, plan } = syncPlan(db, { app_key: appKey, store: opts.store });
  if (appKey && !appList.length) {
    throw new OtklikError(`sync: приложение "${appKey}" не найдено в apps (см. snapshot().apps)`);
  }
  if (!appList.length) {
    return { ok: true, dry_run: false, plan: [], results: [], sync_state: [], note: 'приложения не добавлены — сначала search_app/add_app' };
  }
  if (!plan.length) {
    return { ok: true, dry_run: opts.dry_run === true, plan: [], results: [], sync_state: [], note: 'нет привязанных сторов под фильтр' };
  }
  if (opts.dry_run === true) {
    return { ok: true, dry_run: true, plan, results: [], sync_state: [] };
  }
  // Требование явности: без app на всей базе нужен all_apps
  if (!appKey && opts.all_apps !== true) {
    throw new OtklikError('sync: по всем приложениям — только с явным all_apps=true (или app=КЛЮЧ для одного; dry_run=true — план)');
  }

  const results = [];
  for (const p of plan) {
    const res = await syncAppStore(db, {
      app_key: p.app.app_key,
      store: p.store,
      pages,
      adapter: opts.adapter,
      ignoreWatermark: opts.deep === true,
    });
    results.push({
      app_key: p.app.app_key,
      store: p.store,
      ...res,
    });
  }
  const syncStateRows = appKey
    ? db.prepare('SELECT * FROM sync_state WHERE app_key = ? ORDER BY store').all(appKey)
    : db.prepare('SELECT * FROM sync_state ORDER BY app_key, store').all();
  return { ok: true, dry_run: false, plan, results, sync_state: syncStateRows };
}

// --- LLM-разметка (profile) ----------------------------------------------------------

// LLM-профилирование (jev, фоллбэк deepseek) отзывов без актуальных аннотаций —
// «закрыть дыры». questions — ключи/ids для точечной разметки. dry_run —
// оценка объёма без API (токен не нужен). Обычный запуск — токен обязателен.
// opts: {app, questions, limit, dry_run, db}.
// Возвращает {ok, dry_run, estimate?|stats, coverage} — факты из БД.
async function profile(opts = {}) {
  const db = dbOf(opts);
  const annotate = require('../annotate/annotate');
  const appKey = opts.app ? String(opts.app) : null;

  // Точечная разметка: ключи ИЛИ числовые ID (резолвим по questions)
  const qTokens = dedup(asList(opts.questions).map((x) => String(x)));
  const questionsDb = require('../db/questions');
  const qRows = qTokens.map((tok) => questionsDb.getQuestionWithItems(db, tok));
  const missingQ = qTokens.filter((tok, i) => !qRows[i]);
  if (missingQ.length) throw new OtklikError(`profile: вопросы не найдены: ${missingQ.join(', ')}`);
  const questionIds = qRows.filter(Boolean).map((q) => q.id);
  const limit = opts.limit !== undefined ? Number(opts.limit) : 0;
  if (limit && (!Number.isFinite(limit) || limit < 1)) throw new OtklikError('profile: limit — целое число ≥ 1');

  if (opts.dry_run === true) {
    const estimate = annotate.estimate(db, { app_key: appKey, question_ids: questionIds });
    return { ok: true, dry_run: true, estimate };
  }

  requireApiToken(); // токен нужен до любых запросов к шлюзу моделей
  const stats = await annotate.runProfileJob(db, { app_key: appKey, limit, question_ids: questionIds });
  const total = db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n || 0;
  const annotated = db
    .prepare(
      `SELECT COUNT(DISTINCT r.id) AS n FROM reviews r
       WHERE EXISTS (SELECT 1 FROM annotations a
                     WHERE a.review_id = r.id AND a.text_hash = r.text_hash)`
    )
    .get().n || 0;
  return {
    ok: true,
    dry_run: false,
    stats,
    coverage: { reviews: total, annotated_reviews: annotated, gaps: Math.max(total - annotated, 0) },
  };
}

// --- каталог приложений ----------------------------------------------------------------

// Поиск приложения по трём сторам (кандидаты для add_app). СЕТЬ.
// Возвращает {app_store, google_play, rustore} — списки кандидатов
// {store_app_id, name, developer, ...} или {error} на недоступном сторе.
async function searchApp(opts = {}) {
  const text = String(opts.query || opts.text || '').trim();
  if (!text) throw new OtklikError('search_app: укажите query (текст для поиска)');
  const { searchAllStores } = require('../catalog/search');
  return searchAllStores(text);
}

// Добавить приложение с привязками сторов (СЕТЬ для иконки — опционально).
// opts: {name (обязателен), gp, as_id, rustore, icon, dev, db}.
// Возвращает карточку из БД (app_key, stores). Далее — sync({app}).
async function addApp(opts = {}) {
  const db = dbOf(opts);
  const name = opts.name ? String(opts.name) : null;
  if (!name) throw new OtklikError('add_app: name обязателен');
  const ids = {};
  if (opts.gp) ids.google_play = String(opts.gp);
  if (opts.as_id) ids.app_store = String(opts.as_id);
  if (opts.rustore) ids.rustore = String(opts.rustore);
  if (!Object.keys(ids).length) {
    throw new OtklikError('add_app: нужен хотя бы один стор: gp (пакет), as_id (id), rustore (пакет)');
  }
  const { addAppFromCatalog } = require('../catalog/addApp');
  const res = addAppFromCatalog(db, {
    name,
    ids,
    icon_url: opts.icon || null,
    developer: opts.dev || null,
  });
  const appsDb = require('../db/apps');
  const card = appsDb.getApp(db, res.app.app_key);
  if (card) card.stores = appsDb.listStoreIds(db, card.app_key);
  return { ok: true, app: card };
}

// Ручной импорт staging-файла (фоллбэк при поломке скрапа; provenance
// manual:playwright). Формат — core/docs/manual-import.md.
// opts: {file, app, store, db}. Возвращает итог импорта.
function importReviews(opts = {}) {
  const db = dbOf(opts);
  const file = opts.file ? String(opts.file) : null;
  if (!file) throw new OtklikError('import_reviews: укажите file (staging JSON/JSONL)');
  if (!opts.app || !opts.store) throw new OtklikError('import_reviews: обязательны app (ключ) и store');
  if (!fs.existsSync(file)) throw new OtklikError(`import_reviews: файл не найден: ${file}`);
  const manualImport = require('../sources/manual-import');
  return manualImport.importStaging(db, file, { app_key: String(opts.app), store: String(opts.store) });
}

// --- отчёты / экспорт -----------------------------------------------------------------

// Markdown-отчёт по прогону (числа — SQL; with_llm=true — «Выводы» пишет
// deepseek по готовым агрегатам, нужен токен; compare — run_id старого прогона,
// секция «повторяющиеся vs новые»). Пишет файл (out — куда; по умолчанию
// otklik/reports/) и регистрирует в reports. Возвращает {ok, path, report, markdown}.
// opts: {run_id | 'LAST', with_llm, compare, out, dir, db}.
async function buildReport(opts = {}) {
  const db = dbOf(opts);
  const report = require('../report/report');
  let runId = opts.run_id;
  if (String(runId).toUpperCase() === 'LAST') {
    const row = db.prepare('SELECT id FROM selection_runs ORDER BY id DESC LIMIT 1').get();
    if (!row) throw new OtklikError('build_report: прогонов ещё нет — сначала run_selection');
    runId = row.id;
  }
  runId = Number(runId);
  if (!Number.isInteger(runId)) throw new OtklikError('build_report: укажите run_id (число или "LAST")');
  if (opts.with_llm) requireApiToken(); // выводы пишет LLM — токен нужен сразу

  const saved = await report.saveReport(db, runId, {
    withLLM: opts.with_llm === true,
    compare_run_id: opts.compare !== undefined && opts.compare !== null ? Number(opts.compare) : null,
    ...(opts.dir ? { dir: String(opts.dir) } : {}),
  });
  if (opts.out) {
    fs.writeFileSync(path.resolve(String(opts.out)), saved.markdown, 'utf8');
  }
  const reportRow = db
    .prepare('SELECT id, run_id, kind, path, created_at FROM reports WHERE id = ?')
    .get(saved.report_id);
  return { ok: true, path: saved.path, report: reportRow, markdown: saved.markdown };
}

// CSV отзывов прогона (author вырезан). Пишет файл (out — копия отчёта).
// opts: {run_id, out, dir, db}. Возвращает {ok, path, rows}.
function exportCsv(opts = {}) {
  const db = dbOf(opts);
  const runId = Number(opts.run_id);
  if (!Number.isInteger(runId)) throw new OtklikError('export_csv: укажите числовой run_id');
  const report = require('../report/report');
  const res = report.exportCSV(db, runId, opts.dir ? { dir: String(opts.dir) } : {});
  if (opts.out) fs.writeFileSync(path.resolve(String(opts.out)), `\ufeff${res.csv}`, 'utf8');
  return { ok: true, path: res.path, rows: res.rows };
}

// CSV отзывов по фильтрам (без прогона). Пишет out (обязателен) с BOM.
// opts: {out, apps, stores, date_from, date_to, ratings, q, db}.
function exportReviewsCsv(opts = {}) {
  const db = dbOf(opts);
  if (!opts.out) throw new OtklikError('export_reviews_csv: укажите out (путь CSV)');
  const report = require('../report/report');
  const res = report.exportCSVReviews(db, {
    apps: asList(opts.apps),
    stores: asList(opts.stores),
    dateFrom: opts.date_from ? String(opts.date_from) : undefined,
    dateTo: opts.date_to ? String(opts.date_to) : undefined,
    ratings: dedup(asList(opts.ratings).map(Number)).filter((x) => Number.isInteger(x) && x >= 1 && x <= 5),
    keywords: asList(opts.q),
  });
  const out = path.resolve(String(opts.out));
  fs.writeFileSync(out, `\ufeff${res.csv}`, 'utf8');
  return { ok: true, path: out, total: res.total };
}

// --- gold-эталон --------------------------------------------------------------------------

// Текущая gold-точность: строки {question_id, key, title, gold_count, matched,
// precision} (структурированный эквивалент `cli.js gold status`).
function goldStatus(opts = {}) {
  const db = dbOf(opts);
  const goldDb = require('../db/gold');
  return goldDb.precisionPerQuestion(db);
}

// Выборка отзывов для ручной разметки (детерминированный TSV).
// opts: {questions (обязателен), per=50, app, out, db}. Возвращает {ok, path, rows}.
function goldSample(opts = {}) {
  const db = dbOf(opts);
  const goldDb = require('../db/gold');
  const questions = dedup(asList(opts.questions).map((x) => String(x)));
  if (!questions.length) throw new OtklikError('gold_sample: укажите questions (ключи/ids вопросов)');
  const per = opts.per !== undefined ? Number(opts.per) : 50;
  const { lines } = goldDb.goldSampleLines(db, {
    questions,
    per,
    app_key: opts.app ? String(opts.app) : null,
  });
  const out = opts.out
    ? path.resolve(String(opts.out))
    : path.join(ROOT, `gold-sample-${Date.now()}.tsv`);
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  return { ok: true, path: out, rows: lines.length - 1 };
}

// Импорт размеченного TSV -> gold_labels + сводка совпадений.
// opts: {file, db}. Возвращает {ok, imported, skipped, precision}.
function goldImport(opts = {}) {
  const db = dbOf(opts);
  const goldDb = require('../db/gold');
  if (!opts.file) throw new OtklikError('gold_import: укажите file (TSV из gold_sample)');
  const file = path.resolve(String(opts.file));
  if (!fs.existsSync(file)) throw new OtklikError(`gold_import: файл не найден: ${file}`);
  const tsv = fs.readFileSync(file, 'utf8');
  const res = goldDb.goldImportTsv(db, tsv, { labeledBy: 'agent-gold' });
  return { ok: true, ...res, precision: goldDb.precisionPerQuestion(db) };
}

// --- постановка джоб (исполняет сервер дашборда; см. jobs()) ------------------------------

// Поставить джобу разметки в очередь (исполнит сервер дашборда; если он
// остановлен — run_queued_jobs()). opts: {app, questions, limit, db}.
// Возвращает строку джобы (queued).
function enqueueProfileJob(opts = {}) {
  const db = dbOf(opts);
  const questionsDb = require('../db/questions');
  const qTokens = dedup(asList(opts.questions).map((x) => String(x)));
  const qRows = qTokens.map((tok) => questionsDb.getQuestionWithItems(db, tok));
  const missingQ = qTokens.filter((tok, i) => !qRows[i]);
  if (missingQ.length) throw new OtklikError(`enqueue_profile_job: вопросы не найдены: ${missingQ.join(', ')}`);
  const id = jobsDb.enqueueJob(db, 'profile', {
    app_key: opts.app ? String(opts.app) : undefined,
    question_ids: qRows.filter(Boolean).map((q) => q.id),
    limit: opts.limit !== undefined ? Number(opts.limit) : undefined,
  });
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

// Поставить джобу прогона подборки. opts: {id, skip_quotes, quotes_limit, db}.
function enqueueSelectionRun(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.id);
  if (!Number.isInteger(id)) throw new OtklikError('enqueue_selection_run: укажите числовой id подборки');
  const jobId = jobsDb.enqueueJob(db, 'selection_run', {
    selection_id: id,
    skip_quotes: opts.skip_quotes === true,
    ...(opts.quotes_limit !== undefined ? { quotes_limit: Number(opts.quotes_limit) } : {}),
  });
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
}

// Поставить джобу отчёта. opts: {run_id, with_llm, compare, dir, db}.
function enqueueReportJob(opts = {}) {
  const db = dbOf(opts);
  const runId = Number(opts.run_id);
  if (!Number.isInteger(runId)) throw new OtklikError('enqueue_report_job: укажите числовой run_id');
  const jobId = jobsDb.enqueueJob(db, 'report', {
    run_id: runId,
    withLLM: opts.with_llm === true,
    compare_run_id: opts.compare !== undefined && opts.compare !== null ? Number(opts.compare) : null,
    ...(opts.dir ? { dir: String(opts.dir) } : {}),
  });
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
}

// Поставить джобу синка (дедуп по (app, store) — повторный вызов вернёт
// существующую queued/running джобу). opts: {app, store, pages, adapter, deep, db}.
function enqueueSyncJob(opts = {}) {
  const db = dbOf(opts);
  if (!opts.app || !opts.store) throw new OtklikError('enqueue_sync_job: обязательны app и store');
  const { enqueueSyncJob: enqueue } = require('../sources/sync');
  const id = enqueue(db, {
    app_key: String(opts.app),
    store: String(opts.store),
    pages: opts.pages !== undefined ? Number(opts.pages) : undefined,
    adapter: opts.adapter,
    ignoreWatermark: opts.deep === true,
  });
  return id === null ? null : db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

// Исполнить накопленную очередь прямо сейчас (режим CLI: once=true —
// разобрать очередь до пустоты и выйти; писатель один — если сервер
// дашборда поднят, не используйте: пусть исполняет он).
// opts: {db}. Возвращает {stats: {done, failed, cancelled}}.
async function runQueuedJobs(opts = {}) {
  const db = dbOf(opts);
  const { runPendingJobs } = require('../jobs/runner');
  const handlers = {
    ...require('../sources/sync').registerHandlers(db),
    ...require('../annotate/annotate').registerHandlers(db),
    ...require('../query/selection').registerHandlers(db),
    ...require('../report/report').registerHandlers(db),
  };
  const { stats } = await runPendingJobs(db, handlers, { once: true });
  return { stats };
}

// --- дашборд / токен -----------------------------------------------------------------------

// Поднять сервер дашборда (фон). URL — в server_status().url и .server.log.
// opts: {port, db?}. Возвращает {ok, server}.
async function dashboardUp(opts = {}) {
  const ctl = require('../../dashboard/ctl');
  const res = ctl.startServer(ROOT, { port: opts.port !== undefined ? Number(opts.port) : null });
  return { ok: true, pid: res.pid, server: stateAgent.serverStatus({}) };
}

// Мягко остановить сервер дашборда (POST /shutdown, фоллбэк SIGTERM).
// Возвращает {ok, mode: 'none'|'http'|'signal'|'signal-failed'}.
async function dashboardDown() {
  const ctl = require('../../dashboard/ctl');
  const res = await ctl.stopServer(ROOT);
  return { ok: res.mode !== 'signal-failed', ...res };
}

// Сохранить токен LLM в .env скилла (права 600). env приоритетнее файла.
// Возвращает {ok, file, masked}.
function tokenSet(token) {
  const value = String(token || '').trim();
  if (!value) throw new OtklikError('token_set: пустой токен — не записываю');
  const envName = tokenEnvName();
  const file = envBootstrap.writeEnvVar(ROOT, envName, value);
  return { ok: true, file, masked: envBootstrap.maskSecret(value) };
}

module.exports = {
  sync,
  profile,
  searchApp,
  addApp,
  importReviews,
  buildReport,
  exportCsv,
  exportReviewsCsv,
  goldStatus,
  goldSample,
  goldImport,
  enqueueProfileJob,
  enqueueSelectionRun,
  enqueueReportJob,
  enqueueSyncJob,
  runQueuedJobs,
  dashboardUp,
  dashboardDown,
  tokenSet,
};
