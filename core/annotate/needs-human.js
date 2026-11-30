'use strict';
// Очередь needs_human (§8 «Качество и needs_human»): актуальные аннотации,
// у которых confidence ниже минималки своего вопроса (questions.min_confidence).
// Попадают и аннотации фоллбэка deepseek без confidence (NULL) — уверенность
// не измерена, отдавать человеку на проверку безопаснее, чем молча доверять.
//
// «Актуальная» аннотация — та же семантика, что в core/db/annotations.js
// (getActualAnnotations): text_hash совпадает с текущим текстом отзыва,
// приоритет primary > fallback, затем свежее.

// Отзывы с «сомнительными» аннотациями. Фильтры: {app_key?, question_id?,
// layer?, limit=100}. Возвращает строки:
// {review_id, app_key, store, rating, title, body, review_date,
//  question_id, question_key, question_title, layer, min_confidence,
//  confidence, model, model_role, item_key, value_json}
// — сортировка: самые сомнительные сверху (confidence ASC, NULL — первыми).
function getNeedsHuman(db, { app_key, question_id, layer, limit = 100 } = {}) {
  const conds = [];
  const params = [];
  if (app_key) { conds.push('r.app_key = ?'); params.push(app_key); }
  if (question_id) { conds.push('a.question_id = ?'); params.push(question_id); }
  if (layer) { conds.push('q.layer = ?'); params.push(layer); }
  const where = conds.length ? `AND ${conds.join(' AND ')}` : '';

  return db
    .prepare(
      `WITH ranked AS (
         SELECT a.*,
                ROW_NUMBER() OVER (
                  PARTITION BY a.review_id, a.question_id, a.item_key
                  ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                           a.created_at DESC, a.id DESC
                ) AS rn
         FROM annotations a
         JOIN reviews r ON r.id = a.review_id
         WHERE a.text_hash = r.text_hash
       )
       SELECT r.id AS review_id, r.app_key, r.store, r.rating, r.title, r.body,
              r.review_date,
              q.id AS question_id, q.key AS question_key, q.title AS question_title,
              q.layer AS layer, q.min_confidence,
              a.item_key, a.confidence, a.model, a.model_role, a.value_json,
              a.item_version
       FROM ranked a
       JOIN questions q ON q.id = a.question_id
       JOIN reviews r ON r.id = a.review_id
       WHERE a.rn = 1
         AND (a.confidence IS NULL OR a.confidence < q.min_confidence)
         ${where}
       ORDER BY (a.confidence IS NULL) DESC, a.confidence ASC, r.review_date DESC
       LIMIT ?`
    )
    .all(...params, Number.isFinite(limit) ? limit : 100);
}

module.exports = { getNeedsHuman };
