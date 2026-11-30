'use strict';
// Слой источников: общий интерфейс адаптера и реестр (PLAN.md §7).
// Сетевые утилиты (SourceError/httpRequest/sleep) — в ./http.js, оттуда
// их берут адаптеры (без цикла зависимостей).
//
// АДАПТЕР — модуль, экспортирующий:
//   {
//     id: 'gp:scrape',            // == source в БД (reviews.source, source_health.source)
//     store: 'google_play',       // стор из app_store_ids.store (null — мультистор)
//     version: '2026-11-28',      // adapter_version (в reviews_raw)
//     status: 'ok' | 'TBD',       // TBD — заглушка: контракт не разведан (§7.6)
//     label: 'Google Play (batchexecute)',
//     fetchNew(appRow, opts) → Promise<{
//       reviews: [...],           // канонические отзывы (см. CANONICAL_FIELDS)
//       raw: [...],               // сырые записи для reviews_raw (по одной на отзыв)
//       total?: number|null,      // всего отзывов в сторе (если источник даёт)
//       pagesFetched: number,
//       stoppedBy: 'watermark' | 'pages_limit' | 'end' | 'empty',
//     }>
//   }
//
// appRow = строка apps, обогащённая привязкой стора:
//   { app_key, name, icon_url, developer, store, store_app_id, store_url, country }
//
// opts:
//   pages       — максимум страниц (лимит глубины);
//   watermark   — ISO-дата: отзывы строго старше не нужны (инкрементальность);
//   config      — секция sources.<store> из config.json (pauseMs и т.п.);
//   onProgress  — (pagesFetched, reviewsCount) для прогресса джобы.
//
// Адаптер НЕ трогает БД: канонические отзывы и сырьё пишет sync.js
// (reviews.upsertReview + reviews.saveRaw). Возможности полей источника
// (provenance) живут в БД — source_capabilities (core/db/capabilities.js).

const { SourceError, httpRequest, sleep } = require('./http'); // реэкспорт для адаптеров

const gpScrape = require('./gp-scrape');
const asRss = require('./as-rss');
const asAmp = require('./as-amp');
const rustoreWeb = require('./rustore-web');
// TBD-заглушки (конфиг/настройки их видят и показывают подпись)
const appfollow = require('./appfollow');
const rustoreOfficial = require('./rustore-official');
const ascApi = require('./asc-api');
const gpPublisher = require('./gp-publisher');

// Реестр: id адаптера → модуль.
const ADAPTERS = {
  [gpScrape.id]: gpScrape,
  [asRss.id]: asRss,
  [asAmp.id]: asAmp,
  [rustoreWeb.id]: rustoreWeb,
  [appfollow.id]: appfollow,
  [rustoreOfficial.id]: rustoreOfficial,
  [ascApi.id]: ascApi,
  [gpPublisher.id]: gpPublisher,
};

// Канонический формат отзыва — поля таблицы reviews (schema.sql §6),
// минус служебные (id, text_hash, first_seen_at, updated_at — их считает БД).
const CANONICAL_FIELDS = [
  'store', 'app_key', 'store_review_id', 'source', 'country', 'lang',
  'rating', 'title', 'body', 'author', 'review_date', 'app_version', 'device',
  'thumbs_up', 'thumbs_down', 'reply_text', 'replied_at', 'is_edited',
  'is_rating_only', 'review_url',
];

// Адаптер по id ('gp:scrape') или null.
function getAdapter(sourceId) {
  return ADAPTERS[sourceId] || null;
}

// Основной адаптер стора (store: 'google_play' | 'app_store' | 'rustore').
// Для app_store основной путь — RSS; AMP — глубокая история + total (§7.1).
function getPrimaryAdapter(store) {
  switch (store) {
    case 'google_play': return gpScrape;
    case 'app_store': return asRss;
    case 'rustore': return rustoreWeb;
    default: return null;
  }
}

// Все адаптеры стора (основной + дополнительные), основным первым.
function getAdaptersForStore(store) {
  const primary = getPrimaryAdapter(store);
  if (!primary) return [];
  const rest = Object.values(ADAPTERS).filter((a) => a.store === store && a.id !== primary.id);
  return [primary, ...rest];
}

module.exports = {
  ADAPTERS,
  CANONICAL_FIELDS,
  getAdapter,
  getPrimaryAdapter,
  getAdaptersForStore,
  SourceError,
  httpRequest,
  sleep,
};
