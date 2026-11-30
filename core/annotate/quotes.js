'use strict';
// Цитаты (этап 2, §8 плана): дословные фрагменты отзывов через deepseek.
//
// extractQuotes(db, reviews, question_ids):
//   - один запрос deepseek на пачку отзывов, json_schema strict:
//     {items: [{review_id, question_key, quote}]}, quote ≤300 символов;
//   - системный промпт с few-shot по краевым кейсам ТЗ (жалоба на вход без
//     слова «авторизация»; похожие слова — другой сценарий; несколько проблем
//     в одном отзыве → несколько цитат);
//   - ВАЛИДАЦИЯ: normalizeText(quote) — подстрока normalizeText(body);
//     не прошла → ретрай с промптом «цитата должна быть дословной» →
//     фоллбэк: цитата = весь body (validated=2, full_text);
//   - результат пишется в quotes (core/db/quotes.js: saveQuotes).
//
// Гигиена: author не используется. Числа не считаются.

const { normalizeText } = require('../db/normalize');
const { getQuestionWithItems } = require('../db/questions');
const { saveQuotes } = require('../db/quotes');
const { createDeepseek } = require('./deepseek');

const QUOTE_MAX_LEN = 300; // лимит длины цитаты (в схеме и при обрезке)

// Системный промпт: правила + few-shot по краевым кейсам ТЗ.
const SYSTEM_PROMPT = [
  'Ты извлекаешь дословные цитаты из отзывов о мобильных приложениях.',
  'Для каждого указанного вопроса найди в тексте отзыва фразу, которая доказательно иллюстрирует ответ на этот вопрос.',
  '',
  'Правила:',
  '1. Цитата — ДОСЛОВНЫЙ фрагмент текста отзыва: точное совпадение символов, включая опечатки и регистр. Не перефразируй, не исправляй, не выдумывай.',
  '2. Короткая и точная лучше длинной: минимум слов, максимум смысла, не длиннее 300 символов.',
  '3. Если по вопросу в отзыве ничего нет — не включай его в ответ.',
  '4. Несколько проблем в одном отзыве → отдельные цитаты по соответствующим вопросам (можно несколько цитат на один вопрос из разных мест текста).',
  '',
  'Краевые кейсы (важно!):',
  '- Жалоба на вход без слова «авторизация»: «купил новый телефон, смс с кодом не приходит» → это domain-auth, цитата «смс с кодом не приходит».',
  '- Похожие слова — другой сценарий: «код не приходит при оплате подписки» → НЕ domain-auth (это оплата — domain-payments), цитата для domain-payments — «код не приходит при оплате подписки».',
  '- Несколько проблем: «не могу войти, вылетает и жрёт батарею» → domain-auth: «не могу войти»; domain-crash-stability: «вылетает»; domain-battery: «жрёт батарею».',
].join('\n');

// Схема ответа. maxLength поддерживается шлюзом (проверено живым запросом).
function buildQuotesSchema(questionKeys) {
  return {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            review_id: { type: 'integer', description: 'id отзыва из списка (число)' },
            question_key: { type: 'string', enum: questionKeys, description: 'ключ вопроса' },
            quote: {
              type: 'string',
              maxLength: QUOTE_MAX_LEN,
              description: 'дословная цитата из текста отзыва, не длиннее 300 символов',
            },
          },
          required: ['review_id', 'question_key', 'quote'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  };
}

// Пользовательское сообщение: вопросы + отзывы (author не показываем).
function buildUserMessage(reviews, questions) {
  const qPart = questions
    .map((q) => {
      const brief = q.items.map((i) => `${i.jev_type}: ${i.instructions}`).join(' ');
      return `- ${q.key} — ${q.title}. ${brief}`;
    })
    .join('\n');
  const rPart = reviews
    .map(
      (r) =>
        `### Отзыв ${r.id} (оценка ${r.rating ?? '—'} из 5)\n` +
        `Заголовок: ${(r.title ?? '').slice(0, 500)}\n` +
        `Текст: ${(r.body ?? '').slice(0, 4000)}`
    )
    .join('\n\n');
  return `Вопросы (для каждого найди дословную цитату в отзывах):\n${qPart}\n\nОтзывы:\n${rPart}`;
}

// Валидация: нормализованная цитата — подстрока нормализованного body.
function isVerbatim(quote, review) {
  const q = normalizeText(quote).trim();
  if (!q) return false;
  const body = normalizeText(review.body ?? '');
  return body.includes(q);
}

// Извлечь цитаты для отзывов по вопросам. db, reviews (строки reviews),
// question_ids (массив числовых id или ключей вопросов), opts:
// {deepseek: overrides, run_id}. Возвращает {quotes, stats}: quotes —
// {review_id, question_id, question_key, quote, validated (1|2),
// full_text, model, request_id}.
async function extractQuotes(db, reviews, question_ids, opts = {}) {
  const { deepseek: dsOverrides = {}, run_id = null } = opts;
  if (!Array.isArray(reviews) || !reviews.length) return { quotes: [], stats: { total: 0 } };
  // reviews — СТРОКИ таблицы reviews (с id/rating/title/body), не числа-id
  if (!reviews.every((r) => r && typeof r === 'object' && r.id !== undefined)) {
    throw new Error('extractQuotes: reviews должны быть строками reviews (id, rating, title, body)');
  }
  const questions = (Array.isArray(question_ids) ? question_ids : [])
    .map((id) => getQuestionWithItems(db, id))
    .filter(Boolean);
  if (!questions.length) throw new Error('extractQuotes: не найдены вопросы по question_ids');

  const deepseek = createDeepseek(dsOverrides);
  const byKey = new Map(questions.map((q) => [q.key, q]));
  const byReview = new Map(reviews.map((r) => [Number(r.id), r]));
  const questionKeys = questions.map((q) => q.key);
  const schema = buildQuotesSchema(questionKeys);
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserMessage(reviews, questions) },
  ];

  // 1) основной запрос
  const stats = { total: 0, ok: 0, retried: 0, fallbackFullText: 0, requests: 0 };
  const first = await deepseek.chat(messages, {
    json_schema: { name: 'quotes', schema },
    max_tokens: 2000,
    temperature: 0,
  });
  stats.requests += 1;
  const items = Array.isArray(first.parsed?.items) ? first.parsed.items : [];

  // 2) валидация: normalizeText(quote) ⊂ normalizeText(body)
  const results = new Map(); // key: `${review_id}|${question_key}`
  const invalid = [];
  for (const it of items) {
    const review = byReview.get(Number(it.review_id));
    const question = byKey.get(String(it.question_key));
    if (!review || !question || typeof it.quote !== 'string' || !it.quote.trim()) continue;
    const key = `${review.id}|${question.key}`;
    if (results.has(key)) continue; // дубликаты не копим
    if (isVerbatim(it.quote, review)) {
      results.set(key, { review, question, quote: it.quote.trim(), validated: 1, full_text: false, request_id: first.request_id });
      stats.ok += 1;
    } else {
      invalid.push({ review, question, quote: it.quote, key });
    }
  }

  // 3) ретрай только невалидных: промпт «цитата должна быть дословной»
  if (invalid.length) {
    const retryMessages = [
      ...messages,
      {
        role: 'user',
        content:
          'Цитата должна быть ДОСЛОВНОЙ — точной подстрокой текста отзыва. ' +
          'Эти цитаты не прошли проверку на дословность:\n' +
          invalid.map((v) => `- отзыв ${v.review.id}, вопрос ${v.question.key}: «${v.quote}»`).join('\n') +
          '\nВерни ТОЛЬКО исправленные дословные цитаты для этих пар (та же схема ответа).',
      },
    ];
    try {
      const second = await deepseek.chat(retryMessages, {
        json_schema: { name: 'quotes_retry', schema },
        max_tokens: 2000,
        temperature: 0,
      });
      stats.requests += 1;
      stats.retried += 1;
      const fixed = Array.isArray(second.parsed?.items) ? second.parsed.items : [];
      for (const it of fixed) {
        const review = byReview.get(Number(it.review_id));
        const question = byKey.get(String(it.question_key));
        if (!review || !question || typeof it.quote !== 'string') continue;
        const key = `${review.id}|${question.key}`;
        if (!invalid.some((v) => v.key === key) || results.has(key)) continue; // только переделки
        if (isVerbatim(it.quote, review)) {
          results.set(key, { review, question, quote: it.quote.trim(), validated: 1, full_text: false, request_id: second.request_id });
          stats.ok += 1;
        }
      }
    } catch (_) {
      // ретрай не удался — идём в фоллбэк полного текста
    }
  }

  // 4) фоллбэк: цитата = весь body (validated=2, пометка full_text)
  for (const v of invalid) {
    if (results.has(v.key)) continue;
    const body = (v.review.body ?? '').trim();
    if (!body) continue; // без текста цитаты нет
    results.set(v.key, {
      review: v.review,
      question: v.question,
      quote: body.slice(0, QUOTE_MAX_LEN * 4), // весь текст — но разумно обрезаем
      validated: 2,
      full_text: true,
      request_id: first.request_id,
    });
    stats.fallbackFullText += 1;
  }

  // 5) запись в БД
  const quotes = [...results.values()].map((r) => ({
    review_id: r.review.id,
    question_id: r.question.id,
    run_id,
    quote: r.quote,
    validated: r.validated,
    model: deepseek.cfg.model,
    request_id: r.request_id,
    full_text: r.full_text,
    question_key: r.question.key,
  }));
  saveQuotes(
    db,
    quotes.map(({ full_text, question_key, ...row }) => row) // служебные поля в БД не пишем
  );
  stats.total = quotes.length;
  return { quotes, stats };
}

module.exports = { extractQuotes, isVerbatim, SYSTEM_PROMPT, QUOTE_MAX_LEN };
