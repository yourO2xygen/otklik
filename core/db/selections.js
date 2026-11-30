'use strict';
// Подборки (selections): сохранённые правила отбора — ядро воспроизводимости ТЗ.
// {вопрос своими словами, TS-правило (QueryApi, api_version), параметры,
// overrides include/exclude, версии вопросов}.

const { nowIso, withTransaction, val, toJson, fromJson } = require('./util');

// Создать подборку. params_json/overrides_json — объекты или готовые JSON-строки.
// api_version обязателен — правило исполняется только совместимым QueryApi.
// Возвращает id.
function createSelection(db, { name, question_text, params_json, overrides_json, ts_code, api_version }) {
  if (!name || !question_text || api_version === undefined || api_version === null) {
    throw new Error('createSelection: обязательны name, question_text, api_version');
  }
  if (toJson(params_json) === null) {
    throw new Error('createSelection: params_json обязателен');
  }
  const ts = nowIso();
  return withTransaction(db, () => {
    const r = db
      .prepare(
        `INSERT INTO selections (name, question_text, params_json, overrides_json, ts_code, api_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(name, question_text, toJson(params_json), toJson(overrides_json), val(ts_code), api_version, ts, ts);
    return Number(r.lastInsertRowid);
  });
}

// Обновить поля подборки (name, question_text, params_json, overrides_json,
// ts_code, api_version); неуказанные не меняются. updated_at обновляется.
function updateSelection(db, id, fields = {}) {
  const sets = [];
  const params = [];
  const map = {
    name: (v) => [String(v)],
    question_text: (v) => [String(v)],
    params_json: (v) => [toJson(v)],
    overrides_json: (v) => [toJson(v)],
    ts_code: (v) => [val(v)],
    api_version: (v) => [String(v)],
  };
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const [bound] = map[field](value);
    sets.push(`${field} = ?`);
    params.push(bound);
  }
  if (!sets.length) return getSelection(db, id);
  withTransaction(db, () => {
    sets.push('updated_at = ?');
    params.push(nowIso(), id);
    db.prepare(`UPDATE selections SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  });
  return getSelection(db, id);
}

// Все подборки (свежие сверху). overrides_json/params_json распарсены в .params/.overrides.
// fix4 С6: последним одним JOIN достаём последний и предыдущий прогон —
// last_run {id, run_date, matched_count} | null и prev_matched_count | null
// (для «Δ к прошлому выпуску» без N+1 запросов).
function listSelections(db) {
  return db
    .prepare(
      `SELECT s.*,
              lr.id AS lr_id, lr.run_date AS lr_run_date, lr.matched_count AS lr_matched_count,
              lr.prev_matched_count AS lr_prev_matched_count
       FROM selections s
       LEFT JOIN (
         SELECT selection_id, id, run_date, matched_count,
                LEAD(matched_count) OVER (PARTITION BY selection_id ORDER BY id DESC) AS prev_matched_count,
                ROW_NUMBER() OVER (PARTITION BY selection_id ORDER BY id DESC) AS rn
         FROM selection_runs
       ) lr ON lr.selection_id = s.id AND lr.rn = 1
       ORDER BY s.updated_at DESC, s.id DESC`
    )
    .all()
    .map((row) => {
      const { lr_id, lr_run_date, lr_matched_count, lr_prev_matched_count, ...rest } = row;
      return {
        ...rest,
        params: fromJson(rest.params_json),
        overrides: fromJson(rest.overrides_json),
        last_run: lr_id === null || lr_id === undefined
          ? null
          : { id: lr_id, run_date: lr_run_date, matched_count: lr_matched_count },
        prev_matched_count: lr_prev_matched_count ?? null,
      };
    });
}

// Одна подборка (или null), с распарсенными params/overrides.
function getSelection(db, id) {
  const row = db.prepare('SELECT * FROM selections WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, params: fromJson(row.params_json), overrides: fromJson(row.overrides_json) };
}

// fix4 С2: каскадное удаление подборки. FK без CASCADE — чистим руками, в
// порядке зависимостей, одной транзакцией: matches → quotes → reports → runs
// → selections. Записи отчётов удаляем, ФАЙЛЫ отчётов на диске не трогаем
// (report_path остаётся в истории джоб; принято в брифе fix4 §5.3).
// Возвращает {deleted: true, runs, matches, quotes, reports} или null, если
// подборки нет.
function deleteSelection(db, id) {
  const sel = getSelection(db, id);
  if (!sel) return null;
  return withTransaction(db, () => {
    const runIds = db
      .prepare('SELECT id FROM selection_runs WHERE selection_id = ?')
      .all(id)
      .map((r) => r.id);
    const inRuns = runIds.length ? `run_id IN (${runIds.map(() => '?').join(', ')})` : '1 = 0';
    const matches = runIds.length
      ? db.prepare(`SELECT COUNT(*) AS n FROM selection_matches WHERE ${inRuns}`).get(...runIds).n
      : 0;
    const quotes = db.prepare(`SELECT COUNT(*) AS n FROM quotes WHERE ${inRuns}`).get(...runIds).n;
    const reports = db.prepare(`SELECT COUNT(*) AS n FROM reports WHERE ${inRuns}`).get(...runIds).n;
    if (runIds.length) {
      db.prepare(`DELETE FROM selection_matches WHERE ${inRuns}`).run(...runIds);
      db.prepare(`DELETE FROM quotes WHERE ${inRuns}`).run(...runIds);
      db.prepare(`DELETE FROM reports WHERE ${inRuns}`).run(...runIds);
    }
    db.prepare('DELETE FROM selection_runs WHERE selection_id = ?').run(id);
    db.prepare('DELETE FROM selections WHERE id = ?').run(id);
    return { deleted: true, runs: runIds.length, matches, quotes, reports };
  });
}

module.exports = { createSelection, updateSelection, listSelections, getSelection, deleteSelection };
