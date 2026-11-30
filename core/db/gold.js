'use strict';
// Gold-разметка (gold_labels): мини-эталон 50–100 отзывов × 2–3 вопроса,
// размечает пользователь. Метрика = per-question precision — доля совпадений
// актуальных аннотаций с gold (формализация «80+%» из ТЗ).

const { nowIso, withTransaction, val } = require('./util');
const { getActualAnnotations } = require('./annotations');
const { normalizeText } = require('./normalize');

// Поставить/обновить gold-метку: значение value сравнивается с ответом любого
// item вопроса (см. precisionPerQuestion). labeled_by — кто разметил.
function setGoldLabel(db, review_id, question_id, value, labeled_by = null) {
  if (review_id === undefined || question_id === undefined || value === undefined || value === null) {
    throw new Error('setGoldLabel: обязательны review_id, question_id, value');
  }
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO gold_labels (review_id, question_id, value, labeled_by, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (review_id, question_id) DO UPDATE SET
         value     = excluded.value,
         labeled_by = excluded.labeled_by`
    ).run(review_id, question_id, String(value), val(labeled_by), nowIso());
  });
}

// Все gold-метки (или по одному вопросу).
function getGold(db, questionId = null) {
  return questionId !== null && questionId !== undefined
    ? db.prepare('SELECT * FROM gold_labels WHERE question_id = ? ORDER BY review_id').all(questionId)
    : db.prepare('SELECT * FROM gold_labels ORDER BY question_id, review_id').all();
}

// Строковое представление ответа item для сравнения с gold:
// choice → имя варианта, noul → 'true'/'false' (порог 0.5), score → округление.
function answerToString(valueJson) {
  let v;
  try { v = JSON.parse(valueJson); } catch (_) { return null; }
  if (v === null || typeof v !== 'object') return null;
  if (v.choice !== undefined && v.choice !== null) return String(v.choice);
  if (v.noul !== undefined && v.noul !== null) return Number(v.noul) >= 0.5 ? 'true' : 'false';
  if (v.score !== undefined && v.score !== null) return String(Math.round(Number(v.score)));
  return null;
}

// Precision по вопросам: для каждой gold-метки берём актуальные аннотации
// (хэш совпал, primary > fallback, свежее); совпадение = gold.value равна
// ответу хотя бы одного item вопроса. Возвращает массив:
// {question_id, key, title, gold_count, matched, precision}
// (precision = null, если gold нет; вопросы без gold не возвращаются).
function precisionPerQuestion(db) {
  const questions = db.prepare('SELECT id, key, title FROM questions').all();
  const gold = getGold(db);
  const byQuestion = new Map(questions.map((q) => [q.id, { ...q, gold_count: 0, matched: 0 }]));

  for (const g of gold) {
    const agg = byQuestion.get(g.question_id);
    if (!agg) continue; // вопрос удалён — gold осиротел
    agg.gold_count += 1;
    const actual = getActualAnnotations(db, g.review_id, g.question_id);
    const hit = actual.some((a) => {
      const answer = answerToString(a.value_json);
      return answer !== null && normalizeText(answer) === normalizeText(g.value);
    });
    if (hit) agg.matched += 1;
  }

  return [...byQuestion.values()]
    .filter((q) => q.gold_count > 0)
    .map((q) => ({
      question_id: q.id,
      key: q.key,
      title: q.title,
      gold_count: q.gold_count,
      matched: q.matched,
      precision: q.gold_count ? q.matched / q.gold_count : null,
    }));
}

// --- выборка/импорт TSV (общее для cli.js и core/agent/ops.js) -----------------

// Детерминированная выборка отзывов для РУЧНОЙ разметки (seed по question_key):
// на каждый вопрос — свои отзывы, порядок псевдослучайный, но устойчивый.
// questions — ключи или числовые ids (неизвестный — ошибка). Возвращает
// {lines: [строки TSV с шапкой], resolved: [вопросы]} — файл пишет вызывающий.
function goldSampleLines(db, { questions = [], per = 50, app_key = null } = {}) {
  if (!Array.isArray(questions) || !questions.length) {
    throw new Error('goldSampleLines: укажите questions (ключи/ids вопросов)');
  }
  if (!(Number.isInteger(per) && per >= 1 && per <= 200)) {
    throw new Error('goldSampleLines: per должен быть 1..200');
  }
  const qByKeys = db.prepare('SELECT * FROM questions').all();
  const resolved = [];
  for (const k of questions) {
    const q = qByKeys.find((x) => x.key === k || String(x.id) === String(k));
    if (!q) throw new Error(`вопрос «${k}» не найден`);
    resolved.push(q);
  }
  // на каждый вопрос — свои отзывы (солёный детерминизм: hash ключа)
  const lines = ['review_id\tquestion_key\tquestion_title\tvalue\trating\tdate\ttext'];
  for (const q of resolved) {
    const seed = [...q.key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 100000, 7);
    const rows = db
      .prepare(
        `SELECT id, rating, review_date, COALESCE(r.title || '. ' || r.body, title, body, '') AS text
         FROM reviews r ${app_key ? 'WHERE r.app_key = ?' : ''}
         ORDER BY ((r.id * 1103515245 + ${seed}) % 2147483647) LIMIT ?`
      )
      .all(...(app_key ? [String(app_key)] : []), per);
    for (const r of rows) {
      lines.push(
        [
          r.id,
          q.key,
          q.title.replace(/\t/g, ' '),
          '',
          r.rating,
          String(r.review_date || '').slice(0, 10),
          (r.text || '').replace(/\t|\n/g, ' ').slice(0, 400),
        ].join('\t')
      );
    }
  }
  return { lines, resolved };
}

// Импорт размеченного TSV (колонки review_id, question_key, value) в
// gold_labels. Возвращает {imported, skipped: [описания]}. Файл читает
// вызывающий (передайте текст файла в tsv).
function goldImportTsv(db, tsv, { labeledBy = 'cli-gold' } = {}) {
  const rows = String(tsv || '').split(/\r?\n/).filter((l) => l.trim());
  const head = rows.shift().split('\t');
  const iId = head.indexOf('review_id');
  const iQ = head.indexOf('question_key');
  const iV = head.indexOf('value');
  if (iId < 0 || iQ < 0 || iV < 0) throw new Error('ожидались колонки review_id, question_key, value');
  const qByKeys = db.prepare('SELECT * FROM questions').all();
  let imported = 0;
  const skipped = [];
  for (const line of rows) {
    const c = line.split('\t');
    const id = Number(c[iId]);
    const qk = c[iQ];
    const v = (c[iV] || '').trim();
    if (!Number.isInteger(id) || id <= 0 || !qk || !v) {
      skipped.push(line.slice(0, 60));
      continue;
    }
    const q = qByKeys.find((x) => x.key === qk || String(x.id) === qk);
    if (!q) {
      skipped.push(qk);
      continue;
    }
    setGoldLabel(db, id, q.id, v, labeledBy);
    imported += 1;
  }
  return { imported, skipped };
}

module.exports = { setGoldLabel, getGold, precisionPerQuestion, answerToString, goldSampleLines, goldImportTsv };
