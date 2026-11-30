# core/docs

Документация для агента-пользователя: как устроен «Отклик» и как доработать
(architecture.md, db-schema.md, adding-source.md, adding-question.md, models.md,
manual-import.md, platon-integration.md, endpoints.md).

Готово (этап 2): `models.md` — провайдеры/env/лимиты/фоллбэки/трассировка;
`adding-question.md` — вопросы, версии, переразметка, свои вопросы.
Готово (этап 5): `architecture.md` — слои, модули, потоки данных, схема БД
(19 таблиц), ключевые решения, how-to-extend; `manual-import.md` — ручное
пополнение БД через playwright: staging-файл, алиасы полей, ловушки сторов,
dedup/provenance; `platon-integration.md` — встраивание дашборда в живой
Платон: front-правки, демо- и рабочий режимы, ограничения встраивания.
Готово (этап 1): `catalog.md` — поиск приложений по трём сторам
(iTunes Search API / GP batchexecute+фоллбэки / RuStore suggests),
формат кандидатов, ограничения.

Остальные наполняются на этапах 1–5 исторического плана v0.1 (журнал —
PLAN.md, локальный). Здесь же будет лежать отчёт разведки RuStore (перенести из `/tmp/opencode/rustore/`
на этапе 1).
