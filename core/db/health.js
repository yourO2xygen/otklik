'use strict';
// Здоровье источников (source_health): фиксация успехов/ошибок адаптеров.
// Таксономия ошибок (§7.4): rate_limited | schema_changed | auth_failed |
// network | empty | not_found. После 3 ошибок подряд источник помечается broken.

const { nowIso, withTransaction, val } = require('./util');

// Успешный обход источника: статус ok, счётчик ошибок обнуляется.
// last_error не затираем — храним историю последней проблемы.
function recordSourceOk(db, source) {
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO source_health (source, status, last_ok_at, consecutive_errors)
       VALUES (?, 'ok', ?, 0)
       ON CONFLICT (source) DO UPDATE SET
         status = 'ok',
         last_ok_at = excluded.last_ok_at,
         consecutive_errors = 0`
    ).run(source, nowIso());
  });
}

// Ошибка источника с кодом таксономии и сообщением. 3 ошибки подряд → broken
// (баннер на главной дашборда; сам код хранится в last_error).
function recordSourceError(db, source, code, message = null) {
  withTransaction(db, () => {
    const prev = db
      .prepare('SELECT consecutive_errors FROM source_health WHERE source = ?')
      .get(source);
    const consecutive = (prev ? prev.consecutive_errors : 0) + 1;
    const status = consecutive >= 3 ? 'broken' : String(code ?? 'error');
    db.prepare(
      `INSERT INTO source_health (source, status, last_error_at, last_error, consecutive_errors)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (source) DO UPDATE SET
         status = excluded.status,
         last_error_at = excluded.last_error_at,
         last_error = excluded.last_error,
         consecutive_errors = excluded.consecutive_errors`
    ).run(source, status, nowIso(), `${code ?? 'error'}: ${message ?? ''}`.trim(), consecutive);
  });
}

// Все записи о здоровье (источники с проблемами — первыми).
function getHealth(db) {
  return db
    .prepare(
      `SELECT * FROM source_health
       ORDER BY CASE status WHEN 'ok' THEN 1 ELSE 0 END, source`
    )
    .all();
}

module.exports = { recordSourceOk, recordSourceError, getHealth };
