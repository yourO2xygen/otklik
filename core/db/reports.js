'use strict';
// Отчёты (reports): реестр сгенерированных файлов (md/csv) по прогонам подборок.
// Сам текст отчёта собирает core/report/report.js — здесь только учёт строк.

const { nowIso, withTransaction, val } = require('./util');

// Зарегистрировать отчёт: {run_id (опц.), kind ('md'|'csv'), path}.
// Возвращает id записи.
function addReport(db, { run_id, kind, path }) {
  if (!kind || !path) throw new Error('addReport: обязательны kind и path');
  return withTransaction(db, () => {
    const r = db
      .prepare('INSERT INTO reports (run_id, kind, path, created_at) VALUES (?, ?, ?, ?)')
      .run(val(run_id), kind, path, nowIso());
    return Number(r.lastInsertRowid);
  });
}

// Список отчётов (свежие сверху). {run_id} — только по прогону.
function listReports(db, { run_id } = {}) {
  return run_id !== null && run_id !== undefined
    ? db.prepare('SELECT * FROM reports WHERE run_id = ? ORDER BY id DESC').all(run_id)
    : db.prepare('SELECT * FROM reports ORDER BY id DESC').all();
}

// Один отчёт (или null).
function getReport(db, id) {
  return db.prepare('SELECT * FROM reports WHERE id = ?').get(id) || null;
}

module.exports = { addReport, listReports, getReport };
