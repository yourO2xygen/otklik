# otklik — Python-библиотека скилла

Агент пишет **один Python-скрипт в нужном порядке** и получает готовый результат
для ответа пользователю — вместо десятков отдельных вызовов CLI/инструментов.
Несколько скриптов за задачу — нормально (см. «Скрипты по шагам» ниже).

## Разделение труда (главный принцип)

| Что | Кто | Почему |
|---|---|---|
| Читать/считать числа | **Python, sqlite3** | числа всегда из SQL, без парсинга stdout |
| Собрать отзывы из сторов, разметка LLM, цитаты, отчёты | **node cli.js** (мост `bridge`) | скраперы трёх сторов, jev-пул, валидация — одна реализация, без дублей |
| Факты после мутаций | **Python, из БД** | sync_state, selection_runs, reports — структурированно |

Мутирующие функции запускают `node cli.js` синхронно (cwd = корень скилла),
поэтому скрипт просто ждёт завершения, а затем читает факты из БД.

## Подключение

```python
import sys
sys.path.insert(0, "<корень скилла>/python")   # каталог, где лежит SKILL.md
import otklik as otk
```

Корень скилла определяется сам (по положению пакета, env `OTKLIK_ROOT`,
или подъёмом от cwd). Путь к БД: env `OTKLIK_DB`, иначе `<корень>/reviews.db`.

Требования: Python ≥ 3.8 (только stdlib), Node ≥ 22.5 — для мутаций.

## API-справочник (сигнатуры и формы результатов)

Читатели принимают фильтры `apps` (список app_key), `stores`, `date_from`/`date_to`
(«YYYY-MM-DD»), `ratings` ([1..5]); у всех последним keyword-аргументом `con`
(sqlite3.Connection) — если не передать, библиотека сама откроет и закроет соединение.

**Состояние**
- `snapshot(token_check=True) -> {root, db_path, server{running,url}, token{found,text},
  totals{apps, reviews, reviews_by_store, reviews_period, annotated_reviews,
  annotation_gaps, questions, questions_gaps{ключ: сколько отзывов не размечено},
  quotes, selections, runs, gold_labels}, apps[{app_key,name,stores[{store,
  store_reviews,watermark,last_run_at,last_status,store_total}],reviews,annotated,
  annotated_pct,date_min,date_max}], questions[{id,key,layer,title,version,items[
  {item_key,jev_type,values,score_levels}],annotated,of,pct,status,needs_human,gold}],
  selections[...], jobs_recent[...], source_health[...], capabilities{источник:{поле:availability}}}`
- `brief(snap=None) -> str` (текст, НЕ JSON); `server_status()`, `token_status()`, `jobs(status=None, limit=20) -> [строки jobs]`

**Чтение**
- `get_reviews(apps=None, stores=None, date_from=None, date_to=None, ratings=None,
  q=None, keywords=None, limit=50, offset=0, truncate=None) -> {total, limit, offset,
  rows[{id, app_key, app_name, store, rating, title, body, review_date, app_version,
  device, review_url, is_edited, ...}]}` — author вырезан; `q` — готовое FTS5-выражение,
  `keywords` — слова через OR (кавычки вырезаются автоматически)
- `get_coverage(apps=None, date_from=None, date_to=None) -> {period, rows[{app_key,
  app_name, store, scanned, annotated, store_total, last_sync_at, last_sync_status}]}`
- `get_topic_stats(apps=None, stores=None, question_ids=None, date_from=None,
  date_to=None, ratings=None, keywords=None, q=None, sentiment=None) -> {period, apps,
  total (отзывов в области), questions[{question_id, question_key, title, layer,
  item_key, jev_type, annotated, count (тема сработала), share, distribution, sentiment}]}`

  ⚠️ ключ вопроса в ответе — **question_key** (не `key`)
- `compare_apps(app_keys=None, question_ids=None, stores=None, date_from=None,
  date_to=None, sentiment=None) -> {apps [порядок], questions[{..., apps[{app_key,
  annotated, count, share, distribution, sentiment}]}]}`
- `get_timeseries(app_keys=None, question_id=КЛЮЧ_ИЛИ_ID, bucket='day'|'week'|'month'|'quarter',
  date_from=None, date_to=None, value=КЛАСС_CHOICE, min_score=1) -> {question_key,
  buckets, series[{app_key, points, shares, annotated}]}`
- `get_rating_timeseries(app_keys=None, stores=None, bucket='day'|'week'|'month', ...)
  -> {buckets, series[{key:'avg_rating'|'count', points}]}`
- `question_coverage(question, apps=None, stores=None, date_from=None, date_to=None,
  ratings=None) -> {question{key,title}, total_missing, rows[{app_key, app_name, of,
  annotated, missing, pct}]}` — чего не хватает разметке вопроса, по приложениям
- `get_question_stats(app_key=None) -> {questions[{question_key, title, layer, version,
  annotated, needs_human, confidence{бакеты}, confidence_levels, gold{gold_count,
  matched, precision}|None}]}` — gold-точность тоже здесь
- `get_question_examples(apps=None, question_ids=None, ..., per_question=6, truncate=None)
  -> {groups[{question_key, title, total, rows[отзыв + sentiment]}]}` — топ-примеры по confidence
- `get_quotes_for_run(run_id, limit=200)` / `get_quotes_for_reviews(review_ids,
  question_id=None, limit=200) -> [{quote, validated, app_key, app_name, review_id,
  rating, review_date, review_url}]`
- `get_annotations(review_id) -> [актуальные аннотации: question_key, item_key,
  jev_type, noul/choice/score, confidence]` — «почему отзыв попал/не попал»
- `get_review(review_id, truncate=None)`, `list_questions(layer=None, active=None,
  with_items=True)`, `get_question(id_or_key)`, `question_criteria(q) ->
  {values{item:[классы]}, scores{item:[уровни]}}`, `list_apps() -> [приложения + stores]`
- `question_overview(question, apps=None, date_from=None, date_to=None)` — topic_stats
  одного вопроса + examples (быстрая сводка)

**Подборки**
- `create_selection(name, question, apps, questions=None, date_from=None, date_to=None,
  stores=None, ratings=None, q=None, scores=None, values=None, match='all'|'any',
  include=None, exclude=None) -> {id, name, params{apps, questions, question_keys,
  question_values, question_scores, match, dateFrom...}, runs[...]}` — scores:
  {вопрос: 0..3 или 'info'|'minor'|'major'|'blocker'}; values: {вопрос: [классы]}
- `preview_selection(id, in_limit=5, out_limit=5) -> str` (текст «попал/за бортом» с объяснением)
- `run_selection(id, skip_quotes=False, timeout=3600) -> {run_id, matched, scanned,
  share, quotes[{...}], quotes_count}` — синхронно; цитаты — deepseek (нужен токен);
  при сетевой недоступности шлюза — `skip_quotes=True` и дословные цитаты из `run_reviews`
- `get_selection(id)` / `get_run(run_id) -> {matched_count, scanned_count, quotes_count,
  selection{name, question_text, params}}` / `run_reviews(run_id, limit, offset,
  truncate=None) -> {total, rows[{id, app_key, app_name, store, rating, title, body,
  review_date, review_url}]}` / `list_selections(limit=50)`
- `diff_counts(a, b) -> {both|only_a|only_b: {count, sample}}` (структура) +
  `diff_text(a, b) -> str` (темы: новые/выросли/упали, текст CLI)
- `themes(run_id=... | selection_id=..., limit=10) -> str` — детерминированная
  лексическая кластеризация (частые словосочетания); для семантических тем сгруппируй
  тексты `run_reviews` своими ключами — числа всё равно из SQL

**Операции (мутации — node cli.js под капотом)**
- `sync(app=None, all_apps=False, pages=None, store=None, adapter=None, deep=False,
  dry_run=False, timeout=None) -> {output, sync_state}` — ⚠️ без pages для НОВОГО
  приложения собирает всю историю (тысячи отзывов); для быстрого среза — pages=2..4
- `profile(app=None, questions=None, limit=None, dry_run=False, timeout=None)
  -> {output, coverage{reviews, annotated_reviews, gaps}}` — «закрыть дыры»;
  вопросы — ключи/ids из snapshot()['questions']
- `search_app(text) -> str` (кандидаты по сторам); `add_app(name, gp=None,
  as_id=None, rustore=None, icon=None, dev=None) -> {app{app_key, stores}}`
- `build_report(run_id, with_llm=False, compare=None, out=None) -> {path, report}`
  (md-отчёт; with_llm добавляет «Выводы» deepseek); `export_csv(run_id, out=None)`;
  `export_reviews_csv(out, apps, stores, date_from, date_to, ratings, q)`
- `gold_status() -> str`; `gold_sample(questions, per=50, app=None, out=None)`;
  `gold_import(file)`; `import_reviews(file, app, store)`
- `dashboard_up(port=None) -> {server}`; `dashboard_down()`; `token_set(token)`

**Готовый пакет для ответа**
- `analysis_pack(run_id, quotes_limit=30, themes_text=False, per_app_examples=0)
  -> {run_id, selection{name, question_text, params}, coverage{matched, scanned,
  share, store_totals}, apps[{name, matched, scanned, share}], topics[{question_key,
  count, share, distribution, sentiment}], quotes[{quote, validated, review_url,...}],
  report_path}` — числа из SQL, цитаты дословные

**Сырой SQL (если готовой функции нет)**
- `otk.connect(path=None)` → sqlite3.Connection (row_factory=Row); helpers:
  `otk.q(con, sql, *params) -> [dict]`, `otk.one(con, sql, *params) -> dict|None`,
  `otk.scalar(con, sql, *params) -> значение`
- ⚠️ считая что-то по `annotations` вручную, ВСЕГДА фильтруй актуальность:
  `JOIN reviews r ON r.id = a.review_id AND a.text_hash = r.text_hash`
  (без этого в счёт попадают устаревшие аннотации изменившихся отзывов);
  дедуп конфликтов: primary > fallback, затем свежее (см. `actual_annotations`)

  дедуп конфликтов: primary > fallback, затем свежее (см. `actual_annotations`)

## Три скрипта типовой задачи

**1. Состояние (начало работы):**

```python
import sys; sys.path.insert(0, "<корень>/python")
import otklik as otk

s = otk.snapshot()            # приложения, отзывы, вопросы, разметка, подборки,
otk.pp(s)                     # джобы, источники, сервер, токен — всё сразу
print(otk.brief(s))           # компактная сводка для чата
```

**2. Подготовка данных (если нужно; отдельным скриптом — операции долгие):**

```python
otk.sync(all_apps=True, pages=4)          # инкрементальный сбор из сторов
otk.profile()                             # LLM-разметка дыр (нужен токен)
# точечно: otk.profile(questions=["domain-auth", "intent-bug"], app="yandex-mail")
```

**3. Анализ (компиляция вопроса → подборка → готовый пакет):**

```python
sel = otk.create_selection(
    name="Вход после смены телефона",
    question="На что жалуются при входе после смены телефона?",
    apps=["yandex-mail", "yandex-music"],           # app_key из snapshot()['apps']
    questions=["domain-auth", "intent-bug"],        # ключи из snapshot()['questions']
    date_from="2026-11-01", date_to="2026-11-28",
    match="all",                                    # И; 'any' — ИЛИ
    # scores={"severity": "major"},                 # порог score-вопроса
    # values={"sentiment": ["negative"]},           # сужение choice-вопроса
    # ratings=[1, 2], q="код,не приходит",          # оценки и FTS-ключевые слова
)
print(otk.preview_selection(sel["id"]))             # «попал / за бортом» ДО прогона

run = otk.run_selection(sel["id"])                  # прогон + цитаты (deepseek)
pack = otk.analysis_pack(run["run_id"], themes_text=True)
otk.pp(pack)   # покрытие, по-приложению, темы, distribution, цитаты + ссылки
```

Ответ пользователю строится из `pack`: числа — из SQL, цитаты — дословные
и валидированные, интерпретация текстом — работа агента в чате.

## Семантика (совпадает с node-ядром)

- «Актуальная» аннотация: `text_hash` совпадает с текущим текстом отзыва;
  из конфликтов — `primary` > `fallback`, затем свежая. Изменившийся отзыв
  автоматически «не размечен».
- «Тема сработала»: `noul ≥ 0.5`; `choice` — класс проставлен; `score ≥ 1`.
- Правило подборки: область params (приложения/сторы/период/оценки/FTS) **и**
  по каждому вопросу сработал критерий (`match='all'`, по умолчанию) или хотя
  бы один (`match='any'`); поверх — overrides include/exclude.
- `author` не возвращается ни одной функцией (гигиена).
- Значения score-порогов: `0..3` или имена `info|minor|major|blocker`;
  варианты choice — ключи criteria вопроса (видны в `snapshot()['questions']`).

## Тесты

```bash
python3 python/test_otklik.py          # семантика на временной БД (node-схема)
python3 python/test_otklik.py --real   # += чтение реальной reviews.db
```

## Переменные окружения

| Переменная | Значение |
|---|---|
| `OTKLIK_ROOT` | корень скилла (если не определился сам) |
| `OTKLIK_DB` | путь к reviews.db (копия/тесты) |
| `OTKLIK_NODE` | бинарник node (по умолчанию `node`) |
