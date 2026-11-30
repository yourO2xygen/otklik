# AGENTS.md — заметки агенту по проекту «Отклик»

Репозиторий — это и есть дистрибутив скилла: релизный навык, без dev-обвязки.
Тесты (`test-*.js`), исторический PLAN.md, отчёты прогонов и умершие скрипты
сборки — локальные артефакты, в git не входят (правила — в `.gitignore`).

## Токен

Каскад при старте CLI/сервера: env `ELIZA_API_TOKEN` → env `ELIZA_TOKEN`
(Платон) → `.env` корня скилла (заметка от `token --set`) → автопоиск в
`opencode.json` (apiKey eliza-провайдеров). Статус: `node cli.js token`.
Секрет в git не класть.

## Сервер дашборда

- порт плавающий: после `node cli.js up` URL — последняя строка `.server.log`;
  фронт кэшится — при живой проверке UI открывать с `?cb=Date.now()`;
- после правок ядра/сервера — перезапуск: `node cli.js down && node cli.js up`;
- панель фоновых работ появляется только при активных джобах (поллинг 5с).

## Тесты

Тесты локальные, в репозиторий не входят (но живут на диске рядом).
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
или схемы править `core/agent/` и прогонять локальный
`node core/agent/test-agent.js`.
