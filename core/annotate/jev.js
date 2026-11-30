'use strict';
// Клиент diffusiongemma-jev («System One» API шлюза Eliza).
// Только stdlib: fetch (undici, keep-alive по умолчанию).
//
// Формат (MODELS-INTEGRATION.md §1):
//   POST {baseUrl}/internal/diffusiongemma-jev/v1/systemone
//   body: {state, model: 'diffusiongemma-jev', questions: {key: {type, instructions, criteria}}}
//   типы вопросов: noul | choice | score (другие — 400).
//   Конверт: {key, response: {answers: {…}}, elapsed_time_ms, request_id} —
//   elapsed_time_ms лежит СНАРУЖИ response.
//
// Лимиты и повторы:
//   - inflight-лимит шлюза: 5 одновременных запросов → пул из 5 исполнителей;
//     429 (заняли слот параллельно) → повтор через 20 мс, до 5 попыток;
//   - таймаут 15 с (AbortController), сеть/5xx → backoff 0.5с/1с/2с (3 повтора);
//   - после исчерпания — ошибка наверх (фоллбэк на deepseek делает слой annotate).
//
// Конфиг: providers.jev из config.json (см. annotate/config.js), токен — env
// ELIZA_API_TOKEN (имя из apiKeyEnv), в коде не хранится.

const { providerConfig, resolveToken } = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ошибка клиента: различаем «повторяемую» природу и показываем тело ответа.
class JevError extends Error {
  constructor(message, { status, body, retryable } = {}) {
    super(message);
    this.name = 'JevError';
    this.status = status ?? null;
    this.body = body ?? null;
    this.retryable = Boolean(retryable);
  }
}

// Пул конкурентных исполнителей поверх общей очереди (аналог bench/classify_pool.py).
// run(fn) ставит задачу в очередь; исполнители разбирают по мере освобождения.
function createPool(size) {
  const queue = [];
  let active = 0;
  function pump() {
    while (active < size && queue.length) {
      const task = queue.shift();
      active += 1;
      Promise.resolve()
        .then(task.fn)
        .then(task.resolve, task.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }
  return {
    run(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        pump();
      });
    },
    get stats() {
      return { concurrency: size, active, queued: queue.length };
    },
  };
}

// Создать клиент jev. cfg — overrides поверх providers.jev из config.json.
function createJev(cfgOverrides = {}) {
  const cfg = providerConfig('jev', cfgOverrides);
  const url = cfg.baseUrl.replace(/\/$/, '') + cfg.path;
  const pool = createPool(cfg.workers);

  // Счётчики для наблюдения/смоук-тестов (не пишутся в БД).
  const stats = {
    ok: 0, // успешные запросы
    http429: 0, // пойманных 429 (inflight)
    retries: 0, // повторов любого рода
    netErrors: 0, // таймауты/обрывы/5xx
    latencies: [], // мс на успешный запрос
  };

  // Одна HTTP-попытка с таймаутом. Возвращает {status, body}.
  // Токен резолвится ДО цикла повторов (ошибка конфигурации не ретраится).
  async function postOnce(token, payload) {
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
      body = null; // тело не JSON (например, HTML прокси) — покажем статус
    }
    return { status: res.status, body };
  }

  // Разворот конверта шлюза: ответы, латентность и request_id снаружи response.
  function unwrap(body) {
    if (!body || typeof body !== 'object' || !body.response || typeof body.response !== 'object') {
      throw new JevError('jev: неожиданный конверт ответа (нет response)', { body, retryable: false });
    }
    const answers = body.response.answers;
    if (!answers || typeof answers !== 'object') {
      throw new JevError('jev: в конверте нет answers', { body, retryable: false });
    }
    return {
      answers,
      elapsed_ms: typeof body.elapsed_time_ms === 'number' ? body.elapsed_time_ms : null,
      request_id: body.request_id ?? null,
    };
  }

  // Одна задача с полной политикой повторов (выполняется исполнителем пула).
  async function requestWithRetries(token, payload) {
    let inflightAttempts = 0; // 429: до 5 попыток, пауза 20 мс
    let netAttempts = 0; // сеть/таймаут/5xx: 3 повтора, backoff 0.5/1/2 с
    for (;;) {
      let out;
      try {
        out = await postOnce(token, payload);
      } catch (err) {
        // таймаут (abort) или обрыв сети — повторяемая ошибка
        stats.netErrors += 1;
        if (netAttempts >= 3) {
          throw new JevError(`jev: сеть/таймаут, ${netAttempts + 1} попыток: ${err.message}`, {
            retryable: true,
          });
        }
        netAttempts += 1;
        stats.retries += 1;
        await sleep([500, 1000, 2000][netAttempts - 1]);
        continue;
      }

      const { status, body } = out;
      if (status === 200) return unwrap(body);

      if (status === 429) {
        // inflight-лимит: слот освободится за десятки мс
        stats.http429 += 1;
        inflightAttempts += 1;
        if (inflightAttempts >= 5) {
          throw new JevError('jev: inflight-лимит — 429 пять раз подряд', {
            status,
            body,
            retryable: true,
          });
        }
        stats.retries += 1;
        await sleep(20);
        continue;
      }

      if (status >= 500) {
        stats.netErrors += 1;
        if (netAttempts >= 3) {
          throw new JevError(`jev: HTTP ${status} после ${netAttempts + 1} попыток`, {
            status,
            body,
            retryable: true,
          });
        }
        netAttempts += 1;
        stats.retries += 1;
        await sleep([500, 1000, 2000][netAttempts - 1]);
        continue;
      }

      // 4xx (кроме 429) — ошибка данных, повтор бессмыслен
      throw new JevError(`jev: HTTP ${status}: ${JSON.stringify(body)?.slice(0, 300)}`, {
        status,
        body,
        retryable: false,
      });
    }
  }

  return {
    cfg,
    pool,

    // Запрос профиля одного отзыва: state = {rating, title, body} (author не
    // передавать!), questions = {jevKey: {type, instructions, criteria}}.
    // Возвращает {answers, elapsed_ms, request_id}.
    async request(state, questions) {
      return pool.run(async () => {
        const token = resolveToken(cfg); // fail fast: конфиг-ошибки не ретраятся
        const payload = { state, model: cfg.model, questions };
        const t0 = Date.now();
        const result = await requestWithRetries(token, payload);
        stats.ok += 1;
        stats.latencies.push(Date.now() - t0);
        return result;
      });
    },

    stats,

    // Краткая сводка латентности (для смоук-тестов и логов).
    latencySummary() {
      const v = [...stats.latencies].sort((a, b) => a - b);
      if (!v.length) return null;
      const pct = (p) => v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))];
      return {
        n: v.length,
        p50: pct(50),
        p90: pct(90),
        max: v[v.length - 1],
      };
    },
  };
}

module.exports = { createJev, createPool, JevError };
