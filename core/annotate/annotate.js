'use strict';
// Джоба profile — этап 1 разметки (§8 плана): профилирование отзывов jev-ом.
//
// Схема чекпоинта: «прогресс = сама таблица annotations». Джоба = «закрыть дыры»:
// getMissingProfiles отдаёт отзывы без актуальных аннотаций (text_hash совпал +
// item_version текущая); после записи дыра закрывается. Любой краш/рестарт
// продолжает с дыр — ничего не размечается дважды (UNIQUE-ключ аннотаций).
//
// Двухэтапность: jev — массово (пул 5, один запрос = один отзыв × ≤24 items);
// deepseek — ТОЛЬКО фоллбэк для отзывов, где jev упал после ретраев
// (json_schema с той же семантикой полей, model_role='fallback').
//
// Гигиена: author не уходит в промпты (§2.12). Числа/статистику LLM не считает.

const { getMissingProfiles, upsertAnnotation } = require('../db/annotations');
const { listQuestions, getQuestionWithItems } = require('../db/questions');
const { textHash } = require('../db/normalize');
const { createJev } = require('./jev');
const { createDeepseek } = require('./deepseek');

const BATCH_SIZE = 20; // отзывов на батч (прогресс пишется после батча)
const MAX_ITEMS_PER_REQUEST = 24; // оптимум jev (§8, замеры: N=16–24)
const BODY_MAX_CHARS = 4000; // тело отзыва в фоллбэк-промпт (защита от хвостов)

// --- Область вопросов --------------------------------------------------------

// Вопросы области со всеми items: явные ids (как есть) или все активные
// (зеркально логике getMissingProfiles). Возвращает массив {question, items}.
function loadScope(db, question_ids) {
  let rows;
  if (Array.isArray(question_ids) && question_ids.length) {
    rows = question_ids.map((id) => getQuestionWithItems(db, id)).filter(Boolean);
  } else {
    rows = listQuestions(db, { active: true }).map((q) => getQuestionWithItems(db, q.id));
  }
  return rows.filter((q) => q.items && q.items.length);
}

// Плоский список items с контекстом вопроса: {q: {id, key, version, layer}, i}
function flattenItems(questions) {
  const out = [];
  for (const q of questions) {
    for (const i of q.items) {
      out.push({ q: { id: q.id, key: q.key, version: q.version, layer: q.layer }, i });
    }
  }
  return out;
}

// Разбиение items на группы запросов (≤24 items каждый):
// суммарно ≤24 — один запрос; иначе базовый слой отдельно, пользовательские
// отдельно (каждый слой при необходимости — кусками по 24).
function buildGroups(items) {
  const base = items.filter((x) => x.q.layer === 'base');
  const user = items.filter((x) => x.q.layer !== 'base');
  if (base.length + user.length <= MAX_ITEMS_PER_REQUEST) {
    return [[...base, ...user]];
  }
  const groups = [];
  for (let k = 0; k < base.length; k += MAX_ITEMS_PER_REQUEST) groups.push(base.slice(k, k + MAX_ITEMS_PER_REQUEST));
  for (let k = 0; k < user.length; k += MAX_ITEMS_PER_REQUEST) groups.push(user.slice(k, k + MAX_ITEMS_PER_REQUEST));
  return groups;
}

// Ключ jev-вопроса: уникален в запросе (ключ вопроса + ключ item), по нему
// ответ мапится обратно на (question_id, item_key).
const jevKeyOf = (x) => `${x.q.key}:${x.i.item_key}`;

// criteria из БД (строка JSON → объект/массив), безопасно.
function parseCriteria(x) {
  const raw = x.i.criteria_json;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

// Шкала score-вопроса: criteria_json = массив описаний уровней (2–10),
// валидные значения — целые 0..N-1. Без критериев — дефолт в 4 уровня
// (зеркально buildFallbackSchema).
const SCORE_DEFAULT_LEVELS = 4;

// Порог «расстояния до уровня» (калибровка v1/v2/v3, финальный отчёт §2.3):
// |score − score_raw| > 0.25 — модель сидит между уровнями, честно режем
// confidence ниже min_confidence (needs_human); ≤ 0.25 — ближе к уровню,
// чем к середине, округление confidence не режет.
const SCORE_DIST_THRESHOLD = 0.25;

// Confidence «между уровнями»: ниже min_confidence (0.6), сигнал needs_human.
const SCORE_AMBIGUOUS_CONFIDENCE = 0.5;

function scoreLevelCount(x) {
  const crit = parseCriteria(x);
  return Array.isArray(crit) && crit.length >= 2 ? crit.length : SCORE_DEFAULT_LEVELS;
}

// Округление score к ближайшему уровню шкалы. jev-шлюз ВСЕГДА возвращает
// НЕцелый score (мат. ожидание распределения; калибровка v1/v2/v3: 0 целых
// primary-аннотаций), а шкала вопроса — дискретные уровни 0..N-1 — дефект
// формата шлюза, инструкции не лечат. Возвращает {score, dist, changed}:
// score — целое в [0, N-1] (clamped), dist — |raw − score| (сырое значение
// может выйти за шкалу — дистанция считается от clamped).
function snapScore(x, raw) {
  const n = scoreLevelCount(x);
  const clamped = Math.min(n - 1, Math.max(0, raw));
  const score = Math.round(clamped);
  return { score, dist: Math.abs(clamped - score), changed: score !== raw };
}

// Собрать questions-словарь для jev по группе items + карту обратного мапинга.
function buildJevQuestions(group) {
  const questions = {};
  const keyMap = new Map();
  for (const x of group) {
    const jk = jevKeyOf(x);
    const q = { type: x.i.jev_type, instructions: x.i.instructions };
    const crit = parseCriteria(x);
    if (crit) q.criteria = crit;
    questions[jk] = q;
    keyMap.set(jk, x);
  }
  return { questions, keyMap };
}

// Состояние отзыва для jev. author НАМЕРЕННО не включается (§2.12).
function reviewState(r) {
  return { rating: r.rating ?? null, title: r.title ?? '', body: r.body ?? '' };
}

// Хэш текста отзыва (из строки, или пересчёт на всякий случай).
const reviewHash = (r) => r.text_hash || textHash(r.body ?? '');

// --- Запись аннотаций --------------------------------------------------------

// Ответы jev одного отзыва → аннотации (model_role='primary').
// value_json: noul → {noul}, choice → {choice, confidence, probabilities},
// score → {score, score_raw?, confidence} — score всегда ЦЕЛОЕ, округлённое
// к ближайшему уровню шкалы (jev возвращает мат. ожидание — дробь, дефект
// шлюза); score_raw — сырая дробь шлюза, сохраняется только если она
// отличается от уровня; при |raw − score| > 0.25 confidence режется ниже
// min_confidence → needs_human. confidence: noul — вероятность,
// choice/score — из ответа. Возвращает число записанных items.
function saveJevAnswers(db, review, keyMap, answers, { model, request_id, elapsed_ms }) {
  let saved = 0;
  for (const [jk, ans] of Object.entries(answers || {})) {
    const x = keyMap.get(jk);
    if (!x || !ans || typeof ans !== 'object') continue; // чужой/битый ключ
    let value;
    let confidence = null;
    if (x.i.jev_type === 'noul') {
      if (typeof ans.noul !== 'number' || !Number.isFinite(ans.noul)) continue;
      value = { noul: ans.noul };
      // уверенность = «форма распределения»: насколько модель уверена в своём
      // ответе (да ИЛИ нет), иначе все уверенные «нет» (p≈0) попали бы в
      // needs_human; p=0.5 (неопределённость) остаётся 0.5
      confidence = Math.max(ans.noul, 1 - ans.noul);
    } else if (x.i.jev_type === 'choice') {
      if (typeof ans.choice !== 'string') continue;
      value = { choice: ans.choice };
      if (typeof ans.confidence === 'number') {
        value.confidence = ans.confidence;
        confidence = ans.confidence;
      }
      if (ans.probabilities && typeof ans.probabilities === 'object') value.probabilities = ans.probabilities;
    } else if (x.i.jev_type === 'score') {
      if (typeof ans.score !== 'number' || !Number.isFinite(ans.score)) continue;
      // Дефект шлюза: score — мат. ожидание, всегда дробный; шкала — целые
      // уровни 0..N-1. Округляем к ближайшему уровню, сырое значение шлюза
      // сохраняем как score_raw (трассировка; ссылки на $.score не задеты).
      const snapped = snapScore(x, ans.score);
      value = { score: snapped.score };
      if (snapped.changed) value.score_raw = ans.score;
      if (typeof ans.confidence === 'number') {
        value.confidence = ans.confidence;
        confidence = ans.confidence;
      }
      // Честный сигнал по «расстоянию до уровня»: дробный score режет
      // уверенность шлюза надвое (confidence = форма распределения). При
      // dist ≤ 0.25 округление тревогу не усиливает — confidence не режем;
      // при dist > 0.25 модель между уровнями — режем ниже min_confidence
      // → аннотация честно уходит в needs_human.
      if (snapped.dist > SCORE_DIST_THRESHOLD && typeof confidence === 'number') {
        confidence = Math.min(confidence, SCORE_AMBIGUOUS_CONFIDENCE);
        value.confidence = confidence;
      }
    } else {
      continue;
    }
    upsertAnnotation(db, {
      review_id: review.id,
      question_id: x.q.id,
      item_key: x.i.item_key,
      item_version: x.q.version,
      text_hash: reviewHash(review),
      model,
      model_role: 'primary',
      value_json: value,
      confidence,
      request_id,
      elapsed_ms,
      cost: null, // у jev-конверта нет cost (только usage-токены)
    });
    saved += 1;
  }
  return saved;
}

// --- Фоллбэк deepseek --------------------------------------------------------

// Описание item для поля json_schema (= instructions + критерии).
function describeItem(x) {
  let d = x.i.instructions || '';
  const crit = parseCriteria(x);
  if (x.i.jev_type === 'choice' && crit && !Array.isArray(crit)) {
    d += ` Допустимые значения: ${Object.entries(crit).map(([k, v]) => `${k} — ${v}`).join('; ')}.`;
  } else if (x.i.jev_type === 'score' && Array.isArray(crit)) {
    d += ` Шкала: ${crit.map((s, n) => `${n} = ${s}`).join('; ')}.`;
  }
  return d;
}

// json_schema для фоллбэка: noul → boolean, choice → enum, score → number 0..N-1.
// Семантика та же, что у jev-вопросов (описания полей = instructions items).
function buildFallbackSchema(items) {
  const properties = {};
  const required = [];
  for (const x of items) {
    const jk = jevKeyOf(x);
    const description = describeItem(x);
    let prop;
    if (x.i.jev_type === 'noul') {
      prop = { type: 'boolean', description: `${description} Ответ: true (да) / false (нет).` };
    } else if (x.i.jev_type === 'choice') {
      const crit = parseCriteria(x);
      const values = crit && !Array.isArray(crit) ? Object.keys(crit) : null;
      prop = values
        ? { type: 'string', enum: values, description }
        : { type: 'string', description };
    } else {
      const crit = parseCriteria(x);
      const levels = Array.isArray(crit) ? crit.length : 4;
      prop = { type: 'number', minimum: 0, maximum: levels - 1, description };
    }
    properties[jk] = prop;
    required.push(jk);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

// Один отзыв через deepseek-фоллбэк. Возвращает {parsed, cost, usage, elapsed_ms, request_id}.
async function annotateReviewViaDeepseek(deepseek, review, items) {
  const schema = buildFallbackSchema(items);
  const messages = [
    {
      role: 'system',
      content:
        'Ты — точный классификатор отзывов о мобильных приложениях. ' +
        'Заполни ВСЕ поля JSON-схемы по содержанию отзыва, следуя описаниям полей. ' +
        'Ответ — строго JSON без пояснений. Числа и статистику не считай — только классификация.',
    },
    {
      role: 'user',
      content:
        `Отзыв (оценка ${review.rating ?? '—'} из 5 звёзд):\n` +
        `Заголовок: ${(review.title ?? '').slice(0, 500)}\n` +
        `Текст: ${(review.body ?? '').slice(0, BODY_MAX_CHARS)}\n\n` +
        'Заполни все поля схемы по этому отзыву.',
    },
  ];
  return deepseek.chat(messages, {
    json_schema: { name: 'review_profile', schema },
    max_tokens: 800,
    temperature: 0,
  });
}

// Ответ deepseek → аннотации (model_role='fallback', confidence нет — null).
function saveDeepseekAnswers(db, review, items, parsed, { model, request_id, elapsed_ms, cost }) {
  let saved = 0;
  if (!parsed || typeof parsed !== 'object') return 0;
  for (const x of items) {
    const v = parsed[jevKeyOf(x)];
    if (v === undefined || v === null) continue;
    let value;
    if (x.i.jev_type === 'noul') {
      if (typeof v !== 'boolean') continue;
      value = { noul: v };
    } else if (x.i.jev_type === 'choice') {
      if (typeof v !== 'string') continue;
      value = { choice: v };
    } else if (x.i.jev_type === 'score') {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      // Та же шкала уровней, что и у jev: deepseek может вернуть дробное —
      // округляем к уровню, сырьё сохраняем (confidence у фоллбэка и так
      // NULL → needs_human по правилу «не измерена → проверить»).
      const snapped = snapScore(x, v);
      value = { score: snapped.score };
      if (snapped.changed) value.score_raw = v;
    } else {
      continue;
    }
    upsertAnnotation(db, {
      review_id: review.id,
      question_id: x.q.id,
      item_key: x.i.item_key,
      item_version: x.q.version,
      text_hash: reviewHash(review),
      model,
      model_role: 'fallback',
      value_json: value,
      confidence: null, // у deepseek нет confidence — вопрос в needs_human при проверке
      request_id,
      elapsed_ms,
      cost,
    });
    saved += 1;
  }
  return saved;
}

// --- Джоба -------------------------------------------------------------------

// Оценка до запуска (dry-run/подтверждение, §8): сколько отзывов × запросов.
// requests — jev-запросов (фоллбэк непредсказуем, не считается).
function estimate(db, { app_key, question_ids } = {}) {
  const scope = loadScope(db, question_ids);
  const items = flattenItems(scope);
  const groups = buildGroups(items);
  const reviews = getMissingProfiles(db, { app_key, question_ids, limit: 1e9 }).length;
  return {
    reviews, // отзывов с дырами
    items: items.length, // items в области вопросов
    requestsPerReview: groups.length, // 1, если суммарно ≤24; иначе 2+
    requests: reviews * groups.length, // всего jev-запросов
    batches: Math.ceil(reviews / BATCH_SIZE),
  };
}

// Исполнить профилирование. opts: {app_key?, question_ids?, limit?,
// jev?/deepseek? — overrides конфигов провайдеров (тесты/смоук)}.
// jobCtx — от core/jobs/runner (setProgress). Возвращает статистику;
// если есть отзывы, не размеченные даже фоллбэком — бросает ошибку
// (дыры остаются, повторный запуск добьёт только их).
async function runProfileJob(db, opts = {}, jobCtx = null) {
  const { app_key, question_ids, limit = 0, jev: jevOverrides = {}, deepseek: dsOverrides = {} } = opts;

  const t0 = Date.now();
  const scope = loadScope(db, question_ids);
  const items = flattenItems(scope);
  if (!items.length) {
    return { annotated: 0, failed: 0, total: 0, batches: 0, elapsed_ms: 0 };
  }
  const groups = buildGroups(items).map((g) => buildJevQuestions(g)); // [{questions, keyMap}]

  // Дыры — отзывы без актуальных аннотаций в области (§8: джоба = «закрыть дыры»)
  const missing = getMissingProfiles(db, {
    app_key,
    question_ids,
    limit: limit > 0 ? limit : 1e9,
  });
  const total = missing.length;
  if (!total) {
    return { annotated: 0, failed: 0, total: 0, batches: 0, elapsed_ms: Date.now() - t0 };
  }

  const jev = createJev(jevOverrides);
  const deepseek = createDeepseek(dsOverrides);

  const stats = {
    annotated: 0, // размечено отзывов (primary + fallback)
    fallbackReviews: 0, // из них через deepseek
    failed: 0, // не размечено ничем — дыры остались
    jevRequests: 0,
    fallbackRequests: 0,
    total,
    batches: 0,
  };
  const failures = [];
  if (jobCtx) jobCtx.setProgress(0, total);

  for (let off = 0; off < total; off += BATCH_SIZE) {
    const batch = missing.slice(off, off + BATCH_SIZE);
    stats.batches += 1;

    // 1) jev по всем отзывам батча параллельно (пул сам держит 5 конкурентных)
    const settled = await Promise.allSettled(
      batch.map(async (review) => {
        const state = reviewState(review);
        const results = await Promise.all(
          groups.map(async (g) => ({
            keyMap: g.keyMap,
            res: await jev.request(state, g.questions),
          }))
        );
        return { review, results };
      })
    );

    const toFallback = [];
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i];
      const review = batch[i];
      if (s.status !== 'fulfilled') {
        // jev упал после ретраев → кандидат на deepseek-фоллбэк
        toFallback.push({ review, reason: s.reason });
        continue;
      }
      // 2) запись успешных аннотаций
      const { results } = s.value;
      let saved = 0;
      for (const { keyMap, res } of results) {
        saved += saveJevAnswers(db, review, keyMap, res.answers, {
          model: jev.cfg.model,
          request_id: res.request_id,
          elapsed_ms: res.elapsed_ms,
        });
        stats.jevRequests += 1;
      }
      if (saved > 0) {
        stats.annotated += 1;
      } else {
        toFallback.push({ review, reason: new Error('jev вернул пустые answers') });
      }
    }

    // 3) фоллбэк deepseek (те же items, json_schema, семантика сохранена)
    if (toFallback.length) {
      const fb = await Promise.allSettled(
        toFallback.map(({ review }) => annotateReviewViaDeepseek(deepseek, review, items))
      );
      for (let i = 0; i < toFallback.length; i++) {
        const { review, reason } = toFallback[i];
        const s = fb[i];
        if (s.status === 'fulfilled') {
          const res = s.value;
          const saved = saveDeepseekAnswers(db, review, items, res.parsed, {
            model: deepseek.cfg.model,
            request_id: res.request_id,
            elapsed_ms: res.elapsed_ms,
            cost: res.cost,
          });
          stats.fallbackRequests += 1;
          if (saved > 0) {
            stats.annotated += 1;
            stats.fallbackReviews += 1;
          } else {
            stats.failed += 1;
            failures.push({ review_id: review.id, error: 'фоллбэк deepseek не дал валидных значений' });
          }
        } else {
          stats.failed += 1;
          failures.push({
            review_id: review.id,
            error: `jev: ${reason?.message || reason}; deepseek: ${s.reason?.message || s.reason}`,
          });
        }
      }
    }

    // 4) прогресс после батча (§8: чекпоинт — сама таблица аннотаций)
    if (jobCtx) jobCtx.setProgress(stats.annotated + stats.failed, total);
  }

  stats.elapsed_ms = Date.now() - t0;
  stats.jev = { ok: jev.stats.ok, http429: jev.stats.http429, retries: jev.stats.retries, netErrors: jev.stats.netErrors };
  stats.deepseek = { ok: deepseek.stats.ok, http429: deepseek.stats.http429, cost: deepseek.stats.cost };
  stats.failures = failures;

  // Есть дыры — джоба считается невыполненной: рестарт продолжит с дыр.
  if (stats.failed > 0) {
    const first = failures[0];
    throw new Error(
      `profile: не размечено ${stats.failed} из ${total} отзывов (jev и фоллбэк не справились). ` +
        `Перезапусти джобу — будет добито только недостающее. Первый сбой: review ${first?.review_id}: ${first?.error}`
    );
  }
  return stats;
}

// Обработчик джобы profile для core/jobs/runner.
// payload: {app_key?, question_ids?, limit?}.
function registerHandlers(db) {
  return {
    profile: async (payload, jobCtx) => runProfileJob(db, payload || {}, jobCtx),
  };
}

module.exports = {
  runProfileJob,
  estimate,
  registerHandlers,
  loadScope,
  flattenItems,
  buildGroups,
  buildJevQuestions,
  buildFallbackSchema,
  saveJevAnswers,
  saveDeepseekAnswers,
  snapScore,
  scoreLevelCount,
  SCORE_DIST_THRESHOLD,
  SCORE_AMBIGUOUS_CONFIDENCE,
  BATCH_SIZE,
  MAX_ITEMS_PER_REQUEST,
};
