'use strict';
// App Store AMP: глубокая история отзывов через веб-прокси Apple.
//
// РАЗВЕДКА (28.11.2026, живыми запросами — см. core/docs/endpoints.md):
// Прямой amp-api.apps.apple.com/v1/catalog/{cc}/apps/{id}/reviews требует
// Bearer-токен (401 без него), а токен в новой веб-странице apps.apple.com
// НЕ встроен: клиент ходит через ОТНОСИТЕЛЬНЫЙ ПРОКСИ самого сайта
//   https://apps.apple.com/api/apps/v1/catalog/{cc}/apps/{id}/reviews?l=ru&offset=N&limit=20&platform=web&sort=recent
// Прокси подставляет авторизацию на своей стороне — работает без JS и токена.
//
// Нюансы формата (проверено живыми ответами):
//   • limit ≤ 20 (при limit=100 → 400 «Value must be an integer ≤ 20»);
//   • sort=recent — новые первыми (без него порядок «полезные», даты вперемешку);
//   • поле next в ответе БИТОЕ (теряет platform и sort → 400 на след. запрос),
//     поэтому URL следующей страницы строим сами по offset += limit;
//   • отзыв: {id, type:'user-reviews', attributes: {date, isEdited, rating,
//     review, title, userName, developerResponse: {body, id, modified}?}};
//     app_version и voteSum НЕ отдаёт (capabilities: never);
//   • отзывы.rate-limited (429) при частых запросах → паузы больше, чем у RSS.
//
// Summary (total для метрики покрытия): SSR-страница приложения
//   https://apps.apple.com/{cc}/app/id{id}
// содержит <script id="serialized-server-data"> c
//   data[0].data.shelfMapping.productRatings.items[0] =
//     {productId, ratingAverage, totalNumberOfRatings, ratingCounts[5..1]}
// totalNumberOfRatings — все оценки (вкл. без текста), reviews меньше.

const { SourceError, httpRequest, sleep } = require('./http');

const ID = 'as:amp';
const STORE = 'app_store';
const VERSION = '2026-11-28';

const PAGE_LIMIT = 20; // жёсткий потолок прокси
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const reviewsUrl = (appId, cc, offset) =>
  `https://apps.apple.com/api/apps/v1/catalog/${cc}/apps/${appId}/reviews?l=ru&offset=${offset}&limit=${PAGE_LIMIT}&platform=web&sort=recent`;

// --- Summary (totalNumberOfReviews + разбивка по звёздам) ---------------------

// Достаём reviewSummary из serialized-server-data страницы приложения.
function extractSummary(serialized) {
  try {
    const items = serialized?.data?.[0]?.data?.shelfMapping?.productRatings?.items;
    const s = Array.isArray(items) ? items[0] : null;
    if (!s || typeof s.totalNumberOfRatings !== 'number') return null;
    return {
      total: s.totalNumberOfRatings, // все оценки (вкл. без текста)
      average: typeof s.ratingAverage === 'number' ? s.ratingAverage : null,
      ratingCounts: Array.isArray(s.ratingCounts) ? s.ratingCounts : null, // [5★..1★]
    };
  } catch (_) {
    return null; // структура другая → schema_changed в fetchSummary
  }
}

async function fetchSummary(appRow, opts = {}) {
  const cc = 'ru';
  const url = `https://apps.apple.com/${cc}/app/id${appRow.store_app_id}`;
  const { text } = await httpRequest(
    url,
    { headers: { 'User-Agent': UA, Accept: 'text/html' } },
    { retries: 2, timeoutMs: 30000 },
  );
  const m = text.match(/<script type="application\/json" id="serialized-server-data">([\s\S]*?)<\/script>/);
  if (!m) throw new SourceError('schema_changed', 'на странице приложения нет serialized-server-data (формат apps.apple.com изменился)');
  let serialized;
  try { serialized = JSON.parse(m[1]); } catch (err) {
    throw new SourceError('schema_changed', `serialized-server-data не парсится: ${err.message}`);
  }
  const summary = extractSummary(serialized);
  if (!summary) throw new SourceError('schema_changed', 'в serialized-server-data нет productRatings.totalNumberOfRatings');
  return summary;
}

// --- Отзывы -------------------------------------------------------------------

// Канонизация user-reviews из ответа прокси.
function mapReview(appRow, d) {
  const a = d && d.attributes;
  const reviewId = d && d.id ? String(d.id) : null;
  if (!reviewId || !a) return null;

  let replyText = null;
  let repliedAt = null;
  if (a.developerResponse && typeof a.developerResponse.body === 'string') {
    replyText = a.developerResponse.body;
    repliedAt = a.developerResponse.modified || null; // ISO
  }

  // date приходит ISO UTC («2026-11-27T12:05:56Z») — нормализуем на всякий случай
  const reviewDate = a.date ? new Date(a.date).toISOString() : null;

  return {
    store: STORE,
    app_key: appRow.app_key,
    store_review_id: reviewId,
    source: ID,
    country: (appRow.country || 'RU').toUpperCase(),
    lang: 'ru',
    rating: typeof a.rating === 'number' ? a.rating : null,
    title: typeof a.title === 'string' ? a.title : null,
    body: typeof a.review === 'string' ? a.review : '',
    author: typeof a.userName === 'string' ? a.userName : null,
    review_date: reviewDate,
    app_version: null, // AMP-прокси не отдаёт (RSS даёт im:version)
    device: null,
    thumbs_up: 0, // voteSum в AMP user-reviews нет
    thumbs_down: 0,
    reply_text: replyText,
    replied_at: repliedAt,
    is_edited: a.isEdited === true ? 1 : 0, // явный флаг Apple
    review_url: `https://apps.apple.com/ru/app/id${appRow.store_app_id}?see-all=reviews`,
  };
}

// Обход страниц offset-пагинацией (новые → старые).
// Ас-прокси rate-limit'ит агрессивнее RSS → пауза по умолчанию 1500 мс,
// 429 ретраим с бекофом 2/8/20 с (в httpRequest).
async function fetchNew(appRow, opts = {}) {
  const maxPages = opts.pages ?? 10;
  const watermark = opts.watermark || null;
  const pauseMs = (opts.config && opts.config.pauseMs) ?? 1500;
  const wantSummary = opts.wantSummary !== false;
  const cc = 'ru';

  // Total для покрытия — если запросили и получилось (мягкая ошибка, не фатально)
  let total = null;
  if (wantSummary) {
    try {
      total = (await fetchSummary(appRow)).total;
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      total = null; // summary недоступен — отзывы всё равно тянем
    }
  }

  const reviews = [];
  const raw = [];
  let pagesFetched = 0;
  let stoppedBy = 'end';
  let offset = 0;

  for (let page = 0; page < maxPages; page++) {
    const { json } = await httpRequest(
      reviewsUrl(appRow.store_app_id, cc, offset),
      { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://apps.apple.com/' }, json: true },
      { retries: 3, timeoutMs: 20000, backoffMs: [2000, 8000, 20000] },
    );
    pagesFetched += 1;

    const data = json && Array.isArray(json.data) ? json.data : null;
    if (data === null) throw new SourceError('schema_changed', 'в ответе AMP нет массива data');

    if (data.length === 0) { stoppedBy = 'end'; break; }

    let reachedWatermark = false;
    for (const d of data) {
      const canonical = mapReview(appRow, d);
      if (!canonical) continue;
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
        raw_json: d,
      });
    }
    if (opts.onProgress) opts.onProgress(pagesFetched, reviews.length);

    if (reachedWatermark) { stoppedBy = 'watermark'; break; }
    if (data.length < PAGE_LIMIT) { stoppedBy = 'end'; break; } // хвост списка
    if (page + 1 >= maxPages) { stoppedBy = 'pages_limit'; break; }
    offset += PAGE_LIMIT;
    await sleep(pauseMs);
  }

  if (total === 0 && reviews.length === 0) stoppedBy = 'empty';
  return { reviews, raw, total, pagesFetched, stoppedBy };
}

module.exports = {
  id: ID,
  store: STORE,
  version: VERSION,
  status: 'ok',
  label: 'App Store AMP (веб-прокси user-reviews)',
  fetchNew,
  fetchSummary,
  mapReview,
};
