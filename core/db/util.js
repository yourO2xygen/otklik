'use strict';
// Общие помощники слоя БД: время в ISO 8601 UTC, короткие транзакции,
// приведение JS-значений к типам, которые принимает node:sqlite.

const nowIso = () => new Date().toISOString();

// Короткая транзакция. Писатель один (сервер или CLI), вложенность запрещена:
// withTransaction нельзя вызывать внутри другой withTransaction.
function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) { /* соединение уже размотано */ }
    throw err;
  }
}

// null вместо undefined; булевы → 0/1 (node:sqlite их не биндит).
function val(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

// JSON-поле: объект/массив → строка, null/undefined → null, строка → как есть.
function toJson(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

function fromJson(s, fallback = null) {
  if (s === null || s === undefined || s === '') return fallback;
  try { return JSON.parse(s); } catch (_) { return fallback; }
}

module.exports = { nowIso, withTransaction, val, toJson, fromJson };
