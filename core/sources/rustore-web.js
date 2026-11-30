'use strict';
// RuStore: публичный web-gateway API витрины (без ключа и антибота).
// Разведка: app-reviews/rustore-research.md (сверено живым ответом 28.11.2026).
//
//   GET https://web-api.rustore.ru/v1/showcase/web/feedbacks/comments/{pkg}?limit=100&sortBy=NEW_FIRST&continuation={n}
//
// • limit обязателен, максимум 100; sortBy=NEW_FIRST — новые первыми;
// • continuation — 0-based индекс страницы (первый запрос без него);
// • конец списка: {"elements":[],"elementsCount":0} с HTTP 200 — стоп;
// • elementsCount = всего отзывов (total для метрики покрытия);
// • 400/404 — честные JSON-ошибки, не ретраить;
// • заголовки «быть похожим на сайт»: UA + Accept + Referer rustore.ru.
//
// Маппинг (rustore-research.md):
//   store_review_id = id            rating = rating
//   author = firstName (только имя) body = comment
//   review_date = commentDate (ISO UTC)  is_edited = editedAt != null
//   thumbs_up = likesCount         thumbs_down = dislikesCount
//   reply_text = devResponse       replied_at = devResponseDate
//   title/app_version/device = null (web-api не отдаёт)

const { SourceError, httpRequest, sleep } = require('./http');

const ID = 'rustore:web';
const STORE = 'rustore';
const VERSION = '2026-11-28';

const LIMIT = 100;
const SORT_BY = 'NEW_FIRST';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
  Referer: 'https://www.rustore.ru',
};

const commentsUrl = (pkg, continuation) => {
  const base = `https://web-api.rustore.ru/v1/showcase/web/feedbacks/comments/${pkg}?limit=${LIMIT}&sortBy=${SORT_BY}`;
  return continuation !== null && continuation !== undefined ? `${base}&continuation=${continuation}` : base;
};

// Канонизация одного элемента.
function mapElement(appRow, el) {
  if (!el || el.id === null || el.id === undefined) return null;
  return {
    store: STORE,
    app_key: appRow.app_key,
    store_review_id: String(el.id),
    source: ID,
    country: (appRow.country || 'RU').toUpperCase(),
    lang: 'ru',
    rating: typeof el.rating === 'number' ? el.rating : null,
    title: null, // RuStore web-api заголовок не отдаёт (capabilities: never)
    body: typeof el.comment === 'string' ? el.comment : '',
    author: typeof el.firstName === 'string' ? el.firstName : null,
    review_date: el.commentDate ? new Date(el.commentDate).toISOString() : null,
    app_version: null, // только офиц. API (tbd:rustore-official)
    device: null,
    thumbs_up: typeof el.likesCount === 'number' ? el.likesCount : 0,
    thumbs_down: typeof el.dislikesCount === 'number' ? el.dislikesCount : 0,
    reply_text: typeof el.devResponse === 'string' ? el.devResponse : null,
    replied_at: el.devResponseDate ? new Date(el.devResponseDate).toISOString() : null,
    is_edited: el.editedAt != null ? 1 : 0,
    review_url: `https://www.rustore.ru/catalog/app/${appRow.store_app_id}/reviews`,
  };
}

// Обход страниц continuation-курсором от новых к старым.
async function fetchNew(appRow, opts = {}) {
  const maxPages = opts.pages ?? 10;
  const watermark = opts.watermark || null;
  const pauseMs = (opts.config && opts.config.pauseMs) ?? 400;

  const reviews = [];
  const raw = [];
  let pagesFetched = 0;
  let stoppedBy = 'end';
  let total = null;
  let continuation = null; // первый запрос без continuation

  for (let page = 0; page < maxPages; page++) {
    const { json } = await httpRequest(
      commentsUrl(appRow.store_app_id, continuation),
      { headers: HEADERS, json: true },
      { retries: 3, timeoutMs: 20000, backoffMs: [1000, 4000, 16000] },
    );
    pagesFetched += 1;

    // Детект schema_changed: ждали {elements, continuation, elementsCount} (§7.4)
    if (!json || !Array.isArray(json.elements)) {
      throw new SourceError('schema_changed', `в ответе RuStore нет массива elements: ${JSON.stringify(json).slice(0, 150)}`);
    }
    if (typeof json.elementsCount === 'number' && json.elementsCount > 0) total = json.elementsCount;

    if (json.elements.length === 0) { stoppedBy = 'end'; break; } // стоп-сигнал скрапера

    let reachedWatermark = false;
    for (const el of json.elements) {
      const canonical = mapElement(appRow, el);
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
        raw_json: el,
      });
    }
    if (opts.onProgress) opts.onProgress(pagesFetched, reviews.length);

    // continuation в ответе = 0-based индекс СЛЕДУЮЩЕЙ страницы
    // (первый запрос без параметра → "0"; limit=10 → тоже "0" — это индекс,
    // а не смещение). Страховка при пропаже поля: индекс следующей = page.
    continuation = json.continuation !== undefined && json.continuation !== null
      ? json.continuation
      : page;
    if (reachedWatermark) { stoppedBy = 'watermark'; break; }
    if (page + 1 >= maxPages) { stoppedBy = 'pages_limit'; break; }
    await sleep(pauseMs);
  }

  if (reviews.length === 0 && stoppedBy === 'end' && (total === 0 || total === null)) {
    stoppedBy = 'empty';
  }
  return { reviews, raw, total, pagesFetched, stoppedBy };
}

module.exports = {
  id: ID,
  store: STORE,
  version: VERSION,
  status: 'ok',
  label: 'RuStore (web-api витрины)',
  fetchNew,
  mapElement,
};
