'use strict';
// Цитаты (quotes): дословные фрагменты отзывов, доказывающие ответ на вопрос.
// Извлекает deepseek (этап 2, точечно по подборке), валидация — нормализованная
// подстрока body (см. core/annotate/quotes.js).
// validated: 1 — дословная подстрока body (проверена);
//            2 — фоллбэк «вся цитата = весь текст отзыва»;
//            0 — не проверялась / не прошла без фоллбэка.

const { nowIso, withTransaction, val } = require('./util');

// Сохранить цитаты. Каждая: {review_id, question_id (nullable), run_id (nullable),
// quote, validated, model, request_id}. Идемпотентно: для той же пары
// (review_id, question_id, run_id) предыдущие цитаты заменяются (внутри одной
// короткой транзакции). Возвращает {saved}.
function saveQuotes(db, quotes) {
  if (!Array.isArray(quotes) || !quotes.length) return { saved: 0 };
  return withTransaction(db, () => {
    const del = db.prepare(
      'DELETE FROM quotes WHERE review_id = ? AND question_id IS ? AND run_id IS ?'
    );
    const ins = db.prepare(
      `INSERT INTO quotes (review_id, question_id, run_id, quote, validated, model, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let saved = 0;
    for (const q of quotes) {
      if (!q.review_id || !q.quote) continue; // без отзыва/текста цитаты нет
      del.run(q.review_id, val(q.question_id), val(q.run_id));
      ins.run(
        q.review_id, val(q.question_id), val(q.run_id), q.quote,
        val(q.validated) ?? 0, val(q.model), val(q.request_id), nowIso()
      );
      saved += 1;
    }
    return { saved };
  });
}

// Цитаты по фильтрам: {review_id, question_id, run_id, limit=200}.
// run_id/question_id = null допустимы (IS ?).
function getQuotes(db, { review_id, question_id, run_id, limit = 200 } = {}) {
  const conds = [];
  const params = [];
  if (review_id !== undefined && review_id !== null) { conds.push('review_id = ?'); params.push(review_id); }
  if (question_id !== undefined && question_id !== null) { conds.push('question_id = ?'); params.push(question_id); }
  if (run_id !== undefined && run_id !== null) { conds.push('run_id = ?'); params.push(run_id); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(Number.isFinite(limit) ? limit : 200);
  return db.prepare(`SELECT * FROM quotes ${where} ORDER BY review_id, question_id LIMIT ?`).all(...params);
}

module.exports = { saveQuotes, getQuotes };
