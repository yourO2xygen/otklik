# QueryApi и подборки — контракт (`api_version: '1'`)

Аналитический слой «Отклика». Читает `reviews.db` через prepared statements.
Числа считает только SQL — LLM их не считает и не видит.
`author` из всех ответов вырезан (гигиена: не уходит в промпты, дашборд, отчёты, CSV).

Модули:
- `core/query/index.js` — QueryApi (чтение, статистика, динамика, покрытие, сравнение).
- `core/query/selection.js` — подборки, прогоны, diff, цитаты.
- `core/report/report.js` — отчёты (Markdown) и экспорт CSV.

Фабрика с привязанной БД (удобно серверу): `createQueryApi(db)`.

## 1. QueryApi (`core/query/index.js`)

Общие параметры фильтров: `app_keys`/`apps` (массив app_key), `stores`,
`dateFrom`/`dateTo` (ISO, включительно), `ratings` (массив 1–5),
`q` (FTS MATCH, trigram — русский по подстроке) и/или `keywords` (объединяются OR).
Аннотации учитываются только актуальные (`text_hash` совпадает + текущая версия item).

### getReviews(filters)
→ `{ api_version, total, rows: [{ id, app_key, app_name, store, rating, title, body,
review_date, app_version, review_url, is_edited … }], limit, offset }`.
`author` отсутствует. `total` считается по тем же условиям без лимита.

### getCoverage({ apps, dateFrom, dateTo })
→ `{ rows: [{ app_key, app_name, store, scanned (отзывов в базе за период),
annotated (актуально размечено), store_total (sync_state.last_total — «всего оценок
в сторе», null если источник не даёт) }] }`.

### getTopicStats({ apps, stores, question_ids, dateFrom, dateTo, sentiment })
По каждому вопросу: `count` (triggered), `share` (доля от размеченных в области),
`distribution`:
- noul → `{ yes, no }` (да = noul ≥ 0.5);
- choice → `{ [класс]: n }`;
- score → `{ mean, histogram: { [score]: n } }` (по всем размеченным).
`sentiment` — разбивка triggered по sentiment-вопросу и фильтр
(`'positive' | 'negative' | 'mixed' | 'neutral'`).

### getTimeseries({ app_keys, question_id, bucket: 'day'|'week'|'month', dateFrom, dateTo, value?, min_score? })
Динамика для SVG-графика: `{ buckets: [метки], series: [{ app_key, points: [n],
shares: [n|null], annotated: [n] }] }`.
week-бакет — понедельник недели (UTC); shares округлены до 4 знаков; пустой бакет → `null`.

### getRatingTimeseries({ app_keys, stores, bucket: 'day'|'week'|'month', dateFrom, dateTo })
Динамика средней оценки (мини-график вкладки «Отзывы»): `{ buckets: [метки],
series: [{ key: 'avg_rating', title: 'Средняя оценка', points: [1..5|null] },
{ key: 'count', title: 'Отзывов', points: [n] }] }`. avg — средний rating
отзывов бакета (rating NOT NULL; нет отзывов с оценкой → `null`), округление до
2 знаков; count — отзывов в бакете. Ось бакетов и диапазон — как у getTimeseries.

### compareApps({ app_keys, question_ids, … })
Срез тем по приложениям рядом (сгруппированные бары):
`{ questions: [{ question_id, question_key, title, apps: [{ app_key, count, share }] }] }`.

### getQuestionStats({ app_key? })
По вопросам: `annotated`, `confidence` (гистограмма
`null / <0.5 / 0.5-0.7 / 0.7-0.85 / 0.85-0.95 / >=0.95`),
`needs_human` (confidence < min_confidence вопроса), `gold` (precision по gold_labels
или null).

### getQuotesForRun(run_id, opts) / getQuotesForReviews(review_ids, opts)
Обёртки над `quotes` (цитаты к прогонам/отзывам).

## 2. Подборки (`core/query/selection.js`) — воспроизводимость (ТЗ)

### createSelection(db, { name, question_text, params, ts_code?, overrides? })
`params` = `{ apps, stores, dateFrom, dateTo, ratings, keywords,
questions: [question_id | key] }`. Канонизируется `canonicalParams` и хранится
в `selections.params_json` с `api_version` — прогон можно повторить с теми же
правилами позже.

Правило матчинга (детерминированное — только SQL и порог 0.5): отзыв в области
params **и** по каждому выбранному вопросу сработал критерий:
- noul: value ≥ 0.5;
- choice/score — критерий из `criteria` вопроса (см. `questionHit`).
Неактуальные аннотации (текст изменился / другая версия item) не учитываются.

`overrides` = `{ include: [review_id], exclude: [review_id] }` — ручные вкл/искл
поверх правила.

### ts_code (опционально)
JS-код фильтра, исполняется ПОВЕРХ params-правила как
`new Function('review', 'annotations', code)` в try/catch. Код доверенный
(генерирует агент), `api_version` фиксируется в подборке; при несовместимой версии —
отказ исполнения. Ошибки не валят прогон: отзыв не матчится, число ошибок →
`ts_errors` (по matched-области).

### previewSelection(db, sel, { inLimit, outLimit })
Превью до прогона: примеры «попал» и «за бортом» с кратким «почему»
(какие вопросы сработали).

### runSelection(db, selection_id, { skip_quotes? })
Джоба `selection_run` (регистрируется `registerHandlers`): создаёт прогон
(`selection_runs`), матчит, пишет счётчики и `selection_matches`; затем цитаты для
топ-N=30 отзывов (по confidence) через deepseek (`extractQuotes`, валидация
дословности подстрокой по normalizeText; `skip_quotes` — для офлайн-режима).

### diffRuns(db, runA, runB, { question_ids? })
Поверх `core/db runs.diffRuns`: `{ both, onlyA, onlyB,
themes: [{ question_key, item_key, countA, countB, delta, status:
'new' | 'gone' | 'grew' | 'fell' | 'same', status_ru, recurring,
distributionA, distributionB }] }` — «повторяющиеся против новых тем» одним вызовом;
темы отсортированы по |Δ|.

## 3. Отчёты (`core/report/report.js`)

### buildReport(db, run_id, { withLLM: false, compare_run_id? })
Markdown по прогону: заголовок и вопрос подборки; покрытие (найдено/просмотрено/
размечено + тоталы сторов с пометками по capabilities); таблицы тем по приложениям
(count, %, sentiment); сегменты по датам/storам/версиям (если поле есть у источника);
топ-цитаты (quote + review_url + app_name); при `compare_run_id` — секция
«Повторяющиеся vs новые темы»; секция «Выводы» — `withLLM: true` заполняет deepseek
(strict json_schema `{conclusions}`; в промпт уходят готовые агрегаты, модель не считает).
Сохранение: строка в `reports` + файл `otklik/reports/report-run-<id>.md`.

### exportCSV(db, run_id) / exportCSVReviews(db, filters)
CSV без зависимостей (экранирование кавычек): поля отзыва + колонки вопросов
подборки/активных вопросов; `author` не выгружается.

## 4. Инварианты (проверены локальным офлайн-тестом, 84/84)

- matched ⊂ scanned; счётчики джобы совпадают с фактом;
- overrides работают поверх правила;
- ошибки ts_code не валят прогон (ts_errors по matched-области);
- diff: both/onlyA/onlyB — дизъюнктные множества review_id;
- недельные бакеты — понедельники; пустые бакеты → shares = null;
- author отсутствует во всех выгрузках.
