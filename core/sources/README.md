# core/sources

Адаптеры источников отзывов (PLAN.md §7; разведка эндпоинтов —
`../docs/endpoints.md`):

| Модуль | source (id) | Стор | Статус | Транспорт |
|---|---|---|---|---|
| `gp-scrape.js` | `gp:scrape` | google_play | ok | batchexecute `oCPfdb` |
| `as-rss.js` | `as:rss` | app_store | ok | RSS customerreviews (основной путь AS) |
| `as-amp.js` | `as:amp` | app_store | ok | веб-прокси AMP user-reviews (глубокая история + total) |
| `rustore-web.js` | `rustore:web` | rustore | ok | web-api витрины RuStore |
| `manual-import.js` | `manual:playwright` | любой | ok | staging-файл (playwright-фоллбэк) |
| `appfollow.js` | `tbd:appfollow` | — | TBD | контракт не разведан |
| `rustore-official.js` | `tbd:rustore-official` | rustore | TBD | Public-Token (app_version/device) |
| `asc-api.js` | `tbd:asc-api` | app_store | TBD | App Store Connect JWT |
| `gp-publisher.js` | `tbd:gp-publisher` | google_play | TBD | Publishing API (сервисный аккаунт) |

Инфраструктура:

- `http.js` — `SourceError` (таксономия §7.4) + `httpRequest` (ретраи с
  бекофом на 5xx/таймаут/429; 400/404 не ретраятся) + `sleep`;
- `adapter.js` — интерфейс/реестр адаптеров, канонический формат отзыва
  (CANONICAL_FIELDS = поля таблицы reviews), выбор основного адаптера стора;
- `sync.js` — ядро инкрементальности: `syncAppStore` (watermark, upsert+raw,
  дифф {added, changed_text, gone_from_window}, sync_state, source_health),
  `registerHandlers(db)` для `core/jobs/runner`, `enqueueSyncJob` с дедупом;
- `seed-apps.js` — сид 11 дефолтных приложений Яндекса (RuStore — живая
  проверка packageName).

CLI-скрипты (запуск из корня проекта):

```
node core/sources/seed-apps.js                 # сид приложений (+capabilities)
node core/sources/test-sources.js              # живой smoke: Яндекс Музыка × 3 стора
                                               # (по умолчанию БД временная в /tmp/opencode;
                                               #  живая reviews.db — только --db ПУТЬ [--i-know])
node core/sources/sync-all.js [--app k] [--pages N] [--store s] [--adapter a] [--deep]
```

Контракт адаптера и канонического отзыва — комментарий в `adapter.js`.
Возможности полей (provenance) — не в коде, а в БД: `source_capabilities`
(сид `core/db/capabilities.js`, заполняется по факту разведки).
