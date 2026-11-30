# core/agent — Node-библиотека скилла для агентских скриптов

Агент пишет **один Node-скрипт** (`require('<корень>/core/agent')`) и получает
готовый результат для ответа пользователю — вместо десятков отдельных вызовов
CLI/инструментов. Несколько скриптов за задачу — нормально. Замена прежней
Python-библиотеки (`python/otklik`): то же удобство, но мост bridge не нужен —
мы уже в Node, мутации зовут ядро `core/` напрямую.

## Разделение труда (главный принцип)

| Что | Кто | Почему |
|---|---|---|
| Читать/считать числа | **SQL** (обёртки над `core/query`, `core/db`) | числа всегда из БД, без парсинга stdout |
| Собрать отзывы из сторов, разметка LLM, цитаты, отчёты | **ядро core/** напрямую (те же модули, что зовёт `cli.js`) | скраперы трёх сторов, jev-пул, валидация — одна реализация, без дублей |
| Факты после мутаций | **SQL** (sync_state, selection_runs, reports) | структурированно |

## Модули

| Файл | Назначение |
|---|---|
| `index.js` | публичный API: реэкспорт всего + `pp()/to_json()/createAgent(db)` |
| `env.js` | корень скилла, путь БД, соединения (`connect/set_db/close_db`), токен (`requireApiToken`), сырой SQL (`q/one/scalar`) |
| `state.js` | `snapshot/brief/server_status/token_status/jobs` — стартовая картина данных |
| `query.js` | читатели-зеркала QueryApi (snake_case фильтры/периоды, `truncate`, FTS в темах) |
| `selections.js` | подборки: читатели + мутации (`create/edit/preview/run_selection`, `themes`, `diff`) |
| `ops.js` | операции: `sync/profile/search_app/add_app/import_reviews`, отчёты/CSV, gold, постановка джоб, `dashboard_up/down`, `token_set` |
| `pack.js` | `analysis_pack` — готовый пакет для ответа (покрытие, темы, цитаты) |
| `templates.js` | каталог шапок `templates/*.md` (тела не читаются) |

## Подключение

```js
const otk = require('<корень скилла>/core/agent'); // каталог с SKILL.md

const s = otk.snapshot();      // вся картина; otk.pp(s) — печать JSON
console.log(otk.brief(s));     // компактная сводка для чата
```

Соединение с БД (по умолчанию — лениво, env `OTKLIK_DB` > `config.json db` >
`<корень>/reviews.db`): `otk.connect(path)` — открыть руками;
`otk.set_db(db)` — зафиксировать окружающее для «плоских» вызовов;
`otk.createAgent(db)` — фабрика с привязанным db (тесты, копия БД).
Env: `OTKLIK_ROOT` (корень скилла), `OTKLIK_DB` (путь к БД).

Семантика — ядро `core/` (актуальные аннотации, «тема сработала», бакеты):
при изменении QueryApi или схемы править зеркала здесь и прогонять
локальный тест `core/agent/test-agent.js` (офлайн, временная БД;
`--real` — чтение живой БД read-only; в репозиторий не входит).

Требования: Node ≥ 22.5 (только stdlib, CommonJS, без npm).
