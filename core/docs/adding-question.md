# Вопросы разметки: как устроены, версии, переразметка, как добавить свой

Вопросы — «словарь» разметки (§8 плана). Правило проекта: **правила отбора —
исполняемый версионированный код, числа считает SQL/TS, модель только
размечает**. Вопросы живут в БД (`questions`, `question_items`), API слоя —
`core/db/questions.js`, сид базового слоя — `core/annotate/base-questions.js`.

## Устройство

- **Вопрос** (`questions`) — единица управления: `key` (slug), `layer`
  (`base` | `user`), `title`, `min_confidence`, `active`, `version`.
- **Item** (`question_items`) — единица запроса к модели: `item_key`,
  `jev_type` (`noul` | `choice` | `score`), `instructions`, `criteria_json`.
  Один jev-запрос = один отзыв × все items области вопросов (≤ 24 на запрос).

**Базовый слой** (layer='base', 22 вопроса, каждый = ровно один item,
`item_key` совпадает с `key`): 7 интентов (intent-bug, intent-feature-request,
intent-praise, intent-question, intent-comparison, intent-meta,
intent-non-review), 12 доменов (domain-auth, domain-payments,
domain-performance, domain-crash-stability, domain-ui-ux, domain-notifications,
domain-data-sync, domain-battery, domain-network, domain-content,
domain-privacy, domain-onboarding), sentiment (choice:
negative/positive/mixed/neutral), severity (score: info/minor/major/blocker),
rating-vs-text (noul). Сеет `seedBaseQuestions(db)` при инициализации —
идемпотентно: повторный вызов не меняет версии.

**Пользовательский вопрос** (layer='user') — 1–3 items на тему пользователя,
обычно `relevant` (noul), `sentiment_topic` (choice), `severity_topic` (score).

## Версии и переразметка

Любая правка вопроса или его items (текст, критерии, min_confidence, active,
состав) → `version+1` автоматически (`upsertQuestion`/`upsertItem` сравнивают
контент). Старые аннотации остаются в БД, но перестают быть «актуальными»:
у них `item_version` < текущей. Отзыв без покрытия текущей версией = «дыра»
(`getMissingProfiles`) → следующая джоба `profile` переразметит **только
этот вопрос** по всем отзывам, остальные аннотации не трогаются.

Кэш-ключ фактически: (text_hash отзыва, item, item_version, model).
Изменился текст отзыва (is_edited) → новый text_hash → аннотации неактуальны
→ переразметка только этого отзыва.

Проверить дыры и объём до запуска: `estimate(db, {app_key})` →
`{reviews, items, requests, batches}` (dry-run).

## Ответы хранятся в annotations

value_json по типу: noul → `{noul: p}`; choice → `{choice, confidence,
probabilities}`; score → `{score, confidence}` (score может быть дробным —
мат. ожидание). Плюс трассировка: model, model_role (primary/fallback),
confidence, request_id, elapsed_ms, cost, text_hash, item_version.

confidence для noul = max(p, 1−p) — уверенность в ответе, а не «вероятность
да» (иначе уверенные «нет» попадали бы в needs_human).

## Как добавить пользовательский вопрос

1. Сформулируйте тему (агент помогает): title + 1–3 items. Инструкции —
   короткие, предметные, **с примерами и анти-примерами** (это главный рычаг
   точности): «Примеры (да): … Анти-примеры (нет): …». Краевые кейсы ТЗ:
   «купил новый телефон, смс с кодом не приходит» — domain-auth без слова
   «авторизация»; «код не приходит при оплате подписки» — уже payments.
2. Посейте (ключ — уникальный slug; повторный вызов с тем же контентом
   ничего не меняет, с правкой — поднимет версию):

```js
const { upsertQuestion } = require('./core/db/questions');
upsertQuestion(db, {
  key: 'login-after-device-change',      // slug
  layer: 'user',
  title: 'Жалобы на вход после смены телефона',
  description: 'Не могу войти на новом устройстве, код не приходит',
  min_confidence: 0.6,
  active: true,
  items: [
    {
      item_key: 'relevant',
      jev_type: 'noul',
      instructions:
        'Жалоба на вход/аккаунт после смены телефона или номера? Примеры (да): ' +
        '«купил новый телефон, смс с кодом не приходит», «после смены номера ' +
        'не пускает в аккаунт». Анти-примеры (нет): «код не приходит при оплате ' +
        'подписки» (это платежи), «не могу обновить приложение» (стор).',
      criteria_json: null,
    },
    {
      item_key: 'severity_topic',
      jev_type: 'score',
      instructions: 'Насколько серьёзна проблема входа? 0 — нет проблемы, 3 — войти невозможно.',
      criteria_json: [
        'info — упомянуто без боли',
        'minor — неудобно, но вошёл',
        'major — вход недоступен, поддержка не помогла',
        'blocker — потерян доступ к данным/аккаунту',
      ],
    },
  ],
});
```

3. Джоба `profile` (следующий запуск) подхватит вопрос автоматически:
   активные пользовательские вопросы ездят в том же запросе, что база, если
   суммарно ≤ 24 items; иначе — вторым запросом (база и пользовательские
   раздельно).
4. Смотрите качество: `getNeedsHuman` (confidence < min_confidence),
   gold-разметка в разрезе «Качество разметки» вкладки «Аналитика», точность per-question. Низкое качество →
   уточните instructions/критерии → правка поднимет version → переразметка
   только этого вопроса → сравните метрики до/после (§2.11).

Чего делать нельзя: jev поддерживает только noul/choice/score (без
свободного текста); в instructions не кладите персональные данные —
author в промпты не уходит и не должен попасть.

## Управление из UI (вкладка «Вопросы», дашборд)

С версии этого документа вопросами можно управлять без кода:

- **Список**: все вопросы (базовые и пользовательские), покрытие текущей
  версией, needs_human, версия, переключатель активности.
- **Переключатель активности намеренно не поднимает version** (прямое
  UPDATE в API): активность влияет только на область будущих прогонов,
  актуальность уже размеченного не меняется — иначе каждое выключение
  означало бы переразметку всего корпуса.
- **Модалка вопроса**: название, ключ (автослаг), описание, порог
  уверенности, конструктор меток (relevant + кнопки «+ серьёзность» /
  «+ тональность», до 3 items), Оценка цены правки ДО сохранения
  (POST /api/questions/estimate → estimate() ядра).
- **Сохранить и переразметить**: POST /api/jobs {type:'profile',
  payload:{question_ids:[id]}} — закрывает дыры только этого вопроса.
- **Базовые вопросы**: правятся так же (полная власть — осознанно), но
  «удаление» = выключение: сид при старте сервера пересоздал бы
  физически удалённый base-вопрос. Сид с тех пор insert-only: он не
  трогает существующие вопросы вовсе (иначе любая правка пользователя
  откатывалась бы при рестарте, а version взлетала).

API: GET/POST /api/questions, POST /api/questions/:key/toggle,
POST /api/questions/estimate, DELETE /api/questions/:key,
затем GET /api/questions — для UI-состояния.
