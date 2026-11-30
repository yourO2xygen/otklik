# core/catalog

Поиск приложений по сторам для добавления в базу (PLAN.md §7.5): три поиска
параллельно, секция с ошибкой не валит остальные.

- `search.js` — `searchAllStores(query)` → `{app_store, google_play, rustore}`;
  App Store — iTunes Search API; Google Play — batchexecute rpcid `lGYRle`
  (+ фоллбэк SSR HTML и regex по разметке); RuStore — suggests веб-витрины;
- `gp-template.js` — шаблон payload GP-поиска (снят с живой страницы 28.11.2026);
- `addApp.js` — `addAppFromCatalog(db, {name, ids, icon_url, developer})` —
  `apps` + `app_store_ids` через core/db, `app_key = slug(name)`;
- `resolve.js` — `resolveByName(query)` — поиск + группировка «похоже одно
  приложение» по нормализованному имени (guess, НЕ авто-склейка);
- `test-catalog.js` — живой smoke-тест: `node core/catalog/test-catalog.js`
  (БД — временная в /tmp/opencode, reviews.db не трогает).

Как устроен каждый стор, маппинги полей, ограничения и формат кандидатов —
`../docs/catalog.md`.
