'use strict';
// Ручное пополнение БД: staging-файл, собранный агентом через playwright
// (фоллбэк при поломке скрапа — PLAN.md §7.1, процедура в core/docs/manual-import.md).
//
// importStaging(db, filePath, {app_key, store}) — читает JSON-массив отзывов
// в каноническом формате (поля таблицы reviews; отсутствующие поля допустимы),
// валидирует обязательные (store_review_id, body или rating) и upsert'ит с
// source='manual:playwright', adapter_version='agent'.
//
// Поддерживаемые alias полей (playwright-выгрузки пишут по-разному):
//   id/rid → store_review_id, score → rating, text/comment → body,
//   date/updated → review_date, version → app_version, url → review_url,
//   developerReply/reply → reply_text.

const fs = require('node:fs');
const reviewsDb = require('../db/reviews');
const appsDb = require('../db/apps');

const ID = 'manual:playwright';
const VERSION = 'agent';

// Приведение записи staging-файла к каноническому формату.
// Возвращает { canonical, raw } или { error } — по одной записи, чтобы
// importStaging мог собрать все ошибки, а не падать на первой.
function mapStagingRecord(rec, app_key, store) {
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) {
    return { error: 'запись не является объектом' };
  }
  const get = (...keys) => {
    for (const k of keys) if (rec[k] !== undefined && rec[k] !== null) return rec[k];
    return null;
  };

  const storeReviewId = get('store_review_id', 'id', 'rid');
  const body = get('body', 'text', 'comment');
  const rating = get('rating', 'score');

  // Обязательные: идентификатор отзыва + (текст ИЛИ оценка) — иначе это не отзыв
  if (storeReviewId === null || String(storeReviewId).trim() === '') {
    return { error: 'нет store_review_id (или alias id/rid)' };
  }
  const bodyStr = typeof body === 'string' ? body : body === null ? '' : String(body);
  if (bodyStr.trim() === '' && (rating === null || rating === undefined)) {
    return { error: 'нет ни body, ни rating — нечего сохранять' };
  }
  if (rating !== null && rating !== undefined) {
    const r = Number(rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) {
      return { error: `rating должен быть целым 1..5, получено ${JSON.stringify(rating)}` };
    }
  }

  const dateRaw = get('review_date', 'date', 'updated');
  let reviewDate = null;
  if (dateRaw) {
    const d = new Date(dateRaw);
    reviewDate = Number.isNaN(d.getTime()) ? null : d.toISOString();
    if (!reviewDate) return { error: `review_date не парсится: ${JSON.stringify(dateRaw)}` };
  }

  const canonical = {
    store: rec.store || store,
    app_key: rec.app_key || app_key,
    store_review_id: String(storeReviewId),
    source: ID,
    country: rec.country || 'RU',
    lang: rec.lang || null,
    rating: rating === null || rating === undefined ? null : Number(rating),
    title: get('title') !== null ? String(rec.title) : null,
    body: bodyStr,
    author: get('author', 'userName', 'user') !== null ? String(get('author', 'userName', 'user')) : null,
    review_date: reviewDate,
    app_version: get('app_version', 'version') !== null ? String(get('app_version', 'version')) : null,
    device: get('device') !== null ? String(rec.device) : null,
    thumbs_up: Number(get('thumbs_up', 'likesCount') ?? 0) || 0,
    thumbs_down: Number(get('thumbs_down', 'dislikesCount') ?? 0) || 0,
    reply_text: get('reply_text', 'developerReply', 'reply') !== null ? String(get('reply_text', 'developerReply', 'reply')) : null,
    replied_at: get('replied_at') !== null ? String(rec.replied_at) : null,
    is_edited: get('is_edited') !== null ? (rec.is_edited ? 1 : 0) : 0,
    review_url: get('review_url', 'url') !== null ? String(get('review_url', 'url')) : null,
  };
  return { canonical, raw: rec };
}

// Импорт staging-файла. Возвращает {ok, imported, updated, changedText, skipped, errors}.
// Ошибки по отдельным записям НЕ валят весь импорт (собираются в errors),
// но файл, который не читается/не массив/нет app_key — бросает исключение.
function importStaging(db, filePath, { app_key, store } = {}) {
  if (!app_key) throw new Error('importStaging: обязателен app_key');
  if (!store) throw new Error('importStaging: обязателен store (google_play | app_store | rustore)');
  if (!appsDb.getApp(db, app_key)) {
    throw new Error(`importStaging: приложение "${app_key}" не найдено в apps — добавь через apps.addApp`);
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`importStaging: не читается ${filePath}: ${err.message}`);
  }
  if (!Array.isArray(data)) {
    throw new Error(`importStaging: ожидался JSON-массив, получено ${typeof data}`);
  }

  const result = { ok: true, imported: 0, updated: 0, changedText: 0, skipped: 0, errors: [] };
  for (let i = 0; i < data.length; i++) {
    const { canonical, raw, error } = mapStagingRecord(data[i], app_key, store);
    if (error) {
      result.errors.push(`запись #${i}: ${error}`);
      result.skipped += 1;
      continue;
    }
    // Сырьё пишем всегда (§2.7): пусть криво замапленное поле можно додержать из raw
    reviewsDb.saveRaw(db, {
      store: canonical.store,
      store_app_id: String(raw.store_app_id ?? canonical.store ?? ''),
      store_review_id: canonical.store_review_id,
      source: ID,
      adapter_version: VERSION,
      raw_json: raw,
    });
    const outcome = reviewsDb.upsertReview(db, { ...canonical, source: ID });
    if (outcome === 'inserted') result.imported += 1;
    else if (outcome === 'changed_text') { result.changedText += 1; result.updated += 1; }
    else result.updated += 1;
  }
  return result;
}

module.exports = {
  id: ID,
  store: null, // ручной импорт работает с любым стором
  version: VERSION,
  status: 'ok',
  label: 'Ручной импорт (playwright staging)',
  importStaging,
  mapStagingRecord,
};
