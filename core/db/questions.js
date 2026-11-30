'use strict';
// Вопросы разметки (questions, question_items): пользовательский вопрос =
// 1..3 jev-вопроса (items). Любая правка вопроса или его items → version+1 →
// переразметка только этого вопроса (§2.9). item_version в annotations
// ссылается на версию вопроса на момент разметки.

const { nowIso, withTransaction, val, toJson } = require('./util');

// Каноническая строка для сравнения JSON-полей (объект или строка → единый вид)
function canonJson(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

// Вставка/обновление одного item. Возвращает true, если контент изменился.
function applyItem(db, questionId, { item_key, jev_type, instructions, criteria_json }) {
  if (!item_key || !jev_type || !instructions) {
    throw new Error(`upsertItem: обязательны item_key, jev_type, instructions (вопрос ${questionId})`);
  }
  if (!['noul', 'choice', 'score'].includes(jev_type)) {
    throw new Error(`upsertItem: неизвестный jev_type "${jev_type}" (допустимы noul|choice|score)`);
  }
  const criteria = canonJson(criteria_json);
  const existing = db
    .prepare('SELECT * FROM question_items WHERE question_id = ? AND item_key = ?')
    .get(questionId, item_key);
  const r = db
    .prepare(
      `INSERT INTO question_items (question_id, item_key, jev_type, instructions, criteria_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (question_id, item_key) DO UPDATE SET
         jev_type       = excluded.jev_type,
         instructions   = excluded.instructions,
         criteria_json  = excluded.criteria_json`
    )
    .run(questionId, item_key, jev_type, instructions, criteria);
  const changed =
    !existing ||
    existing.jev_type !== jev_type ||
    existing.instructions !== instructions ||
    (existing.criteria_json ?? null) !== criteria;
  return { id: Number(r.lastInsertRowid), changed };
}

// Пересчитать версию вопроса: version+1 при изменении + updated_at.
function bumpVersion(db, questionId) {
  db.prepare('UPDATE questions SET version = version + 1, updated_at = ? WHERE id = ?')
    .run(nowIso(), questionId);
}

// Создать/обновить вопрос по key. Поля: layer ('base'|'user'), title,
// description, examples_json (объект или строка), min_confidence, active,
// items (опционально: массив {item_key, jev_type, instructions, criteria_json} —
// при наличии заменяет весь набор items).
// Возвращает {id, key, version, changed}: changed=true → версия увеличена,
// старые аннотации (item_version < version) автоматически неактуальны.
function upsertQuestion(db, q) {
  if (!q.key || !q.title) throw new Error('upsertQuestion: обязательны key и title');
  return withTransaction(db, () => {
    const ts = nowIso();
    const existing = db.prepare('SELECT * FROM questions WHERE key = ?').get(q.key);

    if (!existing) {
      const r = db
        .prepare(
          `INSERT INTO questions (key, layer, title, description, examples_json, min_confidence, active, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          q.key, val(q.layer) ?? 'user', q.title, val(q.description),
          canonJson(q.examples_json), val(q.min_confidence) ?? 0.6,
          val(q.active ?? true), ts, ts
        );
      const id = Number(r.lastInsertRowid);
      if (Array.isArray(q.items)) {
        for (const item of q.items) applyItem(db, id, item);
      }
      return { id, key: q.key, version: 1, changed: true };
    }

    // Сравниваем поля вопроса с существующими
    // active: undefined = «не трогать» (сид base-слоя не должен воскрешать
    // выключенный пользователем base-вопрос при рестарте сервера и не должен
    // зря поднимать version).
    // ВАЖНО: active не входит в расчёт changed — активность влияет только на
    // область будущих прогонов, валидность уже размеченного не меняет, поэтому
    // переключение активности (из списка или из модалки) НЕ поднимает version
    // и не запускает переразметку.
    const keepActive = q.active === undefined;
    const newFields = {
      layer: val(q.layer) ?? 'user',
      title: q.title,
      description: val(q.description),
      examples_json: canonJson(q.examples_json),
      min_confidence: val(q.min_confidence) ?? 0.6,
      active: keepActive ? Number(existing.active) : val(q.active ?? true),
    };
    let changed =
      existing.layer !== newFields.layer ||
      existing.title !== newFields.title ||
      (existing.description ?? null) !== newFields.description ||
      (existing.examples_json ?? null) !== newFields.examples_json ||
      Number(existing.min_confidence) !== Number(newFields.min_confidence);

    // Полный набор items передан → сверяем и заменяем целиком
    if (Array.isArray(q.items)) {
      const existingItems = db
        .prepare('SELECT item_key, jev_type, instructions, criteria_json FROM question_items WHERE question_id = ?')
        .all(existing.id);
      const existingMap = new Map(existingItems.map((i) => [i.item_key, i]));
      const newKeys = new Set(q.items.map((i) => i.item_key));
      // удалённые items — тоже изменение
      for (const key of existingMap.keys()) if (!newKeys.has(key)) changed = true;
      for (const item of q.items) {
        const prev = existingMap.get(item.item_key);
        if (
          !prev ||
          prev.jev_type !== item.jev_type ||
          prev.instructions !== item.instructions ||
          (prev.criteria_json ?? null) !== canonJson(item.criteria_json)
        ) {
          changed = true;
        }
      }
    }

    const version = changed ? existing.version + 1 : existing.version;
    db.prepare(
      `UPDATE questions SET layer = ?, title = ?, description = ?, examples_json = ?,
       min_confidence = ?, active = ?, version = ?, updated_at = ? WHERE id = ?`
    ).run(
      newFields.layer, newFields.title, newFields.description, newFields.examples_json,
      newFields.min_confidence, newFields.active, version, ts, existing.id
    );

    if (Array.isArray(q.items)) {
      // заменяем набор: удаляем не вошедшие, обновляем/вставляем остальные
      const newKeys = new Set(q.items.map((i) => i.item_key));
      for (const key of existingMapKeys(db, existing.id)) {
        if (!newKeys.has(key)) {
          db.prepare('DELETE FROM question_items WHERE question_id = ? AND item_key = ?')
            .run(existing.id, key);
        }
      }
      for (const item of q.items) applyItem(db, existing.id, item);
    }

    return { id: existing.id, key: q.key, version, changed };
  });
}

function existingMapKeys(db, questionId) {
  return db
    .prepare('SELECT item_key FROM question_items WHERE question_id = ?')
    .all(questionId)
    .map((r) => r.item_key);
}

// Обновить/добавить один item вопроса. Если контент item изменился —
// версия вопроса автоматически +1. Возвращает {id, changed}.
function upsertItem(db, questionId, item) {
  return withTransaction(db, () => {
    const res = applyItem(db, questionId, item);
    if (res.changed) bumpVersion(db, questionId);
    return res;
  });
}

// Список вопросов. Фильтры: {layer: 'base'|'user', active: true|false}.
// Каждый вопрос со счётчиком items.
function listQuestions(db, { layer, active } = {}) {
  const conds = [];
  const params = [];
  if (layer) { conds.push('q.layer = ?'); params.push(layer); }
  if (active !== undefined && active !== null) { conds.push('q.active = ?'); params.push(val(active)); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db
    .prepare(
      `SELECT q.*, (SELECT COUNT(*) FROM question_items i WHERE i.question_id = q.id) AS items_count
       FROM questions q ${where} ORDER BY q.layer, q.key`
    )
    .all(...params);
}

// Вопрос со всеми items (по числовому id или по key). null, если не найден.
function getQuestionWithItems(db, idOrKey) {
  const q =
    typeof idOrKey === 'number' || /^\d+$/.test(String(idOrKey))
      ? db.prepare('SELECT * FROM questions WHERE id = ?').get(Number(idOrKey))
      : db.prepare('SELECT * FROM questions WHERE key = ?').get(String(idOrKey));
  if (!q) return null;
  const items = db
    .prepare('SELECT * FROM question_items WHERE question_id = ? ORDER BY id')
    .all(q.id);
  return { ...q, items };
}

module.exports = { upsertQuestion, upsertItem, listQuestions, getQuestionWithItems };
