'use strict';
// core/agent/env.js — корень скилла, подключение к БД, токен LLM.
//
// Node-замена python/otklik/db.py + ошибки из errors.py: агент пишет один
// скрипт `require('<корень>/core/agent')` и работает без настройки —
// корень определяется по положению модуля (core/agent → корень скилла),
// БД — как в cli.js (env OTKLIK_DB > config.json db > <корень>/reviews.db).
//
// Подключения:
//   connect(path?, {readOnly}) — открытое руками (openDb: WAL, busy_timeout,
//     FK); readOnly — DatabaseSync с readOnly:true (смоук живой БД, без
//     мутаций: PRAGMA journal_mode на ro-подключении невозможен, поэтому
//     только busy_timeout + foreign_keys);
//   setDb(db) / closeDb() — «окружающее» соединение для функций без явного db
//     (удобство одного скрипта: otk.snapshot() без передачи соединения);
//   defaultDb() — ленивое открытие по умолчанию (тем, кто вызвал функцию
//     без db; открывается через openDb, как это делает cli.js).
//
// Env: OTKLIK_ROOT (корень скилла), OTKLIK_DB (путь к БД — копия/тесты).
// Токен: бутстрап core/env (каскад env → ELIZA_TOKEN → .env → opencode.json)
// выполняется один раз при загрузке модуля — как в cli.js.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { openDb } = require('../db');
const envBootstrap = require('../env');

class OtklikError extends Error {} // не найден корень/БД, неверные аргументы
class OtklikCliError extends OtklikError {} // мутация упала (совместимость имён)

// --- корень скилла ---------------------------------------------------------------

// Корень: env OTKLIK_ROOT (проверяем, что там cli.js) или положение модуля.
function findRoot(explicit) {
  const cand = explicit || process.env.OTKLIK_ROOT || null;
  if (cand) {
    const p = path.resolve(String(cand));
    if (fs.existsSync(path.join(p, 'cli.js'))) return p;
    throw new OtklikError(`OTKLIK_ROOT=${cand}: cli.js не найден в этом каталоге`);
  }
  const p = path.resolve(__dirname, '..', '..'); // core/agent → корень скилла
  if (fs.existsSync(path.join(p, 'cli.js'))) return p;
  throw new OtklikError(
    'Не найден корень скилла «Отклик» (каталог с cli.js). Задайте env OTKLIK_ROOT=/путь/к/otklik.'
  );
}

const ROOT = findRoot();

// config.json корня (кэш на процесс; как loadConfig в cli.js).
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  } catch (_) {
    return { db: 'reviews.db' };
  }
}

// --- БД ---------------------------------------------------------------------------

// Путь к reviews.db: явный аргумент > env OTKLIK_DB > config.db > <корень>/reviews.db.
function dbPath(explicit) {
  if (explicit) return path.resolve(String(explicit));
  if (process.env.OTKLIK_DB) return path.resolve(process.env.OTKLIK_DB);
  const config = loadConfig();
  return path.resolve(ROOT, (config && config.db) || 'reviews.db');
}

// Открыть соединение. readOnly=true — только чтение (смоук живой БД без
// мутаций); иначе openDb из core/db (WAL, busy_timeout, FK, миграции).
function connect(dbFilePath, { readOnly = false } = {}) {
  const p = dbPath(dbFilePath);
  if (readOnly) {
    if (!fs.existsSync(p)) {
      throw new OtklikError(
        `БД не найдена: ${p}. Выполните в каталоге скилла \`node cli.js status\` (создаст схему) либо проверьте OTKLIK_DB/OTKLIK_ROOT.`
      );
    }
    const db = new DatabaseSync(p, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
    return db;
  }
  return openDb(p); // создаёт каталог/схему при отсутствии
}

// «Окружающее» соединение (для функций без явного db).
let ambientDb = null;

function defaultDb() {
  if (!ambientDb) ambientDb = connect();
  return ambientDb;
}

function setDb(db) {
  if (ambientDb && ambientDb !== db) {
    try { ambientDb.close(); } catch (_) { /* уже закрыто */ }
  }
  ambientDb = db || null;
  return ambientDb;
}

function closeDb() {
  if (ambientDb) {
    try { ambientDb.close(); } catch (_) { /* уже закрыто */ }
  }
  ambientDb = null;
}

// db из опций вызова: передано — используем, нет — окружающее/по умолчанию.
function dbOf(opts) {
  const db = opts && opts.db !== undefined ? opts.db : null;
  return db || defaultDb();
}

// --- сырой SQL (путь агента, если готовой функции нет) ------------------------------

// ⚠ считая что-то по annotations вручную, ВСЕГДА фильтруй актуальность:
// JOIN reviews r ON r.id = a.review_id AND a.text_hash = r.text_hash
// (без этого в счёт попадают устаревшие аннотации изменившихся отзывов);
// дедуп конфликтов: primary > fallback, затем свежее (см. actual_annotations).

// SELECT -> массив строк.
function q(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

// SELECT одной строки -> объект | null.
function one(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return row === undefined ? null : row;
}

// SELECT одного значения (первая колонка первой строки).
function scalar(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  if (row === undefined || row === null) return null;
  return Object.values(row)[0];
}

// --- токен LLM --------------------------------------------------------------------

// Бутстрап каскада токена — один раз на процесс (как в cli.js при старте).
const BOOTSTRAP = envBootstrap.bootstrap(ROOT, loadConfig().providers);

// Имя env-переменной токена (apiKeyEnv провайдера jev из config.json).
function tokenEnvName() {
  const config = loadConfig();
  return (((config.providers || {}).jev || {}).apiKeyEnv) || 'ELIZA_API_TOKEN';
}

// Токен обязателен до сетевых мутаций (разметка/цитаты/выводы) — как
// requireApiToken в cli.js. Бросает OtklikError с подсказкой.
function requireApiToken() {
  const envName = tokenEnvName();
  const token = process.env[envName];
  if (!token) {
    throw new OtklikError(
      `нет ${envName} — спроси токен у пользователя и сохрани: node cli.js token --set <ТОКЕН> (обычно начинается с y1__); в Платоне токен часто уже в opencode.json и подхватывается сам`
    );
  }
  return token;
}

module.exports = {
  OtklikError,
  OtklikCliError,
  ROOT,
  findRoot,
  loadConfig,
  dbPath,
  connect,
  defaultDb,
  setDb,
  closeDb,
  dbOf,
  q,
  one,
  scalar,
  bootstrap: BOOTSTRAP,
  tokenEnvName,
  requireApiToken,
};
