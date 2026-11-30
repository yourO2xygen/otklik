# core/catalog — поиск приложений по сторам

Реализация каталога (PLAN.md §7.5): поиск кандидатов в App Store, Google Play
и RuStore для добавления приложения в базу. Только Node stdlib (`fetch`),
CommonJS, без ключей и внешних зависимостей.

Модули:

- `search.js` — `searchAllStores(query)` → `{app_store: [...], google_play: [...], rustore: [...]}`;
  плюс отдельные `searchAppStore` / `searchGooglePlay` / `searchRuStore`;
- `gp-template.js` — шаблон payload batchexecute-поиска Google Play (снят с живой страницы);
- `addApp.js` — `addAppFromCatalog(db, {...})` — фиксация выбора пользователя в БД;
- `resolve.js` — `resolveByName(query)` — поиск + группировка-догадка для агента;
- `test-catalog.js` — живой smoke-тест (`node core/catalog/test-catalog.js`).

## Как устроен поиск по каждому стору

### App Store — iTunes Search API (основной путь)

```
GET https://itunes.apple.com/search?term={q}&entity=software&country=ru&limit=10
```

Официальный открытый API без ключа. Ответ `results[]` уже JSON — просто
маппим поля. Гео фиксировано `country=ru` (как и весь «Отклик», §2 плана),
при необходимости добавляется параметром.

### Google Play — batchexecute rpcid `lGYRle` + фоллбэк на SSR HTML

Основной путь — тот же транспорт, что и сбор отзывов GP (`fetch-reviews.js`,
rpcid `oCPfdb`): POST `play.google.com/_/PlayStoreUi/data/batchexecute?rpcids=lGYRle&hl=ru&gl=ru`,
тело `f.req=[[["lGYRle", "<payload>", null, "generic"]]]`.

- `lGYRle` — rpcid поиска, снятый с живой страницы `/store/search`
  (headless-браузер, перехват XHR, 28.11.2026). Раньше страница поиска
  использовала rpcid `qnKhOb` для пагинации; текущий флоу: SSR-страница
  сразу содержит результаты, а `lGYRle` подтягивает кластер результатов.
- Payload (`gp-template.js`) — большая константа-шаблон с хинтами секций;
  запрос подставляется в плейсхолдер `@@QUERY@@` (массив `["<запрос>"]` в
  plaintext-части payload). Проверено подстановкой: сервер читает запрос
  из plaintext-части, а не из b64-токена внутри шаблона — шаблон один на
  все запросы.
- Ответ: префикс `)]}'`, строки `NNN\n[[…]]`, ищем `["wrb.fr","lGYRle","<json>"]`,
  внутренний JSON — данные поиска. Структура секций совпадает с SSR-фрагментом
  `ds:4` страницы поиска (маппинги ниже).

Фоллбэк (если batchexecute упал/сменил схему): GET HTML страницы
`play.google.com/store/search?q={q}&c=apps&hl=ru&gl=ru`, данные результатов —
`AF_initDataCallback({key: 'ds:4', data: […]})`, парсится тем же кодом.
Последний рубеж — regex по карточкам в разметке (href + aria-label; developer
и icon — из ближайшей разметки). Все три пути дают одинаковый набор полей;
на живых запросах основной и SSR-пути давали идентичные 20 кандидатов.

Маппинги полей (общие для ответа batchexecute и ds:4): секции — `data[0][1]`;
карточка точного совпадения — `section[23]` (title `[16,2,0,0]`, appId
`[16,3,12,0,0]`, developer `[16,2,68,0]`, icon `[16,2,95,0,3,2]`, rating
`[16,2,51,0,1]`); обычные карточки — `section[22][0]` (appId `[0,0,0]`,
title `[0,3]`, developer `[0,14]`, icon `[0,1,3,2]`, rating `[0,4,1]`).
Порядок секций нестабилен между запросами — парсер сканирует все секции.

Важно: `gl=ru` — в RU-витрине нет ряда приложений (например, Spotify),
поиск вернёт только похожие. Это не баг каталога, а свойство региона.

### RuStore — suggests веб-витрины

```
GET https://web-api.rustore.ru/v1/showcase/web/search/suggests?query={q}
User-Agent: браузерный, Referer: https://www.rustore.ru
```

Внутренний шлюз веб-витрины (разведка 28.11.2026, без токена и антибота).
Ответ `{"suggests":[{"text","packageName","iconUrl","versionId"}]}`.
Полного полнотекстового поиска через XHR нет — только suggests; для каталога
этого достаточно (топ-1 обычно точное совпадение). Разработчика suggests
не отдают → `developer: null` (UI сопоставляет по имени и иконке).

## Ограничения

- Все эндпоинты неофициальные, кроме iTunes Search API: контракт Google Play
  и RuStore может смениться. Детект по §7.4: пустой/нераспарсиваемый ответ
  → ошибка секции стора (не падение всего поиска); для GP автоматически
  включается фоллбэк-цепочка batchexecute → SSR HTML → regex.
- Ретраи: 2, только на обрывы/5xx/таймауты; 4xx — ошибка данных, не ретраится.
- GP-поиск — одна страница результатов (~20 кандидатов), пагинации нет:
  для МВП хватает, токен продолжения лежит в ответе (`section[22][1][3][1]`).
- Имена в разных сторах у одного приложения различаются (подзаголовки) —
  см. resolve.js: сопоставление эвристическое, всегда помечено guess.
- `resolveByName` группирует кандидатов по близости нормализованного имени.
  Это догадка, не склейка: UI показывает секции по сторам, выбор делает
  пользователь (PLAN §7.5). Возможны ложные склейки/пропуски — эвристику
  см. в `resolve.js` (пороги подобраны на живых данных Яндекс Музыка /
  Кинопоиск / Звук).

## Формат кандидата

Единый для трёх сторов:

```jsonc
{
  "store": "app_store",          // app_store | google_play | rustore
  "store_app_id": "520797969",   // AS: numeric id; GP/RuStore: packageName
  "name": "Яндекс Музыка, книги, подкасты",
  "developer": "Direct Cursus …",// RuStore: null
  "icon_url": "https://…",
  "url": "https://…",            // ссылка на карточку в сторе
  "extra": {                     // доп. поля стора (может быть null)
    "average_rating": 4.6,       // AS, GP
    "user_rating_count": 191644, // AS
    "genres": ["Музыка"]         // AS
  }
}
```

`searchAllStores` → три секции; секция с ошибкой = `{error: "…"}`.
`resolveByName` → `[{name_guess, guess: true, candidates: {<store>: […]} }]`,
упавший стор — `{error: "…"}` в каждой группе.

## Добавление приложения

`addAppFromCatalog(db, {name, ids: {google_play?, app_store?, rustore?},
icon_url, developer})`:

- `app_key = slugify(name)` — нижний регистр, кириллица транслитерируется
  («Яндекс Музыка» → `yandeks-muzyka`), не-буквы → дефисы;
- карточка пишется через `core/db` `addApp` (UPSERT: повторное добавление
  обновляет имя/иконку/разработчика, `added_at` не сбрасывается);
- каждая привязка — `addStoreId` (UPSERT по `(app_key, store)`);
- `store_url` строится канонически, если не передан явный.

Коллизия slug двух разных приложений — редкий случай, разрешается
UPSERT-ом в одну карточку; при добавлении из UI имя пользователь уже видел.

## Пропущено (осознанно)

- Пагинация GP-поиска и полный поиск RuStore (`/catalog/search` SSR) —
  токены/флоу разведаны, нужны только если 20/≈5 кандидатов станет мало.
- Поиск по другим странам/языкам: параметры `hl/gl/country` захардкожены
  в RU (единое гео МВП, §2 плана); вынос в параметры — одна строка.
