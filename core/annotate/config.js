'use strict';
// Конфигурация провайдеров разметки: config.json (§5 плана) + env-токен.
// Токен НЕ хранится в коде/конфиге — только в env (имя из apiKeyEnv).

const fs = require('node:fs');
const path = require('node:path');

// Корень скилл-пакета (otklik/) — рядом с config.json
const ROOT = path.join(__dirname, '..', '..');

const DEFAULTS = {
  jev: {
    baseUrl: 'https://api.eliza.yandex.net',
    path: '/internal/diffusiongemma-jev/v1/systemone',
    model: 'diffusiongemma-jev',
    apiKeyEnv: 'ELIZA_API_TOKEN',
    workers: 5, // = inflight-лимиту шлюза (§4 MODELS-INTEGRATION)
    timeoutMs: 15000,
  },
  deepseek: {
    baseUrl: 'https://api.eliza.yandex.net',
    path: '/internal/deepseek-v4-flash/v1/chat/completions',
    model: 'deepseek-v4-flash',
    apiKeyEnv: 'ELIZA_API_TOKEN',
    concurrency: 5, // 429 уже при ≥8 (§4 MODELS-INTEGRATION)
    timeoutMs: 30000,
  },
};

// Прочитать config.json корня (или пустой объект — тогда только дефолты).
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  } catch (_) {
    return {};
  }
}

// Конфиг одного провайдера: дефолты ← config.json ← overrides (тесто/смоук).
function providerConfig(name, overrides = {}) {
  const fromFile = (loadConfig().providers || {})[name] || {};
  return { ...DEFAULTS[name], ...fromFile, ...overrides };
}

// Токен из env. Кидает понятную ошибку в момент запроса, а не при сборке.
function resolveToken(cfg) {
  const envName = cfg.apiKeyEnv || 'ELIZA_API_TOKEN';
  const token = process.env[envName];
  if (!token) {
    throw new Error(`Токен не задан: нужен env ${envName} (см. core/docs/models.md)`);
  }
  return token;
}

module.exports = { loadConfig, providerConfig, resolveToken, ROOT };
