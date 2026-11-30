'use strict';
// Бутстрап env скилл-пакета «Отклик» (core/env.js).
//
// Проблема: токен LLM-шлюза нужен для разметки/цитат/выводов, но env живёт
// ровно один запуск. В Платоне токен может лежать в env среды (приоритет),
// в OpenCode/чистом CLI его негде взять между сессиями.
//
// Решение: файл `.env` в корне пакета (KEY=VALUE, права 600). Правила:
//   1. loadEnvFile() подхватывает ключи ТОЛЬКО если их нет в process.env —
//      env хоста/Платона всегда важнее файла;
//   2. `cli.js token --set …` пишет токен в файл — это и есть «заметка»,
//      благодаря которой агент не спрашивает токен повторно;
//   3. сам файл в git не попадает (.gitignore), в логи/БД не пишется.
//
// Только stdlib, CommonJS.

const fs = require('node:fs');
const path = require('node:path');

const ENV_FILE = '.env';

// Разбор текста .env: KEY=VALUE построчно, '#' — комментарий, кавычки
// вокруг значения снимаются, пустые строки пропускаются.
function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

// Прочитать .env как объект (не мутируя process.env). Нет файла — {}.
function readEnvFile(root) {
  try {
    return parseEnvFile(fs.readFileSync(path.join(root, ENV_FILE), 'utf8'));
  } catch (_) {
    return {};
  }
}

// Подхватить .env в process.env: только ключи, которых ещё нет в окружении.
// Возвращает список подхваченных ключей (для диагностики/лога).
function loadEnvFile(root) {
  const fromFile = readEnvFile(root);
  const loaded = [];
  for (const [key, value] of Object.entries(fromFile)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded.push(key);
    }
  }
  return loaded;
}

// Записать ключ в .env (upsert существующей строки), права 0600.
// Возвращает абсолютный путь файла.
function writeEnvVar(root, key, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`недопустимое имя env-переменной: ${key}`);
  }
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error('пустое значение — не записываю');
  }
  const file = path.join(root, ENV_FILE);
  const current = readEnvFile(root);
  current[key] = String(value).trim();
  const body =
    '# env «Отклика» — подхватывается при запуске, если переменной нет в окружении (env Платона важнее)\n' +
    Object.entries(current)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n';
  fs.writeFileSync(file, body, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) { /* не критично */ }
  return file;
}

// Убрать ключ из .env. Возвращает true, если он там был.
function removeEnvVar(root, key) {
  const file = path.join(root, ENV_FILE);
  const current = readEnvFile(root);
  if (!(key in current)) return false;
  delete current[key];
  const entries = Object.entries(current);
  if (!entries.length) {
    try { fs.unlinkSync(file); } catch (_) { /* уже нет — ок */ }
    return true;
  }
  const body =
    '# env «Отклика» — подхватывается при запуске, если переменной нет в окружении (env Платона важнее)\n' +
    entries.map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  fs.writeFileSync(file, body, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) { /* не критично */ }
  return true;
}

// Маска значения для безопасной печати: y1__xC9p…f0kQ
function maskSecret(value) {
  const v = String(value || '');
  if (v.length <= 10) return v ? '•'.repeat(v.length) : '';
  return `${v.slice(0, 6)}…${v.slice(-4)} (${v.length} симв.)`;
}

// --- автопоиск токена в конфигах opencode (Платон) -----------------------------
// В Платоне токен живёт не в env (ELIZA_TOKEN в platon.env бывает пуст),
// а в opencode.json: provider.<имя>.options.apiKey у провайдеров с baseURL
// на api.eliza.yandex.net. env OPENCODE_CONFIG указывает на конфиг, который
// лаунчер Платона подсовывает движку; есть и глобальный ~/.config/opencode/.

const TOKEN_RE = /^(y0_|y1_|t1_)[A-Za-z0-9_-]+$/;

function listOpencodeConfigPaths() {
  const candidates = [];
  if (process.env.OPENCODE_CONFIG) candidates.push(process.env.OPENCODE_CONFIG);
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (home) {
    candidates.push(path.join(home, '.config', 'opencode', 'opencode.json'));
  }
  // проектный конфиг рядом с cwd (в Платоне cwd баша = рабочая папка)
  let dir = process.cwd();
  for (let i = 0; i < 3 && dir; i++) {
    candidates.push(path.join(dir, 'opencode.json'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...new Set(candidates)].filter((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch (_) {
      return false;
    }
  });
}

// Найти токен Eliza в одном opencode.json. Возвращает {file, token, provider} или null.
function findTokenInConfig(file) {
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
  const providers = (json && json.provider) || {};
  let elizaHit = null;
  let anyHit = null;
  for (const [name, p] of Object.entries(providers)) {
    const apiKey = p && p.options && p.options.apiKey;
    if (typeof apiKey !== 'string' || !TOKEN_RE.test(apiKey)) continue;
    const hit = { file, token: apiKey, provider: name };
    const base = String((p && p.options && p.options.baseURL) || '');
    if (base.includes('eliza')) elizaHit = elizaHit || hit;
    anyHit = anyHit || hit;
  }
  return elizaHit || anyHit;
}

// Каскад конфигов: OPENCODE_CONFIG → глобальный → проектные. null если нигде.
function discoverTokenInOpencode() {
  for (const file of listOpencodeConfigPaths()) {
    const hit = findTokenInConfig(file);
    if (hit) return hit;
  }
  return null;
}

// --- единый бутстрап для точек входа (cli.js / dashboard/server.js) -------------
// Подхватывает .env и разрешает токен LLM каскадом:
//   1. env ELIZA_API_TOKEN (хост/OpenCode);
//   2. env ELIZA_TOKEN (Платон: config/platon.env → compose env_file);
//   3. .env пакета (заметка от token --set);
//   4. автопоиск в opencode.json (apiKey провайдера с baseURL на eliza).
// Найденное в 2–4 прокидывается в process.env[envName] (только в память).
// state.tokenSource запоминает, какой источник сработал (для doctor/token).

const state = { tokenEnvName: null, tokenSource: null };

function bootstrap(root, providers) {
  const envName =
    (providers && providers.jev && providers.jev.apiKeyEnv) ||
    'ELIZA_API_TOKEN';
  state.tokenEnvName = envName;
  const preHost = process.env[envName] || null;
  const prePlaton = process.env.ELIZA_TOKEN || null;
  loadEnvFile(root);
  if (preHost) {
    state.tokenSource = 'env';
  } else if (prePlaton) {
    process.env[envName] = prePlaton;
    state.tokenSource = 'platon';
  } else if (process.env[envName]) {
    state.tokenSource = 'file'; // подхвачен из .env
  } else {
    const hit = discoverTokenInOpencode();
    if (hit) {
      process.env[envName] = hit.token;
      state.tokenSource = 'opencode';
    } else {
      state.tokenSource = null;
    }
  }
  return { tokenEnvName: envName, tokenSource: state.tokenSource };
}

module.exports = {
  ENV_FILE,
  TOKEN_RE,
  parseEnvFile,
  readEnvFile,
  loadEnvFile,
  writeEnvVar,
  removeEnvVar,
  maskSecret,
  listOpencodeConfigPaths,
  findTokenInConfig,
  discoverTokenInOpencode,
  bootstrap,
  state,
};

