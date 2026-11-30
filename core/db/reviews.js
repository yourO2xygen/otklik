'use strict';
// Отзывы: сырьё (reviews_raw), канонические отзывы (reviews) с UPSERT-детектом
// изменений, выборка с полнотекстовым поиском (reviews_fts) и статистика.

const { nowIso, withTransaction, val, toJson } = require('./util');
const { normalizeText, textHash } = require('./normalize');

// --- Сырьё ------------------------------------------------------------------

// Сохранить/перезаписать сырой ответ адаптера (raw_json пишем всегда — §2.7).
// raw_json: объект/массив сериализуется, строка сохраняется как есть.
function saveRaw(db, { store, store_app_id, store_review_id, source, adapter_version, raw_json, fetched_at }) {
  if (!store || !store_app_id || !store_review_id || !source || !adapter_version) {
    throw new Error('saveRaw: обязательны store, store_app_id, store_review_id, source, adapter_version');
  }
  const raw = toJson(raw_json ?? null);
  if (raw === null) throw new Error('saveRaw: raw_json обязателен');
  db.prepare(
    `INSERT INTO reviews_raw (store, store_app_id, store_review_id, source, adapter_version, raw_json, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (store, store_app_id, store_review_id) DO UPDATE SET
       source          = excluded.source,
       adapter_version = excluded.adapter_version,
       raw_json        = excluded.raw_json,
       fetched_at      = excluded.fetched_at`
  ).run(store, store_app_id, store_review_id, source, adapter_version, raw, val(fetched_at) ?? nowIso());
}

// --- Канонические отзывы ----------------------------------------------------

// ВАЖНО: text_hash считается по body (нормализованному). Правка title хэш не
// меняет — аннотации остаются актуальными, т.к. модель размечает текст отзыва.
// Изменение body → новый text_hash → старые аннотации автоматически
// «неактуальны» и отзыв попадает в getMissingProfiles (переразметка).

// UPSERT по (store, app_key, store_review_id). Если body изменился —
// is_edited=1 и text_hash пересчитывается (старые аннотации теряют актуальность).
// Возвращает: 'inserted' | 'updated' | 'changed_text'.
function upsertReview(db, c) {
  if (!c.store || !c.app_key || !c.store_review_id) {
    throw new Error('upsertReview: обязательны store, app_key, store_review_id');
  }
  if (c.rating !== null && c.rating !== undefined) {
    const r = Number(c.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) throw new Error(`upsertReview: rating должен быть 1..5, получено ${c.rating}`);
  }

  const hash = textHash(c.body ?? '');
  const ts = nowIso();
  // «Только оценка» — вычисляем, если вызывающий не задал явно
  const ratingOnly =
    c.is_rating_only !== undefined && c.is_rating_only !== null
      ? val(c.is_rating_only)
      : (normalizeText(c.body ?? '') === '' ? 1 : 0);

  return withTransaction(db, () => {
    const old = db
      .prepare('SELECT id, text_hash, body FROM reviews WHERE store = ? AND app_key = ? AND store_review_id = ?')
      .get(c.store, c.app_key, c.store_review_id);

    db.prepare(
      `INSERT INTO reviews (
         store, app_key, store_review_id, source, country, lang, rating, title, body,
         author, review_date, app_version, device, thumbs_up, thumbs_down,
         reply_text, replied_at, is_edited, is_rating_only, text_hash, review_url,
         first_seen_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (store, app_key, store_review_id) DO UPDATE SET
         source         = excluded.source,
         country        = excluded.country,
         lang           = excluded.lang,
         rating         = excluded.rating,
         title          = excluded.title,
         body           = excluded.body,
         author         = excluded.author,
         review_date    = excluded.review_date,
         app_version    = excluded.app_version,
         device         = excluded.device,
         thumbs_up      = excluded.thumbs_up,
         thumbs_down    = excluded.thumbs_down,
         reply_text     = excluded.reply_text,
         replied_at     = excluded.replied_at,
         -- текст изменился ИЛИ источник говорит о правке → флаг (не сбрасывается)
         is_edited      = CASE WHEN reviews.text_hash IS NOT excluded.text_hash THEN 1
                               ELSE MAX(reviews.is_edited, COALESCE(excluded.is_edited, 0)) END,
         is_rating_only = excluded.is_rating_only,
         text_hash      = excluded.text_hash,
         review_url     = excluded.review_url,
         updated_at     = excluded.updated_at`
    ).run(
      c.store, c.app_key, c.store_review_id, val(c.source), val(c.country) ?? 'RU', val(c.lang),
      val(c.rating), val(c.title), val(c.body), val(c.author), val(c.review_date),
      val(c.app_version), val(c.device), val(c.thumbs_up) ?? 0, val(c.thumbs_down) ?? 0,
      val(c.reply_text), val(c.replied_at), val(c.is_edited) ?? 0, ratingOnly, hash, val(c.review_url), ts, ts
    );

    if (!old) return 'inserted';
    const oldHash = old.text_hash ?? textHash(old.body ?? '');
    return oldHash !== hash ? 'changed_text' : 'updated';
  });
}

// Отзыв по внутреннему id (или null).
function getReview(db, id) {
  return db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) || null;
}

// Выборка отзывов с фильтрами. Возвращает массив строк reviews.
// filters:
//   app_key, store, dateFrom, dateTo — обычные условия (даты — ISO 8601, сравнение строк);
//   rating — число или массив чисел (1..5);
//   q — строка FTS5 MATCH по reviews_fts (title+body, trigram: ищет и по подстрокам русского);
//   limit (по умолчанию 50), offset.
// Поле author в строках присутствует, но выше по стеку (промпты, отчёты, UI) не используется.
function getReviews(db, {
  app_key, store, dateFrom, dateTo, rating, q, limit = 50, offset = 0,
} = {}) {
  const conds = [];
  const params = [];

  if (app_key) { conds.push('r.app_key = ?'); params.push(app_key); }
  if (store) { conds.push('r.store = ?'); params.push(store); }
  if (dateFrom) { conds.push('r.review_date >= ?'); params.push(dateFrom); }
  if (dateTo) { conds.push('r.review_date <= ?'); params.push(dateTo); }
  if (rating !== null && rating !== undefined) {
    const ratings = Array.isArray(rating) ? rating : [rating];
    if (ratings.length) {
      conds.push(`r.rating IN (${ratings.map(() => '?').join(', ')})`);
      params.push(...ratings);
    }
  }

  // Полнотекстовый поиск: джойним FTS-таблицу, MATCH кладём последним условием
  let from = 'reviews r';
  if (q) {
    from = 'reviews_fts JOIN reviews r ON r.id = reviews_fts.rowid';
    conds.push('reviews_fts MATCH ?');
    params.push(q);
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const sql =
    `SELECT r.* FROM ${from} ${where} ORDER BY r.review_date DESC, r.id DESC LIMIT ? OFFSET ?`;
  params.push(Number.isFinite(limit) ? limit : 50, Number.isFinite(offset) ? offset : 0);
  return db.prepare(sql).all(...params);
}

// Счётчики по базе (или по одному приложению, если задан app_key).
// Возвращает: total, byStore, byRating, edited, ratingOnly, firstDate, lastDate,
// annotatedReviews (сколько отзывов имеют хоть одну аннотацию),
// byApp — сводка по приложениям (только в глобальном режиме).
function getStats(db, app_key = null) {
  const where = app_key ? 'WHERE r.app_key = ?' : '';
  const bind = app_key ? [app_key] : [];

  const agg = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(r.is_edited), 0) AS edited,
              COALESCE(SUM(r.is_rating_only), 0) AS ratingOnly,
              MIN(r.review_date) AS firstDate,
              MAX(r.review_date) AS lastDate
       FROM reviews r ${where}`
    )
    .get(...bind);

  const byStore = {};
  for (const row of db.prepare(`SELECT r.store AS k, COUNT(*) AS n FROM reviews r ${where} GROUP BY r.store`).all(...bind)) {
    byStore[row.k] = row.n;
  }
  const byRating = {};
  for (const row of db.prepare(`SELECT r.rating AS k, COUNT(*) AS n FROM reviews r ${where} GROUP BY r.rating ORDER BY r.rating`).all(...bind)) {
    byRating[row.k] = row.n;
  }
  const annotatedReviews = db
    .prepare(
      `SELECT COUNT(DISTINCT a.review_id) AS n
       FROM annotations a JOIN reviews r ON r.id = a.review_id ${where}`
    )
    .get(...bind).n;

  const result = {
    total: agg.total,
    byStore,
    byRating,
    edited: agg.edited,
    ratingOnly: agg.ratingOnly,
    firstDate: agg.firstDate,
    lastDate: agg.lastDate,
    annotatedReviews,
  };

  if (!app_key) {
    result.byApp = db
      .prepare(
        `SELECT r.app_key AS app_key, apps.name AS name, COUNT(*) AS total
         FROM reviews r JOIN apps ON apps.app_key = r.app_key
         GROUP BY r.app_key ORDER BY total DESC, r.app_key`
      )
      .all();
  }
  return result;
}

module.exports = { saveRaw, upsertReview, getReview, getReviews, getStats };
