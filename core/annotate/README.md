# core/annotate

Слой разметки (§8 плана, двухэтапная схема):

- `config.js` — конфиг провайдеров из `../../config.json` + env-токен;
- `jev.js` — клиент diffusiongemma-jev: пул 5 исполнителей (= inflight-лимит
  шлюза), ретрай 429 через 20 мс, backoff 0.5/1/2 с на сеть/5xx, таймаут 15 с,
  разворот конверта (`answers`, `elapsed_time_ms`, `request_id`);
- `deepseek.js` — клиент deepseek-v4-flash (OpenAI-compat): `json_schema`
  strict, temperature 0, семафор конкурентности 5, таймаут 30 с, backoff 1/3 с
  на 429/сеть; из конверта достаёт `cost`;
- `base-questions.js` — сид базового слоя (layer='base', 22 items:
  7 интентов + 12 доменов + sentiment/severity/rating-vs-text), идемпотентный;
- `annotate.js` — джоба `profile`: дыры (`getMissingProfiles`) → батчи по 20
  отзывов → jev (один запрос = один отзыв × ≤24 items) → аннотации
  (model_role='primary'); фоллбэк deepseek на упавших отзывах
  (model_role='fallback'); `estimate()` для dry-run; `registerHandlers()`
  для core/jobs/runner;
- `quotes.js` — `extractQuotes`: цитаты через deepseek, валидация
  «нормализованная подстрока body», ретрай, фоллбэк «весь текст»;
- `needs-human.js` — очередь `needs_human` (confidence < min_confidence
  вопроса).

Тест `test-annotate.js` (живой смоук:
`ELIZA_API_TOKEN=… node core/annotate/test-annotate.js`) — локальный,
в репозиторий не входит.

Данные читает/пишет через `../db` (questions, annotations, quotes, reviews).
Гигиена: `author` не уходит в промпты; числа/статистику LLM не считает.
