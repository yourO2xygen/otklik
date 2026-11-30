'use strict';
// Прогоны подборок (selection_runs, selection_matches): исполнение TS-правила
// детерминированно фиксирует, какие отзывы попали в прогон. Diff двух прогонов —
// «повторяющиеся vs новые темы» из ТЗ.

const { nowIso, withTransaction, val, toJson } = require('./util');

// Колоночная миграция (fix4 С4, паттерн P0.4 как apps.hidden): колонка
// params_snapshot_json появляется на живых базах лениво и идемпотентно.
// Заодно ensured индекс по selection_id (fix4 С6: last_run одним JOIN).
let snapshotColChecked = null;
function ensureRunsSchema(db) {
  if (snapshotColChecked === db) return; // уже мигрировали эту БД
  try {
    db.exec('ALTER TABLE selection_runs ADD COLUMN params_snapshot_json TEXT');
  } catch (e) {
    // колонка уже есть — нормальный путь повторных запусков («duplicate column
    // name») и свежих БД, где колонка уже в schema.sql
  }
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_selection_runs_selection ON selection_runs (selection_id)');
  } catch (e) { /* индекс уже есть или таблицы ещё нет — не критично */ }
  snapshotColChecked = db;
}

// Создать прогон подборки. params_snapshot — правила прогона (объект или
// готовая JSON-строка, fix4 С4); null у старых вызовов = честное «неизвестно».
// Возвращает id.
function createRun(db, selection_id, run_date = null, params_snapshot = null) {
  if (selection_id === undefined || selection_id === null) {
    throw new Error('createRun: selection_id обязателен');
  }
  ensureRunsSchema(db);
  return withTransaction(db, () => {
    const r = db
      .prepare(
        'INSERT INTO selection_runs (selection_id, run_date, params_snapshot_json) VALUES (?, ?, ?)'
      )
      .run(selection_id, val(run_date) ?? nowIso(), toJson(params_snapshot));
    return Number(r.lastInsertRowid);
  });
}

// Зафиксировать счётчики прогона: matched_count (найдено), scanned_count
// (просмотрено — покрытие), report_path (где лежит отчёт).
function setRunCounts(db, run_id, matched_count, scanned_count, report_path = null) {
  db.prepare(
    'UPDATE selection_runs SET matched_count = ?, scanned_count = ?, report_path = ? WHERE id = ?'
  ).run(val(matched_count), val(scanned_count), val(report_path), run_id);
}

// Добавить отзывы в прогон (массив review_id, один батч-инсерт в транзакции,
// дубликаты игнорируются — PK (run_id, review_id)).
function addMatches(db, run_id, review_ids) {
  const ids = (review_ids ?? []).map(Number);
  if (!ids.length) return 0;
  withTransaction(db, () => {
    const stmt = db.prepare(
      'INSERT INTO selection_matches (run_id, review_id) VALUES (?, ?) ON CONFLICT DO NOTHING'
    );
    for (const review_id of ids) stmt.run(run_id, review_id);
  });
  return ids.length;
}

// Отзывы прогона (полные строки reviews, свежие сверху).
function getRunMatches(db, run_id) {
  return db
    .prepare(
      `SELECT r.* FROM selection_matches m
       JOIN reviews r ON r.id = m.review_id
       WHERE m.run_id = ?
       ORDER BY r.review_date DESC, r.id DESC`
    )
    .all(run_id);
}

// Сравнение двух прогонов: {both, onlyA, onlyB} — множества review_id.
// both — повторяющиеся (попали в оба прогона), onlyB — новые относительно A.
function diffRuns(db, runA, runB) {
  const idsA = new Set(
    db.prepare('SELECT review_id FROM selection_matches WHERE run_id = ?').all(runA).map((r) => r.review_id)
  );
  const idsB = new Set(
    db.prepare('SELECT review_id FROM selection_matches WHERE run_id = ?').all(runB).map((r) => r.review_id)
  );
  const both = [...idsB].filter((id) => idsA.has(id)).sort((x, y) => x - y);
  const onlyA = [...idsA].filter((id) => !idsB.has(id)).sort((x, y) => x - y);
  const onlyB = [...idsB].filter((id) => !idsA.has(id)).sort((x, y) => x - y);
  return { both, onlyA, onlyB };
}

module.exports = { createRun, setRunCounts, addMatches, getRunMatches, diffRuns, ensureRunsSchema };
