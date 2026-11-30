#!/usr/bin/env node
'use strict';
// Сервер дашборда «Отклик» (dashboard/server.js).
//
// Единственный «исполнитель» джоб (решение §2.2): живёт постоянно, раз в
// jobIntervalMs разбирает очередь jobs через core/jobs/runner. Остальное —
// статика dashboard/page/ (без сборки, без CDN) + JSON API над ядром
// (QueryApi, подборки, джобы, ui_state). Только чтение/фильтры/подборки:
// НИКАКОГО исполнения TS с фронта и никакого вызова LLM из HTTP-хендлеров —
// всё тяжёлое только через джобы (POST /api/jobs).
//
// Node ≥ 22.5, только stdlib: node:http, node:fs, node:path. CommonJS.
// Запуск: node dashboard/server.js [--port N] [--db path]. Конфиг — config.json
// в корне скилл-пакета: server.host, server.port ('auto' = любой свободный),
// server.jobIntervalMs (интервал цикла джоб, мс), server.shutdownTimeoutSec.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PAGE_DIR = path.join(__dirname, 'page');

// --- конфиг -------------------------------------------------------------------

const configPath = path.join(ROOT, 'config.json');
let config = {};
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (err) {
  console.warn(`[server] config.json не прочитан (${err.message}) — работаем на дефолтах`);
}

// Бутстрап env: .env корня пакета + каскад токена LLM (env ELIZA_TOKEN Платона
// → opencode.json) — фоновым джобам (profile/selection_run/quotes) нужен токен,
// даже если сервер запущен напрямую.
const envBootstrap = require('../core/env');
envBootstrap.bootstrap(ROOT, config.providers);

// Аргументы CLI: --port N, --db PATH (переопределяют config).
function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
}
const cliPort = argValue('port');
const cliDb = argValue('db');

const cfgServer = config.server || {};
// PORT: --port > config server.port ('auto' → 0 = любой свободный порт)
const PORT = cliPort ? Number(cliPort) : Number(cfgServer.port) || 0;
const HOST = cfgServer.host || '127.0.0.1';
const DB_PATH = path.resolve(ROOT, cliDb || config.db || 'reviews.db');
// Интервал цикла исполнителя (мс); «раз в 1 с» по умолчанию.
const JOB_INTERVAL_MS = Number(cfgServer.jobIntervalMs) || Number(config.jobs?.intervalMs) || 1000;
// Сколько секунд максимум ждать текущую джобу при мягком выключении.
const SHUTDOWN_TIMEOUT_SEC = Number(cfgServer.shutdownTimeoutSec) || 30;

// --- ядро ---------------------------------------------------------------------

const { openDb } = require('../core/db/index');
const appsDb = require('../core/db/apps');
const reviewsDb = require('../core/db/reviews');
const jobsDb = require('../core/db/jobs');
const questionsDb = require('../core/db/questions');
const healthDb = require('../core/db/health');
const uiState = require('../core/db/uiState');
const capabilitiesDb = require('../core/db/capabilities');
const selectionsDb = require('../core/db/selections');
const runsDb = require('../core/db/runs');
const annotationsDb = require('../core/db/annotations');
const goldDb = require('../core/db/gold');
// seedBaseQuestions больше не вызывается при старте (см. комментарий у openDb);
const { runPendingJobs } = require('../core/jobs/runner');
const query = require('../core/query/index');
const selection = require('../core/query/selection');
const report = require('../core/report/report');
const { enqueueSyncJob } = require('../core/sources/sync');
const { autoSyncTick } = require('../core/sources/autoSync');
const settingsDb = require('../core/db/settings');
const annotateStateDb = require('../core/db/annotateState');
const annotateRegister = require('../core/annotate/annotate');

// БД + сид при необходимости (обе сид-функции идемпотентны).
const db = openDb(DB_PATH);
capabilitiesDb.seedSourceCapabilities(db);
// Базовый слой v1 (intent-*/domain-*/sentiment/severity/rating-vs-text) удалён
// из БД по решению владельца (30.11.2026): вопросы-финалы (layer='user')
// заменяют его. Сид base-вопросов при старте ОТКЛЮЧЁН — иначе удалённые v1
// воскресали бы после каждого рестарта (seedBaseQuestions insert-only:
// отсутствующий ключ создаёт заново). Список base-вопросов в
// core/annotate/base-questions.js сохранён — на нём работают офлайн-тесты
// (core/db, core/query, dashboard — локальные test-*.js) как на фикстурах.

// Один реестр обработчиков для раннера: sync, profile, selection_run, report.
const handlers = {
  ...require('../core/sources/sync').registerHandlers(db),
  ...annotateRegister.registerHandlers(db),
  ...selection.registerHandlers(db),
  ...require('../core/report/report').registerHandlers(db),
};
// QueryApi с привязанной БД.
const api = query.createQueryApi(db);

// Автообновление при старте — по умолчанию ВЫКЛЮЧЕНО (§10: новые приложения —
// только с подтверждения). Инкрементальный сид по config.auto_sync === true.
// fix5 S1: origin:'auto' — эти джобы не «пользовательские», но их итоги
// (result_json.added) фронт читает для уведомлений о новых отзывах.
if (config.auto_sync === true) {
  let n = 0;
  for (const app of appsDb.listApps(db)) {
    for (const bind of appsDb.listStoreIds(db, app.app_key)) {
      const id = enqueueSyncJob(db, { app_key: app.app_key, store: bind.store, origin: 'auto' });
      if (id) n += 1;
    }
  }
  if (n) console.log(`[server] auto_sync: поставлено джоб синка: ${n}`);
}

// --- цикл исполнителя джоб ----------------------------------------------------

// runPendingJobs(db, handlers, {once:true}) разбирает очередь до пустоты —
// вызываем по таймеру. Пока активен предыдущий проход, новый не стартует
// (защита runInFlight); исключения ловим — сервер не роняем.
let jobTimer = null;
let runInFlight = null;
let shuttingDown = false;

// fix5 S3: annotate_state обновляется после sync-джоб. После каждого прохода
// очереди: если sync/profile джоб больше нет активных (цикл завершён),
// пересчитываем покрытие (не чаще раза в минуту — та же формула, что у
// GET /api/questions, один проход по аннотациям).
let lastAnnotateRefreshAt = 0;
function maybeRefreshAnnotateState() {
  if (Date.now() - lastAnnotateRefreshAt < 60000) return;
  lastAnnotateRefreshAt = Date.now();
  const active = db
    .prepare(
      "SELECT COUNT(*) AS n FROM jobs WHERE type IN ('sync', 'profile') AND status IN ('queued', 'running', 'cancel_requested')"
    )
    .get().n;
  if (!active) {
    try {
      annotateStateDb.refreshAnnotateState(db);
    } catch (err) {
      console.error(`[annotate-state] ошибка пересчёта: ${err && err.message ? err.message : err}`);
    }
  }
}

function tickJobs() {
  if (shuttingDown || runInFlight) return; // предыдущий проход ещё работает
  const startedAt = Date.now();
  runInFlight = runPendingJobs(db, handlers, { once: true })
    .then((res) => {
      const { done = 0, failed = 0 } = res?.stats ?? {};
      if (done || failed) {
        console.log(`[jobs] проход очереди: done=${done} failed=${failed} (${((Date.now() - startedAt) / 1000).toFixed(1)} c)`);
        maybeRefreshAnnotateState(); // fix5 S3: после завершённых джоб
      }
    })
    .catch((err) => {
      // Раннер не должен кидать, но сервер обязан пережить всё.
      console.error(`[jobs] ошибка прохода очереди: ${err && err.message ? err.message : err}`);
    })
    .finally(() => { runInFlight = null; });
}

// --- авто-синк цикл (fix5 Ф2 / S2) ---------------------------------------------
// Раз в auto_sync_interval_min минут тихо ставит инкрементальные sync-джобы
// по каждой паре (видимое приложение × стор): без pages/ignoreWatermark —
// по watermark, дедуп/broken-скипы внутри core/sources/autoSync.js.
// Первый тик — НЕ сразу при старте: стартовый прогон остаётся за boot-sync
// (config.auto_sync). Настройки (app_settings) перечитываются каждым тиком —
// тумблер off → тик ничего не ставит, интервал меняет следующий тик.
function autoSyncEnabled() {
  const stored = settingsDb.getSetting(db, settingsDb.KEYS.AUTO_SYNC_ENABLED);
  if (stored !== null) return Boolean(stored);
  const c = config.auto_sync;
  if (c && typeof c === 'object') return c.enabled !== false;
  return true; // дефолт владельца: автообновление включено
}

function autoSyncIntervalMin() {
  const stored = Number(settingsDb.getSetting(db, settingsDb.KEYS.AUTO_SYNC_INTERVAL_MIN));
  if (Number.isFinite(stored) && stored >= 1) return Math.round(stored);
  const c = config.auto_sync;
  if (c && typeof c === 'object' && Number.isFinite(Number(c.intervalMin)) && Number(c.intervalMin) >= 1) {
    return Math.round(Number(c.intervalMin));
  }
  return 30; // дефолт владельца: 30 минут
}

let autoSyncTimer = null;
function runAutoSyncCycle() {
  if (shuttingDown) return;
  try {
    if (autoSyncEnabled()) {
      // перед постановкой нового цикла: если sync-джоб нет активных — цикл
      // завершён, фиксируем покрытие вопросов (точка отсчёта для «новых неразмеченных»)
      const activeSync = db
        .prepare(
          "SELECT COUNT(*) AS n FROM jobs WHERE type = 'sync' AND status IN ('queued', 'running', 'cancel_requested')"
        )
        .get().n;
      if (!activeSync) annotateStateDb.refreshAnnotateState(db);
      const res = autoSyncTick(db);
      if (res.enqueued) {
        console.log(`[auto-sync] цикл: sync-джоб поставлено ${res.enqueued} (дублей ${res.dup}, скип broken ${res.skipped_broken})`);
      }
    }
  } catch (err) {
    console.error(`[auto-sync] ошибка цикла: ${err && err.message ? err.message : err}`);
  }
  scheduleAutoSync(); // интервал перечитывается — настройки без перезапуска
}

function scheduleAutoSync() {
  if (shuttingDown || autoSyncTimer) return;
  autoSyncTimer = setTimeout(() => {
    autoSyncTimer = null;
    runAutoSyncCycle();
  }, autoSyncIntervalMin() * 60 * 1000);
}

// --- HTTP утилиты ---------------------------------------------------------------

const MAX_BODY = 1024 * 1024; // 1 МБ на JSON-тело

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// Чтение JSON-тела с лимитом размера. reject — на превышение/битый JSON.
function readJSONBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('тело больше 1 МБ'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error(`битый JSON: ${err.message}`), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Разбор query-string: URLSearchParams + мелкие помощники.
function parseQuery(reqUrl) {
  const u = new URL(reqUrl, 'http://x');
  return u.searchParams;
}
// Значение-список: 'a,b' → ['a','b']; отсутствует → [].
function listOf(sp, name) {
  const v = sp.get(name);
  return v === null || v === '' ? [] : v.split(',').map((s) => s.trim()).filter(Boolean);
}
// --- сервер -----------------------------------------------------------------------
// Число из параметра или undefined.
function num(sp, name) {
  const v = sp.get(name);
  if (v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// Дефолтная область данных — только НЕскрытые приложения.
// Фронт присылает пустой список, когда фильтр «все» — подставляем видимые.
function visibleOr(list) {
  return (list ?? []).length ? list : appsDb.visibleAppKeys(db);
}

// --- статика -------------------------------------------------------------------

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

// Защищённая отдача файла из dashboard/page/: нормализация + запрет выхода
// за папку (включая закодированные '..' — декодируем до проверки).
function serveStatic(res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (_) {
    return sendJSON(res, 400, { error: 'битый путь' });
  }
  if (decoded.includes('\0') || decoded.split('/').includes('..')) {
    return sendJSON(res, 403, { error: 'путь за пределами page/ запрещён' });
  }
  const rel = decoded.replace(/^\/+/, '');
  const abs = rel ? path.resolve(PAGE_DIR, rel) : path.resolve(PAGE_DIR, 'index.html');
  if (abs !== PAGE_DIR && !abs.startsWith(PAGE_DIR + path.sep)) {
    return sendJSON(res, 403, { error: 'путь за пределами page/ запрещён' });
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (_) {
    return sendJSON(res, 404, { error: 'файл не найден' });
  }
  if (stat.isDirectory()) {
    const idx = path.join(abs, 'index.html');
    if (!fs.existsSync(idx)) return sendJSON(res, 404, { error: 'файл не найден' });
    return serveFile(res, idx);
  }
  return serveFile(res, abs);
}

function serveFile(res, abs) {
  const ext = path.extname(abs).toLowerCase();
  const type = CONTENT_TYPES[ext] || 'application/octet-stream';
  try {
    const data = fs.readFileSync(abs);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
    res.end(data);
  } catch (err) {
    sendJSON(res, 500, { error: `не удалось отдать файл: ${err.message}` });
  }
}

// --- JSON API -------------------------------------------------------------------

// GET /api/state — весь снимок для фронта одним запросом.
function handleState() {
  // apps: listApps + счётчики отзывов (getStats на каждое приложение)
  const apps = appsDb.listApps(db).map((a) => {
    const stats = reviewsDb.getStats(db, a.app_key);
    const stores = appsDb.listStoreIds(db, a.app_key).map((b) => b.store);
    return { ...a, stores, reviews_total: stats.total, first_date: stats.firstDate, last_date: stats.lastDate };
  });
  return {
    apps,
    questions: questionsDb.listQuestions(db, { active: true }),
    selections: selectionsDb.listSelections(db),
    jobs: jobsDb.listJobs(db, { limit: 50 }),
    health: healthDb.getHealth(db),
    ui_state: uiState.lastSnapshot(db),
    api_version: '1',
  };
}

// Псевдо-подборка для превью из тела запроса (без записи в БД).
function pseudoSelection(body) {
  const params = body.params || body; // совместимость: тело может быть params целиком
  return {
    id: body.id ?? null,
    name: body.name || null,
    question_text: body.question_text || '',
    params: selection.canonicalParams(db, params),
    overrides: body.overrides || { include: [], exclude: [] },
    ts_code: body.ts_code || null,
    api_version: '1',
  };
}

// Настройки одним ответом (fix5 S4): читаемые текущие значения (резолв:
// app_settings > config.auto_sync > дефолты владельца) + сырой слой.
function settingsSnapshot() {
  return {
    auto_sync_enabled: autoSyncEnabled(),
    auto_sync_interval_min: autoSyncIntervalMin(),
    auto_sync_interval_min_choices: [15, 30, 60, 180],
    store: settingsDb.listSettings(db),
  };
}

// «Новые неразмеченные» по annotate_state (fix5 S3): агрегированный список +
// оценка цены доразметки (annotate.estimate, тот же расчёт, что у P1.7-confirm).
function annotateGapsPayload() {
  return annotateStateDb.getAnnotateGaps(db, {
    estimateFn: (ids) => {
      if (!ids.length) {
        return { reviews: 0, items: 0, requests: 0, batches: 0, est_seconds: 0 };
      }
      const est = annotateRegister.estimate(db, { question_ids: ids });
      return {
        reviews: est.reviews,
        items: est.items,
        requests: est.requests,
        batches: est.batches,
        est_seconds: Math.round(est.batches * 2),
      };
    },
  });
}

// Маршруты. Возвращают [status, obj] или объект (тогда 200).
async function route(method, pathname, sp, req, res) {
  // -- джобы: единственный способ запустить тяжёлое -------------------------
  if (method === 'POST' && pathname === '/api/jobs') {
    const body = await readJSONBody(req);
    const type = body.type;
    if (!type || typeof type !== 'string') return [400, { error: 'body.type обязателен (sync|profile|selection_run|report)' }];
    if (typeof handlers[type] !== 'function') {
      return [400, { error: `неизвестный тип джобы "${type}"`, known: Object.keys(handlers) }];
    }
    // fix5 S1: origin в payload — источник постановки ('dashboard'|'cli'|…).
    // Фронт по нему отделяет «свои» джобы от фоновых/CLI в уведомлениях.
    const payload = { ...(body.payload ?? {}) };
    if (body.origin !== undefined) payload.origin = String(body.origin);
    const id = jobsDb.enqueueJob(db, type, payload);
    return { job_id: id, status: 'queued' };
  }
  // P2.9: лёгкий список джоб для панель работ (без полного state)
  if (method === 'GET' && pathname === '/api/jobs') {
    const status = sp.get('status') || undefined;
    const limit = Math.min(Number(sp.get('limit')) || 20, 50);
    // fix5 S5: срез терминальных для watcher'а уведомлений — «завершённые
    // после id» с их result_json (ASC — клиент накатывает события по порядку).
    const finishedSince = num(sp, 'finished_since');
    if (finishedSince !== undefined) {
      const jobs = db
        .prepare(
          `SELECT * FROM jobs
           WHERE id > ? AND status IN ('done', 'failed', 'cancelled') AND finished_at IS NOT NULL
           ORDER BY id ASC
           LIMIT ?`
        )
        .all(finishedSince, Math.max(limit, 200));
      return { jobs };
    }
    return { jobs: jobsDb.listJobs(db, { ...(status ? { status } : {}), limit }) };
  }
  if (method === 'GET' && /^\/api\/jobs\/\d+$/.test(pathname)) {
    const id = Number(pathname.split('/')[3]);
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!job) return [404, { error: `джоба ${id} не найдена` }];
    return job;
  }
  // P2.9: отмена джобы — queued сразу, running по ближайшему setProgress
  if (method === 'POST' && /^\/api\/jobs\/\d+\/cancel$/.test(pathname)) {
    const id = Number(pathname.split('/')[3]);
    const res = jobsDb.cancelJob(db, id);
    if (res === null) return [404, { error: `джоба ${id} не найдена` }];
    return { job_id: id, status: res, note: res === 'cancel_requested'
      ? 'отмена запрошена — джоба остановится при следующем обновлении прогресса'
      : res === 'cancelled' ? 'джоба отменена' : `нечего отменять (статус: ${res})` };
  }

  // -- состояние ----------------------------------------------------------------
  if (method === 'GET' && pathname === '/api/state') return handleState();

  // -- отзывы/аналитика (QueryApi, только чтение) --------------------------------
  if (method === 'GET' && pathname === '/api/reviews') {
    return api.getReviews({
      app_keys: visibleOr(listOf(sp, 'app_key')),
      stores: listOf(sp, 'store'),
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
      ratings: listOf(sp, 'ratings').map(Number).filter((x) => Number.isInteger(x) && x >= 1 && x <= 5),
      q: sp.get('q') || undefined,
      limit: num(sp, 'limit'),
      offset: num(sp, 'offset'),
    });
  }
  // Выгрузка отфильтрованных отзывов в CSV (кнопка «Экспорт» вкладки
  // «Отзывы»): те же фильтры, что у /api/reviews (limit/offset не нужны —
  // выгружаем всё подходящее). Тело — BOM + CSV из report.exportCSVReviews
  // (как в cli.js cmdExportReviews). Отвечаем сами: CSV отдаём без
  // JSON-обёртки, именем файла — текущая дата.
  if (method === 'GET' && pathname === '/api/reviews/export') {
    const filters = {
      app_keys: visibleOr(listOf(sp, 'app_key')),
      stores: listOf(sp, 'store'),
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
      ratings: listOf(sp, 'ratings').map(Number).filter((x) => Number.isInteger(x) && x >= 1 && x <= 5),
      q: sp.get('q') || undefined,
    };
    const csvRes = report.exportCSVReviews(db, filters);
    const body = `\ufeff${csvRes.csv}`; // BOM — чтобы Excel открыл UTF-8
    const today = new Date().toISOString().slice(0, 10);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="otklik-reviews-${today}.csv"`,
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
    return null; // уже ответили телом CSV
  }
  // P3.12 (2.11.1): модельные метки конкретного отзыва — для detail-аккордеона
  // в «Отзывах». Правда о том, что модель насулила на этот отзыв, глазами.
  if (method === 'GET' && /^\/api\/reviews\/(\d+)\/annotations$/.test(pathname)) {
    const id = Number(pathname.split('/')[3]);
    if (!db.prepare('SELECT id FROM reviews WHERE id = ?').get(id)) {
      return [404, { error: `отзыв ${id} не найден` }];
    }
    const rows = annotationsDb.getActualAnnotations(db, id);
    const qStmt = db.prepare(
      'SELECT q.key AS question_key, q.title AS question_title, i.jev_type, i.criteria_json, i.instructions ' +
      'FROM questions q JOIN question_items i ON i.question_id = q.id ' +
      'WHERE q.id = ? AND i.item_key = ?'
    );
    const seen = new Set();
    const labels = [];
    for (const a of rows) {
      const key = `${a.question_id}|${a.item_key}`;
      if (seen.has(key)) continue;
      const info = qStmt.get(a.question_id, a.item_key);
      if (!info) continue;
      seen.add(key);
      labels.push({
        review_id: id,
        question_key: info.question_key,
        question_title: info.question_title,
        value: goldDb.answerToString(a.value_json),
        confidence: Number(a.confidence ?? 0),
      });
    }
    return { review_id: id, labels };
  }
  if (method === 'GET' && pathname === '/api/coverage') {
    return api.getCoverage({
      apps: visibleOr(listOf(sp, 'apps')),
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
    });
  }
  if (method === 'GET' && pathname === '/api/topics') {
    const sentiment = sp.get('sentiment') || undefined;
    return api.getTopicStats({
      app_keys: visibleOr(listOf(sp, 'apps')),
      stores: listOf(sp, 'stores'),
      question_ids: listOf(sp, 'question_ids').map(Number).filter(Number.isInteger),
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
      ...(sentiment ? { sentiment } : {}),
    });
  }
  if (method === 'GET' && pathname === '/api/timeseries') {
    const questionId = num(sp, 'question_id');
    return api.getTimeseries({
      app_keys: visibleOr(listOf(sp, 'app_keys')),
      ...(questionId !== undefined ? { question_id: questionId } : {}),
      bucket: sp.get('bucket') || 'day',
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
    });
  }
  // Динамика средней оценки (мини-график вкладки «Отзывы»): те же
  // app_keys/stores/даты, что у прочей аналитики; bucket — day|week|month.
  if (method === 'GET' && pathname === '/api/rating-timeseries') {
    return api.getRatingTimeseries({
      app_keys: visibleOr(listOf(sp, 'app_keys')),
      stores: listOf(sp, 'stores'),
      bucket: sp.get('bucket') || 'day',
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
    });
  }
  if (method === 'GET' && pathname === '/api/compare') {
    const sentiment = sp.get('sentiment') || undefined;
    const cmp = api.compareApps({
      app_keys: visibleOr(listOf(sp, 'app_keys')),
      stores: listOf(sp, 'stores'),
      question_ids: listOf(sp, 'question_ids').map(Number).filter(Number.isInteger),
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
      ...(sentiment ? { sentiment } : {}),
    });
    // P3.12 (2.7.1): средняя оценка каждого приложения в той же области —
    // «обе аналитические команды считали её руками»
    const appKeys = cmp.apps || [];
    if (appKeys.length) {
      const conds = [`r.app_key IN (${appKeys.map(() => '?').join(', ')})`];
      const params = [...appKeys];
      if (sp.get('dateFrom')) { conds.push('r.review_date >= ?'); params.push(sp.get('dateFrom') + ' 00:00:00'); }
      if (sp.get('dateTo')) { conds.push('r.review_date <= ?'); params.push(sp.get('dateTo') + ' 23:59:59'); }
      const stores = listOf(sp, 'stores');
      if (stores.length) {
        conds.push(`r.store IN (${stores.map(() => '?').join(', ')})`);
        params.push(...stores);
      }
      const avg = db.prepare(
        `SELECT r.app_key, AVG(r.rating) AS avg_rating, COUNT(*) AS n ` +
        `FROM reviews r WHERE ${conds.join(' AND ')} GROUP BY r.app_key`
      ).all(...params);
      cmp.avg_rating = Object.fromEntries(avg.map((a) => [a.app_key, {
        avg: Number(a.avg_rating) || 0,
        n: a.n,
      }]));
    }
    return cmp;
  }
  // примеры срабатываний вопросов в области одного приложения (панель
  // «примеры по строке» вкладки «Сравнение»); те же фильтры, что и в compare
  if (method === 'GET' && pathname === '/api/question-examples') {
    const sentiment = sp.get('sentiment') || undefined;
    return api.getQuestionExamples({
      app_keys: visibleOr(listOf(sp, 'app_key')),
      stores: listOf(sp, 'stores'),
      question_ids: listOf(sp, 'question_ids').map(Number).filter(Number.isInteger),
      dateFrom: sp.get('dateFrom') || undefined,
      dateTo: sp.get('dateTo') || undefined,
      ...(sentiment ? { sentiment } : {}),
    });
  }
  if (method === 'GET' && pathname === '/api/question-stats') {
    const appKey = sp.get('app_key') || undefined;
    return api.getQuestionStats(appKey ? { app_key: appKey } : {});
  }

  // -- вопросы: управление (вкладка «Вопросы») --------------------------------
  if (method === 'GET' && pathname === '/api/questions') {
    const rows = db.prepare('SELECT * FROM questions ORDER BY layer, key').all();
    const totalReviews = db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n;
    // покрытие и needs_human одним проходом по аннотациям: только актуальные
    // (text_hash отзыва совпал, item_version = текущая версия вопроса) —
    // вместо N+1 сканов по сотням тысяч строк
    const stats = new Map(); // question_id -> {minCov, needsHuman}
    db.prepare(
      `SELECT a.question_id AS qid, a.item_key AS ik,
              COUNT(DISTINCT a.review_id) AS n,
              COUNT(DISTINCT CASE WHEN a.confidence IS NULL OR a.confidence < q.min_confidence THEN a.review_id END) AS nh
       FROM annotations a
       JOIN questions q ON q.id = a.question_id
       JOIN reviews r ON r.id = a.review_id
       WHERE a.text_hash = r.text_hash AND a.item_version = q.version
       GROUP BY a.question_id, a.item_key`
    ).all().forEach((row) => {
      const s = stats.get(row.qid) || { minCov: Infinity, needsHuman: 0 };
      s.minCov = Math.min(s.minCov, row.n);
      s.needsHuman = Math.max(s.needsHuman, row.nh); // worst item ≈ worst case (minCov лучше как «закрыт каждый item»)
      stats.set(row.qid, s);
    });
    return {
      total_reviews: totalReviews,
      questions: rows.map((q) => {
        const items = db
          .prepare('SELECT * FROM question_items WHERE question_id = ? ORDER BY id')
          .all(q.id);
        const s = stats.get(q.id) || { minCov: 0, needsHuman: 0 };
        const annotated = items.length ? s.minCov : 0;
        return {
          ...q,
          items,
          coverage: { annotated: annotated === Infinity ? 0 : annotated, total: totalReviews },
          needs_human: s.needsHuman,
        };
      }),
    };
  }

  // Оценка цены переразметки ДО сохранения правки (модалка вопроса).
  if (method === 'POST' && pathname === '/api/questions/estimate') {
    const body = await readJSONBody(req);
    // Охват разметки по конкретному приложению: опциональный app_key —
    // строковый ключ из apps (null/undefined/'' = все приложения).
    const rawAppKey = body.app_key;
    let appKey; // undefined = все приложения
    if (rawAppKey === null || rawAppKey === undefined || rawAppKey === '') {
      appKey = undefined;
    } else if (typeof rawAppKey !== 'string') {
      return [400, { error: 'app_key должен быть строкой (ключ приложения) или null' }];
    } else {
      appKey = rawAppKey.trim() || undefined;
    }
    if (appKey !== undefined && !appsDb.getApp(db, appKey)) {
      return [404, { error: `приложение «${appKey}» не найдено` }];
    }
    // Пакетный режим (P1.7): {question_ids: [1,2,…]} — цена разметки нескольких
    // вопросов сразу («только новые»: джоба закрывает только дыры).
    if (Array.isArray(body.question_ids) && body.question_ids.length) {
      const ids = body.question_ids.map(Number).filter(Number.isInteger);
      const est = annotateRegister.estimate(db, { question_ids: ids, app_key: appKey });
      return { ...est, known: true, est_seconds: Math.round(est.batches * 2) };
    }
    const existing = body.key ? questionsDb.getQuestionWithItems(db, body.key) : null;
    if (existing) {
      // правка/пере-разметка существующего: дыры = отзывы без аннотаций
      // текущей версии именно этого вопроса
      const est = annotateRegister.estimate(db, { question_ids: [existing.id], app_key: appKey });
      return { ...est, known: true, est_seconds: Math.round(est.batches * 2) };
    }
    // НОВЫЙ вопрос: размечать придётся весь корпус (либо только выбранное
    // приложение, если указан app_key)
    const reviews = appKey
      ? db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE app_key = ?').get(appKey).n
      : db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n;
    const batches = Math.ceil(reviews / 20);
    return { known: false, reviews, items: 1, requests: reviews, requestsPerReview: 1, batches, est_seconds: Math.round(batches * 2) };
  }

  // Создание/правка вопроса. Любая правка контента → version+1 (ядро
  // вопросовDb.upsertQuestion); актуальность аннотаций решает именно версия.
  if (method === 'POST' && pathname === '/api/questions') {
    const body = await readJSONBody(req);
    const fail = (msg) => [400, { error: msg }];
    if (!body || typeof body !== 'object') return fail('тело обязательно');
    const key = String(body.key || '').trim();
    const title = String(body.title || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(key)) return fail('ключ: строчные латинские буквы/цифры/дефис, 2–61 символ');
    if (!title || title.length > 160) return fail('название обязательно (до 160 символов)');
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 3) {
      return fail('у вопроса должно быть от 1 до 3 меток (items)');
    }
    for (const it of body.items) {
      if (!it || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(String(it.item_key || ''))) return fail('item_key: строчные буквы/цифры/дефис');
      if (!['noul', 'choice', 'score'].includes(it.jev_type)) return fail('jev_type: noul | choice | score');
      if (!String(it.instructions || '').trim()) return fail('instructions обязательны для каждой метки');
    }
    const mc = Number(body.min_confidence);
    if (!(mc >= 0.3 && mc <= 0.99)) return fail('min_confidence: число 0.3–0.99');
    const layer = body.layer === 'base' ? 'base' : 'user';
    const res = questionsDb.upsertQuestion(db, {
      key,
      layer,
      title,
      description: body.description ?? null,
      min_confidence: mc,
      active: body.active === undefined ? undefined : Boolean(body.active),
      items: body.items.map((it) => ({
        item_key: String(it.item_key),
        jev_type: it.jev_type,
        instructions: String(it.instructions),
        criteria_json: it.criteria_json ?? null,
      })),
    });
    const full = questionsDb.getQuestionWithItems(db, res.id);
    return { question: full, changed: res.changed, version: res.version };
  }

  // Выключение/включение вопроса БЕЗ правки контента. Намеренно прямым SQL:
  // upsert поднял бы version → все аннотации «устарели» → бессмысленная
  // переразметка всего корпуса. Активность влияет только на область будущих
  // прогонов, валидность уже размеченного не трогает.
  const qToggle = pathname.match(/^\/api\/questions\/([a-z0-9-]+)\/toggle$/);
  if (qToggle && method === 'POST') {
    const q = questionsDb.getQuestionWithItems(db, qToggle[1]);
    if (!q) return [404, { error: `вопрос «${qToggle[1]}» не найден` }];
    db.prepare('UPDATE questions SET active = ?, updated_at = ? WHERE id = ?')
      .run(q.active ? 0 : 1, new Date().toISOString(), q.id);
    return { question: questionsDb.getQuestionWithItems(db, q.id), note: 'активность изменена, переразметка не требуется' };
  }

  const qDel = pathname.match(/^\/api\/questions\/([a-z0-9-]+)$/);
  if (qDel && method === 'DELETE') {
    const q = questionsDb.getQuestionWithItems(db, qDel[1]);
    if (!q) return [404, { error: `вопрос «${qDel[1]}» не найден` }];
    if (q.layer === 'base') {
      // base-слой воспитывается сидом при старте сервера: физически удалённая
      // строка была бы создана заново. Поэтому «удаление» base-вопроса =
      // выключение (данные сохранены, из разметки исчезает).
      db.prepare('UPDATE questions SET active = 0, updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), q.id);
      return { removed: false, active: false, note: 'базовый вопрос выключен (полное удаление недоступно: сид восстановил бы его при старте сервера)' };
    }
    db.prepare('DELETE FROM quotes WHERE question_id = ?').run(q.id);
    db.prepare('DELETE FROM gold_labels WHERE question_id = ?').run(q.id);
    db.prepare('DELETE FROM annotations WHERE question_id = ?').run(q.id);
    db.prepare('DELETE FROM question_items WHERE question_id = ?').run(q.id);
    db.prepare('DELETE FROM questions WHERE id = ?').run(q.id);
    return { removed: true, note: 'вопрос и его разметка удалены' };
  }

  // -- подборки -----------------------------------------------------------------
  if (method === 'POST' && pathname === '/api/selection/preview') {
    const body = await readJSONBody(req);
    // fix4 С3: лимиты примеров и длина текста карточек — из body
    // (живой счётчик Э3 шлёт inLimit:0/outLimit:0; визитке нужны полные цитаты)
    const intOr = (v, dflt, cap) =>
      Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.min(Math.floor(Number(v)), cap) : dflt;
    return selection.previewSelection(db, pseudoSelection(body), {
      inLimit: body.inLimit === undefined ? undefined : intOr(body.inLimit, 5, 100),
      outLimit: body.outLimit === undefined ? undefined : intOr(body.outLimit, 5, 100),
      // fix4-verify: явный textLimit:null = «без обрезки» (визитка Э1 шлёт null);
      // intOr(null,...) давал 0 → пустые цитаты. null обязан дойти до previewSelection.
      textLimit: body.textLimit === undefined ? undefined
        : body.textLimit === null ? null : intOr(body.textLimit, 500, 10000),
    });
  }
  // fix4 С5: темы ВИРТУАЛЬНОГО среза (без selection_id) — для топ-3 тем
  // визитки «Спросить»; ничего не пишется в БД.
  if (method === 'POST' && pathname === '/api/selection/themes') {
    const body = await readJSONBody(req);
    if (!body || !body.params) return [400, { error: 'body.params обязателен (правило виртуального среза)' }];
    const lim = Number(body.limit);
    return selection.selectionThemes(db, {
      params: body.params,
      limit: Number.isFinite(lim) && lim > 0 ? Math.min(lim, 30) : 10,
    });
  }
  const selMatch = pathname.match(/^\/api\/selections(\/(\d+))?(\/(runs|preview|themes))?$/);
  if (selMatch) {
    const id = selMatch[2] ? Number(selMatch[2]) : null;
    const sub = selMatch[4] || null;
    if (method === 'POST' && !id) {
      const body = await readJSONBody(req);
      if (!body.name || !body.question_text || !body.params) {
        return [400, { error: 'обязательны name, question_text, params' }];
      }
      return selection.createSelection(db, {
        name: body.name,
        question_text: body.question_text,
        params: body.params,
        ...(body.ts_code ? { ts_code: body.ts_code } : {}),
        ...(body.overrides ? { overrides: body.overrides } : {}),
      });
    }
    if (method === 'GET' && !id && !sub) {
      // дополнение к контракту: список подборок отдельным запросом
      return { api_version: '1', selections: selectionsDb.listSelections(db) };
    }
    if (id === null) return [404, { error: 'не найдено' }];
    if (method === 'PUT') {
      const body = await readJSONBody(req);
      const fields = {};
      if (body.name !== undefined) fields.name = body.name;
      if (body.question_text !== undefined) fields.question_text = body.question_text;
      if (body.params !== undefined) fields.params_json = selection.canonicalParams(db, body.params);
      if (body.overrides !== undefined) fields.overrides_json = body.overrides;
      if (body.ts_code !== undefined) fields.ts_code = body.ts_code;
      const updated = selectionsDb.updateSelection(db, id, fields);
      if (!updated) return [404, { error: `подборка ${id} не найдена` }];
      return updated;
    }
    if (method === 'GET' && sub === 'runs') {
      const runs = db
        .prepare('SELECT * FROM selection_runs WHERE selection_id = ? ORDER BY id DESC')
        .all(id);
      return { api_version: '1', selection_id: id, runs };
    }
    // P1.5: превью сохранённой подборки — для модалки с кнопками правки отбора
    if (method === 'GET' && sub === 'preview') {
      const sel = selectionsDb.getSelection(db, id);
      if (!sel) return [404, { error: `подборка ${id} не найдена` }];
      return selection.previewSelection(db, sel);
    }
    // P1.8: автокластеризация тем подборки (live-матчинг, детерминированно)
    if (method === 'GET' && sub === 'themes') {
      const limitParam = Number(sp.get('limit'));
      return selection.selectionThemes(db, {
        selection_id: id,
        limit: Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 30) : 10,
      });
    }
    // fix4 С2: удаление подборки с каскадом (matches → quotes → reports →
    // runs → selections). Файлы отчётов на диске не трогаем — только записи.
    if (method === 'DELETE' && id && !sub) {
      const res = selectionsDb.deleteSelection(db, id);
      if (!res) return [404, { error: `подборка ${id} не найдена` }];
      return { ok: true, id, ...res, note: 'подборка и её прогоны удалены; файлы отчётов на диске сохранены' };
    }
    if (method === 'GET' && !sub) {
      const sel = selectionsDb.getSelection(db, id);
      if (!sel) return [404, { error: `подборка ${id} не найдена` }];
      return sel;
    }
  }

  // -- прогоны ------------------------------------------------------------------
  const runMatch = pathname.match(/^\/api\/runs\/(\d+)(\/(quotes))?$/);
  if (runMatch && method === 'GET') {
    const runId = Number(runMatch[1]);
    if (runMatch[3] === 'quotes') {
      return api.getQuotesForRun(runId, { limit: num(sp, 'limit') ?? 200 });
    }
    const run = db
      .prepare('SELECT * FROM selection_runs WHERE id = ?')
      .get(runId);
    if (!run) return [404, { error: `прогон ${runId} не найден` }];
    const all = runsDb.getRunMatches(db, runId);
    // гигиена: author вырезаем и из матчей прогона
    const rows = all.slice(0, 50).map(({ author, ...rest }) => rest);
    return { api_version: '1', run, matched_total: all.length, matches: rows };
  }
  if (method === 'GET' && pathname === '/api/diff') {
    const runA = num(sp, 'runA');
    const runB = num(sp, 'runB');
    if (runA === undefined || runB === undefined) {
      return [400, { error: 'обязательны runA и runB' }];
    }
    const questionIds = listOf(sp, 'question_ids').map(Number).filter(Number.isInteger);
    return selection.diffRuns(db, runA, runB, questionIds.length ? { question_ids: questionIds } : {});
  }

  // -- каталог приложений и управление списком -----------------------------------
  // Поиск + группировка кандидатов «одно приложение в разных сторах».
  // Устойчивое к неточным названиям: группы отсортированы по близости к запросу
  // (точное имя — первым), группы с несовпадающим названием идут ниже.
  if (method === 'GET' && pathname === '/api/catalog/resolve') {
    const q = (sp.get('q') || '').trim();
    if (q.length < 2) return { query: q, groups: [] };
    const { resolveByName } = require('../core/catalog/resolve');
    const groups = await resolveByName(q); // [{name_guess, candidates: {…}}]
    // нормализация как в resolve.js (нижний регистр, не-буквы → пробел)
    const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const qn = norm(q);

    // Пост-группировка: кандидаты, чьё имя совпадает с запросом или НАЧИНАЕТСЯ
    // с него (бренд + подзаголовок: «Кинопоиск－фильмы，сериалы，спорт» это тот же
    // Кинопоиск), всегда образуют собственную первую группу. «Spotify» не должен
    // прилипать к «Статистика Spotify: Receiptify» из-за мягкой эвристики.
    const exact = { app_store: [], google_play: [], rustore: [] };
    const isBrandMatch = (name) => {
      const n = norm(name);
      return n === qn || n.startsWith(qn + ' ') || (qn.split(' ')[0] === n.split(' ')[0] && qn.split(' ').length === 1);
    };
    for (const g of groups) {
      for (const store of ['app_store', 'google_play', 'rustore']) {
        const sec = (g.candidates || {})[store];
        if (!Array.isArray(sec)) continue;
        const keep = sec.filter((c) => !isBrandMatch(c && c.name));
        const moved = sec.filter((c) => isBrandMatch(c && c.name));
        if (moved.length) { exact[store] = exact[store].concat(moved); }
        if (keep.length) g.candidates[store] = keep;
        else delete g.candidates[store];
      }
    }
    const exactStores = Object.values(exact).filter((l) => l.length).length;
    const scored = [];
    if (exactStores) {
      scored.push({ name_guess: q, score: 100, candidates: exact, stores_found: exactStores });
    }
    const rest = groups.filter((g) => Object.keys(g.candidates || {}).some((k) => Array.isArray(g.candidates[k]) && g.candidates[k].length));
    for (const g of rest) {
      const gn = norm(g.name_guess);
      // чем ближе название группы к запросу, тем выше: точное > вхождение > общий первый токен > прочее
      let score = 0;
      if (gn === qn) score = 100;
      else if (gn.includes(qn) || qn.includes(gn)) score = 80;
      else if (gn.split(' ')[0] === qn.split(' ')[0]) score = 60;
      else score = 10;
      const cand = {};
      let count = 0;
      for (const store of ['app_store', 'google_play', 'rustore']) {
        const sec = (g.candidates || {})[store];
        if (Array.isArray(sec) && sec.length) { cand[store] = sec.slice(0, 5); count += sec.length; }
        else if (sec && sec.error) cand[store] = { error: sec.error };
      }
      scored.push({ name_guess: g.name_guess, score, candidates: cand, stores_found: count });
    }
    scored.sort((a, b) => b.score - a.score || b.stores_found - a.stores_found);
    return { query: q, groups: scored };
  }

  // Устаревший маршрут (совместимость) — те же данные без группировки.
  if (method === 'GET' && pathname === '/api/catalog/search') {
    const q = (sp.get('q') || '').trim();
    if (q.length < 2) return { results: { app_store: [], google_play: [], rustore: [] } };
    const { searchAllStores } = require('../core/catalog/search');
    const results = await searchAllStores(q); // ошибки стора приходят как {error} в секции
    return { results };
  }

  // Добавление приложений из выбранных кандидатов каталога.
  // body: { items: [{ name, store ('app_store'|'google_play'|'rustore'), store_app_id,
  //          icon_url?, developer? }] } — кандидаты могут быть одного приложения
  // в разных сторах; группируем по нормализованному имени и создаём одну карточку
  // с несколькими привязками. После добавления — джобы загрузки отзывов по сторам.
  if (method === 'POST' && pathname === '/api/apps/candidates') {
    const body = await readJSONBody(req);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return [400, { error: 'body.items пуст — отметьте хотя бы одного кандидата' }];
    const { addAppFromCatalog } = require('../core/catalog/addApp');
    // Группировка выбранных кандидатов «одно приложение × его сторы».
    // Сторы называют одно и то же по-разному («Gmail» в GP и «Gmail – почта
    // от Google» в AS) — точное имя не годится, склеиваем по бренду: имена
    // равны или одно начинается с другого со «хвостом» ≥2 слов (подзаголовок).
    // «Хвост» из 1 слова («Gmail Go») или конфликт id в одном сторе — отдельная
    // карточка. Имя группы — самое короткое (бренд).
    const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const groupMatch = (a, b) => {
      const x = norm(a), y = norm(b);
      if (!x || !y) return false;
      if (x === y) return true;
      const [s, l] = x.length <= y.length ? [x, y] : [y, x];
      if (!l.startsWith(s + ' ')) return false;
      return l.slice(s.length).trim().split(' ').length >= 2;
    };
    const groups = [];
    for (const it of items) {
      if (!it || !it.name || !it.store || !it.store_app_id) {
        return [400, { error: 'каждый item: { name, store, store_app_id }' }];
      }
      const id = String(it.store_app_id);
      let grp = groups.find(
        (g) => groupMatch(g.name, it.name) && (!g.ids[it.store] || g.ids[it.store] === id)
      );
      if (!grp) {
        grp = { name: it.name.trim(), ids: {}, icon: null, dev: null };
        groups.push(grp);
      } else if (norm(it.name).length < norm(grp.name).length) {
        grp.name = it.name.trim(); // короткое имя = бренд
      }
      grp.ids[it.store] = id;
      grp.icon = grp.icon || it.icon_url || null;
      grp.dev = grp.dev || it.developer || null;
    }
    const created = [];
    // Быстрый инкрементальный сбор для УЖЕ знакомого (app_key, store): страниц
    // немного, стоп по watermark. Для СВЕЖЕГО приложения (нет sync_state) —
    // глубокий backfill: мимо watermark, чтобы в карточке сразу была
    // репрезентативная история, а не только свежее окно в 4 страницы.
    const QUICK_PAGES = 4;   // повторное добавление/обновление
    const DEEP = {
      app_store: { adapter: 'as:amp', pages: 40, ignoreWatermark: true },  // ~2000 отзывов
      google_play: { pages: 40, ignoreWatermark: true },                   // ~800
      rustore: { pages: 20, ignoreWatermark: true },                       // ~2000
    };
    const syncStateDb = require('../core/db/syncState');
    for (const grp of groups) {
      if (!grp.ids.app_store && !grp.ids.google_play && !grp.ids.rustore) continue;
      // addAppFromCatalog возвращает {app: <строка apps>, ids: <привязки>}
      const added = addAppFromCatalog(db, {
        name: grp.name, ids: grp.ids, icon_url: grp.icon, developer: grp.dev,
      });
      const appKey = added.app.app_key;
      const jobs = [];
      for (const store of Object.keys(grp.ids)) {
        const fresh = !syncStateDb.get(db, appKey, store, 'RU');
        const opts = fresh ? DEEP[store] : { pages: QUICK_PAGES };
        jobs.push(enqueueSyncJob(db, {
          app_key: appKey, store, pages: opts.pages,
          ...(opts.adapter ? { adapter: opts.adapter } : {}),
          ...(opts.ignoreWatermark ? { ignoreWatermark: true } : {}),
          origin: 'dashboard', // fix5 S1: запущено пользователем из UI
        }));
      }
      created.push({ app_key: appKey, name: grp.name, ids: grp.ids, jobs: jobs.filter(Boolean) });
    }
    return {
      apps: created,
      note: 'загрузка отзывов запущена (для новых приложений — глубокая история, джобы sync); профиль — прогнать после сбора',
    };
  }

  // Скрыть приложение из интерфейса (обратимо, данные остаются).
  if (method === 'DELETE' && /^\/api\/apps\/[\w.-]+(\/hide)?$/.test(pathname)) {
    const key = decodeURIComponent(pathname.split('/')[3].replace(/\/hide$/, ''));
    try {
      appsDb.hideApp(db, key);
      return { ok: true, app_key: key, hidden: true };
    } catch (e) {
      return [404, { error: e.message }];
    }
  }
  // Вернуть скрытое приложение.
  if (method === 'POST' && /^\/api\/apps\/[\w.-]+\/restore$/.test(pathname)) {
    const key = decodeURIComponent(pathname.split('/')[3]);
    appsDb.unhideApp(db, key);
    return { ok: true, app_key: key, hidden: false };
  }

  // -- ui_state -----------------------------------------------------------------
  if (method === 'POST' && pathname === '/api/ui-state') {
    const body = await readJSONBody(req);
    if (!body.view) return [400, { error: 'body.view обязателен' }];
    const id = uiState.pushSnapshot(db, body.view, body.state ?? {});
    return { ok: true, id };
  }

  // -- настройки (fix5 S4) -------------------------------------------------------
  // Читаемые текущие значения + сырой слой app_settings; изменения применяются
  // следующими тиками (авто-синк перечитывает), перезапуск не нужен.
  if (pathname === '/api/settings') {
    if (method === 'GET') return settingsSnapshot();
    if (method === 'PUT') {
      const body = await readJSONBody(req);
      if (body.auto_sync_enabled !== undefined) {
        const v = body.auto_sync_enabled;
        if (typeof v !== 'boolean' && v !== 0 && v !== 1) {
          return [400, { error: 'auto_sync_enabled: true|false' }];
        }
        settingsDb.setSetting(db, settingsDb.KEYS.AUTO_SYNC_ENABLED, v === true || v === 1);
      }
      if (body.auto_sync_interval_min !== undefined) {
        const n = Number(body.auto_sync_interval_min);
        if (!Number.isInteger(n) || n < 1 || n > 720) {
          return [400, { error: 'auto_sync_interval_min: целое число минут 1–720; в UI выбор из [15,30,60,180]' }];
        }
        settingsDb.setSetting(db, settingsDb.KEYS.AUTO_SYNC_INTERVAL_MIN, n);
      }
      return settingsSnapshot();
    }
  }

  // -- annotate_state: детект «новых неразмеченных» (fix5 S3) ---------------------
  // GET  /api/annotate/gaps   — вопросы, которые были 100%, но по которым
  //                           появились новые неразмеченные (агрегированно
  //                           + сумма + оценка цены доразметки);
  // POST /api/annotate/refresh — пересчитать покрытие по требованию.
  // Разметка НИКОГДА не запускается автоматом — только confirm человека.
  if (method === 'GET' && pathname === '/api/annotate/gaps') {
    return annotateGapsPayload();
  }
  if (method === 'POST' && pathname === '/api/annotate/refresh') {
    const r = annotateStateDb.refreshAnnotateState(db);
    lastAnnotateRefreshAt = Date.now();
    return { ok: true, refreshed: r.checked, armed: r.armed, ...annotateGapsPayload() };
  }

  // -- мягкое выключение ----------------------------------------------------------
  if (method === 'POST' && pathname === '/shutdown') {
    await readJSONBody(req).catch(() => {});
    shuttingDown = true; // цикл джоб новых задач больше не берёт
    if (jobTimer) { clearInterval(jobTimer); jobTimer = null; }
    if (autoSyncTimer) { clearTimeout(autoSyncTimer); autoSyncTimer = null; } // fix5 Ф2
    // дождаться текущей джобы максимум SHUTDOWN_TIMEOUT_SEC секунд
    if (runInFlight) {
      console.log('[server] shutdown: ожидаю текущую джобу…');
      await Promise.race([
        runInFlight,
        new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_SEC * 1000)),
      ]);
    }
    sendJSON(res, 200, { ok: true });
    try { db.close(); } catch (_) {}
    console.log('[server] мягкая остановка завершена');
    process.exit(0);
    return null; // уже ответили
  }

  return undefined; // маршрут не найден
}

// --- сервер -----------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  let sp = new URLSearchParams();
  try {
    const u = new URL(req.url, 'http://x');
    pathname = u.pathname;
    sp = u.searchParams;
  } catch (_) {
    return sendJSON(res, 400, { error: 'битый URL' });
  }

  try {
    // API — только /api/* и /shutdown.
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      // DELETE нужен для управления списком приложений (скрыть из UI)
      const allowed = ['GET', 'POST', 'PUT', 'DELETE'];
      if (!allowed.includes(req.method)) {
        return sendJSON(res, 405, { error: `метод ${req.method} не поддерживается` });
      }
      const out = await route(req.method, pathname, sp, req, res);
      if (out === null) return; // маршрут ответил сам (/shutdown, CSV-экспорт)
      if (out === undefined) return sendJSON(res, 404, { error: `нет маршрута ${req.method} ${pathname}` });
      if (Array.isArray(out) && out.length === 2 && Number.isInteger(out[0])) {
        // кортеж [status, body] — HTTP-ошибка из route(); пустой массив [] —
        // это валидный ответ (например, цитаты прогона), его не трогаем
        return sendJSON(res, out[0], out[1]);
      }
      return sendJSON(res, 200, out);
    }
    if (pathname === '/shutdown' && req.method === 'POST') {
      const out = await route('POST', '/shutdown', sp, req, res);
      if (out === null) return;
      return sendJSON(res, 200, out);
    }

    // Статика: GET / → index.html; остальное — из dashboard/page/ защищённо.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJSON(res, 405, { error: `метод ${req.method} не поддерживается` });
    }
    if (pathname === '/' || pathname === '/index.html') {
      const idx = path.join(PAGE_DIR, 'index.html');
      if (!fs.existsSync(idx)) {
        return sendJSON(res, 503, { error: 'фронт ещё не собран: dashboard/page/index.html отсутствует' });
      }
      return serveFile(res, idx);
    }
    return serveStatic(res, pathname);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    const msg = err && err.message ? err.message : String(err);
    console.error(`[api] ${req.method} ${pathname}: ${status} ${msg}`);
    if (!res.headersSent) sendJSON(res, status, { error: msg });
    else res.end();
  }
});

// Таймауты и лимиты запросов.
server.requestTimeout = 120000; // долгие выборки/экспорт — ок
server.headersTimeout = 10000;
server.maxHeaderSize = 32 * 1024;

server.on('error', (err) => {
  console.error(`[server] фатально: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const { port, address } = server.address();
  console.log(`[server] «Отклик» дашборд: http://${address}:${port}`);
  console.log(`[server] БД: ${DB_PATH}`);
  console.log(`[server] статика: ${PAGE_DIR}${fs.existsSync(path.join(PAGE_DIR, 'index.html')) ? '' : ' (index.html пока нет)'}`);
  console.log(`[server] цикл джоб: каждые ${JOB_INTERVAL_MS} мс; обработчики: ${Object.keys(handlers).join(', ')}`);
  console.log(`[server] авто-синк: ${autoSyncEnabled() ? 'включён' : 'выключен'}, интервал ${autoSyncIntervalMin()} мин (первый тик — через ${autoSyncIntervalMin()} мин)`);
  jobTimer = setInterval(tickJobs, JOB_INTERVAL_MS);
  scheduleAutoSync(); // fix5 Ф2: авто-синк по таймеру (первый тик — не сразу)
  // Первый проход сразу, не дожидаясь тика (после auto_sync-постановки).
  setImmediate(tickJobs);
});

// SIGINT/SIGTERM — та же мягкая остановка, что и POST /shutdown.
async function gracefulExit(signal) {
  console.log(`[server] ${signal}: мягкая остановка…`);
  shuttingDown = true;
  if (jobTimer) clearInterval(jobTimer);
  if (autoSyncTimer) clearTimeout(autoSyncTimer);
  if (runInFlight) {
    await Promise.race([
      runInFlight,
      new Promise((r) => setTimeout(r, SHUTDOWN_TIMEOUT_SEC * 1000)),
    ]);
  }
  try { db.close(); } catch (_) {}
  process.exit(0);
}
process.on('SIGINT', () => gracefulExit('SIGINT'));
process.on('SIGTERM', () => gracefulExit('SIGTERM'));
