# Архитектура «Отклика»

Обзор для нового разработчика: слои, модули, потоки данных, схема БД, ключевые
решения. Детали — по ссылкам на README модулей и соседние доки; источники
принятых решений — PLAN.md (§2 журнал, §3 архитектура, §7–§9 слои).

## Птичий взгляд

```
sources (адаптеры сторов) ──► reviews_raw ──► reviews (канон, UPSERT)
        │ capabilities, sync_state, source_health
        ▼
annotate (jev primary → deepseek fallback) ──► annotations (по-отзывно)
        ▼
query/selection (QueryApi, правила отбора) ──► selection_runs/matches ──► quotes
        ▼
report (md/csv: числа — SQL, текст — report-модель)
```

- Два интерфейса над одним ядром: **агент** (OpenCode + скилл, ходит через
  `cli.js`) и **человек** (дашборд в браузере). Ядро одно — `core/` + БД.
- **Джобы — чекпоинт-механика**: любое длинное действие (sync, profile,
  selection_run, report) — строка в `jobs`. Чекпоинт не отдельный файл, а сами
  таблицы: прогресс профилирования = таблица `annotations`, джоба `profile` =
  «закрыть дыры» (`getMissingProfiles` — отзывы без актуальных аннотаций).
  Падение/рестарт продолжается с места разрыва, всё идемпотентно.
- **Единственный исполнитель джоб — сервер дашборда** (живёт постоянно, режим
  `once=false` исполнителя). Агент джобы только ставит и читает статусы; если
  сервер не поднят, CLI исполняет очередь сам (`once=true`) — писатель в SQLite
  всегда один процесс (WAL + короткие транзакции).
- БД `reviews.db` — единственное состояние: приложения, отзывы, аннотации,
  подборки, снапшоты UI (`ui_state`) — агент работает даже при выключенном
  сервере, читая БД напрямую.

## Модули

| Путь | Назначение | Ключевое |
|---|---|---|
| `core/db` | слой БД (SQLite, WAL, `node:sqlite`), все таблицы | `openDb(path)`; `reviews.upsertReview` (детект изменений), `annotations.getMissingProfiles`, `jobs.claimNextJob` (атомарный), `questions.upsertQuestion`, `runs.diffRuns`, остальные модули по `core/db/README.md` |
| `core/sources` | адаптеры сторов + ядро синка | `gp-scrape` / `as-rss` / `as-amp` / `rustore-web` / `manual-import` (+4 TBD); `sync.syncAppStore` (watermark, дифф, health), `http.SourceError` + `httpRequest`; контракт адаптера — `adapter.js` |
| `core/catalog` | поиск приложений по трём сторам | `search.searchAllStores(query)`, `addApp.addAppFromCatalog(db, …)`, `resolve.resolveByName(query)` |
| `core/annotate` | разметка (двухэтапная) | `jev.js` (пул 5), `deepseek.js` (json_schema strict), `base-questions.seedBaseQuestions`, `annotate.runProfile` + `estimate` (dry-run), `quotes.extractQuotes`, `needs-human.getNeedsHuman` |
| `core/jobs` | исполнитель джоб | `runner.runPendingJobs(db, handlers, {once})`, `jobCtx.setProgress/finish` |
| `core/query` | аналитика (только SQL считает числа) | `createQueryApi(db)`: `getReviews/getCoverage/getTopicStats/getTimeseries/compareApps`; `selection.js`: `createSelection/previewSelection/runSelection/diffRuns` |
| `core/report` | отчёты | `report.buildReport(db, run_id, {withLLM, compare_run_id})`, `exportCSV/exportCSVReviews` |
| `dashboard/page` | page-module дашборда (дизайн Платона) | `mount(rootEl, api)` — одна кодовая база для embedded и standalone |
| `dashboard/standalone` | мини-шелл Платона (рабочий режим) | монтирует `../page/`; сервер — `dashboard/server.js` |
| `cli.js` | команды агента: `status/up/down/jobs/sync/profile/search/add-app/state/import-reviews/report` | см. PLAN §11 |

Весь код — CommonJS, только Node stdlib (`fetch`, `node:sqlite`), без npm.

## Потоки данных

**Сбор** (`core/sources/sync.js`): `syncAppStore` обходит адаптер стора
последовательно, пишет сырьё в `reviews_raw` (всегда), нормализует и
UPSERT'ит в `reviews`. Watermark в `sync_state` на `(app_key, store, country)` —
повторные обходы только новее. Дифф выгрузки: `added` / `changed_text`
(пересчёт `text_hash`, `is_edited=1`) / `gone_from_window`. Ошибки — таксономия
`rate_limited | schema_changed | auth_failed | network | empty | not_found`
в `source_health` (3 подряд → `broken`).

**Разметка** (`core/annotate/annotate.js`, джоба `profile`): дыры
(`getMissingProfiles`: отзывы в области без актуальных аннотаций — совпадение
`text_hash` + текущая `item_version`) → батчи по 20 отзывов → jev (один запрос =
один отзыв × ≤24 items, пул 5) → аннотации по-отзывно с `model_role='primary'`.
Отзыв, на котором jev упал после ретраев, целиком до размечает deepseek
(`model_role='fallback'`, `json_schema` с той же семантикой items).
Чекпоинт = сама таблица `annotations`: каждый отзыв пишется отдельно, падение
не теряет работу. Кэш-ключ фактически `(text_hash, item_key, item_version, model)`.
Низкий confidence → очередь `needs_human`.

**Подборки** (`core/query/selection.js`): подборка = `selections`
(`question_text` + канонизированные `params_json` + `api_version` + опц.
`ts_code` + `overrides_json`). Прогон (джоба `selection_run`): матчит отзывы
детерминированно (SQL-правило по params: noul ≥ 0.5 / критерии choice/score;
`ts_code` поверх) → `selection_runs` + `selection_matches` → цитаты для топ-30
по confidence через deepseek (валидация «дословная подстрока body») → отчёт.
Повторный прогон с теми же правилами → `diffRuns` = «повторяющиеся vs новые
темы». Подробности и инварианты — `query-api.md`.

## Схема БД (19 таблиц, группы)

Полный DDL — `core/db/schema.sql`, принципы — PLAN §6.

| Группа | Таблицы | Назначение |
|---|---|---|
| Приложения | `apps`, `app_store_ids` | карточка по `app_key` + ID в сторах (GP/RuStore: packageName, AS: numeric id) |
| Provenance | `source_capabilities` | источник → поле → available/never/partial + причина (не догадки) |
| Отзывы | `reviews_raw`, `reviews`, `reviews_fts` | сырьё (форматы меняются — нормализуем из него заново), канон (UNIQUE `(store, app_key, store_review_id)`), FTS5 trigram |
| Синк | `sync_state`, `source_health` | watermark на (app, store, country); ошибки источников (broken после 3 подряд) |
| Джобы | `jobs` | очередь (queued/running/paused/done/failed/cancelled), прогресс, лог; писатель один |
| Разметка | `questions`, `question_items`, `annotations`, `quotes`, `gold_labels` | вопрос (version при любой правке) → items (jev noul/choice/score) → аннотации (text_hash, model_role, трассировка) → цитаты (validated) → эталон для точности |
| Подборки | `selections`, `selection_runs`, `selection_matches` | воспроизводимые правила отбора + прогоны + состав matched |
| UI и отчёты | `ui_state`, `reports` | снапшоты дашборда (агент читает при выключенном сервере); файлы отчётов |

## Ключевые решения (и почему)

- **Без npm**: скалярный скилл-пакет, `node:sqlite` + `fetch` покрывают всё;
  никаких сборок и CDN — меньше точек отказа, дашборд это vanilla JS.
- **UPSERT-дедуп как ядро**: единый ключ `(store, app_key, store_review_id)`
  суммирует источники; детект `changed_text` → `text_hash` → авто-переразметка
  только изменённых — повторные выгрузки дёшевы и безопасны.
- **Гигиена автора**: `author` не уходит в промпты, не показывается в отчётах,
  не выгружается в CSV (вырезается на уровне QueryApi).
- **Provenance через capabilities**: недоступное поле — явное предупреждение
  («поле недоступно из источника X»), никаких тихих пустых срезов; `raw_json`
  пишем всегда — поле можно додержать позже.
- **Двухэтапная разметка**: jev — массовое профилирование (дёшево/быстро),
  deepseek — точечные цитаты/выводы. «Модель только размечает, числа считает
  SQL/TS» — правила отбора исполняемые и версионированные (ТЗ: «те же правила
  в следующем выпуске»).

## Как расширять

- **Новый источник**: интерфейс `SourceAdapter` — `core/sources/adapter.js`
  (контракт в комментарии), транспорта и маппинга — `endpoints.md`; сида
  capabilities — `core/db/capabilities.js`; инструкция — `adding-source.md`
  (PLAN §7.6 про TBD-заглушки).
- **Новый вопрос**: `upsertQuestion` (`core/db/questions.js`) — 1–3 items
  (jev noul/choice/score), автоматически `version+1` → переразметка только
  этого вопроса; пошагово — `adding-question.md`.
- **Новое поле в отчёте**: сегменты считаются в `core/report/report.js`
  (`runSegments` и соседи) через SQL поверх `selection_matches`; для нового
  среза по полю отзыва — SELECT в `report.js` + столбец в шаблоне md; если
  поле зависит от источника — сначала строка в `source_capabilities`
  (предупреждение §7.2), затем колонка с пометкой о доступности.
