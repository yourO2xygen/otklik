'use strict';
// Ядро инкрементальной синхронизации (PLAN.md §7.3–7.4).
//
// syncAppStore(db, {app_key, store, pages, adapter, country}):
//   1. берёт watermark из sync_state на (app_key, store, country);
//   2. идёт страницами ОТ НОВЫХ К СТАРЫМ до: watermark / лимита страниц / конца;
//   3. каждый отзыв: reviews.upsertReview (+ reviews.saveRaw — сырьё всегда);
//   4. считает diff {added, changed_text, gone_from_window};
//   5. обновляет sync_state {watermark, last_run_at, last_status, last_total};
//   6. пишет health: recordSourceOk / recordSourceError(source, code, msg).
//
// Дифф (§6 нюанс «повторная выгрузка»):
//   added            — новых отзывов (inserted);
//   changed_text     — текст изменился (is_edited=1, text_hash пересчитан);
//   gone_from_window — сколько ранее известных отзывов НЕ встретилось в окне
//                      (ротация окна выдачи, мягкий признак, не «удалён»);
//                      считается только по обзору полного окна (stoppedBy=end),
//                      иначе при остановке по watermark почти вся история
//                      формально «за окном».
//
// Ошибки источника НЕ бросаются наружу: пишутся в source_health/sync_state
// и возвращаются в результате {ok: false, error: {code, message}} — джоба
// завершается «failed» только через throw registerHandlers'ом.

const path = require('node:path');
const fs = require('node:fs');

const appsDb = require('../db/apps');
const reviewsDb = require('../db/reviews');
const healthDb = require('../db/health');
const syncStateDb = require('../db/syncState');
const jobsDb = require('../db/jobs');

const adapterCore = require('./adapter');
const { SourceError } = adapterCore;
const asAmp = require('./as-amp');

const ROOT = path.resolve(__dirname, '..', '..');

// Конфиг config.json (источники: pages/pauseMs). Кэшируется на процесс.
let cachedConfig = null;
function loadConfig() {
  if (cachedConfig) return cachedConfig;
  try {
    cachedConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  } catch (_) {
    cachedConfig = {};
  }
  return cachedConfig;
}

// Секция конфига стора (google_play → sources.google_play и т.п.).
const STORE_CONFIG_KEYS = { google_play: 'google_play', app_store: 'app_store', rustore: 'rustore' };
function storeConfig(store) {
  const config = loadConfig();
  return (config.sources && config.sources[STORE_CONFIG_KEYS[store]]) || {};
}

// Дефолтный лимит страниц по стору (config sources.*.pages/rssPages/…).
function defaultPages(store) {
  const c = storeConfig(store);
  if (typeof c.pages === 'number') return c.pages;
  if (typeof c.rssPages === 'number') return c.rssPages;
  return 10;
}

// Прогресс для джобы: onProgress(pagesFetched, reviewsCount) — из адаптера.

// --- Основная функция ---------------------------------------------------------
// opts.ignoreWatermark — режим глубокой истории (backfill): идти от новых к
// старым БЕЗ остановки по watermark (для as:amp — выгрузка лет истории).
//
// Допуск на рассинхрон часов источников (WATERMARK_SKEW_MS): у Apple RSS
// «updated» на ~1 ч раньше AMP «date» того же отзыва (замерено живыми
// запросами) — без допуска watermark от AMP глушит инкрементальность RSS.
// Стоп происходит по watermark минус допуск; перекрытие безвредно (upsert
// дедупит), цена — несколько лишних отзывов на прогон.
const WATERMARK_SKEW_MS = 6 * 3600 * 1000;

// syncAppStore(db, {app_key, store, pages, adapter, country, ignoreWatermark})
async function syncAppStore(db, { app_key, store, pages, adapter: adapterId, country = 'RU', ignoreWatermark = false, onProgress } = {}) {
  if (!app_key) throw new Error('syncAppStore: обязателен app_key');
  if (!store) throw new Error('syncAppStore: обязателен store');

  // Карточка приложения и привязка стора
  const app = appsDb.getApp(db, app_key);
  if (!app) throw new Error(`syncAppStore: приложение "${app_key}" не найдено в apps`);
  const binding = appsDb.listStoreIds(db, app_key).find((b) => b.store === store);
  if (!binding) {
    throw new Error(`syncAppStore: у "${app_key}" нет привязки стора ${store} (app_store_ids)`);
  }

  // Адаптер: явный (adapter='as:amp' — глубокая история) или основной стора
  const adapter = adapterId
    ? adapterCore.getAdapter(adapterId)
    : adapterCore.getPrimaryAdapter(store);
  if (!adapter) throw new Error(`syncAppStore: неизвестный адаптер "${adapterId || store}"`);
  if (adapter.status === 'TBD') {
    throw new Error(`syncAppStore: адаптер ${adapter.id} — TBD, контракт не разведан`);
  }
  if (adapter.store && adapter.store !== store) {
    throw new Error(`syncAppStore: адаптер ${adapter.id} не работает со стором ${store}`);
  }

  const appRow = { ...app, store, store_app_id: binding.store_app_id, store_url: binding.store_url, country };
  const maxPages = pages ?? defaultPages(store);
  const prev = syncStateDb.get(db, app_key, store, country);
  // Инкрементальный режим: стоп по watermark (минус допуск на рассинхрон
  // часов источников); backfill (ignoreWatermark) — идём вглубь без стопа.
  const watermark = !ignoreWatermark && prev && prev.watermark
    ? new Date(new Date(prev.watermark).getTime() - WATERMARK_SKEW_MS).toISOString()
    : null;

  // Сколько отзывов (app, store) уже в БД — для gone_from_window
  const beforeCount = db
    .prepare('SELECT COUNT(*) AS n FROM reviews WHERE store = ? AND app_key = ?')
    .get(store, app_key).n;

  let result;
  try {
    result = await adapter.fetchNew(appRow, {
      pages: maxPages,
      watermark,
      config: storeConfig(store),
      onProgress, // (pagesFetched, reviewsCount) — прогресс джобы
    });
  } catch (err) {
    // Ошибка источника: таксономия в source_health + sync_state, без throw
    const code = err instanceof SourceError ? err.code : 'network';
    const message = err && err.message ? err.message : String(err);
    healthDb.recordSourceError(db, adapter.id, code, message);
    syncStateDb.set(db, app_key, store, country, { last_status: `error:${code}` });
    return {
      ok: false,
      app_key, store, adapter: adapter.id,
      error: { code, message },
      added: 0, updated: 0, changed_text: 0, gone_from_window: 0,
      fetched: 0, pagesFetched: 0, total: prev ? prev.last_total : null,
      stoppedBy: 'error',
    };
  }

  // --- Запись отзывов: сырьё всегда, канонический — через upsert -------------
  const rawById = new Map(result.raw.map((r) => [r.store_review_id, r]));
  const diff = { added: 0, updated: 0, changed_text: 0, reobserved: 0 };
  let minDate = null;
  let maxDate = null;
  for (const c of result.reviews) {
    reviewsDb.saveRaw(db, {
      store: c.store,
      store_app_id: binding.store_app_id,
      store_review_id: c.store_review_id,
      source: adapter.id,
      adapter_version: adapter.version,
      raw_json: rawById.get(c.store_review_id)?.raw_json ?? c, // сырьё = канонический отзыв (страховка)
    });
    const outcome = reviewsDb.upsertReview(db, c);
    if (outcome === 'inserted') diff.added += 1;
    else if (outcome === 'changed_text') { diff.changed_text += 1; diff.reobserved += 1; }
    else diff.reobserved += 1; // 'updated' — уже был в БД
    if (c.review_date) {
      if (!minDate || c.review_date < minDate) minDate = c.review_date;
      if (!maxDate || c.review_date > maxDate) maxDate = c.review_date;
    }
  }

  // --- Total для покрытия: AS-RSS не даёт → добираем AMP-сводкой -------------
  let total = result.total;
  if (store === 'app_store' && adapter.id === 'as:rss' && total === null) {
    if (storeConfig(store).amp !== false) {
      try {
        total = (await asAmp.fetchSummary(appRow)).total;
        healthDb.recordSourceOk(db, asAmp.id);
      } catch (err) {
        const code = err instanceof SourceError ? err.code : 'network';
        healthDb.recordSourceError(db, asAmp.id, code, err && err.message ? err.message : String(err));
        // мягкая ошибка: total останется null, синк не валится
      }
    }
  }

  // --- Дифф окна ---------------------------------------------------------------
  // gone_from_window: ранее известные отзывы, не встретившиеся в окне выгрузки.
  // Осмысленно только когда прошли окно целиком (end), иначе стоп по watermark
  // формально оставляет «за окном» всю историю.
  const fullWindow = result.stoppedBy === 'end' || result.stoppedBy === 'empty';
  const goneFromWindow = fullWindow ? Math.max(0, beforeCount - diff.reobserved) : 0;

  // --- sync_state: watermark = дата самого нового отзыва (не понижается) ------
  const prevWm = prev && prev.watermark ? prev.watermark : null;
  const newWatermark = maxDate && (!prevWm || maxDate > prevWm) ? maxDate : prevWm;
  syncStateDb.set(db, app_key, store, country, {
    watermark: newWatermark,
    last_status: `ok:${result.stoppedBy}`,
    last_total: total,
  });
  healthDb.recordSourceOk(db, adapter.id);

  return {
    ok: true,
    app_key, store, adapter: adapter.id,
    fetched: result.reviews.length,
    added: diff.added,
    updated: diff.updated,
    changed_text: diff.changed_text,
    gone_from_window: goneFromWindow,
    total,
    windowSize: result.reviews.length,
    pagesFetched: result.pagesFetched,
    stoppedBy: result.stoppedBy,
    watermark: newWatermark,
    min_date: minDate,
    max_date: maxDate,
  };
}

// --- Интеграция с раннером джоб (core/jobs/runner.js) --------------------------

// План синка: приложения × их привязанные сторы под фильтрами. Общий
// строительный блок CLI (cmdSync) и агентской библиотеки (core/agent/ops.js):
// одна реализация состава прогонов. app_key/store — фильтры (нет = все).
// Возвращает {apps: [карточки приложений области], plan: [{app, store, store_app_id}]}.
function syncPlan(db, { app_key, store } = {}) {
  const appList = appsDb.listApps(db).filter((a) => !app_key || a.app_key === app_key);
  const plan = [];
  for (const app of appList) {
    for (const b of appsDb.listStoreIds(db, app.app_key)) {
      if (store && b.store !== store) continue;
      plan.push({ app, store: b.store, store_app_id: b.store_app_id });
    }
  }
  return { apps: appList, plan };
}

// Обработчик джобы 'sync'. payload: {app_key, store, pages?, adapter?,
// ignoreWatermark?}. Прогресс: сколько отзывов получено от адаптера на данный
// момент (fetched); итог — сколько реально строк рассмотрено. Искусственные
// коды вроде «страницы×1000 + отзывы» НЕ использовать: UI показывает эти
// числа пользователям, и «4 страницы + 200 отзывов» читалось как «4200 отзывов».
// Джоба failed — только на ошибках данных (нет приложения/привязки), ошибка
// источника — это записанный в health результат (done + last_status=error:*).
function syncJobHandler(db) {
  return async (payload, jobCtx) => {
    const res = await syncAppStore(db, {
      app_key: payload.app_key,
      store: payload.store,
      pages: payload.pages,
      adapter: payload.adapter,
      country: payload.country || 'RU',
      ignoreWatermark: payload.ignoreWatermark === true,
      onProgress: (pages, reviews) => jobCtx.setProgress(reviews),
    });
    // итог: рассмотрено строк окном выгрузки (новые + уже известные);
    // добавленные видны в результате джобы (result_json: added/updated)
    jobCtx.setProgress(res.fetched, res.fetched);
    if (!res.ok) {
      // Ошибка источника уже в source_health/sync_state — джоба фиксируется
      // как failed с кодом, агент увидит её в jobs и в баннере источников
      throw new Error(`${res.error.code}: ${res.error.message}`);
    }
    return res; // runner: молча отработал → done
  };
}

// Регистрация обработчиков для runPendingJobs(db, handlers).
function registerHandlers(db) {
  return { sync: syncJobHandler(db) };
}

// Постановка sync-джобы с дедупом (тип, app_key, store) — §7.3:
// одна queued/running джоба на пару. Возвращает id или null (уже есть).
// origin (fix5 S1) — источник постановки ('dashboard' | 'auto' | 'cli'):
// попадает в payload, фронт по нему фильтрует пользовательские уведомления.
function enqueueSyncJob(db, { app_key, store, pages, adapter, ignoreWatermark, origin }) {
  // JSON.stringify пишет компактно (без пробелов) — паттерны под него
  const dup = db
    .prepare(
      `SELECT id FROM jobs
       WHERE type = 'sync' AND status IN ('queued', 'running')
         AND payload_json LIKE '%"app_key":"${app_key}"%' AND payload_json LIKE '%"store":"${store}"%'`
    )
    .get();
  if (dup) return null;
  const id = jobsDb.enqueueJob(db, 'sync', { app_key, store, pages, adapter, ignoreWatermark, origin });
  return id;
}

module.exports = { syncAppStore, syncPlan, registerHandlers, enqueueSyncJob, loadConfig };
