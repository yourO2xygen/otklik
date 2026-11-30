'use strict';
// Аннотации (annotations): трассировка «модель → ответ → цена», кэш по text_hash.
// «Актуальная» аннотация = text_hash совпадает с reviews.text_hash +
// приоритет model_role primary > fallback, затем свежее (created_at).
// Ядро чекпоинт-логики: джоба profile = «закрыть дыры» (getMissingProfiles),
// падение → рестарт продолжает с дыр, ничего не размечается дважды.

const { nowIso, withTransaction, val, toJson } = require('./util');

// Записать/перезаписать аннотацию. Конфликтный ключ:
// (review_id, question_id, item_key, item_version, model) — повторная разметка
// того же item той же моделью перезаписывает строку и делает её «свежее».
// a = { review_id, question_id, item_key, item_version, text_hash, model,
//       model_role, value_json, confidence, validated, request_id, elapsed_ms, cost }
// Возвращает {id, inserted}.
function upsertAnnotation(db, a) {
  const required = ['review_id', 'question_id', 'item_key', 'item_version', 'text_hash', 'model', 'model_role'];
  for (const f of required) {
    if (a[f] === undefined || a[f] === null) throw new Error(`upsertAnnotation: обязательное поле ${f}`);
  }
  if (!['primary', 'fallback'].includes(a.model_role)) {
    throw new Error(`upsertAnnotation: model_role должен быть primary|fallback, получено "${a.model_role}"`);
  }
  const valueJSON = toJson(a.value_json);
  if (valueJSON === null) throw new Error('upsertAnnotation: value_json обязателен');

  return withTransaction(db, () => {
    const existing = db
      .prepare(
        'SELECT id FROM annotations WHERE review_id = ? AND question_id = ? AND item_key = ? AND item_version = ? AND model = ?'
      )
      .get(a.review_id, a.question_id, a.item_key, a.item_version, a.model);
    const r = db
      .prepare(
        `INSERT INTO annotations (
           review_id, question_id, item_key, item_version, text_hash, model, model_role,
           value_json, confidence, validated, request_id, elapsed_ms, cost, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (review_id, question_id, item_key, item_version, model) DO UPDATE SET
           text_hash  = excluded.text_hash,
           model_role = excluded.model_role,
           value_json = excluded.value_json,
           confidence = excluded.confidence,
           validated  = excluded.validated,
           request_id = excluded.request_id,
           elapsed_ms = excluded.elapsed_ms,
           cost       = excluded.cost,
           created_at = excluded.created_at`
      )
      .run(
        a.review_id, a.question_id, a.item_key, a.item_version, a.text_hash, a.model, a.model_role,
        valueJSON, val(a.confidence), val(a.validated), val(a.request_id), val(a.elapsed_ms),
        val(a.cost), nowIso()
      );
    return { id: Number(r.lastInsertRowid), inserted: !existing };
  });
}

// Актуальные аннотации одного отзыва (или одного вопроса отзыва):
// text_hash совпадает с текущим текстом отзыва; из конфликтующих ролей/моделей
// берётся primary, при равенстве — самая свежая. Возвращает массив строк
// (по одной на question_id+item_key), отсортирован по question_id, item_key.
function getActualAnnotations(db, reviewId, questionId = null) {
  const cond = questionId !== null && questionId !== undefined ? 'AND a.question_id = ?' : '';
  const params = cond ? [reviewId, questionId] : [reviewId];
  return db
    .prepare(
      `WITH ranked AS (
         SELECT a.*,
                ROW_NUMBER() OVER (
                  PARTITION BY a.question_id, a.item_key
                  ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                           a.created_at DESC, a.id DESC
                ) AS rn
         FROM annotations a
         JOIN reviews r ON r.id = a.review_id
         WHERE a.review_id = ? AND a.text_hash = r.text_hash ${cond}
       )
       SELECT * FROM ranked WHERE rn = 1 ORDER BY question_id, item_key`
    )
    .all(...params);
}

// Отзывы без полного покрытия актуальными аннотациями — «дыры» для джобы profile.
// Область: app_key (опционально); вопросы: явный список question_ids или все
// активные. Дыра = хотя бы один item области вопросов не покрыт аннотацией с
// совпадающими text_hash и текущей версией вопроса (item_version).
// since (fix5 S3) — optional ISO-дата: только отзывы с first_seen_at >= since
// (детект «новых неразмеченных» после последней проверки annotate_state).
// Возвращает строки отзывов + covered_items/required_items, свежие сверху.
// Идемпотентно: когда дыр нет — пустой массив.
function getMissingProfiles(db, { app_key, question_ids, limit = 100, offset = 0, since } = {}) {
  // Область вопросов: явные ids или все активные
  const scopeConds = [];
  const scopeParams = [];
  if (Array.isArray(question_ids) && question_ids.length) {
    scopeConds.push(`q.id IN (${question_ids.map(() => '?').join(', ')})`);
    scopeParams.push(...question_ids);
  } else {
    scopeConds.push('q.active = 1');
  }

  // Нет items в области → профилировать нечего
  const requiredItems = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM question_items i JOIN questions q ON q.id = i.question_id
       WHERE ${scopeConds.join(' AND ')}`
    )
    .get(...scopeParams).n;
  if (!requiredItems) return [];

  const appCond = app_key ? 'AND r.app_key = ?' : '';
  const appParams = app_key ? [app_key] : [];

  const sinceCond = since ? 'AND r.first_seen_at >= ?' : '';
  const sinceParams = since ? [since] : [];

  return db
    .prepare(
      `WITH scope AS (
         SELECT q.id AS question_id, q.version FROM questions q WHERE ${scopeConds.join(' AND ')}
       ),
       items AS (
         SELECT i.question_id, i.item_key
         FROM question_items i JOIN scope s ON s.question_id = i.question_id
       ),
       covered AS (
         -- аннотации, актуальные прямо сейчас: хэш совпал, версия текущая
         SELECT DISTINCT a.review_id, a.question_id, a.item_key
         FROM annotations a
         JOIN scope s  ON s.question_id = a.question_id
         JOIN items it ON it.question_id = a.question_id AND it.item_key = a.item_key
         JOIN reviews r ON r.id = a.review_id
         WHERE a.item_version = s.version AND a.text_hash = r.text_hash
       ),
       per_review AS (
         SELECT review_id, COUNT(*) AS covered FROM covered GROUP BY review_id
       )
       SELECT r.*,
              COALESCE(pr.covered, 0) AS covered_items,
              (SELECT COUNT(*) FROM items) AS required_items
       FROM reviews r
       LEFT JOIN per_review pr ON pr.review_id = r.id
       WHERE COALESCE(pr.covered, 0) < (SELECT COUNT(*) FROM items) ${appCond} ${sinceCond}
       ORDER BY r.review_date DESC, r.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...scopeParams, ...appParams, ...sinceParams, limit, offset);
}


// Число НОВЫХ отзывов (first_seen_at >= since) без полного покрытия вопросом —
// для детекта «по вопросам, которые были 100%, появились новые неразмеченные»
// (fix5 S3, Ф2). Та же CTE-формула покрытия, что у getMissingProfiles (без
// дублирования логики), но срез по новым отзывам → O(новых), а не O(корпуса).
// Возвращает Map(question_id → n).
function countNewGaps(db, since, question_ids) {
  if (!since) throw new Error('countNewGaps: since обязателен (ISO-дата последней проверки)');
  const scopeConds = [];
  const scopeParams = [];
  if (Array.isArray(question_ids) && question_ids.length) {
    scopeConds.push(`q.id IN (${question_ids.map(() => '?').join(', ')})`);
    scopeParams.push(...question_ids);
  } else {
    scopeConds.push('q.active = 1');
  }
  // Нет items в области → дыр по определению нет
  const requiredItems = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM question_items i JOIN questions q ON q.id = i.question_id
       WHERE ${scopeConds.join(' AND ')}`
    )
    .get(...scopeParams).n;
  if (!requiredItems) return new Map();

  const rows = db
    .prepare(
      `WITH scope AS (
         SELECT q.id AS question_id, q.version FROM questions q WHERE ${scopeConds.join(' AND ')}
       ),
       items AS (
         SELECT i.question_id, i.item_key
         FROM question_items i JOIN scope s ON s.question_id = i.question_id
       ),
       covered AS (
         SELECT DISTINCT a.review_id, a.question_id, a.item_key
         FROM annotations a
         JOIN scope s  ON s.question_id = a.question_id
         JOIN items it ON it.question_id = a.question_id AND it.item_key = a.item_key
         JOIN reviews r ON r.id = a.review_id
         WHERE a.item_version = s.version AND a.text_hash = r.text_hash
       )
       SELECT s.question_id AS question_id, COUNT(*) AS n
       FROM reviews r JOIN scope s
       WHERE r.first_seen_at >= ?
         AND (SELECT COUNT(*) FROM covered c WHERE c.review_id = r.id AND c.question_id = s.question_id)
             < (SELECT COUNT(*) FROM items i WHERE i.question_id = s.question_id)
       GROUP BY s.question_id`
    )
    .all(...scopeParams, since);
  return new Map(rows.map((row) => [row.question_id, row.n]));
}

module.exports = { upsertAnnotation, getActualAnnotations, getMissingProfiles, countNewGaps };
