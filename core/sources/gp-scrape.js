'use strict';
// Google Play: скрап внутреннего batchexecute-транспорта (rpcid oCPfdb).
// Референс: app-reviews/fetch-reviews.js; формат сверен живым ответом
// 28.11.2026 (ru.yandex.music, hl=ru&gl=ru) — см. core/docs/endpoints.md.
//
// Индексы массива отзыва (r) в parsed[0]:
//   r[0]  review_id (UUID)
//   r[1]  [author, [аватар…]]
//   r[2]  rating (1..5)
//   r[4]  текст отзыва
//   r[5]  [unix_sec, nanos] — дата отзыва
//   r[6]  thumbs_up (лайки; дизлайков GP раздельно не отдаёт)
//   r[7]  [имя разработчика, текст ответа, [unix_sec, nanos]] — ответ разработчика
//   r[10] версия приложения (reviewCreatedVersion)
//   r[12] ML-теги Google (vaf_*) — в raw оставляем, не анализируем
// Сортировка: новые первыми (sort=2 в теле запроса). ~20 отзывов/страница,
// пагинация continuation-токеном (parsed[1][1]).

const { SourceError, httpRequest, sleep } = require('./http');

const ID = 'gp:scrape';
const STORE = 'google_play';
const VERSION = '2026-11-28';

const BASE_URL = 'https://play.google.com/_/PlayStoreUi/data/batchexecute';
const HEADERS = { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' };

// Один запрос-страница. paging: [20] | [20, null, continuationToken].
async function fetchPage(storeAppId, { lang = 'ru', country = 'ru', token = null }) {
  const paging = token ? [20, null, token] : [20];
  // [null, [sort=2 (новые первыми), 2, paging, null, [..9 nulls..]], [pkg, 7]]
  const req = [null, [2, 2, paging, null, [null, null, null, null, null, null, null, null, null]], [storeAppId, 7]];
  const body = 'f.req=' + encodeURIComponent(JSON.stringify([[['oCPfdb', JSON.stringify(req), null, 'generic']]]));

  const { text } = await httpRequest(
    `${BASE_URL}?rpcids=oCPfdb&hl=${lang}&gl=${country}`,
    { method: 'POST', headers: HEADERS, body },
    { retries: 3, timeoutMs: 20000 },
  );

  // Детект schema_changed: wrb.fr нет → формат ответа изменился (§7.4)
  const line = text.split('\n').find((l) => l.includes('wrb.fr'));
  if (!line) throw new SourceError('schema_changed', 'в ответе batchexecute нет wrb.fr');

  let envelope;
  try { envelope = JSON.parse(line); } catch (err) {
    throw new SourceError('schema_changed', `wrb.fr не парсится как JSON: ${err.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(envelope[0][2]); } catch (err) {
    throw new SourceError('schema_changed', `внутренняя полезная нагрузка не парсится: ${err.message}`);
  }

  const rows = parsed[0] || [];
  const nextToken = parsed[1] && parsed[1][1] ? parsed[1][1] : null;
  return { rows, nextToken };
}

// Канонизация одной строки ответа.
function mapReview(appRow, r) {
  const reviewId = r[0];
  if (!reviewId) return null;
  const dateSec = Array.isArray(r[5]) ? r[5][0] : null;
  const reviewDate = dateSec ? new Date(dateSec * 1000).toISOString() : null;

  // Ответ разработчика: r[7] = [имя, текст, [unix_sec, nanos]]
  let replyText = null;
  let repliedAt = null;
  if (Array.isArray(r[7])) {
    replyText = typeof r[7][1] === 'string' ? r[7][1] : null;
    const replySec = Array.isArray(r[7][2]) ? r[7][2][0] : null;
    repliedAt = replySec ? new Date(replySec * 1000).toISOString() : null;
  }

  return {
    store: STORE,
    app_key: appRow.app_key,
    store_review_id: String(reviewId),
    source: ID,
    country: (appRow.country || 'RU').toUpperCase(),
    lang: 'ru',
    rating: typeof r[2] === 'number' ? r[2] : null,
    title: null, // GP batchexecute заголовок не отдаёт (capabilities: never)
    body: typeof r[4] === 'string' ? r[4] : '',
    author: Array.isArray(r[1]) && typeof r[1][0] === 'string' ? r[1][0] : null,
    review_date: reviewDate,
    app_version: typeof r[10] === 'string' ? r[10] : null,
    device: null, // GP device не отдаёт (capabilities: never)
    thumbs_up: typeof r[6] === 'number' ? r[6] : 0,
    thumbs_down: 0, // раздельно не отдаёт
    reply_text: replyText,
    replied_at: repliedAt,
    is_edited: 0, // GP правки не отдаёт (capabilities: never)
    review_url: `https://play.google.com/store/apps/details?id=${appRow.store_app_id}&reviewId=${reviewId}`,
  };
}

// Обход страниц от новых к старым до: watermark / лимита страниц / конца списка.
async function fetchNew(appRow, opts = {}) {
  const maxPages = opts.pages ?? 10;
  const watermark = opts.watermark || null;
  const pauseMs = (opts.config && opts.config.pauseMs) ?? 300;

  const reviews = [];
  const raw = [];
  let pagesFetched = 0;
  let stoppedBy = 'end';
  let token = null;

  for (let page = 0; page < maxPages; page++) {
    const { rows, nextToken } = await fetchPage(appRow.store_app_id, {
      lang: 'ru', country: 'ru', token,
    });
    pagesFetched += 1;

    let reachedWatermark = false;
    for (const r of rows) {
      const canonical = mapReview(appRow, r);
      if (!canonical) continue;
      // Инкрементальность: отзывы строго старше watermark не нужны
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
        raw_json: r, // сырую строку batchexecute храним как есть
      });
    }

    token = nextToken;
    if (opts.onProgress) opts.onProgress(pagesFetched, reviews.length);
    if (reachedWatermark) { stoppedBy = 'watermark'; break; }
    if (!token || rows.length === 0) { stoppedBy = 'end'; break; }
    if (page + 1 >= maxPages) { stoppedBy = 'pages_limit'; break; }
    await sleep(pauseMs); // бережёмся от rate-limit (§7.1)
  }

  if (pagesFetched === 1 && reviews.length === 0 && stoppedBy === 'end') {
    // У приложения просто нет отзывов — это не ошибка, но сигнализируем
    stoppedBy = 'empty';
  }
  // GP total отзывов не отдаёт (capabilities: never) → total не возвращаем
  return { reviews, raw, total: null, pagesFetched, stoppedBy };
}

module.exports = {
  id: ID,
  store: STORE,
  version: VERSION,
  status: 'ok',
  label: 'Google Play (batchexecute oCPfdb)',
  fetchNew,
  fetchPage, // для живой диагностики (test-sources / разведка)
  mapReview,
};
