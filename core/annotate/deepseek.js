'use strict';
// Клиент deepseek-v4-flash (OpenAI-совместимый chat/completions шлюза Eliza).
// Только stdlib: fetch.
//
// Формат (MODELS-INTEGRATION.md §2):
//   POST {baseUrl}/internal/deepseek-v4-flash/v1/chat/completions
//   body: {model, messages, response_format: {type: 'json_schema',
//          json_schema: {name, strict: true, schema}}, max_tokens, temperature: 0}
//   Ответ: choices[0].message.content — строка JSON → парсим.
//   Конверт: response (chat completion с usage), elapsed_time_ms и cost —
//   СНАРУЖИ response (cost уже посчитан шлюзом).
//
// Лимиты: конкурентность ≤5 (429 при ≥8), таймаут 30 с,
//   429/сеть/5xx → backoff 1с/3с (2 повтора, 3 попытки), после — ошибка наверх.
//
// Использование: фоллбэк разметки (annotate.js) и цитаты/отчёты (этап 2).

const { providerConfig, resolveToken } = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DeepseekError extends Error {
  constructor(message, { status, body, retryable } = {}) {
    super(message);
    this.name = 'DeepseekError';
    this.status = status ?? null;
    this.body = body ?? null;
    this.retryable = Boolean(retryable);
  }
}

// Простой семафор конкурентности: слот берётся на время HTTP-попытки
// (паузы backoff идут НЕ под слотом — не занимаем лимит впустую).
function createSemaphore(limit) {
  let active = 0;
  const waiting = [];
  const release = () => {
    active -= 1;
    if (waiting.length && active < limit) {
      active += 1;
      waiting.shift()();
    }
  };
  return {
    async run(fn) {
      if (active >= limit) {
        await new Promise((r) => waiting.push(r));
      } else {
        active += 1;
      }
      try {
        return await fn();
      } finally {
        release();
      }
    },
    get stats() {
      return { limit, active, waiting: waiting.length };
    },
  };
}

// Создать клиент deepseek. cfg — overrides поверх providers.deepseek из config.json.
function createDeepseek(cfgOverrides = {}) {
  const cfg = providerConfig('deepseek', cfgOverrides);
  const url = cfg.baseUrl.replace(/\/$/, '') + cfg.path;
  const sem = createSemaphore(cfg.concurrency);

  const stats = {
    ok: 0,
    http429: 0,
    netErrors: 0,
    retries: 0,
    latencies: [],
    cost: 0, // суммарная стоимость ($, из конверта шлюза)
  };

  // Одна HTTP-попытка под слотом семафора. Возвращает {status, body}.
  // Токен резолвится ДО цикла повторов (ошибка конфигурации не ретраится).
  async function postOnce(token, payload) {
    return sem.run(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      let body = null;
      try {
        body = await res.json();
      } catch (_) {
        body = null;
      }
      return { status: res.status, body };
    });
  }

  // Разворот конверта: content → JSON, cost и латентность из конверта.
  function unwrap(body) {
    if (!body || typeof body !== 'object' || !body.response) {
      throw new DeepseekError('deepseek: неожиданный конверт ответа (нет response)', {
        body,
        retryable: false,
      });
    }
    const chat = body.response;
    const content = chat?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new DeepseekError('deepseek: пустой content в choices[0].message', {
        body,
        retryable: false,
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new DeepseekError(`deepseek: content не JSON: ${err.message}`, {
        body,
        retryable: false, // строгая схема обычно исключает это; повтор не поможет
      });
    }
    return {
      parsed,
      content,
      usage: chat.usage ?? null,
      cost: typeof body.cost === 'number' ? body.cost : null,
      elapsed_ms: typeof body.elapsed_time_ms === 'number' ? body.elapsed_time_ms : null,
      request_id: body.request_id ?? null,
    };
  }

  // Политика повторов: 429/сеть/таймаут/5xx → backoff 1с/3с (2 повтора), 4xx — сразу ошибка.
  async function requestWithRetries(token, payload) {
    let netAttempts = 0;
    for (;;) {
      let out;
      try {
        out = await postOnce(token, payload);
      } catch (err) {
        stats.netErrors += 1;
        if (netAttempts >= 2) {
          throw new DeepseekError(`deepseek: сеть/таймаут, ${netAttempts + 1} попыток: ${err.message}`, {
            retryable: true,
          });
        }
        netAttempts += 1;
        stats.retries += 1;
        await sleep([1000, 3000][netAttempts - 1]);
        continue;
      }
      const { status, body } = out;
      if (status === 200) return unwrap(body);

      if (status === 429 || status >= 500) {
        if (status === 429) stats.http429 += 1;
        else stats.netErrors += 1;
        if (netAttempts >= 2) {
          throw new DeepseekError(`deepseek: HTTP ${status} после ${netAttempts + 1} попыток`, {
            status,
            body,
            retryable: true,
          });
        }
        netAttempts += 1;
        stats.retries += 1;
        await sleep([1000, 3000][netAttempts - 1]);
        continue;
      }

      throw new DeepseekError(`deepseek: HTTP ${status}: ${JSON.stringify(body)?.slice(0, 300)}`, {
        status,
        body,
        retryable: false,
      });
    }
  }

  return {
    cfg,
    sem,
    stats,

    // chat(messages, {json_schema: {name, schema}, max_tokens, temperature}).
    // temperature по умолчанию 0 (разметка детерминирована, числа не считает LLM).
    // Возвращает {parsed, content, usage, cost, elapsed_ms, request_id}.
    async chat(messages, { json_schema, max_tokens = 1000, temperature = 0 } = {}) {
      const token = resolveToken(cfg); // fail fast: конфиг-ошибки не ретраятся
      const payload = {
        model: cfg.model,
        messages,
        max_tokens,
        temperature,
      };
      if (json_schema && json_schema.schema) {
        payload.response_format = {
          type: 'json_schema',
          json_schema: {
            name: json_schema.name || 'answer',
            strict: true,
            schema: json_schema.schema,
          },
        };
      }
      const t0 = Date.now();
      const result = await requestWithRetries(token, payload);
      stats.ok += 1;
      stats.latencies.push(Date.now() - t0);
      if (typeof result.cost === 'number') stats.cost += result.cost;
      return result;
    },

    latencySummary() {
      const v = [...stats.latencies].sort((a, b) => a - b);
      if (!v.length) return null;
      const pct = (p) => v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))];
      return { n: v.length, p50: pct(50), p90: pct(90), max: v[v.length - 1] };
    },
  };
}

module.exports = { createDeepseek, createSemaphore, DeepseekError };
