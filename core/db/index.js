'use strict';
// Открытие и инициализация БД «Отклик».
// Только Node stdlib: node:sqlite, node:path, node:fs.

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

// Накат схемы: если основной таблицы нет — исполняем schema.sql целиком.
// Все DDL в schema.sql — IF NOT EXISTS, повторный накат идемпотентен и
// самовосстанавливается после прерванного первого применения.
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

function openDb(dbPath) {
  // Создаём родительский каталог, если БД лежит не в корне скилл-пакета
  const dir = path.dirname(path.resolve(dbPath));
  if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(dbPath);

  // Режим и гигиена совместного доступа (CLI + сервер): WAL, таймаут на блокировку, FK
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  const hasSchema = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apps'")
    .get();
  if (!hasSchema) {
    db.exec(SCHEMA_SQL);
  }

  // fix5 (S1–S4, паттерн P0.4): идемпотентные миграции живых БД — колонка
  // jobs.result_json + таблицы annotate_state / app_settings. Свежие БД уже
  // получают их из schema.sql, здесь дописываются только старые; повторные
  // запуски безопасны (ADD COLUMN под try, CREATE — IF NOT EXISTS).
  try {
    db.exec('ALTER TABLE jobs ADD COLUMN result_json TEXT');
  } catch (e) { /* колонка уже есть — нормальный путь */ }
  db.exec(
    `CREATE TABLE IF NOT EXISTS annotate_state (
       question_id INTEGER PRIMARY KEY REFERENCES questions(id),
       was_full    INTEGER NOT NULL DEFAULT 0,
       covered     INTEGER, total INTEGER,
       checked_at  TEXT NOT NULL
     )`
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS app_settings (
       key        TEXT PRIMARY KEY,
       value_json TEXT NOT NULL
     )`
  );
  return db;
}

module.exports = { openDb };
