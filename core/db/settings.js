'use strict';
// Настройки приложения (app_settings, fix5 S4): key → value_json.
// UI не правит config.json (файл статичен для сборки) — пишет сюда; сервер
// перечитывает настройки каждым тиком, перезапуск не нужен.

const { withTransaction, toJson } = require('./util');

// Известные ключи (фронт и сервер договорились о них)
const KEYS = {
  AUTO_SYNC_ENABLED: 'auto_sync_enabled',        // true|false — тумблер авто-синка
  AUTO_SYNC_INTERVAL_MIN: 'auto_sync_interval_min', // минуты (дефолт 30)
};

// Значение ключа (распарсенный JSON) или null, если ключа нет.
function getSetting(db, key) {
  const row = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key);
  if (!row) return null;
  try {
    return JSON.parse(row.value_json);
  } catch (e) {
    return null;
  }
}

// Сохранить ключ (значение — любой сериализуемый объект/скаляр).
function setSetting(db, key, value) {
  const json = toJson(value);
  if (json === null) throw new Error(`setSetting: значение ключа "${key}" не сериализуется`);
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO app_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`
    ).run(key, json);
  });
}

// Все настройки одним объектом (для GET /api/settings: «сырой» слой).
function listSettings(db) {
  const out = {};
  db.prepare('SELECT key, value_json FROM app_settings').all().forEach((row) => {
    try {
      out[row.key] = JSON.parse(row.value_json);
    } catch (e) {
      out[row.key] = null;
    }
  });
  return out;
}

module.exports = { KEYS, getSetting, setSetting, listSettings };
