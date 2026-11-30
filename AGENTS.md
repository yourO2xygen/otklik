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
  с шаблонными секциями и прогоном тестов);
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
`node dashboard/test-server.js`, а при правках core/agent/ или SKILL.md —
`node core/agent/test-agent.js` (Node-библиотека скилла: зеркала QueryApi,
state, мутации ядра; `--real` добавит чтение реальной БД read-only).

## Node-библиотека (core/agent)

Агентский путь работы: один Node-скрипт через
`require('<корень>/core/agent')` (см. SKILL.md и core/agent/README.md).
Разделение: чтение/числа — SQL (обёртки над `core/query`, `core/db`);
мутации — прямые вызовы ядра `core/` (те же модули, что зовёт `cli.js`);
факты — из БД. Семантика правил (актуальные аннотации, questionHit,
бакеты) живёт в ядре — зеркала больше не нужны; при изменении QueryApi
или схемы править `core/agent/` и прогонять
`node core/agent/test-agent.js`.
