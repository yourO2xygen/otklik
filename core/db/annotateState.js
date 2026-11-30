'use strict';
// Память «вопрос был покрыт 100%» (annotate_state, fix5 S3 / Ф2).
//
// Модель: после завершения sync-цикла (или по требованию — POST
// /api/annotate/refresh) сервер фиксирует покрытие каждого вопроса.
//   взвод: вопрос покрыт полностью (min по items == всем отзывам) →
//     was_full=1, checked_at=now — это ТОЧКА ОТСЧЁТА «новых неразмеченных»;
//   после доразметки следующий refresh снова взводит was_full=1 с новой датой
//     (checked_at двигается только вместе с полным покрытием).
// Вопрос, который БЫЛ was_full=1, но покрытие упало, здесь НЕ сбрасывается:
// «былое 100%» остаётся точкой отсчёта, а новые дыры видит getAnnotateGaps
// (countNewGaps по first_seen_at >= checked_at). Никакой авторазметки —
// только детект; запуск разметки всегда через confirm человека (P1.7).

const { nowIso, withTransaction } = require('./util');
const { countNewGaps } = require('./annotations');

// Пересчитать покрытие активных вопросов и обновить annotate_state.
// Покрытие — та же формула, что у GET /api/questions: актуальные аннотации
// (text_hash совпал, item_version = текущая), min по items вопроса.
// Возвращает {checked, armed}: checked — рассмотрено вопросов, armed —
// покрытых полностью прямо сейчас.
function refreshAnnotateState(db) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM reviews').get().n;
  const rows = db.prepare(
    `SELECT q.id AS question_id,
            (SELECT COUNT(*) FROM question_items i WHERE i.question_id = q.id) AS required_items,
            COALESCE((
              SELECT MIN(cnt) FROM (
                SELECT COUNT(DISTINCT a.review_id) AS cnt
                FROM annotations a
                JOIN reviews r ON r.id = a.review_id
                JOIN question_items i2 ON i2.question_id = q.id AND i2.item_key = a.item_key
                WHERE a.question_id = q.id AND a.item_version = q.version AND a.text_hash = r.text_hash
                GROUP BY i2.item_key
              )
            ), 0) AS covered
     FROM questions q
     WHERE q.active = 1`
  ).all();

  const upsert = db.prepare(
    `INSERT INTO annotate_state (question_id, was_full, covered, total, checked_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (question_id) DO UPDATE SET
       was_full    = MAX(annotate_state.was_full, excluded.was_full),
       covered     = excluded.covered,
       total       = excluded.total,
       checked_at  = CASE WHEN excluded.was_full = 1 THEN excluded.checked_at
                          ELSE annotate_state.checked_at END`
  );

  let armed = 0;
  withTransaction(db, () => {
    for (const row of rows) {
      const full = total > 0 && row.required_items > 0 && row.covered === total;
      if (full) armed += 1;
      upsert.run(row.question_id, full ? 1 : 0, row.covered, total, nowIso());
    }
  });
  return { checked: rows.length, armed };
}

// Вопросы с «новыми неразмеченными»: был was_full=1 (точка отсчёта checked_at),
// но с тех пор появились отзывы без актуальной разметки. Агрегированно:
// вопрос → сколько новых отзывов в дырах + сумма + оценка цены доразметки.
// estimateFn(question_ids) передаёт сервер (annotate.estimate), чтобы этот
// слой не зависел от LLM-конфига. Разметку НИКТО здесь не запускает.
function getAnnotateGaps(db, { estimateFn } = {}) {
  const states = db.prepare('SELECT * FROM annotate_state WHERE was_full = 1').all();
  const gaps = [];
  let totalNew = 0;
  for (const st of states) {
    const q = db
      .prepare('SELECT id, key, title, active FROM questions WHERE id = ?')
      .get(st.question_id);
    if (!q || !q.active) continue; // удалённый/выключенный вопрос не интересует
    const n = (countNewGaps(db, st.checked_at, [q.id]).get(q.id)) || 0;
    if (n > 0) {
      gaps.push({
        question_id: q.id,
        question_key: q.key,
        title: q.title,
        new_missing: n,
        checked_at: st.checked_at,
      });
      totalNew += n;
    }
  }
  gaps.sort((a, b) => b.new_missing - a.new_missing || a.question_id - b.question_id);
  const estimate = estimateFn
    ? estimateFn(gaps.map((g) => g.question_id))
    : null;
  return { gaps, total_new_missing: totalNew, ...(estimate ? { estimate } : {}) };
}

module.exports = { refreshAnnotateState, getAnnotateGaps };
