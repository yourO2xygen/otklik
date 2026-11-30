# AGENTS.md — заметки агенту по проекту «Отклик»

## Сборка дистрибутива скилла (обязательное правило)

Архив для передачи коллеге/установки в Платон собирать **только** скриптом:

```bash
./build-dist.sh [--sync-platon]
```

Требования к сборке закреплены в самом скрипте и проверяются им при каждом
запуске (состав пакета, свежая пустая БД с 22 вопросами, скан секретов
`y[013]_` и dev-путей, смоук doctor, валидатор установщика Платона, один
корень в zip). **Не собирать вручную cp+zip** — так в архив уже попадали
лишние файлы (manifest.json забыли, секрет .env могли утащить).

Ключевые факты:
- установщик Платона требует `manifest.json` в корне скилла (format
  `platon-skill`, name совпадает с frontmatter SKILL.md, version — с
  package.json; status не-draft, иначе запустится глубокая draft-валидация
  с шаблонными секциями и python-тестами);
- после установки в Платоне нужен перезапуск OpenCode (restart_required);
- `--sync-platon` пересинхронизирует пакет в `../platon/workspace/.opencode/skills/otklik`.

## Токен

Каскад при старте CLI/сервера: env `ELIZA_API_TOKEN` → env `ELIZA_TOKEN`
(Платон) → `.env` корня пакета (заметка от `token --set`) → автопоиск в
`opencode.json` (apiKey eliza-провайдеров). Статус: `node cli.js token`.
Секрет в пакет/архив/git не класть.

## Сервер дашборда

- порт плавающий: после `node cli.js up` URL — последняя строка `.server.log`;
  фронт кэшится — при живой проверке UI открывать с `?cb=Date.now()`;
- после правок ядра/сервера — перезапуск: `node cli.js down && node cli.js up`;
- панель фоновых работ появляется только при активных джобах (поллинг 5с).

## Тесты

Перед сдачей изменений прогонять: `node core/env/test-env.js`,
`node core/query/test-query.js`, `node core/db/test-db.js`,
`node dashboard/test-server.js`, а при правках python/ или SKILL.md —
`python3 python/test_otklik.py` (Python-библиотека скилла: зеркала QueryApi,
state, CLI-мост; `--real` добавит чтение реальной БД).

## Python-библиотека (python/otklik)

Агентский путь работы: один Python-скрипт через `otklik` (см. SKILL.md и
python/README.md). Разделение: чтение/числа — sqlite3; мутации — синхронный
мост к `node cli.js`; факты — из БД. Правила семантики (актуальные аннотации,
questionHit, бакеты) продублированы из core/ — при изменении QueryApi или
схемы синхронно править python/otklik/query.py и прогонять тесты.
