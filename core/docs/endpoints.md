# Разведанные эндпоинты сторов (обновлено 28.11.2026, живыми запросами)

Единая справка по транспортам сбора отзывов: эндпоинты, форматы, маппинг в
каноническую схему, пагинация, ограничения, известные баги и политика ретраев.
Адаптеры: `core/sources/*.js`, capabilities — `core/db/capabilities.js`
(заполняется по факту разведки здесь).

Гео/язык всех источников МВП: **RU / ru** (`country='RU'`, `lang='ru'`).

---

## 1. Google Play — `gp:scrape` (gp-scrape.js)

**Транспорт** (внутренний RPC веб-морды Play, референс — app-reviews/fetch-reviews.js):

```
POST https://play.google.com/_/PlayStoreUi/data/batchexecute?rpcids=oCPfdb&hl=ru&gl=ru
content-type: application/x-www-form-urlencoded;charset=UTF-8
body: f.req=<urlencoded JSON>
```

Тело запроса (сортировка «новые первыми» — sort=2; ~20 отзывов/страница):

```json
[[["oCPfdb", "<stringified>", null, "generic"]]]
<stringified> = [null,[2,2,[20,null,<continuation|null>],null,
  [null×9]],[ "<packageName>", 7]]
```

**Ответ**: поток строк `\n`-JSON; нужная строка содержит `wrb.fr`;
внутренний payload: `JSON.parse(JSON.parse(line)[0][2])`:

- `parsed[0]` — массив отзывов (страница);
- `parsed[1][1]` — continuation-токен следующей страницы (нет → конец).

**Индексы отзыва `r`** (сверено живым ответом 28.11.2026, ru.yandex.music):

| Индекс | Поле | Канон |
|---|---|---|
| `r[0]` | UUID отзыва | `store_review_id` |
| `r[1][0]` | имя автора | `author` |
| `r[2]` | оценка 1..5 | `rating` |
| `r[4]` | текст | `body` |
| `r[5][0]` | unix-секунды даты | `review_date` (×1000 → ISO) |
| `r[6]` | лайки | `thumbs_up` (дизлайков GP раздельно не отдаёт) |
| `r[7]` | `[имя разработчика, текст ответа, [unix-sec, nanos]]` | `reply_text` + `replied_at` |
| `r[10]` | версия приложения (reviewCreatedVersion) | `app_version` |
| `r[12]` | ML-теги Google (`vaf_*`) | только в raw, не анализируем |

`review_url` = `https://play.google.com/store/apps/details?id={pkg}&reviewId={id}`.
Не отдаёт: `title`, `device`, `is_edited`, дизлайки, total отзывов.

**Ошибки/нюансы**:
- нет `wrb.fr` / payload не парсится → `schema_changed`;
- при 20 отзывах/страницу глубина лимитируется числом страниц (config
  `sources.google_play.pages`);
- `thumbs_up` обычно 0–2 — живые лайки редки, не признак поломки.

---

## 2. App Store, основной путь — `as:rss` (as-rss.js)

```
GET https://itunes.apple.com/ru/rss/customerreviews/page={n}/id={appId}/sortby=mostrecent/json
```

- 50 отзывов/страница, максимум **10 страниц** (500 самых свежих);
- `sortby=mostrecent` — новые первыми; страницы запрашивать **последовательно**;
- записи без `im:rating` — карточка приложения в фиде: **пропускать**
  (на стр.1 встречается не всегда — обрабатываем всегда).

**Маппинг записи `e`:**

| RSS | Канон |
|---|---|
| `e.id.label` | `store_review_id` |
| `e.author.name.label` | `author` |
| `im:rating.label` | `rating` |
| `e.title.label` | `title` |
| `e.content.label` | `body` |
| `e.updated.label` (ISO c TZ) | `review_date` (→ UTC) |
| `im:version.label` | `app_version` |
| `e.link.attributes.href` | `review_url` |
| `im:voteSum.label` | `thumbs_up`/`thumbs_down` (сумма ±: знак → куда) |

Не отдаёт: `device`, ответы разработчика, `is_edited` (нет created — эвристика
`updated≠created` неприменима), total.

**ИЗВЕСТНЫЙ БАГ APPLE** (главная причина политики ретраев): при БЫРЫХ повторных
запросах страницы приходят ПУСТЫМИ — HTTP 200, `feed` без `entry`. Лечение:
- строго последовательный фетч (никакого параллелизма на страницы);
- пустая страница при 200 → retry с паузами **5/10/15 с**, до 4 попыток;
- после исчерпания — останов («конец фида»), не ошибка.

---

## 3. App Store, глубокая история — `as:amp` (as-amp.js)

Прямой `amp-api.apps.apple.com` требует `Authorization: Bearer` (401 без него).
В НОВОЙ веб-странице apps.apple.com (версия 2646.1.0, React-подобная, данные в
`<script id="serialized-server-data">`) токен **не встроен** — он приходит из
env на SSR-сервере Apple. Но клиент ходит через **относительный прокси сайта**,
который подставляет авторизацию сам:

```
GET https://apps.apple.com/api/apps/v1/catalog/ru/apps/{appId}/reviews
    ?l=ru&offset={N}&limit=20&platform=web&sort=recent
```

Работает **без токена и без JS** (Referer/UA браузера желательны). Проверено
живыми запросами 28.11.2026.

**Ответ**: JSON:API — `{next, data: [{id, type:'user-reviews', attributes}]}`.

`attributes` отзыва: `date` (ISO UTC), `isEdited` (bool), `rating`, `review`
(текст), `title`, `userName`, `developerResponse: {body, id, modified}`?.
→ `store_review_id`=id, `body`=review, `is_edited`=isEdited,
`reply_text`=developerResponse.body, `replied_at`=developerResponse.modified.
**id совпадает с RSS id** — дедуп между адаптерами работает.

**Нюансы формата** (все проверены живыми запросами):
- `limit` **≤ 20** (`limit=100` → 400 «Value must be an integer ≤ 20»);
- `sort=recent` — новые первыми; **без него порядок «полезные»** (даты
  вперемешку 2017/2020/2026) — для инкрементальности обязателен;
- поле `next` в ответе **БИТОЕ**: теряет `platform` и `sort` → следующий за ним
  запрос падает 400 («One or more platform must be specified»). Поэтому URL
  каждой страницы строим сами: `offset += 20`;
- **429 rate-limited** при частых запросах (несколько десятков подряд) →
  пауза между страницами 1500 мс, ретраи 429 с бекофом 2/8/20 с;
- `app_version` и `voteSum` AMP-прокси **не отдаёт** (capabilities: never).

**Summary (total для метрики покрытия)**: SSR-страница приложения
`https://apps.apple.com/ru/app/id{appId}` (редирект 301 на URL с именем —
следовать по нему) содержит `<script type="application/json"
id="serialized-server-data">`, внутри:
`data[0].data.shelfMapping.productRatings.items[0]` =
`{productId, ratingAverage, totalNumberOfRatings, ratingCounts[5★..1★]}`.
`totalNumberOfRatings` — все оценки (вкл. без текста), текстовых отзывов меньше.
Синк AS-RSS добирает этот total автоматически (config `app_store.amp: true`),
ошибка сводки — мягкая (не валит синк).

Глубина: страницы по 20 → например 250 страниц = 5000 отзывов; практикуются и
годы истории (в разведке встречались отзывы 2017 года на дефолтной «полезной»
выдаче). `--deep` в sync-all игнорирует watermark (режим backfill).

---

## 4. RuStore — `rustore:web` (rustore-web.js)

Публичный web-gateway витрины (без ключа и антибота; разведка —
app-reviews/rustore-research.md, сверено живым ответом 28.11.2026):

```
GET https://web-api.rustore.ru/v1/showcase/web/feedbacks/comments/{packageName}?limit=100&sortBy=NEW_FIRST[&continuation={n}]
User-Agent: <браузер>, Accept: application/json, Referer: https://www.rustore.ru
```

- `limit` обязателен, максимум **100**; `sortBy`: `NEW_FIRST` (наши), также
  `USEFUL_FIRST`, `POSITIVE_FIRST`, `NEGATIVE_FIRST`;
- **`continuation` — 0-based индекс СТРАНИЦЫ** (не смещение!): первый запрос
  без параметра → ответ `"continuation":"0"`; запрос с `continuation=0` →
  вторая страница и `"continuation":"1"`, и т.д. Проверено: `limit=10` →
  ответ тоже `"0"`; `continuation=200` при 14214 отзывах → пусто;
- конец списка: `{"elements":[],"elementsCount":0}` с HTTP 200 — стоп;
- `elementsCount` — всего отзывов (total для покрытия).

**Маппинг элемента**:

| RuStore | Канон |
|---|---|
| `id` | `store_review_id` |
| `firstName` | `author` (только имя) |
| `rating` | `rating` |
| `comment` | `body` |
| `commentDate` (ISO UTC) | `review_date` |
| `editedAt != null` | `is_edited` |
| `likesCount` / `dislikesCount` | `thumbs_up` / `thumbs_down` |
| `devResponse` / `devResponseDate` | `reply_text` / `replied_at` |
| — | `title`, `app_version`, `device` = null (web-api не отдаёт) |

`review_url` = `https://www.rustore.ru/catalog/app/{pkg}/reviews`.
Доп. в raw: `replies[]` (ветка комментариев), `totalRepliesCount` — в МВП
не анализируются.

**Нюансы**: 400/404 — честные JSON-ошибки (`"limit должно быть не больше 100"`,
404 `"Application with package name = X not found"`) — не ретраить;
8 последовательных запросов с паузами 350 мс — без 429/403; антибота нет.
См.данные: `is_edited` встречается часто (у свежих отзывов Яндекса ~27 из 100).

**Фоллбэки** (если web-api закроют — детект: нет `elements`/`continuation` →
`schema_changed`): SSR-страница `https://www.rustore.ru/catalog/app/{pkg}/reviews`
(первые 30 отзывов в flight-данных `self.__next_f.push` + ИИ-сводка
`feedbackSummary`), JSON-LD на странице приложения (5 последних + aggregateRating).

---

## 5. Ручное пополнение — `manual:playwright` (manual-import.js)

Staging-файл (JSON-массив), собранный агентом через playwright при поломке
скрапа (процедура — `core/docs/manual-import.md`, постановка PLAN.md §2.22).
Поля — канонические + алиасы (`id/rid`, `score`, `text/comment`,
`date/updated`, `version`, `url`, `developerReply/reply`).
Обязательные: `store_review_id` и (`body` или `rating`); ошибки по записям
собираются (импорт не валится целиком). Пишется с
`source='manual:playwright'`, `adapter_version='agent'`.

---

## 6. TBD-заглушки (§7.6: спроектированы, контракт не разведан)

| Источник | Что даёт | Статус |
|---|---|---|
| `tbd:appfollow` | агрегатор отзывов по API-ключу | контракт не разведан |
| `tbd:rustore-official` | `public-api-m.rustore.ru` + `Public-Token`: app_version, device | без токена 404 (проверено разведкой) |
| `tbd:asc-api` | App Store Connect API (только свои приложения, JWT) | нет ключа |
| `tbd:gp-publisher` | Google Play Publishing API (сервисный аккаунт) | нет аккаунта; офиц. лимит — отзывы за 7 дней |

Каждый модуль отдаёт `status='TBD'` и `fetchNew` бросает понятную ошибку
«TBD: источник спроектирован, контракт не разведан» — конфиг/настройки видят
источник и показывают подпись.

---

## 7. Политика запросов и ретраев (общая, §7.1)

- **Последовательные** запросы; пауза 300–500 мс (config `sources.*.pauseMs`;
  AMP — 1500 мс, агрессивнее rate-limit).
- **Ретраи с экспоненциальным backoff, 3 попытки**: 5xx / таймаут / 429
  (rate_limited — отдельный код) / пустая страница AS (5/10/15 с).
- **НЕ ретраить**: 400, 404 (ошибки данных), 401/403 (auth_failed).
- UA браузера + `Accept: application/json` (+ `Referer rustore.ru`,
  + `Referer apps.apple.com` для AMP-прокси).
- Реализация: `core/sources/http.js` (`httpRequest` + `SourceError`).

**Коды ошибок таксономии** (§7.4, пишутся в `source_health`):

| Код | Когда | Ретраится? |
|---|---|---|
| `rate_limited` | HTTP 429 | да (бекоф 2/8/20 с у AMP) |
| `schema_changed` | ответ не парсится / нет ожидаемых ключей (`wrb.fr` GP, `feed.entry` AS, `data[]` AMP, `elements` RuStore) / 200 без JSON / прочие 400 | нет → после 3 подряд broken |
| `network` | 5xx, таймаут, fetch failed | да |
| `not_found` | 404/410 (нет приложения в сторе) | нет |
| `auth_failed` | 401/403 | нет |
| `empty` | 200, но отзывов нет (new app) | нет (не ошибка) |

3 ошибки подряд → источник `broken` (баннер на главной дашборда, тихий статус
в настройках, уведомление агенту при опросе).

---

## 8. Инкрементальность и дифф (§7.3, sync.js)

- Watermark на `(app_key, store, country)` = дата самого нового отзыва;
  повторные обходы — только новее watermark (стоп на первом строго старом).
- Дифф выгрузки: `added` / `changed_text` (текст изменился → `is_edited=1`,
  `text_hash` пересчитан → переразметка только этого отзыва) /
  `gone_from_window` — ранее известные отзывы, не встретившиеся в окне
  (считается только при полном обходе окна `stoppedBy=end`).
- Total: RuStore `elementsCount`, AS — AMP-сводка `totalNumberOfRatings`;
  GP total не даёт.
- Глубокая история (backfill): `sync-all --adapter as:amp --deep --pages N` —
  идёт от новых к старым БЕЗ остановки по watermark.
