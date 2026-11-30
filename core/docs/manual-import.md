# Ручное пополнение БД (manual:playwright)

Фоллбэк, когда автоматические источники не отдают данные: агент собирает отзывы
вручную (playwright) и импортирует через staging-файл. Реализация —
`core/sources/manual-import.js` (`importStaging`), постановка — PLAN §2.22.

## Когда нужен

- `source_health` показывает `broken` / `schema_changed` (эндпоинт стора
  изменился, 3 ошибки подряд) и фоллбэк-цепочка источника не помогла;
- жёсткий rate-limit/бан (429/403 на регулярные обходы);
- приложение/регион запрещено скрапить автоматикой, но страница открыта
  в браузере.

**Политика: НЕ вставлять отзывы руками в SQLite** (никаких INSERT'ов в
`reviews`/`reviews_raw` мимо кода). Только staging-файл через
`importStaging` / `cli import-reviews` — иначе не будет сырья (`raw_json`),
провенанса, нормализации и дедупа. Сырьё пишем всегда (PLAN §2.7): криво
замапленное поле можно доряжить из raw позже без повторного обхода.

## Формат staging-файла

JSON-массив записей в каноническом формате (поля таблицы `reviews`;
отсутствующие поля допустимы). Код — `mapStagingRecord` в
`core/sources/manual-import.js`.

Обязательные: `store_review_id` и (`body` или `rating`) — иначе запись
пропускается с ошибкой (импорт не валится целиком). `rating` — целое 1..5.
Даты парсятся `new Date(…)` → ISO UTC; непарсящаяся дата — ошибка записи.
Весь файл: `importStaging(db, файл, {app_key, store})` — `app_key` и `store`
обязательны, приложение должно уже быть в `apps` (иначе добавьте через
каталог); не-массив/не-читаемый файл — исключение.

Канонические поля и поддерживаемые алиасы (первое непустое выигрывает):

| Канон | Алиасы | Ноты |
|---|---|---|
| `store_review_id` | `id`, `rid` | приводится к строке |
| `body` | `text`, `comment` | |
| `rating` | `score` | целое 1..5 |
| `review_date` | `date`, `updated` | → ISO UTC |
| `app_version` | `version` | |
| `review_url` | `url` | |
| `reply_text` | `developerReply`, `reply` | |
| `author` | `userName`, `user` | хранится, но не уходит в LLM/отчёты |
| `thumbs_up` / `thumbs_down` | `likesCount` / `dislikesCount` | дефолт 0 |
| `title`, `device`, `lang`, `country`, `replied_at`, `is_edited`, `store_app_id` | — | опционально (`country` дефолт `RU`) |

Результат: `{ok, imported, updated, changedText, skipped, errors[]}` —
ошибки по записям с номерами, остальные импортируются.

Пример (один файл, три стора — `store` можно задать per-запись):

```json
[
  {
    "store": "google_play",
    "store_app_id": "ru.yandex.music",
    "id": "gp:abc123-uuid-отзыва-из-url",
    "score": 2,
    "text": "После обновления не входит по коду...",
    "date": 1732752000000,
    "version": "2026.11.3",
    "url": "https://play.google.com/store/apps/details?id=ru.yandex.music&reviewId=gp-uuid-…"
  },
  {
    "store": "app_store",
    "id": "5207979697",
    "rating": 1,
    "title": "Не заходит",
    "comment": "Сменил телефон — код не приходит",
    "updated": "2026-11-20T09:15:00Z",
    "developerReply": "Напишите в поддержку..."
  },
  {
    "store": "rustore",
    "rid": 9876543210123,
    "rating": 5,
    "comment": "Всё работает, спасибо",
    "date": "2026-11-25T14:00:00.000Z",
    "likesCount": 3,
    "dislikesCount": 0,
    "devResponse": "Спасибо за отзыв!"
  }
]
```

Импорт:

```
node cli.js import-reviews staging.json --app yandeks-muzyka --store google_play --source manual:playwright
```

(точный синтаксис флагов — `cli.js help` / SKILL.md; PLAN §11:
`import-reviews <файл> --source manual:playwright`. Программный путь —
`importStaging(db, 'staging.json', {app_key, store})`; `store` — дефолт
для записей без своего поля `store`).

## Сценарий сбора через playwright (агент)

1. Открыть страницу отзывов стора (для демо-приложений URL известны из
   `app_store_ids.store_url`; эндпоинты и маппинги — `endpoints.md`).
2. Вытащить массив отзывов из DOM/flight-данных страницы.
3. Привести к staging-формату (алиасы выше), сохранить JSON-файл
   (например, `/tmp/opencode/staging-<app>-<store>.json`).
4. `importStaging` или `cli import-reviews`; проверить `cli status`.

Ловушки по сторам (детали — `endpoints.md`):

- **ID форматы различаются**: GP — UUID (`reviewId` в URL), AS — числовой id
  (RSS `e.id.label`; совпадает с AMP id — дедуп между путями AS работает),
  RuStore — int64. Не выдумывайте id (транслит имени/хэш текста) — дедуп
  строится на настоящем `store_review_id`.
- **Даты — ISO 8601 UTC**; у GP в странице это unix-секунды (×1000 → ISO),
  у AS-RSS `updated` с TZ → нормализуется в UTC.
- **AS**: записи без оценки (`im:rating`) — карточка приложения, не отзыв;
  их не брать. `voteSum` — сумма ±, знак раскладывается в лайки/дизлайки.
- **RuStore**: `id` и `firstName`/`comment`/`commentDate`/`likesCount`/
  `dislikesCount`/`devResponse` маппятся алиасами автоматически.
- Разные сторы одного приложения — отдельные записи с разным `store`
  (или отдельные файлы с `--store`).

## Что потом (provenance и дедуп)

- Записи помечаются `source='manual:playwright'`, `adapter_version='agent'` —
  видно в `reviews.source` (фильтры/отчёты), в `source_capabilities` для
  источника `manual:playwright` поля помечены «по данным» (что реально
  собрали, то и есть).
- Дубли не страшны: UPSERT по UNIQUE `(store, app_key, store_review_id)` —
  повторный импорт того же отзыва обновит запись (а не создаст копию);
  `changed_text` пересчитает `text_hash` → переразметка только этого отзыва.
  Пересечение «скрап уже собрал + агент принёс» редко (скрап сломан), но
  даже оно схлопнется в одну строку, если id совпадают.
- `raw_json` оригинал записи сохраняется в `reviews_raw` — можно
  пере-нормализовать поле позже, не лазая в стор снова.
