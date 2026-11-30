'use strict';
// Карточки приложений и их ID в сторах (apps, app_store_ids).

const { nowIso, withTransaction, val } = require('./util');

// Добавить/обновить карточку приложения по app_key.
// Повторный вызов обновляет имя/иконку/разработчика, но не сбрасывает added_at.
// Возвращает итоговую строку приложения.
function addApp(db, { app_key, name, icon_url, developer, source_mode = 'auto', is_default = false }) {
  if (!app_key || !name) throw new Error('addApp: обязательны app_key и name');
  // ленивая миграция: колонка hidden появляется при первом обращении
  // (upsert ниже пишет hidden=0 на конфликте, колонка обязана существовать)
  ensureHiddenColumn(db);
  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO apps (app_key, name, icon_url, developer, source_mode, is_default, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_key) DO UPDATE SET
         name       = excluded.name,
         icon_url   = COALESCE(excluded.icon_url, apps.icon_url),
         developer  = COALESCE(excluded.developer, apps.developer),
         source_mode = COALESCE(excluded.source_mode, apps.source_mode),
         is_default = MAX(apps.is_default, excluded.is_default),
         -- повторное добавление ранее скрытого (×) приложения возвращает его в UI
         hidden     = 0`
    ).run(app_key, name, val(icon_url), val(developer), val(source_mode), val(is_default), nowIso());
    return getApp(db, app_key);
  });
}

// Все приложения (по порядку добавления). Скрытые (hidden=1) не показываются
// в UI и не попадают в дефолтные срезы данных.
function listApps(db, { withHidden = false } = {}) {
  ensureHiddenColumn(db);
  return withHidden
    ? db.prepare('SELECT * FROM apps ORDER BY added_at, app_key').all()
    : db.prepare('SELECT * FROM apps WHERE (hidden IS NULL OR hidden = 0) ORDER BY added_at, app_key').all();
}

// Скрыть приложение из UI (данные и привязки остаются в БД — обратимо).
function hideApp(db, app_key) {
  ensureHiddenColumn(db);
  if (!getApp(db, app_key)) throw new Error(`hideApp: приложение "${app_key}" не найдено`);
  db.prepare('UPDATE apps SET hidden = 1 WHERE app_key = ?').run(app_key);
}

// Вернуть скрытое приложение в список.
function unhideApp(db, app_key) {
  ensureHiddenColumn(db);
  db.prepare('UPDATE apps SET hidden = 0 WHERE app_key = ?').run(app_key);
}

// Ключи нескрытых приложений (для сервера: дефолтная область данных).
function visibleAppKeys(db) {
  ensureHiddenColumn(db);
  return db.prepare('SELECT app_key FROM apps WHERE (hidden IS NULL OR hidden = 0) ORDER BY added_at, app_key').all().map((r) => r.app_key);
}

// Колоночная миграция: apps.hidden появляется лениво, на живых базах без неё.
let hiddenColChecked = null;
function ensureHiddenColumn(db) {
  if (hiddenColChecked === db) return; // уже мигрировали эту БД
  try {
    db.exec('ALTER TABLE apps ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');
  } catch (e) {
    // колонка уже есть — это нормальный путь повторных запусков
  }
  hiddenColChecked = db;
}


// Одно приложение по ключу или null.
function getApp(db, appKey) {
  return db.prepare('SELECT * FROM apps WHERE app_key = ?').get(appKey) || null;
}

// Привязать/обновить ID приложения в конкретном сторе.
function addStoreId(db, app_key, store, store_app_id, store_url = null) {
  if (!app_key || !store || !store_app_id) {
    throw new Error('addStoreId: обязательны app_key, store, store_app_id');
  }
  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO app_store_ids (app_key, store, store_app_id, store_url)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (app_key, store) DO UPDATE SET
         store_app_id = excluded.store_app_id,
         store_url    = COALESCE(excluded.store_url, app_store_ids.store_url)`
    ).run(app_key, store, store_app_id, val(store_url));
  });
}

// Все привязки сторов для приложения.
function listStoreIds(db, appKey) {
  return db
    .prepare('SELECT * FROM app_store_ids WHERE app_key = ? ORDER BY store')
    .all(appKey);
}

module.exports = { addApp, listApps, getApp, addStoreId, listStoreIds, hideApp, unhideApp, visibleAppKeys, ensureHiddenColumn };
