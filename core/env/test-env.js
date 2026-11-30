#!/usr/bin/env node
'use strict';
// Тесты бутстрапа env «Отклика» (core/env.js): парсер .env, приоритет env
// окружения над файлом, upsert/права/удаление, маска, автопоиск токена в
// конфигах opencode. Запуск: node core/env/test-env.js

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const env = require('./index');
const TMP = '/tmp/opencode/test-otklik-env';

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

let passed = 0;
let failed = 0;

function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${name}${extra !== undefined ? ' — ' + extra : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${extra !== undefined ? ' — ' + extra : ''}`);
  }
}

// --- 1. Парсер .env ------------------------------------------------------------
{
  const parsed = env.parseEnvFile([
    '# комментарий',
    '',
    'A=1',
    'B = без кавычек ',
    'C="в кавычках"',
    "D='одинарные'",
    '=ignore',
    'novalue',
    'E=',
  ].join('\n'));
  check('parse: ключ=значение', parsed.A === '1');
  check('parse: trim вокруг', parsed.B === 'без кавычек');
  check('parse: двойные кавычки сняты', parsed.C === 'в кавычках');
  check('parse: одинарные кавычки сняты', parsed.D === 'одинарные');
  check('parse: мусорные строки пропущены', !('novalue' in parsed) && !('' in parsed));
  check('parse: пустое значение допустимо', parsed.E === '');
}

// --- 2. loadEnvFile: env окружения приоритетнее файла ---------------------------
{
  const dir = path.join(TMP, 'prio');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), 'TEST_OTKLIK_A=from_file\nTEST_OTKLIK_B=from_file\n');
  delete process.env.TEST_OTKLIK_A;
  process.env.TEST_OTKLIK_B = 'from_env';
  const loaded = env.loadEnvFile(dir);
  check('load: отсутствующий ключ подхвачен', process.env.TEST_OTKLIK_A === 'from_file');
  check('load: существующий env не перезаписан', process.env.TEST_OTKLIK_B === 'from_env');
  check('load: список подхваченных', Array.isArray(loaded) && loaded.includes('TEST_OTKLIK_A'));
  delete process.env.TEST_OTKLIK_A;
  delete process.env.TEST_OTKLIK_B;
}

// --- 3. readEnvFile: файла нет → {} ---------------------------------------------
{
  check('read: без файла — пусто', Object.keys(env.readEnvFile(path.join(TMP, 'nope'))).length === 0);
}

// --- 4. writeEnvVar / removeEnvVar ----------------------------------------------
{
  const dir = path.join(TMP, 'write');
  fs.mkdirSync(dir, { recursive: true });
  const file = env.writeEnvVar(dir, 'MY_TOKEN', 'y1'+'__abc123');
  check('write: файл создан', fs.existsSync(file) && path.basename(file) === '.env');
  const stat = fs.statSync(file);
  check('write: права 0600', (stat.mode & 0o777) === 0o600);
  check('write: значение читается', env.readEnvFile(dir).MY_TOKEN === 'y1'+'__abc123');
  // upsert: второй ключ дописывается, первый не теряется
  env.writeEnvVar(dir, 'OTHER', 'v2');
  const after = env.readEnvFile(dir);
  check('write: upsert не теряет соседей', after.MY_TOKEN === 'y1'+'__abc123' && after.OTHER === 'v2');
  // перезапись того же ключа
  env.writeEnvVar(dir, 'MY_TOKEN', 'y1'+'__zzz');
  check('write: перезапись значения', env.readEnvFile(dir).MY_TOKEN === 'y1'+'__zzz');
  // ошибки
  let threw = false;
  try { env.writeEnvVar(dir, 'BAD NAME', 'x'); } catch (_) { threw = true; }
  check('write: некорректное имя отклонено', threw);
  threw = false;
  try { env.writeEnvVar(dir, 'EMPTY', '  '); } catch (_) { threw = true; }
  check('write: пустое значение отклонено', threw);

  // remove
  check('remove: ключ удалён', env.removeEnvVar(dir, 'MY_TOKEN') === true && !('MY_TOKEN' in env.readEnvFile(dir)));
  check('remove: сосед остался', env.readEnvFile(dir).OTHER === 'v2');
  check('remove: отсутствующий ключ — false', env.removeEnvVar(dir, 'NOPE') === false);
  // последний ключ → файл удаляется целиком
  env.removeEnvVar(dir, 'OTHER');
  check('remove: пустой .env удалён', !fs.existsSync(file));
}

// --- 5. maskSecret ---------------------------------------------------------------
{
  const m = env.maskSecret('y1' + '__fixtureTOKEN1234567890');
  check('mask: начало и конец видны', m.startsWith('y1__f') && m.includes('7890'));
  check('mask: середина скрыта', !m.includes('fixtureT'));
  check('mask: короткое — точки', env.maskSecret('abc') === '•••');
  check('mask: пустое — пусто', env.maskSecret('') === '');
}

// --- 6. Автопоиск токена в opencode.json ----------------------------------------
{
  const dir = path.join(TMP, 'opencode');
  fs.mkdirSync(path.join(dir, '.config', 'opencode'), { recursive: true });
  const cfg = {
    provider: {
      'deepseek-v4-flash': { options: { apiKey: 'y1'+'__sameTOKEN1234567890', baseURL: 'https://api.eliza.yandex.net/internal/deepseek' } },
      glm: { options: { apiKey: 'y1'+'__sameTOKEN1234567890', baseURL: 'https://api.eliza.yandex.net/internal/glm' } },
      other: { options: { apiKey: 'sk-not-a-platon-token', baseURL: 'https://example.com' } },
    },
  };
  const cfgFile = path.join(dir, '.config', 'opencode', 'opencode.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const hit = env.findTokenInConfig(cfgFile);
  check('opencode: токен найден', !!hit && hit.token === 'y1'+'__sameTOKEN1234567890');
  check('opencode: предпочён eliza-провайдер', !!hit && (hit.provider === 'deepseek-v4-flash' || hit.provider === 'glm'));
  check('opencode: посторонний apiKey пропущен', !hit || hit.token !== 'sk-not-a-platon-token');

  const bad = path.join(TMP, 'opencode-bad.json');
  fs.writeFileSync(bad, '{ не-json');
  check('opencode: битый json → null', env.findTokenInConfig(bad) === null);

  // TOKEN_RE
  check('regex: y1__ валиден', env.TOKEN_RE.test('y1'+'__abc'));
  check('regex: y0__/t1__ валидны', env.TOKEN_RE.test('y0'+'__abc') && env.TOKEN_RE.test('t1'+'__abc'));
  check('regex: мусор отклонён', !env.TOKEN_RE.test('y2'+'__abc') && !env.TOKEN_RE.test('') && !env.TOKEN_RE.test('abc'));
}

// --- итог ------------------------------------------------------------------------
console.log('');
console.log(`env: ${passed} ok, ${failed} fail`);
process.exit(failed ? 1 : 0);
