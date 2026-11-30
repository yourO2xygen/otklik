'use strict';
// App Store: публичный RSS-фид отзывов (основной путь AS, §7.1).
//   GET https://itunes.apple.com/{cc}/rss/customerreviews/page={n}/id={id}/sortby=mostrecent/json
// 50 отзывов/страница, максимум 10 страниц, sortby=mostrecent (новые первыми).
//
// Записи без im:rating — карточка приложения в фиде: пропускаем.
// Маппинг (сверено живым ответом 28.11.2026, id=520797969):
//   review_id  = e.id.label              rating = im:rating.label
//   author     = e.author.name.label     title  = e.title.label
//   body       = e.content.label         date   = updated.label (ISO с TZ → UTC)
//   version    = im:version.label        url    = e.link.attributes.href
//   thumbs     = im:voteSum (сумма ±, без разбивки: >0 → лайки, <0 → дизлайки)
//
// ВАЖНО (известный баг Apple): при бырых повторных запросах страницы приходят
// ПУСТЫМИ (HTTP 200, feed без entry) → фетчим строго последовательно, пустую
// страницу ретраим с паузами 5/10/15 с, до 4 попыток, потом останов.

const { SourceError, httpRequest, sleep } = require('./http');

const ID = 'as:rss';
const STORE = 'app_store';
const VERSION = '2026-11-28';

const MAX_PAGES = 10;
// Паузы ретрая пустой страницы (баг Apple): 5/10/15 с
const EMPTY_RETRY_PAUSES = [5000, 10000, 15000];
const EMPTY_RETRIES = 4; // 1 попытка + 3 ретрая

const HEADERS = { Accept: 'application/json' };

// Разбор одной записи фида → канонический отзыв (или null для карточки приложения).
function mapEntry(appRow, e) {
  if (!e || !e['im:rating']) return null; // карточка приложения или мусор
  const rating = parseInt(e['im:rating'].label, 10);
  const idLabel = e.id && e.id.label ? String(e.id.label) : null;
  if (!idLabel) return null;

  const dateLabel = e.updated && e.updated.label;
  const reviewDate = dateLabel ? new Date(dateLabel).toISOString() : null;

  // voteSum — алгебраическая сумма голосов: раскладываем по знаку
  const voteSum = e['im:voteSum'] ? parseInt(e['im:voteSum'].label, 10) : null;
  const thumbsUp = Number.isFinite(voteSum) && voteSum > 0 ? voteSum : 0;
  const thumbsDown = Number.isFinite(voteSum) && voteSum < 0 ? -voteSum : 0;

  const link = e.link && e.link.attributes && e.link.attributes.href ? e.link.attributes.href : null;

  return {
    store: STORE,
    app_key: appRow.app_key,
    store_review_id: idLabel,
    source: ID,
    country: (appRow.country || 'RU').toUpperCase(),
    lang: 'ru',
    rating: Number.isFinite(rating) ? rating : null,
    title: e.title && e.title.label ? e.title.label : null,
    body: e.content && e.content.label ? e.content.label : '',
    author: e.author && e.author.name && e.author.name.label ? e.author.name.label : null,
    review_date: reviewDate,
    app_version: e['im:version'] && e['im:version'].label ? e['im:version'].label : null,
    device: null, // RSS device не отдаёт
    thumbs_up: thumbsUp,
    thumbs_down: thumbsDown,
    reply_text: null, // RSS ответы разработчика не отдаёт (capabilities: never)
    replied_at: null,
    is_edited: 0, // в RSS нет created — эвристику не построить (partial в capabilities)
    review_url: link,
  };
}

// Страница с защитой от пустых: пустой feed при 200 — ретраим (баг Apple).
async function fetchPageWithEmptyRetry(url) {
  let lastJson = null;
  for (let attempt = 1; attempt <= EMPTY_RETRIES; attempt++) {
    const { json } = await httpRequest(url, { headers: HEADERS, json: true }, { retries: 3, timeoutMs: 20000 });
    lastJson = json;
    const entries = json && json.feed && json.feed.entry;
    // feed.entry есть (массив или одиночный объект) → страница не пустая
    if (entries) {
      const arr = Array.isArray(entries) ? entries : [entries];
      const withRating = arr.filter((e) => e['im:rating']);
      if (withRating.length > 0) return { json, entries: arr };
    }
    // Пустая страница (HTTP 200, feed без отзывов): пауза и ретрай
    if (attempt < EMPTY_RETRIES) {
      await sleep(EMPTY_RETRY_PAUSES[Math.min(attempt - 1, EMPTY_RETRY_PAUSES.length - 1)]);
    }
  }
  // Все попытки пустые: честно пусто (конец фида) — отдаём последний ответ
  return { json: lastJson, entries: [] };
}

// Обход страниц 1..N (последовательно!) от новых к старым.
async function fetchNew(appRow, opts = {}) {
  const maxPages = Math.min(opts.pages ?? MAX_PAGES, MAX_PAGES);
  const watermark = opts.watermark || null;
  const pauseMs = (opts.config && opts.config.pauseMs) ?? 300;
  const cc = 'ru';

  const reviews = [];
  const raw = [];
  let pagesFetched = 0;
  let stoppedBy = 'end';

  for (let page = 1; page <= maxPages; page++) {
    const url = `https://itunes.apple.com/${cc}/rss/customerreviews/page=${page}/id=${appRow.store_app_id}/sortby=mostrecent/json`;
    // НЕ параллелим: бырые повторные запросы → пустые страницы (баг Apple)
    const { entries } = await fetchPageWithEmptyRetry(url);
    pagesFetched += 1;

    if (entries.length === 0) { stoppedBy = 'end'; break; } // фид кончился

    let reachedWatermark = false;
    let mapped = 0;
    for (const e of entries) {
      const canonical = mapEntry(appRow, e);
      if (!canonical) continue; // карточка приложения — пропуск
      if (watermark && canonical.review_date && canonical.review_date < watermark) {
        reachedWatermark = true;
        break;
      }
      reviews.push(canonical);
      raw.push({
        store: STORE,
        store_app_id: appRow.store_app_id,
        store_review_id: canonical.store_review_id,
        source: ID,
        adapter_version: VERSION,
        raw_json: e,
      });
      mapped += 1;
    }
    if (opts.onProgress) opts.onProgress(pagesFetched, reviews.length);

    if (reachedWatermark) { stoppedBy = 'watermark'; break; }
    if (mapped === 0) { stoppedBy = 'end'; break; } // страница целиком из карточек
    if (page === maxPages) { stoppedBy = 'pages_limit'; break; }
    if (entries.length < 50 && mapped === entries.length) { stoppedBy = 'end'; break; } // хвост фида
    await sleep(pauseMs);
  }

  if (pagesFetched > 0 && reviews.length === 0 && stoppedBy === 'end' && !watermark) {
    stoppedBy = 'empty';
  }
  // RSS общего числа отзывов не отдаёт (total — из AMP summary, capabilities)
  return { reviews, raw, total: null, pagesFetched, stoppedBy };
}

module.exports = {
  id: ID,
  store: STORE,
  version: VERSION,
  status: 'ok',
  label: 'App Store (RSS customerreviews)',
  fetchNew,
  mapEntry,
  fetchPageWithEmptyRetry,
};
