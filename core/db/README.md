# core/db

Слой БД «Отклика» (SQLite, WAL, только Node stdlib — `node:sqlite`):

- `index.js` — `openDb(path)`: PRAGMA (WAL, busy_timeout, foreign_keys) + накат
  `schema.sql` при отсутствии таблиц;
- `schema.sql` — полный DDL по §6 плана (все таблицы, индексы, FTS5+триггеры);
- `normalize.js` — `normalizeText` / `textHash` (кэш разметки, валидация цитат);
- `apps.js` — карточки приложений и ID в сторах;
- `reviews.js` — сырьё, UPSERT отзывов с детектом изменений, фильтры+FTS, статистика;
- `jobs.js` — очередь джоб с атомарным `claimNextJob`;
- `health.js` — здоровье источников (broken после 3 ошибок подряд);
- `syncState.js` — watermark инкрементальной синхронизации;
- `uiState.js` — снапшоты состояния дашборда;
- `capabilities.js` — provenance полей источников (сид по §7.2);
- `questions.js` — вопросы и items с автоинкрементом версии;
- `annotations.js` — аннотации, «актуальные» (hash+primary+свежесть), дыры
  для чекпоинт-логики (`getMissingProfiles`);
- `quotes.js` — цитаты с валидацией подстроки (`saveQuotes`, `getQuotes`);
- `gold.js` — gold-метки и per-question precision;
- `selections.js`, `runs.js` — подборки, прогоны, diff прогонов.

Тест `test-db.js` (smoke) — локальный, в репозиторий не входит.

Все функции принимают `db` первым аргументом (результат `openDb`). Писатель —
один процесс (сервер либо CLI); вложенные транзакции запрещены.
