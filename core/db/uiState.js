'use strict';
// Состояние дашборда (ui_state): снапшоты экранов, чтобы агент продолжал работу
// в чате даже при выключенном сервере (§2.19).

const { nowIso, val, toJson } = require('./util');

// Записать снапшот экрана. view: overview|reviews|questions|selection|compare|settings.
// stateObj — объект (сериализуется) или готовая JSON-строка. Возвращает id.
function pushSnapshot(db, view, stateObj) {
  if (!view) throw new Error('pushSnapshot: view обязателен');
  const r = db
    .prepare('INSERT INTO ui_state (view, state_json, created_at) VALUES (?, ?, ?)')
    .run(view, toJson(stateObj) ?? '{}', nowIso());
  return Number(r.lastInsertRowid);
}

// Последний снапшот (или null). state_json уже распарсен в .state.
function lastSnapshot(db) {
  const row = db
    .prepare('SELECT * FROM ui_state ORDER BY id DESC LIMIT 1')
    .get();
  if (!row) return null;
  let state = null;
  try { state = JSON.parse(row.state_json); } catch (_) { state = null; }
  return { id: row.id, view: row.view, state, created_at: row.created_at };
}

module.exports = { pushSnapshot, lastSnapshot };
