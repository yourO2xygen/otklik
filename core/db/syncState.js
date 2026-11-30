'use strict';
// Инкрементальная синхронизация (sync_state): watermark на
// (app_key, store, country) — повторные обходы забирают только новое.

const { nowIso, withTransaction, val } = require('./util');

// Текущее состояние синка (или null).
function get(db, app_key, store, country = 'RU') {
  return (
    db
      .prepare('SELECT * FROM sync_state WHERE app_key = ? AND store = ? AND country = ?')
      .get(app_key, store, country) || null
  );
}

// Сохранить/обновить состояние. Поля: watermark, last_run_at, last_status,
// last_total (неуказанные не меняются; last_run_at по умолчанию — сейчас).
function set(db, app_key, store, country = 'RU', { watermark, last_run_at, last_status, last_total } = {}) {
  withTransaction(db, () => {
    const prev = get(db, app_key, store, country);
    db.prepare(
      `INSERT INTO sync_state (app_key, store, country, watermark, last_run_at, last_status, last_total)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_key, store, country) DO UPDATE SET
         watermark    = COALESCE(excluded.watermark, sync_state.watermark),
         last_run_at  = excluded.last_run_at,
         last_status  = excluded.last_status,
         last_total   = excluded.last_total`
    ).run(
      app_key, store, country,
      val(watermark) !== null ? val(watermark) : prev ? prev.watermark : null,
      val(last_run_at) ?? nowIso(),
      val(last_status) ?? (prev ? prev.last_status : null),
      val(last_total) !== null ? val(last_total) : prev ? prev.last_total : null
    );
  });
}

module.exports = { get, set };
