# Модели разметки: провайдеры, лимиты, фоллбэки, трассировка

Как «Отклик» ходит в LLM шлюза Eliza (`api.eliza.yandex.net`). Клиенты —
`core/annotate/jev.js` и `core/annotate/deepseek.js`, только stdlib (fetch).

## Провайдеры

| Роль | Модель | Протокол | Где |
|---|---|---|---|
| primary (массовое профилирование) | `diffusiongemma-jev` | jev System One | `POST /internal/diffusiongemma-jev/v1/systemone` |
| fallback разметки, цитаты, отчёты | `deepseek-v4-flash` | OpenAI-compat | `POST /internal/deepseek-v4-flash/v1/chat/completions` |

Конфиг — `config.json` → `providers.{jev,deepseek}`: `baseUrl`, `path`, `model`,
`apiKeyEnv`, воркеры/конкурентность, таймауты. Читает `core/annotate/config.js`
(дефолты на случай отсутствия полей). Кастомные модели — `userModels` (groundwork).

## Токен

- подхватывается при старте каскадом (см. SKILL.md «Токен LLM-API» и
  `node cli.js token`): env `ELIZA_API_TOKEN` → env `ELIZA_TOKEN` (Платон) →
  `.env` пакета → `opencode.json` (apiKey провайдера с baseURL на eliza);
- имя env-переменной — из `apiKeyEnv` в конфиге провайдера;
- **в коде и конфиге не хранится**, ошибки «Токен не задан» — в момент запроса;
- сохранить токен для следующих запусков: `node cli.js token --set <ТОКЕН>`
  (файл `.env`, права 600);
- доступ извне РФ/корп-сети может требовать VPN.

## Схема вызовов jev (primary)

Один запрос = один отзыв: `state = {rating, title, body}` (**author не уходит
в промпты — гигиена §2.12 плана**) + `questions` — до 24 items (7 интентов +
12 доменов + sentiment + severity + rating-vs-text базового слоя; оптимум
N=16–24 по замерам). Если базовый слой + пользовательские вопросы > 24 —
два запроса: база отдельно, пользовательские отдельно (каждый ≤ 24).

Типы jev-вопросов (другие — 400): `noul` (да/нет, ответ `{noul: p}`),
`choice` (ответ `{choice, confidence, probabilities}`), `score`
(ответ `{score, confidence, probabilities, legend}`, дробный допустим).

Конверт шлюза: полезное — `response.answers`; `elapsed_time_ms` и `request_id`
лежат **снаружи** `response` (клиент разворачивает: `jev.request() →
{answers, elapsed_ms, request_id}`). Cost у jev-конверта нет (выход бесплатный,
≈$0.042/1M входных токенов — примерно $29 на 1 млн отзывов × 22 вопроса).

## Лимиты и повторы

**jev**: inflight-лимит 5 одновременных запросов → пул из 5 исполнителей
(`createPool`), как в референсе `bench/classify_pool.py`. 429 («inflight limit
exceeded», без Retry-After) → повтор через 20 мс, до 5 попыток. Таймаут 15 с
(AbortController). Сеть/5xx → backoff 0.5с/1с/2с (3 повтора). После — ошибка
наверх → фоллбэк. 4xx — сразу ошибка (повтор бессмысленен). Замеренная
пропускная: 261 ответ/с на 16 вопросов, 0 ошибок.

**deepseek**: конкурентность ≤ 5 (семафор; при ≥ 8 — 429 уже в 7% запросов).
Таймаут 30 с. 429/сеть/5xx → backoff 1с/3с (2 повтора, 3 попытки). Слоты не
держатся во время пауз backoff. `response_format: json_schema` strict
(поддерживаются `enum`, `minimum`/`maximum`, `maxLength` — проверено живыми
запросами), `temperature: 0` всегда (разметка детерминирована, числа/статистику
LLM не считает). Из конверта достаём `cost` (уже посчитан шлюзом), `usage`,
`elapsed_time_ms`, `request_id`.

## Фоллбэк моделей (deepseek вместо jev)

Триггер: jev упал на отзыве после всех ретраев (сеть/таймаут/5xx/исчерпание
429-попыток) ИЛИ вернул пустые answers. Тогда весь профиль этого отзыва
собирает deepseek: `json_schema` с теми же items — `noul` → boolean,
`choice` → enum, `score` → number 0..N-1; описания полей = instructions
items — семантика сохранена. Одна аннотация на item, `model_role='fallback'`.

Аннотации обеих ролей храним (UNIQUE включает model); «актуальная» — primary
при наличии, иначе fallback (`getActualAnnotations`). При восстановлении jev
джоба `profile` сама перезапишет fallback-анкеты: дыры ищутся по
`(review, item, item_version)` c text_hash — аннотация fallback НЕ считается
достаточной, пока... см. нюанс ниже.

> Нюанс: `getMissingProfiles` считает покрытием аннотацию любой роли (дыр нет
> → джоба не переразметит fallback). Upgrade-джоба «перезамаркировать всё
> fallback» — этап 4 (§8: «дёшево при скоростях jev»); до неё fallback
> отличается только ролью в выборках и NULL-confidence в needs_human.

## needs_human

`getNeedsHuman(db, {app_key?})` (`core/annotate/needs-human.js`): актуальные
аннотации, где `confidence < questions.min_confidence` (по умолчанию 0.6),
плюс записи с NULL-confidence (фоллбэк — уверенность не измерена, отдать
человеку безопаснее). Замер: mean confidence ≈ 0.96, <0.6 ≈ единицы процентов.

Для `noul` confidence = max(p, 1−p) — «форма распределения» (уверенность в
ответе да ИЛИ нет), иначе все уверенные «нет» (p≈0) ложились бы в очередь.
Порог настраивается per-вопрос (`questions.min_confidence`).

## Трассировка

Каждая аннотация несёт: `model`, `model_role`, `request_id`, `elapsed_ms`,
`cost` (только deepseek), `text_hash` (валидна только для этого текста),
`item_version` (версия вопроса на момент разметки). Цитаты — `quotes`:
`model`, `request_id`, `validated` (1 — дословная подстрока body, 2 — фоллбэк
«весь текст»). Клиенты копят счётчики (`stats`: ok/429/retries/netErrors,
латентности) — их возвращает смоук-тест и логи джоб.
