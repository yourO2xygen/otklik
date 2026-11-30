# План проекта «Отклик» (otklik) — анализ отзывов приложений через скилл + дашборд

Версия 0.1 · 28.11.2026 · Статус: решения согласованы, ждёт реализации.

Связанные материалы в этой папке:
- `app-store-review-analysis-research.md` — методология (таксономии, дедуп, лучшие практики);
- `MODELS-INTEGRATION.md` — модели шлюза Eliza, замеры скорости/цены/лимитов;
- `platon-design-code.md` — дизайн-код Платона для дашборда;
- `bench/` — референс-код пула воркеров jev (`classify_pool.py`);
- `fetch-reviews.js` — референс GP-транспорта (batchexecute, rpcid `oCPfdb`);
- отчёт разведки RuStore (в чате; артефакты в `/tmp/opencode/rustore/`, при реализации перенести в `core/docs/`).

---

## 1. Что делаем

**«Отклик»** — самодостаточный скилл для ИИ-агента + локальный дашборд, которые вместе дают продуктовым командам **регулярные воспроизводимые срезы отзывов по теме** (ТЗ хакатона: «в следующем выпуске действуют те же правила отбора»).

Конвейер: сбор отзывов (App Store, Google Play, RuStore — скрапинг; задел под API-источники) → профилирование каждого отзыва быстрой моделью (jev) → точечные цитаты и отчёты (deepseek) → сохранённые подборки с версионированными правилами → повторные прогоны с диффом «повторяющиеся vs новые темы».

Ключевая идея против «промпта каждый раз заново»: **правила отбора — исполняемый и версионированный код, числа считает SQL/TS, модель только размечает**.

Два интерфейса над одним ядром:
- **Скилл** — агент ведёт пользователя: онбординг, вопрос своими словами → компиляция в подборку, отчёты, докрутка вопросов, ручное пополнение БД при поломке скрапа;
- **Дашборд** — локальный сервер в дизайне Платона для ручной работы «понимающего» пользователя: фильтры, подборки, разметка gold, настройки, экспорт CSV.

Демо для хакатона — на Платоне (встраивание страницы), рабочий режим — через OpenCode + скилл.

---

## 2. Журнал решений (зафиксировано в обсуждении)

| # | Решение |
|---|---|
| 1 | Ядро одно, интерфейса два (скилл + дашборд). Все меняющиеся части — за интерфейсами: `SourceAdapter`, `Annotator`, `QueryApi` |
| 2 | Единственный «исполнитель» джоб — сервер дашборда (живёт постоянно). Агент ставит джобы в БД и читает статусы; если сервер не запущен — CLI исполняет джобу сам в процессе |
| 3 | SQLite (WAL, busy_timeout, короткие транзакции), порт авто, только `127.0.0.1` |
| 4 | БД собирается с нуля под новую схему (прототип не мигрируем) |
| 5 | Сторы МВП: App Store, Google Play, RuStore (скрап). Гео/язык — RU, но country/lang в схеме с первого дня. Глубина Apple — RSS + AMP `userReviewsRow` |
| 6 | Источники по ключу (AppFollow, офиц. API) — primary, скрап — фоллбек; в МВП реальные = только скрапы, API-источники — TBD-заглушки с явной подписью |
| 7 | Provenance полей — таблица `source_capabilities` (источник → поле → available/never/partial + причина), а не догадки. raw_json пишем всегда |
| 8 | Разметка двухэтапная: jev — массовое профилирование (choice/noul/score, оптимум ≤24 вопросов на запрос, пул 5 воркеров); deepseek — цитаты/сводки/отчёты точечно по подборке |
| 9 | Вопросы = jev-вопроса; базовый слой (интенты/домены/сентимент) + пользовательские вопросы; правка вопроса → новая версия → переразметка только его |
| 10 | Фоллбэк моделей: (а) недоступность/таймаут; (б) невалидный вывод после ретраев; (в) ручной переключатель. Аннотации обеих храним с пометкой роли; актуальная = primary при наличии |
| 11 | Метрики качества: confidence сейчас + очередь needs_human (confidence < минималки вопроса); мини-gold 50–100 отзывов на вкладке вопросов; self-agreement — нет |
| 12 | PII-скраб из МВП убран (внутренний корп. API, данные публичные); гигиена: `author` не уходит в промпты и не показывается в отчётах |
| 13 | Джобы: статусы/прогресс/логи в БД — агент опрашивает. Чекпоинт по-отзывно: прогресс = сама таблица аннотаций, джоба = «закрыть дыры», идемпотентно |
| 14 | Подборка = {вопрос, TS-правило (QueryApi, api_version), параметры, overrides include/exclude, версии вопросов}. Превью in/out до полного прогона |
| 15 | Своими словами — только агент. Дашборд — фильтры + сохранённые подборки, без исполнения TS и без вызова LLM |
| 16 | Автообновление при старте сервера — инкрементально, только уже добавленные приложения, последовательно, в фоне, с дедупом джоб. Разметка — по запросу |
| 17 | Повторная выгрузка: diff (новые/изменившиеся/исчезнувшие из окна) + уведомление, полный дифф по запросу |
| 18 | Выключение (в т.ч. через веб) — мягкое: текущий батч завершается, очередь `paused`, продолжение при следующем старте |
| 19 | Состояние дашборда — снапшоты `ui_state` в БД; агент читает скриптом даже при выключенном сервере; агент может дать deep-link на подборку |
| 20 | Токен моделей — из env (широк Eliza один на обе модели, `ELIZA_API_TOKEN` — имя сверить с env Платона при встраивании); конфиг пользовательских моделей — groundwork, тест через тот же base_url/токен |
| 21 | Графики — свой SVG: динамика во времени + сравнение приложений (сгруппированные бары разных цветов) |
| 22 | Ручное пополнение БД через playwright — краткая заметка в SKILL.md + подробная инструкция в `core/docs/manual-import.md`; импорт через `cli import-reviews` с provenance `manual:playwright` |
| 23 | Экспорт без агента — CSV. Отчёты: (а) агент в чате; (б) отчёт-скрипт (числа из SQL, текст — report-модель, OpenAI-compat) |
| 24 | Дефолтные приложения — 11 приложений Яндекса; добавление новых — через каталог с превью-проверкой источников |
| 25 | Рантайм-данные (`reviews.db`) и `config.json` — внутри скилл-пакета (в .gitignore) |
| 26 | Дашборд: standalone в стиле Платона (рабочий режим) + инструкция встраивания в живой Платон (режим демо). Архитектура — «page module», одна кодовая база |

---

## 3. Архитектура

```
Пользователь ──► Агент (OpenCode + скилл) ──► CLI: jobs/state/report/search
                     │                                │
                     │  ставит джобы, читает статусы  ▼
                     │                        reviews.db (SQLite, WAL)
                     │                                ▲
                     └──► «Открой дашборд» ──► Сервер дашборда (node:http)
                          127.0.0.1:auto                 │
                          static/ в стиле Платона        │ исполняет джобы
                                                         ▼
Ядро core/:  sources → нормализация → annotate → query/report
```

Потоки данных:

1. **Сбор**: адаптер стора → `reviews_raw` (сырец) → нормализация → `reviews` (+ `source_capabilities`, `sync_state` watermark, `source_health`).
2. **Профилирование** (джоба `profile`): SELECT отзывов без актуальных аннотаций → батчи → jev (пул 5) → `annotations` по-отзывно; фоллбэк deepseek при сбоях.
3. **Подборка** (джоба `selection_run`): исполнение TS-правила из `selections` → `selection_runs` + `selection_matches`; этап цитат (deepseek) → `quotes`.
4. **Отчёт**: шаблон md/csv; числа — из SQL; текст-выводы — report-модель.
5. **Дашборд** читает те же таблицы; каждое действие = джоба в БД; `ui_state` — снапшоты для агента.

---

## 4. Структура репозитория

```
otklik/                      # корень = скилл-пакет (переименовать app-reviews при старте)
  SKILL.md                   # инструкция агенту: команды, сценарии, фоллбэки (кратко + ссылки)
  core/
    docs/                    # документация для агента-пользователя: как устроено и как доработать
      architecture.md        #   общая архитектура и потоки
      db-schema.md           #   схема БД и принципы (provenance, версионирование)
      adding-source.md       #   как добавить источник (интерфейс SourceAdapter + capabilities)
      adding-question.md     #   как устроены вопросы/версии/переразметка
      models.md              #   провайдеры, env, лимиты, фоллбэки
      manual-import.md       #   ручное пополнение БД через playwright (фоллбэк скрапа)
      platon-integration.md  #   встраивание дашборда в живой Платон (режим демо)
      endpoints.md           #   разведанные эндпоинты сторов (вкл. RuStore-отчёт)
    db/                      # схема, инициализация, джобы, source_health, ui_state
    sources/                 # адаптеры: gp-scrape, as-rss, as-amp, rustore-web,
                             #   manual-import; TBD-заглушки: appfollow, rustore-official,
                             #   asc-api, gp-publisher
    catalog/                 # поиск приложений: iTunes Search API, GP search, RuStore suggests
    annotate/                # jev-клиент (пул, конверт, 429-ретраи), deepseek-клиент,
                             #   сборка question-set, валидация, кэш, фоллбэк
    report/                  # шаблоны md/csv + вызов report-модели
    query/                   # типизированный QueryApi поверх SQLite (api_version)
  dashboard/
    server.js                # node:http: статика + JSON API + исполнитель джоб + shutdown
    page/                    # page-module: dashboard.js (mount(root, api)) + стили — Платон
    standalone/              # мини-шелл Платона (сайдбар/токены) для режима без встраивания
  cli.js                     # команды агента (см. §11)
  config.json                # источники, провайдеры, роли (приложения — в БД)
  reviews.db                 # рантайм, .gitignore
  .env                       # ELIZA_API_TOKEN (или из окружения хоста)
```

---

## 5. Конфигурация и секреты

```jsonc
// config.json (скетч)
{
  "db": "reviews.db",
  "server": { "host": "127.0.0.1", "port": "auto", "shutdown": "graceful" },
  "sources": {
    "google_play": { "enabled": true, "mode": "scrape", "pages": 10, "pauseMs": 300 },
    "app_store":   { "enabled": true, "mode": "scrape", "rssPages": 10, "amp": true, "pauseMs": 300 },
    "rustore":     { "enabled": true, "mode": "scrape", "limit": 100, "sortBy": "NEW_FIRST", "pauseMs": 400 },
    "appfollow":        { "enabled": false, "status": "TBD — реалистичная заглушка, контракт не разведан" },
    "rustore_official": { "enabled": false, "status": "TBD — Public-Token, даёт app_version/device" },
    "asc_api":          { "enabled": false, "status": "TBD — свои приложения" },
    "gp_publisher":     { "enabled": false, "status": "TBD — сервисный аккаунт" }
  },
  "providers": {
    "jev":      { "baseUrl": "https://api.eliza.yandex.net", "path": "/internal/diffusiongemma-jev/v1/systemone",
                  "model": "diffusiongemma-jev", "protocol": "jev-systemone", "apiKeyEnv": "ELIZA_API_TOKEN",
                  "workers": 5, "timeoutMs": 15000 },
    "deepseek": { "baseUrl": "https://api.eliza.yandex.net", "path": "/internal/deepseek-v4-flash/v1/chat/completions",
                  "model": "deepseek-v4-flash", "protocol": "openai-compat", "apiKeyEnv": "ELIZA_API_TOKEN",
                  "concurrency": 5, "timeoutMs": 30000 }
  },
  "roles": { "annotatePrimary": "jev", "annotateFallback": "deepseek",
             "quotes": "deepseek", "report": "deepseek" },
  "userModels": []   // groundwork: пользовательские модели/ключи (MVP-тест через дефолтный base_url/токен)
}
```

- Токен: `env ELIZA_API_TOKEN` → иначе `config.json` (маскируется в UI, не логируется). В демо на Платоне токен берётся из env Платона (точное имя переменной — открыть при встраивании, см. §16).
- Приложения — **в БД**, не в конфиге: их добавляет пользователь/агент через каталог.

---

## 6. Схема БД

```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

-- Карточки приложений: единый ключ поверх ID в разных сторах
CREATE TABLE apps (
  app_key      TEXT PRIMARY KEY,             -- 'yandex-music'
  name         TEXT NOT NULL,
  icon_url     TEXT,
  developer    TEXT,
  source_mode  TEXT NOT NULL DEFAULT 'auto', -- auto | scrape | api:<source_id>
  is_default   INTEGER DEFAULT 0,
  added_at     TEXT NOT NULL
);
CREATE TABLE app_store_ids (
  app_key      TEXT NOT NULL REFERENCES apps(app_key),
  store        TEXT NOT NULL,                -- google_play | app_store | rustore
  store_app_id TEXT NOT NULL,                -- GP/RuStore: packageName; AS: numeric id
  store_url    TEXT,
  PRIMARY KEY (app_key, store),
  UNIQUE (store, store_app_id)
);

-- Почему поле может отсутствовать: возможности источников (не догадки)
CREATE TABLE source_capabilities (
  source       TEXT NOT NULL,   -- 'gp:scrape' | 'as:rss' | 'as:amp' | 'rustore:web' | 'manual:playwright' | 'tbd:appfollow' ...
  field        TEXT NOT NULL,   -- 'app_version' | 'device' | 'reply_text' | ...
  availability TEXT NOT NULL,   -- available | never | partial
  note         TEXT,
  PRIMARY KEY (source, field)
);

-- Сырьё (форматы эндпоинтов меняются — нормализацию пересчитываем из сырья)
CREATE TABLE reviews_raw (
  store           TEXT NOT NULL,
  store_app_id    TEXT NOT NULL,
  store_review_id TEXT NOT NULL,
  source          TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  raw_json        TEXT NOT NULL,
  fetched_at      TEXT NOT NULL,
  PRIMARY KEY (store, store_app_id, store_review_id)
);

-- Нормализованные отзывы (канонический формат, единый для всех источников)
CREATE TABLE reviews (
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
CREATE INDEX idx_reviews_app_date ON reviews (app_key, review_date);
CREATE INDEX idx_reviews_store    ON reviews (store, store_review_id);

-- Полнотекстовый поиск (ключевые слова из ТЗ; trigram для русского)
CREATE VIRTUAL TABLE reviews_fts USING fts5(
  title, body, content='reviews', content_rowid='id', tokenize='trigram'
);
-- + триггеры синхронизации при вставке/обновлении

-- Инкрементальная синхронизация
CREATE TABLE sync_state (
  app_key TEXT NOT NULL, store TEXT NOT NULL, country TEXT DEFAULT 'RU',
  watermark TEXT, last_run_at TEXT, last_status TEXT, last_total INTEGER,
  PRIMARY KEY (app_key, store, country)
);

-- Джобы (исполняет сервер; агент ставит и читает)
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,          -- sync | profile | quotes | selection_run | report | catalog_preview
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued|running|paused|done|failed|cancelled
  progress_done INTEGER DEFAULT 0, progress_total INTEGER DEFAULT 0,
  error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);

-- Здоровье источников (проблемы — на главную дашборда; тихие статусы — в настройки)
CREATE TABLE source_health (
  source TEXT PRIMARY KEY, status TEXT, last_ok_at TEXT, last_error_at TEXT,
  last_error TEXT, consecutive_errors INTEGER DEFAULT 0
);

-- Вопросы: пользовательский вопрос = 1..3 jev-вопроса (items)
CREATE TABLE questions (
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
CREATE TABLE question_items (
  id INTEGER PRIMARY KEY,
  question_id  INTEGER NOT NULL REFERENCES questions(id),
  item_key     TEXT NOT NULL,                -- 'relevant' | 'sentiment' | 'severity' | ...
  jev_type     TEXT NOT NULL,                -- noul | choice | score
  instructions TEXT NOT NULL,
  criteria_json TEXT,
  UNIQUE (question_id, item_key)
);

-- Аннотации: трассировка «модель → ответ → цена»; актуальность по text_hash
CREATE TABLE annotations (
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
CREATE INDEX idx_annotations_review ON annotations (review_id, question_id);
-- «Актуальная» аннотация: совпадение text_hash + приоритет primary > fallback, затем свежее
-- (реализуется запросом/VIEW v_actual_annotations)

-- Цитаты (этап 2, deepseek — только по отобранным отзывам)
CREATE TABLE quotes (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES reviews(id),
  question_id INTEGER, run_id INTEGER,
  quote TEXT NOT NULL,
  validated INTEGER,                         -- нормализованная подстрока body
  model TEXT, request_id TEXT, created_at TEXT NOT NULL
);

-- Gold-разметка (мини-эталон для точности из ТЗ)
CREATE TABLE gold_labels (
  review_id INTEGER NOT NULL, question_id INTEGER NOT NULL,
  value TEXT NOT NULL, labeled_by TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (review_id, question_id)
);

-- Подборки: сохранённые правила отбора (ядро воспроизводимости ТЗ)
CREATE TABLE selections (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  question_text TEXT NOT NULL,               -- вопрос пользователя своими словами
  params_json TEXT NOT NULL,                 -- {apps, stores, periodFrom/To, ratings, keywords, questions}
  overrides_json TEXT,                       -- {include:[review_id], exclude:[review_id]}
  ts_code TEXT,                              -- TS-правило через QueryApi (агент-компилятор)
  api_version TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE selection_runs (
  id INTEGER PRIMARY KEY,
  selection_id INTEGER NOT NULL REFERENCES selections(id),
  run_date TEXT NOT NULL,
  matched_count INTEGER, scanned_count INTEGER,     -- покрытие: найдено / просмотрено
  report_path TEXT
);
CREATE TABLE selection_matches (
  run_id INTEGER NOT NULL REFERENCES selection_runs(id),
  review_id INTEGER NOT NULL REFERENCES reviews(id),
  PRIMARY KEY (run_id, review_id)
);

-- Состояние дашборда (агент читает даже при выключенном сервере)
CREATE TABLE ui_state (
  id INTEGER PRIMARY KEY,
  view TEXT NOT NULL,                        -- overview|reviews|questions|selection|compare|settings
  state_json TEXT NOT NULL,                  -- фильтры, приложения, вопросы, сравнение
  created_at TEXT NOT NULL
);

-- Отчёты
CREATE TABLE reports (
  id INTEGER PRIMARY KEY, run_id INTEGER, kind TEXT, path TEXT, created_at TEXT
);
```

Нюансы:
- **UPSERT с детектом изменений**: текст изменился → `is_edited=1`, `text_hash` обновился → старые аннотации автоматически «неактуальны» (не совпадает хэш) → при следующем прогоне профиль перезадаётся, только для этого отзыва.
- Повторная выгрузка: джоба синка возвращает diff {added, changed, gone_from_window} — уведомление в дашборде, полный дифф по запросу (gone — мягкий признак: страница ротации окна, не «удалён»).

---

## 7. Слой источников

### 7.1. Адаптеры МВП (скрап)

| Адаптер | Транспорт | Пагинация | Особенности |
|---|---|---|---|
| `gp:scrape` | `play.google.com/_/PlayStoreUi/data/batchexecute`, rpcid `oCPfdb` (референс — fetch-reviews.js) | continuation-токен, ~20/стр, страницы до упора/лимита | версия отдаётся (`reviewCreatedVersion`), device — нет; лимит глубины на (lang,country) — обходим сортировками/странами при необходимости |
| `as:rss` | `itunes.apple.com/{cc}/rss/customerreviews/page={n}/id={id}/sortby=mostrecent/json` | 10 страниц × 50 | **последовательный** фетч: известный баг пустых страниц при параллельности → retry/backoff 5/10/15 c |
| `as:amp` | AMP `userReviewsRow` (окна по 100, `X-Apple-Store-Front`) | startIndex/endIndex | глубокая история (годы) + `customer-reviews` summary: `totalNumberOfReviews`, разбивка по звёздам → метрика покрытия |
| `rustore:web` | `GET web-api.rustore.ru/v1/showcase/web/feedbacks/comments/{pkg}?limit=100&sortBy=NEW_FIRST&continuation={n}` | курсор 0-based до пустого `elements` | без токена и антибота; `elementsCount` = всего отзывов; ответ разработчика, `editedAt`; **нет** app_version/device/title |
| `manual:playwright` | staging-файл (агент стянул через playwright-cli) → `cli import-reviews` | — | provenance `manual:playwright`; фоллбэк при бане скрапера |

Политика запросов: последовательные, пауза 300–500 мс, ретраи с экспоненциальным backoff только на 5xx/таймауты/пустую страницу (AS); 400/404 — ошибки данных, не ретраить; UA + `Accept: application/json` (+ Referer для RuStore — «быть похожим на сайт»).

### 7.2. Возможности источников (заполняется по факту, показывается в UI)

| Поле | gp:scrape | as:rss/amp | rustore:web | manual |
|---|---|---|---|---|
| rating, text, date, review_id | ✅ | ✅ | ✅ | ✅ |
| title | ❌ | ✅ | ❌ | по данным |
| app_version | ✅ | ✅ | ❌ (только офиц. API, TBD) | по данным |
| device | ❌ | ❌ | ❌ | по данным |
| ответ разработчика | ✅ | ❌ (RSS) | ✅ | по данным |
| is_edited | ❌ | ⚠️ partial (updated≠created) | ✅ | по данным |
| thumbs | ✅ | ✅ voteSum | ✅ +dislikes | по данным |
| total отзывов (покрытие) | ❌ | ✅ (AMP summary) | ✅ elementsCount | ❌ |

Правило UI/аналитики: попытка среза по недоступному полю → явное предупреждение «поле недоступно из источника X» (никаких тихих пустых срезов).

### 7.3. Инкрементальность и автообновление
- Watermark на (app_key, store, country); повторные обходы — только новое.
- При старте сервера: авто-sync **уже добавленных** приложений (новые не трогаются — их качают после подтверждения с превью). Первый запуск с пустой базой ничего не качает → стыкуется с онбордингом.
- Дедуп джоб: (тип, app_key, store) — одна на очередь.

### 7.4. Здоровье и поломки
- Детект `schema_changed`: ответ не парсится / нет ожидаемых ключей (`elements`/`continuation` у RuStore, `wrb.fr` у GP, `feed.entry` у AS) → 3 попытки → источник помечается `broken`, баннер на главной, тихий статус в настройках, уведомление агенту при следующем опросе.
- Фоллбэк-цепочка источника: рабочий адаптер → SSR-фоллбэк (RuStore: `/catalog/app/{pkg}/reviews` flight-данные) → manual playwright (процедура в docs) → TBD-API (если появится ключ).
- Каждая запись в `source_health` + ошибки джобов с таксономией: `rate_limited | schema_changed | auth_failed | network | empty | not_found`.

### 7.5. Каталог приложений (поиск по сторам)
- AS: iTunes Search API (`itunes.apple.com/search?term=…&entity=software&country=ru`) — официальный, без ключа.
- GP: поиск через batchexecute (rpcid поиска — спайк при реализации, референс транспорта есть) с фоллбэком на парсинг HTML страницы поиска.
- RuStore: `web-api.rustore.ru/v1/showcase/web/search/suggests?query=…` (топ-1 = точное совпадение, даёт packageName + иконку).
- UI: три секции (по одной на стор), без авто-склейки «одно и то же приложение» — пользователь сопоставляет глазами (иконка+имя+разработчик); чекбоксы сторов → карточка приложения.
- **Добавление приложения = живой тест источников**: форма показывает превью (несколько свежих отзывов + ссылка на приложение в сторе) → «ОК» пользователя → приложение в базе. Несработавший стор подсвечивается, добавление возможно частично (только выбранные сторы).
- Редактирование: добавить стор к существующему приложению позже.

### 7.6. TBD-заглушки (явные, с подписью)
`appfollow`, `rustore:official`, `asc:api`, `gp:publisher` — интерфейс `SourceAdapter` реализован, контракт помечен `TBD`, в настройках видно «частично реализовано/продумано». При появлении ключа — доработка по `core/docs/adding-source.md`.

---

## 8. Слой разметки (двухэтапная схема)

### Этап 1 — профилирование (jev, массово)
- Один запрос = один отзыв («state») + словарь `questions` (все видят state параллельно). **Оптимум ≤ 24 items на запрос** (не жёсткий потолок; до 128 проверено); если базовый слой + пользовательские > 24 → два запроса (базовый профиль отдельно, пользовательские отдельно).
- **Базовый слой** (layer='base', ~22 items, seed при инициализации):
  - интенты (noul × 7–8): bug, feature_request, praise, question, comparison, meta, non_review;
  - домены (noul × ~12): auth, payments, performance, crash_stability, ui_ux, notifications, data_sync, battery, network, content, privacy, onboarding;
  - sentiment (choice: negative/positive/mixed/neutral), severity (score), rating_vs_text (noul).
- **Пользовательские вопросы** (layer='user', вкладка «Вопросы»): каждый = 1–3 items — `relevant` (noul), `sentiment_topic` (choice), `severity_topic` (score); instructions + criteria пишутся из текста вопроса (агент помогает сформулировать), примеры/антипримеры — из краевых кейсов ТЗ.
- Клиент: пул 5 воркеров (референс `bench/classify_pool.py`), keep-alive, ретрай 429 через 20 мс (inflight-лимит jev = 5), таймаут 15 c; конверт шлюза → `request_id`, `elapsed_ms`, `cost` пишутся в аннотацию.
- Прогон = джоба `profile`: SELECT отзывов в области без актуальных аннотаций (нет пары (review, item, version, model) с совпадающим text_hash) → батчи → запись по-отзывно. Падение → рестарт продолжает с «дыр». Кэш-ключ фактически = (text_hash, item, item_version, model).
- Оценка до запуска (dry-run): сколько отзывов × items × запросов; подтверждение при больших объёмах.

### Этап 2 — цитаты/сводки (deepseek, точечно)
- Только для отзывов, попавших в подборку (прогон), и для отчётов.
- `json_schema` strict: `{quotes: [{question_key, quote}]}`; валидация: цитата — нормализованная подстрока `body` (модель видела body). Не прошла → ретрай → фоллбэк «цитата = весь текст отзыва» (короткие отзывы и есть цитата).
- Пограничные кейсы ТЗ (жалоба на вход без слова «авторизация»; похожие слова — другой сценарий; несколько проблем в одном отзыве) — few-shot в системном промпте этого этапа + в критериях jev-вопросов.

### Фоллбэк моделей (deepseek вместо jev)
- Триггеры: (а) jev недоступен/таймаут после ретраев; (б) невалидный вывод; (в) ручной переключатель в настройках.
- deepseek отвечает на те же items через `json_schema` (boolean/enum/number поля) — семантика сохранена. Конкурентность ≤ 5 (rate-limit при ≥8).
- Аннотации обеих храним с `model_role`; при восстановлении jev — upgrade-джоба переразмечает fallback-анкеты (дёшево при скоростях jev).

### Качество и needs_human
- `confidence < min_confidence` вопроса → очередь needs_human на вкладке «Вопросы» (замеры: mean 0.93, <0.6 ≈ 5.5% — рабочий объём). Порог настраивается per-вопрос.
- Мини-gold: 50–100 отзывов × 2–3 вопроса, размечает пользователь на вкладке «Вопросы»; метрика = per-question precision (доля совпадений с gold) — это формализация «80+%» из ТЗ. Плюс уже измеренные: согласие моделей 96.6% (сентимент), 85% (16 вопросов), прокси 81.8%.
- Фича «агент докручивает вопрос»: агент видит низкий confidence/точность → предлагает уточнить формулировку/criteria → version+1 → переразметка только этого вопроса → сравнение метрик до/после.

---

## 9. Подборки, аналитика, отчёты

- **QueryApi** (`core/query`, `api_version`) — типизированный модуль: `getReviews(filters)`, `getCoverage(appKey)`, `getTopicStats(...)`, `compareSelections/runs`, `exportCSV`. Числа считает только он — LLM не считает проценты.
- **Компиляция вопроса**: агент (и только агент) превращает вопрос пользователя в: (а) выбор вопросов из справочника / новый вопрос, (б) TS-правило подборки через QueryApi, (в) параметры. Сохраняет в `selections`.
- **Превью до прогона**: 5–10 отзывов «попал / за бортом» с пояснением — в чат от агента, правки — в дашборде (кнопки include/exclude → `overrides_json`); кнопка «сделать few-shot примером» (с подтверждением — меняет версию вопроса).
- **Прогон** = джоба `selection_run`: исполняет TS-правило (детерминированно) → `selection_runs` + `selection_matches` → этап цитат → отчёт.
- **Diff прогонов** (ТЗ «повторяющиеся vs новые»): структурное сравнение `selection_matches` + аннотаций двух run'ов; для демо — два среза по историческим периодам (история есть: прототип собирал 2022–2026).
- **Отчёт** (md): покрытие (найдено/просмотрено), таблицы тем по приложениям, сегменты (дата/версия/стор — с учётом capabilities), топ-цитаты + ссылки на оригиналы, повторяющиеся vs новые темы. Числа — из SQL; текст-выводы — report-модель (OpenAI-compat) или сам агент в чате. Экспорт CSV — без зависимостей, без агента.
- **Сравнение приложений**: одна подборка на несколько приложений; общие фильтры + per-app override (в модели данных с МВП, UI можно упрощать); таблица «вопрос/тег × приложение» (count, % от размеченных, сентимент), график — сгруппированные бары; текстный дифф — агент по запросу («передать агенту» = сохранённый снапшот воркспейса).

---

## 10. Дашборд

### 10.1. Архитектура
- `node:http` сервер: статика + JSON API над ядром + исполнитель джоб + `POST /shutdown` (мягкая остановка: текущий батч завершается, очередь `paused`).
- **Page-module**: `dashboard/page/` — JS-модуль `mount(rootEl, api)` + стили на токенах Платона. Два режима одной кодовой базы:
  - **standalone** (рабочий): свой мини-шелл — тёмный сайдбар 272px + `content-column` + хеш-роутинг, всё на токенах Платона;
  - **embedded** (демо на хакатоне): `section#dashboard.workspace-section.app-panel` в живой Платон + `loadDashboard()` — шаги в `core/docs/platon-integration.md` (и §1 дизайн-кода).
- Никаких CDN/сборки: vanilla JS, inline SVG-иконки (20×20, stroke 1.8), графики — свой SVG (динамика во времени; сравнение приложений — сгруппированные бары разных цветов).
- Свежесть: `ui_state`-снапшоты пишутся при изменениях (агент читает последний из БД; deep-link `#/selection/{id}`).

### 10.2. Экраны (маппинг на паттерны Платона)

| Экран | Паттерны Платона | Содержимое |
|---|---|---|
| Обзор | KPI-плитки `#f8f7fc`, `component-row` + `status-pill` | приложения (свежесть, покрытие, всего отзывов), здоровье источников, активные джобы; баннеры-проблемы (§5.7), при отсутствии — тихие статусы в настройках |
| Отзывы | `component-row`, инспектор-вкладки | фильтры (приложение, стор, период, оценка, полнотекст), список с цитатами-фрагментами, ссылка на оригинал |
| Вопросы | `personalization-card`, поля/switch (§5.5–5.6) | конструктор вопросов (текст, criteria, примеры, мин. уверенность), статус разметки, очередь needs_human, gold-разметка, метрики точности per-question |
| Подборка | инспектор-вкладки + сегмент периода + прогресс (§5.4, §5.8) | превью in/out, overrides (кнопки include/exclude), прогоны, diff, цитаты, экспорт CSV, «передать агенту» |
| Сравнение | KPI + SVG-бары | приложения × вопросы/теги, динамика во времени |
| Настройки | `settings-cards` | источники (вкл/выкл, TBD-заглушки с подписями), провайдеры/ключи (маскированы), мягкое выключение сервера |

### 10.3. UX-механики
- Прогресс джоб (синк/разметка) — тонкие полосы вверху страницы, сворачиваются в иконку при завершении (покрутить на этапе дизайна).
- Частичные данные: «размечено X из Y», отчёт до завершения — с явным предупреждением.
- Пустые состояния (первый запуск): подсказки на дефолтных приложениях Яндекса → скачать отзывы выбранного приложения → выбрать вопросы → первый запуск разметки → результат: подборка с фильтрами + цифры + график.
- Онбординг ведёт агент в чате; дашборд показывает «пусто + что сделать».

---

## 11. Скилл и агентские сценарии

**SKILL.md** (кратко, со ссылками на `core/docs/*`):
- что такое «Отклик», команды CLI, сценарии работы, pre-flight чек-лист, ручное пополнение БД через playwright — 2 абзаца + ссылка на `core/docs/manual-import.md`.

**CLI** (`node cli.js …`):
- `up` / `down` / `shutdown` — сервер (down = мягкая остановка);
- `status` / `jobs [--watch]` — здоровье и статусы джоб;
- `sync [--app …] [--store …]` — постановка/исполнение синка;
- `profile [--app …] [--questions …] [--dry-run]` — профилирование (dry-run = оценка объёма);
- `search "<название>"` — каталог: ID по всем сторам; `add-app --ids gp:…,as:…,rs:…` — с превью-тестом;
- `state` — последний снапшот дашборда (для продолжения работы в чате);
- `import-reviews <файл> --source manual:playwright` — ручной импорт;
- `report --selection <id> [--format md|csv]` — отчёт.

**Сценарии агента**:
1. *Первый запуск*: опрос (какие приложения? есть ключи?) → `search`/`add-app` → первый `sync` → предложить вопросы → `profile` → первая подборка.
2. *Вопрос по данным* — **pre-flight чек-лист** перед любым отчётом: приложения подключены? период покрыт? sync свежий? разметка есть? поля для срезов доступны из capabilities? → предупредить/предложить дофетч, потом компиляция подборки.
3. *Свежий срез*: тот же `selections` → `sync` → `profile` (дельта) → новый run → diff с прошлым.
4. *Сравнение*: несколько приложений (своё через API/TBD, чужие через скрап) → подборка с per-app параметрами → таблица/график → текстный дифф от агента.
5. *Докрутка вопроса*: низкий confidence/точность → предложить уточнение → version+1 → переразметка → сравнение метрик.
6. *Поломка скрапа*: `source_health` broken → агент: «могу стянуть вручную через playwright» → `core/docs/manual-import.md` → `import-reviews`.

---

## 12. UX-тонкие места: сценарий → поведение

| Сценарий | Поведение системы |
|---|---|
| Задача «чуть другая» (похвала, пожелания, о функции, сравнение) | интенты/домены в базовом слое; сравнение — отдельная подборка на несколько приложений; вопрос о функции → критерии пользовательского вопроса |
| Данных недостаточно (период/приложения не подключены) | pre-flight агент + бейджи покрытия/свежести в дашборде; авто-дофетч только по подтверждению |
| Поле недоступно из источника (device по скрапу, version в RuStore) | предупреждение из `source_capabilities` при попытке среза; в карточке приложения видно, какой стор чего не даёт |
| Отчёт до готовности разметки | «размечено X из Y» + предупреждение; прогресс-бары |
| Модель/источник легли | баннеры-проблемы на главной; аннотации фоллбэка помечены; очередь needs_human; upgrade при восстановлении |
| Правка отбора на примере | include/exclude → overrides; перевыборка сразу; «сделать few-shot» с подтверждением |
| Возврат через неделю | история прогонов; автообновление при старте; дифф нового прогона с прошлым |
| Нетехнический пользователь | все «своими словами» — через агента; дашборд без LLM/TS; онбординг ведёт агент |
| Сервер выключен, пользователь ушёл в чат | агент читает `ui_state`/данные прямо из БД; deep-link обратно в дашборд |
| Повторная выгрузка изменила старое | уведомление «N отзывов не совпали», полный дифф по запросу; `is_edited` → переразметка только изменённых |

---

## 13. Этапы реализации

| Этап | Содержимое | Критерий готовности | Оценка |
|---|---|---|---|
| 0. Каркас | репо `otklik/`, config, `core/db` (схема, джобы), исполнитель джоб, SKILL.md-черновик, docs-скелет | `cli status` работает на пустой базе | 0.5–1 д |
| 1. Источники | gp/as(rss+amp)/rustore адаптеры, capabilities, инкрементальность, health+ретраи, каталог + add-app с превью, дифф выгрузок | 11 дефолтных приложений собираются по 3 сторам; сломанный источник детектится | 2–3 д |
| 2. Разметка | jev-клиент (пул, конверт, 429), question-items (базовый слой + UI вопросов), annotations + кэш + трассировка, deepseek-фоллбэк, needs_human, цитаты с валидацией | профили 1000 отзывов < минуты; цитаты валидны; фоллбэк переключается | 2–3 д |
| 3. Подборки | QueryApi, selections/runs/matches, превью in/out, overrides, diff прогонов, отчёт md/csv + report-модель | сквозной сценарий «вход после смены телефона»: подборка → цитаты → отчёт → повторный прогон → diff | 2–3 д |
| 4. Дашборд | page-module в стиле Платона, 6 экранов, ui_state, прогресс, health, экспорт CSV, shutdown | онбординг-флоу из U8 целиком из UI; агент читает state | 3–4 д |
| 5. Упаковка и демо | SKILL.md финал, docs (manual-import, platon-integration), мини-gold, встраивание в Платон, репетиция демо | демо-сценарий на Платоне; точность per-question посчитана на gold | 1–2 д |

Порядок этапов фиксирован, внутри этапов — свободный порядок задач. bench-скрипты (`classify_pool.py`) переиспользуем как референс реализации пула.

---

## 14. Риски и фоллбэки

| Риск | Митигация |
|---|---|
| batchexecute (GP) — неофициальный, менялся неоднократно | детект schema_changed + health; raw_json; SSR/HTML-фоллбэк; manual playwright; TBD gp:publisher |
| RSS Apple: пустые страницы при параллельности, лимит 10 стр | последовательный фетч + backoff 5/10/15; глубина через AMP |
| AMP — внутренний эндпоинт Apple | storefront-заголовок обязателен; детект поломки; для свежих данных хватает RSS |
| RuStore web-api — неофициальный | детект схемы (`elements`/`continuation`), SSR-фоллбэк `/catalog/app/{pkg}/reviews`, playwright-резерв |
| jev: inflight-лимит 5, 429 без Retry-After | пул 5 воркеров, ретрай 20 мс; конкур. выше 8 не поднимаем |
| deepseek: 429 при конкур. ≥8, дорогой выход | конкур. ≤5; только точечные задачи (цитаты/отчёты); лимит токенов в схеме |
| confidence ≠ вероятность правильности | порог per-вопрос + калибровка на gold; needs_human очередь |
| Дрейф разметки (правки промптов/таксономии) | версии вопросов; переразметка дельты; метрики до/после на gold |
| Долгий прогон/падение посреди батча | чекпоинт по-отзывно (прогресс = таблица аннотаций), рестарт с «дыр» |
| Данные обновились (edited) | text_hash в аннотациях → автопереразметка изменённых; дифф выгрузки |
| Токен/env недоступен в окружении | env → config.json; явная ошибка провайдера в health; пользовательские модели (groundwork) |
| Совместный доступ к SQLite (CLI + сервер) | WAL + busy_timeout + короткие транзакции; писатель — один процесс (сервер) |

---

## 15. Критерии готовности МВП (маппинг на ТЗ)

| Требование ТЗ | Как выполняем |
|---|---|
| До 10 приложений, вопрос своими словами, фильтры | каталог + дефолтные 11 Яндекс-приложений; компиляция агентом; параметры подборки + FTS5-ключевые слова |
| Жалобы, пожелания, удачные решения, о функции | базовый слой интентов + пользовательские вопросы |
| Превью «в подборке / за бортом» до выпуска | этап компиляции: превью + правки (overrides) |
| Поправить отбор на примере и сохранить | include/exclude + «few-shot пример» (version+1) |
| Сколько нашлось / сколько просмотрено | coverage: matched/scanned + total по сторам (AMP/elementsCount) |
| Цитаты и ссылки на оригиналы | этап 2 (deepseek, валидация подстроки) + review_url |
| Те же правила в следующем выпуске | версионированное TS-правило + api_version + версии вопросов |
| Повторяющиеся vs новые темы | diff selection_runs |
| Отдельная подборка на другой вопрос/набор | selections — множественные |
| 3+ приложения × 2 периода | 11 приложений; история (прототип: 2022–2026); демо-дифф по датам |
| Пограничные примеры (3 шт.) | критерии jev-вопросов + few-shot deepseek-этапа + gold |
| Точность распределения 80+% | per-question precision на мини-gold (50–100) + согласие моделей (96.6/85) |
| Скорость получения аналитики | jev: ~1 млн профилей/час, $29/1 млн; повторный срез = sync+дельта-профиль+run |
| Пользователь без технических компетенций | агент ведёт сценарии; дашборд — без TS/LLM |

---

## 16. Открытые вопросы и допущения

1. **Имя env-переменной токена в Платоне** — «вроде в python env»: сверить при встраивании (этап 5); до тех пор `ELIZA_API_TOKEN` как дефолт + fallback в config.json.
2. **GP-поиск каталога** (rpcid поиска batchexecute) — не разведан, спайк на этапе 1; фоллбэк — HTML-парсинг страницы поиска.
3. **Скриншоты Платона** (`01-overview.png`…), на которые ссылается дизайн-код, в папке отсутствуют — переснять с живого лаунчера (`127.0.0.1:7788`) через playwright на этапе 4; исходники стилей — `/tmp/opencode/platon-design/` (проверить, что не удалены).
4. **Huawei/Xiaomi** — вне МВП (по research: у Huawei Comments API для своих; у Xiaomi публичного нет). Страна/язык — параметры в схеме, RU в МВП.
5. **Имя проекта** — «Отклик» (otklik); при veto — «Срез» или `review-pulse`.
6. Токен в `bench/` лежит в открытом виде — при переносе кода пула в `core/annotate/` вынести в env (уже отражено в MODELS-INTEGRATION).
