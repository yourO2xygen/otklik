'use strict';
// Общие сетевые утилиты слоя источников: ошибка источника с кодом таксономии
// и HTTP-клиент с ретраями. Отдельный модуль (без зависимостей), чтобы
// адаптеры не создавали цикл с реестром adapter.js.

// Коды таксономии (§7.4): rate_limited | schema_changed | auth_failed |
// network | empty | not_found. sync.js ловит SourceError → recordSourceError.
class SourceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
  }
}

// --- HTTP-политика (§7.1) ------------------------------------------------------
// Одна функция на все адаптеры: вызовы последовательные (пауза — снаружи),
// ретраи с экспоненциальным backoff на 5xx/таймаут/429; 400/404 — ошибка
// данных, НЕ ретраится. Ответ: {status, text} или {status, json}.
//
// policy: { retries = 3, timeoutMs = 15000, backoffMs = [500, 2000, 8000] }
async function httpRequest(url, { method = 'GET', headers = {}, body = null, json = false } = {}, policy = {}) {
  const retries = policy.retries ?? 3;
  const timeoutMs = policy.timeoutMs ?? 15000;
  const backoffs = policy.backoffMs ?? [500, 2000, 8000];

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, headers, body, signal: ctl.signal, redirect: 'follow' });
      const text = await res.text();

      if (res.status === 429) {
        // rate_limited: ретраим с бекофом; после последней попытки — SourceError
        lastErr = new SourceError('rate_limited', `HTTP 429 от ${url.slice(0, 80)}…`);
      } else if (res.status >= 500) {
        // 5xx — ретрай с экспоненциальным backoff
        lastErr = new SourceError('network', `HTTP ${res.status} (5xx, ретрай)`);
      } else if (res.status === 404 || res.status === 410) {
        // Ошибка данных: ретраить нельзя (§7.1: 400/404 не ретраятся)
        throw new SourceError('not_found', `HTTP ${res.status}: ${text.slice(0, 200)}`);
      } else if (res.status >= 400) {
        // 400/401/403 — ошибка данных/авторизации, без ретраев
        const code = res.status === 401 || res.status === 403 ? 'auth_failed' : 'schema_changed';
        throw new SourceError(code, `HTTP ${res.status}: ${text.slice(0, 200)}`);
      } else {
        // 2xx
        if (!json) return { status: res.status, text };
        try {
          return { status: res.status, json: JSON.parse(text) };
        } catch (err) {
          // HTTP 200, но тело не JSON — признак смены схемы/антибота
          throw new SourceError('schema_changed', `HTTP 200, но тело не JSON: ${text.slice(0, 120)}`);
        }
      }
    } catch (err) {
      if (err instanceof SourceError && err.code !== 'rate_limited' && err.code !== 'network') {
        throw err; // ошибки данных (not_found/auth_failed/schema_changed) не ретраятся
      }
      // Таймаут/сетевая ошибка fetch (AbortError, TypeError: fetch failed)
      lastErr = err instanceof SourceError ? err : new SourceError('network', err.message || String(err));
    } finally {
      clearTimeout(timer);
    }

    // Будет ретрай: спим по backoff и пробуем снова
    if (attempt < retries) {
      const wait = backoffs[Math.min(attempt, backoffs.length - 1)];
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr || new SourceError('network', 'исчерпаны ретраи');
}

// Пауза между последовательными запросами (§7.1: 300–500 мс из config).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { SourceError, httpRequest, sleep };
