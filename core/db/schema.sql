-- ============================================================================
-- Схема БД «Отклик» (otklik) — анализ отзывов приложений из сторов.
-- SQLite, WAL. Накатывается целиком при отсутствии таблиц (core/db/index.js).
-- Все CREATE — IF NOT EXISTS: повторный накат идемпотентен.
-- Соответствует PLAN.md §6 (реализовывать точно эту схему).
-- ============================================================================

PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
-- Карточки приложений: единый ключ поверх ID в разных сторах
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS apps (
  app_key      TEXT PRIMARY KEY,             -- 'yandex-music'
  name         TEXT NOT NULL,
  icon_url     TEXT,
  developer    TEXT,
  source_mode  TEXT NOT NULL DEFAULT 'auto', -- auto | scrape | api:<source_id>
  is_default   INTEGER DEFAULT 0,
  added_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_store_ids (
  app_key      TEXT NOT NULL REFERENCES apps(app_key),
  store        TEXT NOT NULL,                -- google_play | app_store | rustore
  store_app_id TEXT NOT NULL,                -- GP/RuStore: packageName; AS: numeric id
  store_url    TEXT,
  PRIMARY KEY (app_key, store),
  UNIQUE (store, store_app_id)
);

-- ----------------------------------------------------------------------------
-- Почему поле может отсутствовать: возможности источников (не догадки)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS source_capabilities (
  source       TEXT NOT NULL,   -- 'gp:scrape' | 'as:rss' | 'as:amp' | 'rustore:web' | 'manual:playwright' | 'tbd:appfollow' ...
  field        TEXT NOT NULL,   -- 'app_version' | 'device' | 'reply_text' | ...
  availability TEXT NOT NULL,   -- available | never | partial
  note         TEXT,
  PRIMARY KEY (source, field)
);

-- ----------------------------------------------------------------------------
-- Сырьё (форматы эндпоинтов меняются — нормализацию пересчитываем из сырья)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviews_raw (
  store           TEXT NOT NULL,
  store_app_id    TEXT NOT NULL,
  store_review_id TEXT NOT NULL,
  source          TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  raw_json        TEXT NOT NULL,
  fetched_at      TEXT NOT NULL,
  PRIMARY KEY (store, store_app_id, store_review_id)
);

-- ----------------------------------------------------------------------------
-- Нормализованные отзывы (канонический формат, единый для всех источников)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviews (
  id              INTEGER PRIMARY KEY,
  store           TEXT NOT NULL,
  app_key         TEXT NOT NULL REFERENCES apps(app_key),
  store_review_id TEXT NOT NULL,
  source          TEXT NOT NULL,             -- провенанс: какой адаптер принёс
  country         TEXT DEFAULT 'RU',
  lang            TEXT,
  rating          INTEGER CHECK (rating BETWEEN 1 AND 5),
  title           TEXT,
  body            TEXT,
  author          TEXT,                      -- в LLM не уходит, в отчётах не показывается
  review_date     TEXT,                      -- ISO 8601 UTC
  app_version     TEXT,
  device          TEXT,
  thumbs_up       INTEGER DEFAULT 0,
  thumbs_down     INTEGER DEFAULT 0,
  reply_text      TEXT,
  replied_at      TEXT,
  is_edited       INTEGER DEFAULT 0,
  is_rating_only  INTEGER DEFAULT 0,
  text_hash       TEXT,                      -- нормализованный хэш текста (кэш разметки)
  review_url      TEXT,
  first_seen_at   TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (store, app_key, store_review_id)
);

CREATE INDEX IF NOT EXISTS idx_reviews_app_date ON reviews (app_key, review_date);
CREATE INDEX IF NOT EXISTS idx_reviews_store    ON reviews (store, store_review_id);

-- ----------------------------------------------------------------------------
-- Полнотекстовый поиск (ключевые слова из ТЗ; trigram для русского)
-- Внешняя таблица контента (content='reviews') + триггеры синхронизации.
-- NULL в title/body триггеры приводят к '' — FTS5 не индексирует пустое.
-- ----------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS reviews_fts USING fts5(
  title, body, content='reviews', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS reviews_fts_ai AFTER INSERT ON reviews BEGIN
  INSERT INTO reviews_fts (rowid, title, body)
  VALUES (new.id, COALESCE(new.title, ''), COALESCE(new.body, ''));
END;

CREATE TRIGGER IF NOT EXISTS reviews_fts_ad AFTER DELETE ON reviews BEGIN
  INSERT INTO reviews_fts (reviews_fts, rowid, title, body)
  VALUES ('delete', old.id, COALESCE(old.title, ''), COALESCE(old.body, ''));
END;

CREATE TRIGGER IF NOT EXISTS reviews_fts_au AFTER UPDATE ON reviews BEGIN
  INSERT INTO reviews_fts (reviews_fts, rowid, title, body)
  VALUES ('delete', old.id, COALESCE(old.title, ''), COALESCE(old.body, ''));
  INSERT INTO reviews_fts (rowid, title, body)
  VALUES (new.id, COALESCE(new.title, ''), COALESCE(new.body, ''));
END;

-- ----------------------------------------------------------------------------
-- Инкрементальная синхронизация
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_state (
  app_key TEXT NOT NULL, store TEXT NOT NULL, country TEXT DEFAULT 'RU',
  watermark TEXT, last_run_at TEXT, last_status TEXT, last_total INTEGER,
  PRIMARY KEY (app_key, store, country)
);

-- ----------------------------------------------------------------------------
-- Джобы (исполняет сервер; агент ставит и читает)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,          -- sync | profile | quotes | selection_run | report | catalog_preview
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued|running|paused|done|failed|cancelled|cancel_requested
  progress_done INTEGER DEFAULT 0, progress_total INTEGER DEFAULT 0,
  error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  priority INTEGER NOT NULL DEFAULT 0,   -- больше = раньше (P2.9): sync > profile/прогоны
  result_json TEXT                      -- fix5 S1: итог обработчика (sync: added/…, profile: annotated/total, report: path)
);

-- миграция P2.9: у старых БД нет колонки priority

-- ----------------------------------------------------------------------------
-- Память «вопрос был покрыт 100%» (fix5 Ф2/S3): точка отсчёта checked_at —
-- «новые неразмеченные» = отзывы с first_seen_at >= checked_at без разметки.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS annotate_state (
  question_id INTEGER PRIMARY KEY REFERENCES questions(id),
  was_full    INTEGER NOT NULL DEFAULT 0,  -- 1 = на последней проверке покрыт 100%
  covered     INTEGER,                     -- фиксация покрытия на момент проверки
  total       INTEGER,
  checked_at  TEXT NOT NULL
);

-- ----------------------------------------------------------------------------
-- Настройки приложения поверх config.json (fix5 S4): UI не правит файл —
-- пишет сюда; сервер перечитывает каждый тик (без перезапуска).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,   -- 'auto_sync_enabled' | 'auto_sync_interval_min' | …
  value_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status, id);

-- ----------------------------------------------------------------------------
-- Здоровье источников (проблемы — на главную дашборда; тихие статусы — в настройки)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS source_health (
  source TEXT PRIMARY KEY, status TEXT, last_ok_at TEXT, last_error_at TEXT,
  last_error TEXT, consecutive_errors INTEGER DEFAULT 0
);

-- ----------------------------------------------------------------------------
-- Вопросы: пользовательский вопрос = 1..3 jev-вопроса (items)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  key           TEXT UNIQUE NOT NULL,        -- 'login-after-device-change'
  layer         TEXT NOT NULL DEFAULT 'user',-- 'base' | 'user'
  title         TEXT NOT NULL,               -- «Жалобы на вход после смены телефона»
  description   TEXT,
  examples_json TEXT,                        -- few-shot / краевые кейсы ТЗ
  min_confidence REAL DEFAULT 0.6,
  active        INTEGER DEFAULT 1,
  version       INTEGER NOT NULL DEFAULT 1,  -- любая правка → version+1 → переразметка только этого
  created_at    TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS question_items (
  id INTEGER PRIMARY KEY,
  question_id  INTEGER NOT NULL REFERENCES questions(id),
  item_key     TEXT NOT NULL,                -- 'relevant' | 'sentiment' | 'severity' | ...
  jev_type     TEXT NOT NULL,                -- noul | choice | score
  instructions TEXT NOT NULL,
  criteria_json TEXT,
  UNIQUE (question_id, item_key)
);

-- ----------------------------------------------------------------------------
-- Аннотации: трассировка «модель → ответ → цена»; актуальность по text_hash
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS annotations (
  id INTEGER PRIMARY KEY,
  review_id     INTEGER NOT NULL REFERENCES reviews(id),
  question_id   INTEGER NOT NULL REFERENCES questions(id),
  item_key      TEXT NOT NULL,
  item_version  INTEGER NOT NULL,
  text_hash     TEXT NOT NULL,               -- аннотация валидна только для этого текста
  model         TEXT NOT NULL,               -- 'diffusiongemma-jev' | 'deepseek-v4-flash'
  model_role    TEXT NOT NULL,               -- primary | fallback
  value_json    TEXT NOT NULL,               -- {"choice":...}|{"noul":...}|{"score":...}
  confidence    REAL,
  validated     INTEGER,
  request_id    TEXT, elapsed_ms INTEGER, cost REAL,   -- из конверта шлюза
  created_at    TEXT NOT NULL,
  UNIQUE (review_id, question_id, item_key, item_version, model)
);

CREATE INDEX IF NOT EXISTS idx_annotations_review ON annotations (review_id, question_id);
-- «Актуальная» аннотация: совпадение text_hash + приоритет primary > fallback,
-- затем свежее — реализуется запросом в core/db/annotations.js (getActualAnnotations).

-- ----------------------------------------------------------------------------
-- Цитаты (этап 2, deepseek — только по отобранным отзывам)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES reviews(id),
  question_id INTEGER, run_id INTEGER,
  quote TEXT NOT NULL,
  validated INTEGER,                         -- нормализованная подстрока body
  model TEXT, request_id TEXT, created_at TEXT NOT NULL
);

-- ----------------------------------------------------------------------------
-- Gold-разметка (мини-эталон для точности из ТЗ)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gold_labels (
  review_id INTEGER NOT NULL, question_id INTEGER NOT NULL,
  value TEXT NOT NULL, labeled_by TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (review_id, question_id)
);

-- ----------------------------------------------------------------------------
-- Подборки: сохранённые правила отбора (ядро воспроизводимости ТЗ)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS selections (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  question_text TEXT NOT NULL,               -- вопрос пользователя своими словами
  params_json TEXT NOT NULL,                 -- {apps, stores, periodFrom/To, ratings, keywords, questions}
  overrides_json TEXT,                       -- {include:[review_id], exclude:[review_id]}
  ts_code TEXT,                              -- TS-правило через QueryApi (агент-компилятор)
  api_version TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS selection_runs (
  id INTEGER PRIMARY KEY,
  selection_id INTEGER NOT NULL REFERENCES selections(id),
  run_date TEXT NOT NULL,
  matched_count INTEGER, scanned_count INTEGER,     -- покрытие: найдено / просмотрено
  report_path TEXT,
  params_snapshot_json TEXT                   -- fix4 С4: снапшот правил прогона (NULL у старых)
);

CREATE INDEX IF NOT EXISTS idx_selection_runs_selection ON selection_runs (selection_id);

CREATE TABLE IF NOT EXISTS selection_matches (
  run_id INTEGER NOT NULL REFERENCES selection_runs(id),
  review_id INTEGER NOT NULL REFERENCES reviews(id),
  PRIMARY KEY (run_id, review_id)
);

-- ----------------------------------------------------------------------------
-- Состояние дашборда (агент читает даже при выключенном сервере)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ui_state (
  id INTEGER PRIMARY KEY,
  view TEXT NOT NULL,                        -- overview|reviews|questions|selection|compare|settings
  state_json TEXT NOT NULL,                  -- фильтры, приложения, вопросы, сравнение
  created_at TEXT NOT NULL
);

-- ----------------------------------------------------------------------------
-- Отчёты
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY, run_id INTEGER, kind TEXT, path TEXT, created_at TEXT
);

-- ----------------------------------------------------------------------------
-- Удобное представление полного текста отзыва (P0.4 по итогам исследования):
-- агенты регулярНО спотыкались о NULL-конкатенацию title||body (у AS-отзывов
-- title NULL) и о регистрозависимый LIKE для кириллицы. Правильные частоты —
-- через reviews_fts (FTS5 trigram, регистронезависим); для SQL-обходов руками
-- это VIEW: ready-текст + lower() для LIKE-диагностики.
-- ----------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS review_text AS
  SELECT r.id,
         r.app_key,
         r.store,
         COALESCE(r.title || '. ' || r.body, r.title, r.body, '') AS full_text,
         LOWER(COALESCE(r.title || '. ' || r.body, r.title, r.body, '')) AS full_text_lower
  FROM reviews r;
