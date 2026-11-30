#!/usr/bin/env node
'use strict';
// CLI «Отклика» — команды агента (PLAN.md §11). Полный набор:
// status / sync / profile / search / add-app / state / import-reviews /
// selection (list|show|preview|create|run|diff) / report / export /
// export-reviews / jobs / up / down / shutdown / help.
//
// Принципы: только stdlib Node 26, CommonJS, БД по config.json; команды с
// сетью требуют ELIZA_API_TOKEN (env, не хардкодим); вывод — таблицы пробелами.
//
// ВАЖНО про джобы: на живой базе параллельно работает сервер дашборда со
// своим исполнителем очереди. Чтобы CLI не перетягивал чужие queued-джобы
// (runner разбирает ВСЮ очередь), мы вызываем исполнители ядра напрямую
// (runProfileJob / runSelection) с собственным jobCtx — прогресс печатаем
// в консоль. Функционально это ровно то, что делают handlers из
// registerHandlers, но без гонки за очередь.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const { openDb } = require('./core/db');
const { backfillIcons } = require('./core/catalog/icons');
const appsDb = require('./core/db/apps');
const reviewsDb = require('./core/db/reviews');
const jobsDb = require('./core/db/jobs');
const healthDb = require('./core/db/health');
const uiStateDb = require('./core/db/uiState');
const selectionsStore = require('./core/db/selections');

// «Тяжёлые» модули (сеть/клиенты) подключаем лениво — внутри команд.
// Это держит `cli.js status/help/jobs` быстрыми и безопасными.

const ROOT = __dirname;
const PID_FILE = path.join(ROOT, '.server.pid');
const LOG_FILE = path.join(ROOT, '.server.log');

// Бутстрап env: .env корня пакета + каскад токена LLM
// (env ELIZA_API_TOKEN → env ELIZA_TOKEN Платона → .env → opencode.json).
// Детали и статус: `node cli.js token`, `node cli.js doctor`.
const envBootstrap = require('./core/env');
envBootstrap.bootstrap(ROOT, loadConfig().providers);

// --- базовые утилиты -----------------------------------------------------------

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  } catch (_) {
    return { db: 'reviews.db' };
  }
}

function openDefaultDb() {
  // OTKLIK_DB позволяет направить CLI в копию БД (тесты пишущих команд,
  // config.json при этом не трогаем)
  if (process.env.OTKLIK_DB) {
    return openDb(path.resolve(process.env.OTKLIK_DB));
  }
  const config = loadConfig();
  const dbPath = path.resolve(ROOT, (config && config.db) || 'reviews.db');
  return openDb(dbPath); // создаёт схему при отсутствии файла
}

// Парсер аргументов: --flag значение | --flag=значение | --bool-flag |
// позиционные. valueOpts — список опций, которые забирают следующий аргумент
// (все остальные считаются булевыми).
function parseArgs(argv, valueOpts = []) {
  const out = { _: [], opts: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      let key = a.slice(2);
      let val = true;
      const eq = key.indexOf('=');
      if (eq !== -1) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (valueOpts.includes(key) && i + 1 < argv.length) {
        val = argv[i + 1];
        i += 1;
      }
      out.opts[key] = val;
    } else {
      out._.push(a);
    }
  }
  return out;
}

// Таблица пробелами: headers — массив строк, rows — массивы ячеек
function printTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? '').length))
  );
  const line = (cells) =>
    cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ').trimEnd();
  if (!rows.length) return; // пустоту печатает вызывающий
  console.log(line(headers));
  console.log(widths.map((w) => '─'.repeat(w)).join('  '));
  for (const r of rows) console.log(line(r));
}

// Prettify JSON с отступами и без «null»-шумAS
function prettyJson(value) {
  return JSON.stringify(value, null, 2);
}

// Разбор спискового аргумента: "a,b" → ['a','b']; отсутствие → []
function splitList(v) {
  if (v === undefined || v === null || v === true || v === '') return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Разбор списка оценок: "1,2" → [1,2] с валидацией 1..5
function parseRatings(v) {
  return splitList(v).map((s) => {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new Error(`Некорректная оценка: "${s}" (допустимо 1–5)`);
    }
    return n;
  });
}

function fail(message) {
  console.error(`Ошибка: ${message}`);
  process.exitCode = 1;
}

// Токен API: имя env-переменной берём из config.json (apiKeyEnv провайдера),
// по умолчанию ELIZA_API_TOKEN. Проверяем ДО любых сетевых запросов.
// Источник env: окружение Платона/хоста (ELIZA_TOKEN тоже), .env пакета или
// автопоиск в opencode.json — всё это делает бутстрап при старте CLI.
function requireApiToken() {
  const config = loadConfig();
  const envName =
    (((config.providers || {}).jev || {}).apiKeyEnv) || 'ELIZA_API_TOKEN';
  const token = process.env[envName];
  if (!token) {
    throw new Error(
      `нет ${envName} — спроси токен у пользователя и сохрани: node cli.js token --set <ТОКЕН> (обычно начинается с y1__); в Платоне токен часто уже в opencode.json и подхватывается сам`
    );
  }
  return token;
}

// --- token ---------------------------------------------------------------------
// Бутстрап токена LLM. Каскад: env ELIZA_API_TOKEN → env ELIZA_TOKEN (Платон)
// → .env пакета → opencode.json (provider.*.options.apiKey). --set пишет в .env
// («заметка»: агент больше не спрашивает токен у пользователя).

function tokenEnvName() {
  const config = loadConfig();
  return (((config.providers || {}).jev || {}).apiKeyEnv) || 'ELIZA_API_TOKEN';
}

// Откуда сейчас доступен токен (в порядке каскада). Не мутирует env.
// state.tokenSource говорит, какой источник реально действует (бутстрап).
function tokenSources() {
  const name = tokenEnvName();
  const active = envBootstrap.state.tokenSource;
  const sources = [];
  // env ELIZA_API_TOKEN — настоящий источник только если он был в окружении
  // ДО бутстрапа (state.tokenSource === 'env'); иначе process.env[name]
  // уже заполнен каскадом из файла/конфига и дублировать его не нужно.
  if (active === 'env' && process.env[name]) {
    sources.push({ kind: 'env', label: `env ${name} (окружение)`, value: process.env[name], active: true });
  }
  if (process.env.ELIZA_TOKEN && name !== 'ELIZA_TOKEN') {
    sources.push({ kind: 'platon', label: 'env ELIZA_TOKEN (Платон)', value: process.env.ELIZA_TOKEN, active: active === 'platon' });
  }
  const fromFile = envBootstrap.readEnvFile(ROOT)[name];
  if (fromFile) sources.push({ kind: 'file', label: '.env пакета', value: fromFile, active: active === 'file' });
  const hit = envBootstrap.discoverTokenInOpencode();
  if (hit) {
    sources.push({
      kind: 'opencode',
      label: `opencode.json (провайдер «${hit.provider}»)`,
      value: hit.token,
      active: active === 'opencode',
    });
  }
  return sources;
}

function cmdToken(args) {
  const name = tokenEnvName();

  if (args.opts.set !== undefined) {
    const value = String(args.opts.set).trim();
    if (!value) return fail('пустой токен — не записываю');
    if (!envBootstrap.TOKEN_RE.test(value)) {
      console.log('Предупреждение: токен LLM-шлюза обычно начинается с y1__ (y0__/t1__) — записываю как есть.');
    }
    const file = envBootstrap.writeEnvVar(ROOT, name, value);
    console.log(`Токен сохранён в ${path.relative(ROOT, file)} (${envBootstrap.maskSecret(value)}).`);
    console.log('Дальше подхватится автоматически; env окружения (Платон) и opencode.json приоритетнее файла.');
    return;
  }

  if (args.opts.clear !== undefined) {
    const removed = envBootstrap.removeEnvVar(ROOT, name);
    if (removed) {
      console.log(`Токен удалён из .env (если env ${name} задан в окружении — он продолжит действовать).`);
    } else {
      console.log('В .env токена не было.');
    }
    return;
  }

  // Без аргументов — статус каскада: откуда токен, без раскрытия значения.
  console.log(`Токен LLM (${name}) — каскад источников:`);
  const sources = tokenSources();
  if (!sources.length) {
    console.log('  ✗ не найден: ни env, ни .env, ни opencode.json');
    console.log('  Разметка/цитаты/выводы LLM недоступны (sync и чтение работают без токена).');
    console.log('  Чтобы сохранить: node cli.js token --set <ТОКЕН> — спросите токен у пользователя (обычно y1__).');
  } else {
    sources.forEach((s) => {
      console.log(`  ${s.active ? '✓' : '·'} ${s.label}: ${envBootstrap.maskSecret(s.value)}${s.active ? ' — действует' : ' (резерв)'}`);
    });
  }
}

// --- doctor --------------------------------------------------------------------
// Проверка зависимостей первого запуска: node, файлы пакета, БД, токен, сеть.

function nodeVersionOk() {
  const m = process.versions.node.match(/^(\d+)\.(\d+)/);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const ok = major > 22 || (major === 22 && minor >= 5);
  return { ok, version: process.versions.node, need: '>= 22.5' };
}

async function netCheck(url, timeoutMs = 3000) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
    return { ok: true, code: res.status };
  } catch (err) {
    // Не HTTP-код (403/405) — это «доступен»; сетевая ошибка — недоступен.
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

async function cmdDoctor(args) {
  const checks = [];
  const add = (name, ok, detail, hint) => checks.push({ name, ok, detail, hint });

  // 1. Node и stdlib
  const node = nodeVersionOk();
  let sqlite = null;
  try {
    require('node:sqlite');
    sqlite = true;
  } catch (err) {
    sqlite = false;
  }
  add(
    `Node ${node.version}`,
    node.ok && sqlite,
    node.ok ? (sqlite ? 'node:sqlite доступен' : 'node:sqlite недоступен') : `нужно ${node.need}`,
    !node.ok ? 'обновите Node' : sqlite ? undefined : 'сборка Node без node:sqlite — нужна с ним'
  );

  // 2. Файлы пакета
  const files = ['config.json', 'core/db', 'core/env', 'dashboard/server.js', 'dashboard/page', 'SKILL.md'];
  const missing = files.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  add(
    'Файлы пакета',
    missing.length === 0,
    missing.length ? `нет: ${missing.join(', ')}` : `${files.length} обязательных на месте`,
    missing.length ? 'переустановите/восстановите скилл-пакет' : undefined
  );

  // 3. БД
  try {
    const db = openDefaultDb();
    const dbPath = process.env.OTKLIK_DB || path.resolve(ROOT, (loadConfig() && loadConfig().db) || 'reviews.db');
    const apps = db.prepare('SELECT count(*) c FROM apps').get().c;
    const reviews = db.prepare('SELECT count(*) c FROM reviews').get().c;
    db.close();
    add(
      'База данных',
      true,
      `${path.basename(dbPath)}: приложений ${apps}, отзывов ${reviews}`,
      apps === 0 ? 'БД пуста — добавьте приложение: cli.js search + add-app + sync' : undefined
    );
  } catch (err) {
    add('База данных', false, err.message, 'проверьте права на каталог пакета (БД создаётся автоматически)');
  }

  // 4. Токен LLM (каскад: env → ELIZA_TOKEN Платона → .env → opencode.json)
  const name = tokenEnvName();
  const sources = tokenSources();
  const acting = sources.find((s) => s.active);
  if (acting) {
    add(
      'Токен LLM',
      true,
      `${acting.label}: ${envBootstrap.maskSecret(acting.value)}${sources.length > 1 ? ` (+резервов: ${sources.length - 1})` : ''}`
    );
  } else {
    add(
      'Токен LLM',
      false,
      'не найден (env, .env, opencode.json)',
      'спросите у пользователя и сохраните: node cli.js token --set <ТОКЕН> — без токена работают sync/чтение/дашборд'
    );
  }

  // 5. Сеть (некритично: только предупреждения)
  if (!args.opts['skip-net']) {
    const targets = [
      ['LLM-шлюз', 'https://api.eliza.yandex.net'],
      ['Google Play', 'https://play.google.com'],
      ['App Store', 'https://apps.apple.com'],
      ['RuStore', 'https://apps.rustore.ru'],
    ];
    const results = await Promise.all(targets.map(([, url]) => netCheck(url)));
    results.forEach((r, i) => {
      const [label, url] = targets[i];
      add(`Сеть: ${label}`, r.ok, r.ok ? `отвечает (HTTP ${r.code})` : r.error, r.ok ? undefined : 'sync из этого стора может не сработать');
    });
  }

  // Итог: сетевые проблемы — предупреждения; токен — «частично готов» (sync,
  // чтение и дашборд работают без него); остальное — «не готов».
  const hardProblems = checks.filter((c) => !c.ok && !c.name.startsWith('Сеть'));
  const netWarns = checks.length - checks.filter((c) => c.ok || !c.name.startsWith('Сеть')).length;
  console.log('Отклик — doctor (проверка первого запуска)');
  console.log('');
  for (const c of checks) {
    console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}${c.hint && !c.ok ? `\n      → ${c.hint}` : ''}`);
  }
  console.log('');
  if (hardProblems.length === 0) {
    console.log(netWarns ? `Готов к запуску (сетевых предупреждений: ${netWarns}).` : 'Готов к запуску: всё в порядке.');
  } else if (hardProblems.length === 1 && hardProblems[0].name === 'Токен LLM') {
    console.log('Готов частично: без токена LLM недоступны разметка/цитаты/выводы (sync, чтение и дашборд работают).');
    console.log('Дальше: спросите токен у пользователя и сохраните — node cli.js token --set <ТОКЕН>.');
  } else {
    console.log(`Не готов: проблем ${hardProblems.length} — см. подсказки выше.`);
    process.exitCode = 1;
  }
}

// --- status --------------------------------------------------------------------

function serverInfo() {
  // Краткая справка о сервере дашборда: pid-файл + жив ли процесс
  let pid = null;
  let alive = false;
  try {
    pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    alive = Number.isInteger(pid) && pid > 0;
    if (alive) process.kill(pid, 0); // бросает, если процесса нет
  } catch (_) {
    alive = false;
  }
  return { pid, alive };
}

function cmdStatus() {
  const db = openDefaultDb();

  console.log('Отклик — статус');
  const srv = serverInfo();
  console.log(
    srv.alive
      ? `Сервер дашборда: запущен (pid ${srv.pid}, документы: dashboard/)`
      : 'Сервер дашборда: не запущен (cli.js up — поднять)'
  );

  // Приложения
  const appList = appsDb.listApps(db);
  console.log(`\nПриложения: ${appList.length}`);
  for (const a of appList.slice(0, 20)) {
    console.log(`  - ${a.app_key} — ${a.name}${a.is_default ? ' (дефолтное)' : ''}`);
  }
  if (appList.length > 20) console.log(`  … и ещё ${appList.length - 20}`);

  // Отзывы и аннотации
  const stats = reviewsDb.getStats(db);
  const annTotal = db.prepare('SELECT COUNT(*) AS n FROM annotations').get().n;
  console.log(`\nОтзывы: ${stats.total}`);
  if (stats.total) {
    const byStore = Object.entries(stats.byStore).map(([k, v]) => `${k}: ${v}`).join(', ');
    console.log(`  по сторам: ${byStore || '—'}`);
    console.log(`  период: ${(stats.firstDate || '?').slice(0, 10)} … ${(stats.lastDate || '?').slice(0, 10)}`);
    console.log(`  изменённых (is_edited): ${stats.edited}, только-оценка: ${stats.ratingOnly}`);
  }
  console.log(
    `Аннотации: ${annTotal} записей, покрыто отзывов: ${stats.annotatedReviews}${stats.total ? ` из ${stats.total}` : ''}` +
      (stats.total && stats.annotatedReviews < stats.total
        ? ` — разметка В ПРОЦЕССЕ (${Math.round((stats.annotatedReviews / stats.total) * 100)}%)`
        : '')
  );

  // P0.2: пер-вопрос покрытие — «0 аннотаций» ≠ «вопрос не волнует», это
  // «разметка ещё не дошла». Проценты честно показывают готовность.
  const qs = (require('./core/query').getQuestionStats(db, {}) || {}).questions || [];
  const qsActive = qs.filter((q) => q.active);
  if (qsActive.length) {
    console.log('\nПокрытие вопросов (актуальная разметка):');
    for (const q of qsActive) {
      const pct = stats.total ? Math.round((q.annotated / stats.total) * 100) : 0;
      const mark = !q.annotated ? 'нет данных' : pct >= 100 ? 'готово' : 'в процессе';
      const gold = q.gold ? `, gold: ${q.gold.matched}/${q.gold.gold_count} (${Math.round((q.gold.precision || 0) * 100)}%)` : '';
      console.log(`  ${q.layer === 'base' ? 'баз' : 'сво'} ${q.question_key.padEnd(18)} ${String(q.annotated).padStart(5)}/${stats.total} (${String(pct).padStart(3)}%) ${mark}${gold}`);
    }
  }

  // Джобы
  const jobList = jobsDb.listJobs(db, { limit: 10 });
  console.log(`\nДжобы (последние ${jobList.length}):`);
  if (!jobList.length) {
    console.log('  — очередь пуста');
  } else {
    for (const j of jobList) {
      const progress = j.progress_total
        ? ` ${j.progress_done}/${j.progress_total}`
        : j.progress_done
          ? ` ${j.progress_done}/?`
          : '';
      console.log(
        `  #${j.id} ${j.type} [${j.status}]${progress} — создана ${(j.created_at || '').slice(0, 19).replace('T', ' ')}`
      );
      if (j.error) console.log(`    ошибка: ${j.error}`);
    }
  }

  // Здоровье источников
  const healthRows = healthDb.getHealth(db);
  console.log('\nЗдоровье источников:');
  if (!healthRows.length) {
    console.log('  — записей нет (источники ещё не запускались)');
  } else {
    for (const h of healthRows) {
      const errs = h.consecutive_errors ? `, ошибок подряд: ${h.consecutive_errors}` : '';
      console.log(`  ${h.source}: ${h.status}${errs}`);
      if (h.last_error) console.log(`    последняя ошибка: ${h.last_error}`);
    }
  }

  // Последний снапшот дашборда
  const snap = uiStateDb.lastSnapshot(db);
  console.log('\nПоследний снапшот дашборда (ui_state):');
  if (!snap) {
    console.log('  — снапшотов нет');
  } else {
    console.log(`  ${snap.view} @ ${(snap.created_at || '').slice(0, 19).replace('T', ' ')}`);
    console.log(`  ${JSON.stringify(snap.state)}`);
  }

  db.close();
}

// --- sync ----------------------------------------------------------------------

// Синк: обёртка над core/sources (syncAppStore). План = приложения × их сторы.
// Без --app — по всем приложениям, требуется явный --all (или --dry-run для
// только плана). Без интерактива: подтверждение через явность флагов.
async function cmdSync(args) {
  const opts = args.opts;
  const appKey = opts.app;
  const pages = opts.pages !== undefined ? Number(opts.pages) : undefined;
  const storeFilter = opts.store;
  const adapterId = opts.adapter;
  const deep = opts.deep === true;
  const dryRun = opts['dry-run'] === true;
  const all = opts.all === true;

  if (appKey && all) {
    return fail('--all несовместим с --app (выбери одно)');
  }
  if (pages !== undefined && (!Number.isFinite(pages) || pages < 1)) {
    return fail('--pages — целое число ≥ 1');
  }

  const db = openDefaultDb();
  const appList = appsDb.listApps(db).filter((a) => !appKey || a.app_key === appKey);
  if (appKey && !appList.length) {
    db.close();
    return fail(`приложение "${appKey}" не найдено в apps (см. node cli.js status)`);
  }
  if (!appList.length) {
    console.log('Приложения не добавлены — сначала search + add-app или сид (core/sources/seed-apps.js).');
    db.close();
    return;
  }

  // План: только привязанные сторы
  const plan = [];
  for (const app of appList) {
    for (const b of appsDb.listStoreIds(db, app.app_key)) {
      if (storeFilter && b.store !== storeFilter) continue;
      plan.push({ app, store: b.store, store_app_id: b.store_app_id });
    }
  }

  const scope = appKey ? `приложение ${appKey}` : `все приложения (${appList.length})`;
  console.log(
    `План синка: ${plan.length} прогонов (${scope})${pages ? `, лимит ${pages} стр.` : ''}` +
      (deep ? ', режим backfill (--deep, watermark игнорируется)' : '')
  );
  for (const p of plan) {
    console.log(`  ${p.app.app_key} × ${p.store} (${p.store_app_id})`);
  }
  if (!plan.length) {
    console.log('Нет привязанных сторов под фильтр — синить нечего.');
  }
  if (dryRun || !plan.length) {
    db.close();
    return;
  }

  // Требование явности: без --app на всей базе нужен --all
  if (!appKey && !all) {
    db.close();
    return fail(
      'синк по всем приложениям — только с явным --all (или --app КЛЮЧ для одного; --dry-run — план)'
    );
  }

  const { syncAppStore } = require('./core/sources/sync');
  const results = [];
  for (const p of plan) {
    process.stdout.write(`→ ${p.app.app_key} × ${p.store}… `);
    const res = await syncAppStore(db, {
      app_key: p.app.app_key,
      store: p.store,
      pages,
      adapter: adapterId,
      ignoreWatermark: deep,
      onProgress: (pagesFetched, reviewsCount) => {
        process.stdout.write(`\r→ ${p.app.app_key} × ${p.store}… стр. ${pagesFetched}, отзывов ${reviewsCount}   `);
      },
    });
    process.stdout.write('\n');
    if (res.ok) {
      console.log(
        `  OK: получено ${res.fetched}, новых ${res.added}, изменённых текстов ${res.changed_text}, тотал ${res.total ?? '—'}, стоп: ${res.stoppedBy}`
      );
    } else {
      console.log(`  ОШИБКА ${res.error.code}: ${res.error.message.slice(0, 160)}`);
    }
    results.push({ ...p, res });
  }

  // Итоговая сводка таблицей app × store
  console.log('\nИтог синка:');
  printTable(
    ['Приложение', 'Стор', 'Добавлено', 'Изменено', 'Получено', 'Всего', 'Watermark', 'Статус'],
    results.map(({ app, store, res }) => [
      app.app_key,
      store,
      res.added,
      res.changed_text,
      res.fetched,
      res.total ?? '—',
      res.watermark ? res.watermark.slice(0, 19).replace('T', ' ') : '—',
      res.ok ? `ok:${res.stoppedBy}` : `error:${res.error.code}`,
    ])
  );
  db.close();
}

// --- profile -------------------------------------------------------------------

// Профилирование: --dry-run = оценка объёма без API (annotate.estimate);
// обычный запуск — исполняем runProfileJob напрямую (см. шапку про очередь).
async function cmdIcons() {
  const db = openDefaultDb();
  const report = await backfillIcons(db);
  for (const r of report) {
    if (r.ok) console.log(`+ ${r.app_key}: ${r.icon.slice(0, 70)}…`);
    else console.log(`- ${r.app_key}: ${(r.errors || ['нет привязок к сторам']).join('; ')}`);
  }
  const ok = report.filter((r) => r.ok).length;
  console.log(`Итого: обновлено ${ok}, не удалось ${report.length - ok}`);
}

async function cmdProfile(args) {
  const opts = args.opts;
  const appKey = opts.app;
  const limit = opts.limit !== undefined ? Number(opts.limit) : 0;
  const dryRun = opts['dry-run'] === true;

  const db = openDefaultDb();
  try {
    if (appKey && !appsDb.getApp(db, appKey)) {
      return fail(`приложение "${appKey}" не найдено в apps (см. node cli.js status)`);
    }
    if (limit && (!Number.isFinite(limit) || limit < 1)) {
      return fail('--limit — целое число ≥ 1');
    }

    const annotate = require('./core/annotate/annotate');

    // Точечная разметка: только перечисленные вопросы. Ключи ИЛИ числовые ID
    // (ключ → ID резолвится по таблице questions). Фикс по фидбеку
    // support-аудита: раньше --questions поддерживался только HTTP API,
    // CLI профилировал все 23 вопроса сразу (дорого и медленно).
    const qTokens = splitList(opts.questions);
    const byId = db.prepare('SELECT id, key FROM questions WHERE id = ?');
    const byKey = db.prepare('SELECT id, key FROM questions WHERE key = ?');
    const qRows = qTokens.map((tok) => {
      const n = Number(tok);
      return Number.isInteger(n) && String(n) === tok.trim() ? byId.get(n) : byKey.get(tok);
    });
    const missingQ = qTokens.filter((tok, i) => !qRows[i]);
    if (missingQ.length) return fail(`--questions: не найдены вопросы: ${missingQ.join(', ')}`);
    const question_ids = qRows.filter(Boolean).map((r) => r.id);
    const qKeys = qRows.filter(Boolean).map((r) => `${r.id}:${r.key}`);
    if (question_ids.length) console.log(`  вопросы (${question_ids.length}): ${qKeys.join(', ')}`);

    if (dryRun) {
      const est = annotate.estimate(db, { app_key: appKey, question_ids });
      console.log('Профилирование (dry-run — оценка, без запросов к API):');
      console.log(`  приложение: ${appKey || 'все'}`);
      console.log(`  отзывов с дырами: ${est.reviews}`);
      console.log(`  items в области вопросов: ${est.items}`);
      console.log(`  jev-запросов на отзыв: ${est.requestsPerReview}`);
      console.log(`  всего запросов: ${est.requests}`);
      console.log(`  батчей (${annotate.BATCH_SIZE} отзывов): ${est.batches}`);
      if (!est.reviews) console.log('  дыр нет — профилировать нечего.');
      return;
    }

    // Токен нужен до любых запросов к шлюзу моделей
    requireApiToken();

    console.log(
      `Профилирование: приложение ${appKey || 'все'}${limit ? `, лимит ${limit} отзывов` : ''}${question_ids.length ? `, вопросы: ${qKeys.map((x) => x.split(':')[1]).join(', ')}` : ''} — старт`
    );
    let lastDone = -1;
    const stats = await annotate.runProfileJob(db, { app_key: appKey, limit, question_ids }, {
      setProgress(done, total) {
        // печатаем каждую смену прогресса = каждый законченный батч
        if (done !== lastDone) {
          lastDone = done;
          console.log(`  прогресс: размечено ${done}/${total}`);
        }
      },
    });
    console.log('\nИтог профилирования:');
    console.log(`  размечено: ${stats.annotated} из ${stats.total} (батчей: ${stats.batches})`);
    if (stats.fallbackReviews) {
      console.log(`  через фоллбэк deepseek: ${stats.fallbackReviews} отзывов`);
    }
    if (stats.failed) console.log(`  НЕ размечено (дыры остались): ${stats.failed} — перезапусти профиль`);
    console.log(`  время: ${(stats.elapsed_ms / 1000).toFixed(1)} c, jev-запросов: ${stats.jevRequests}`);
  } finally {
    db.close();
  }
}

// --- search / add-app ----------------------------------------------------------

async function cmdSearch(args) {
  const query = args._.join(' ').trim();
  if (!query) return fail('укажи запрос: node cli.js search "кино"');
  const { searchAllStores } = require('./core/catalog/search');
  const res = await searchAllStores(query);
  const SECTIONS = [
    ['app_store', 'App Store'],
    ['google_play', 'Google Play'],
    ['rustore', 'RuStore'],
  ];
  for (const [key, title] of SECTIONS) {
    const section = res[key];
    console.log(`\n${title}${key === 'app_store' ? ' (AS)' : key === 'google_play' ? ' (GP)' : ''}:`);
    if (section && section.error) {
      console.log(`  ⚠ стор недоступен: ${section.error.slice(0, 160)}`);
      continue;
    }
    const rows = (section || []).slice(0, 5);
    if (!rows.length) {
      console.log('  — ничего не найдено');
      continue;
    }
    printTable(
      ['#', 'ID (store_app_id)', 'Название', 'Разработчик'],
      rows.map((c, i) => [i + 1, c.store_app_id, (c.name || '').slice(0, 48), c.developer || '—'])
    );
  }
  console.log(
    '\nДобавление: node cli.js add-app --name "Имя" --gp <GP-пакет> --as <AS id> --rustore <RuStore-пакет>'
  );
}

function cmdAddApp(args) {
  const o = args.opts;
  const name = o.name;
  if (!name || typeof name !== 'string') return fail('--name обязательно: node cli.js add-app --name "Имя" --gp ПАКЕТ …');
  const ids = {};
  if (o.gp) ids.google_play = String(o.gp);
  if (o.as) ids.app_store = String(o.as);
  if (o.rustore) ids.rustore = String(o.rustore);
  if (!Object.keys(ids).length) {
    return fail('нужен хотя бы один стор: --gp ПАКЕТ, --as ID, --rustore ПАКЕТ');
  }
  const db = openDefaultDb();
  try {
    const { addAppFromCatalog } = require('./core/catalog/addApp');
    const res = addAppFromCatalog(db, {
      name,
      ids,
      icon_url: o.icon || null,
      developer: o.dev || null,
    });
    console.log('Приложение добавлено:');
    console.log(`  app_key: ${res.app.app_key}`);
    console.log(`  имя: ${res.app.name}${res.app.developer ? `, разработчик: ${res.app.developer}` : ''}`);
    console.log('  привязки сторов:');
    const bindings = appsDb.listStoreIds(db, res.app.app_key);
    for (const b of bindings) {
      console.log(`    ${b.store}: ${b.store_app_id} — ${b.store_url || ''}`);
    }
    console.log(`  всего привязок сторов у приложения: ${bindings.length}`);
    db.close();
  } catch (err) {
    db.close();
    fail(err.message);
  }
}

// --- state ---------------------------------------------------------------------

// Последний снапшот дашборда; `state view имя` — последний снапшот конкретного экрана.
function cmdState(args) {
  const sub = args._[0];
  if (sub && sub !== 'view' && sub !== 'show') {
    return fail(`неизвестная подкоманда state: "${sub}" (ожидается view [имя] | show)`);
  }
  if (sub === 'view' && args._.length > 2) {
    return fail('state view принимает не больше одного имени экрана');
  }
  const viewName = sub === 'view' ? args._[1] : undefined;
  const db = openDefaultDb();

  let snap = null;
  if (viewName) {
    const row = db
      .prepare('SELECT * FROM ui_state WHERE view = ? ORDER BY id DESC LIMIT 1')
      .get(viewName);
    if (row) {
      let state = null;
      try { state = JSON.parse(row.state_json); } catch (_) { state = null; }
      snap = { id: row.id, view: row.view, state, created_at: row.created_at };
    }
  } else {
    snap = uiStateDb.lastSnapshot(db);
  }

  if (!snap) {
    console.log(viewName ? `Снапшотов экрана "${viewName}" нет.` : 'Снапшотов ui_state нет (дашборд ещё не работал).');
  } else {
    console.log(`Снапшот #${snap.id}, экран: ${snap.view}, время: ${(snap.created_at || '').slice(0, 19).replace('T', ' ')}`);
    console.log(prettyJson(snap.state));
  }
  db.close();
}

// --- import-reviews ------------------------------------------------------------

// Ручной импорт staging-файла (фоллбэк скрапа, core/docs/manual-import.md)
function cmdImportReviews(args) {
  const file = args._[0];
  const o = args.opts;
  if (!file) return fail('укажи ФАЙЛ: node cli.js import-reviews ФАЙЛ --app КЛЮЧ --store СТОР');
  if (!o.app) return fail('--app КЛЮЧ обязательно');
  if (!o.store) return fail('--store СТОР обязательно (google_play | app_store | rustore)');
  const STORES = ['google_play', 'app_store', 'rustore'];
  if (!STORES.includes(o.store)) {
    return fail(`--store: неизвестный стор "${o.store}" (${STORES.join(' | ')})`);
  }
  if (!fs.existsSync(file)) {
    return fail(`файл не найден: ${file}`);
  }
  const db = openDefaultDb();
  try {
    const manualImport = require('./core/sources/manual-import');
    const res = manualImport.importStaging(db, file, { app_key: o.app, store: o.store });
    console.log(`Импорт ${path.basename(file)} → ${o.app} (${o.store}):`);
    console.log(`  ok: ${res.ok}, импортировано: ${res.imported}, обновлено: ${res.updated}`);
    console.log(`  изменённых текстов: ${res.changedText}, пропущено: ${res.skipped}`);
    if (res.errors && res.errors.length) {
      console.log(`  ошибок по записям: ${res.errors.length}; первые:`);
      for (const e of res.errors.slice(0, 5)) console.log(`    - ${e}`);
    } else {
      console.log('  ошибок по записям нет');
    }
  } catch (err) {
    fail(err.message);
  } finally {
    db.close();
  }
}

// --- selection (подкоманды) ---------------------------------------------------

const SELECTION_VALUE_OPTS = ['name', 'question', 'questions', 'app', 'store', 'from', 'to', 'ratings', 'q', 'scores', 'values', 'match', 'include', 'exclude', 'ts-code', 'set-name', 'clear-ts-code', 'limit'];

async function cmdSelection(args) {
  const sub = args._[0] || 'list';
  const lazy = () => require('./core/query/selection');
  const db = openDefaultDb();

  function printThemes(t) {
    const src = t.run_id ? `прогон #${t.run_id}` : `подборка #${t.selection_id}`;
    console.log(`Темы (${src}): ${t.total} отзывов, кластеров: ${t.clusters.length}`);
    if (!t.clusters.length) {
      console.log(t.total ? '  — слишком мало совпавших отзывов для устойчивых кластеров' : '  — нет совпавших отзывов');
      return;
    }
    for (const c of t.clusters) {
      console.log(`\n  «${c.theme}» — ${c.count} отзывов (${Math.round(c.share * 100)}%)`);
      for (const e of c.examples) console.log(`    #${e.review_id}: «${e.quote}»`);
    }
    console.log('\nКластеры — лексические биграммы (детерминированно, без LLM);');
    console.log('полный список: node cli.js selection themes ID --limit 20');
  }
  try {
    switch (sub) {
      case 'list': {
        const rows = selectionsStore.listSelections(db);
        console.log(`Подборки: ${rows.length}`);
        printTable(
          ['ID', 'Название', 'Вопрос', 'Приложения', 'Вопросы (keys)', 'Создана'],
          rows.map((s) => [
            s.id,
            (s.name || '').slice(0, 28),
            (s.question_text || '').slice(0, 48),
            (s.params?.apps || []).join(',') || '—',
            (s.params?.question_keys || []).join(',') || '—',
            (s.created_at || '').slice(0, 10),
          ])
        );
        if (!rows.length) console.log('  — подборок нет (selection create …)');
        return;
      }
      case 'show': {
        const id = Number(args._[1]);
        if (!Number.isInteger(id)) return fail('укажи ID: node cli.js selection show ID');
        const sel = selectionsStore.getSelection(db, id);
        if (!sel) return fail(`подборка ${id} не найдена`);
        console.log(`Подборка #${sel.id}: ${sel.name}`);
        console.log(`  вопрос: ${sel.question_text}`);
        console.log(`  api_version: ${sel.api_version}, обновлена: ${(sel.updated_at || '').slice(0, 19).replace('T', ' ')}`);
        console.log('  параметры:');
        const p = sel.params || {};
        console.log(`    приложения: ${(p.apps || []).join(', ')}`);
        if (p.stores?.length) console.log(`    сторы: ${p.stores.join(', ')}`);
        if (p.dateFrom || p.dateTo) console.log(`    период: ${p.dateFrom || '…'} → ${p.dateTo || '…'}`);
        if (p.ratings?.length) console.log(`    оценки: ${p.ratings.join(',')}`);
        if (p.keywords?.length) console.log(`    ключевые слова: ${p.keywords.join(' | ')}`);
        if (p.question_keys?.length) console.log(`    вопросы: ${p.question_keys.join(', ')}`);
        const ov = sel.overrides || {};
        console.log(`    overrides: include ${ov.include?.length || 0}, exclude ${ov.exclude?.length || 0}`);
        if (sel.ts_code) console.log(`  ts_code: ${String(sel.ts_code).slice(0, 120)}…`);
        // Прогоны подборки
        const runs = db
          .prepare('SELECT * FROM selection_runs WHERE selection_id = ? ORDER BY id DESC')
          .all(id);
        console.log(`  прогоны: ${runs.length}`);
        printTable(
          ['RUN', 'Дата', 'Поймано', 'Просмотрено', 'Отчёт'],
          runs.map((r) => [
            r.id,
            (r.run_date || '').slice(0, 19).replace('T', ' '),
            r.matched_count,
            r.scanned_count,
            r.report_path || '—',
          ])
        );
        return;
      }
      case 'preview': {
        const id = Number(args._[1]);
        if (!Number.isInteger(id)) return fail('укажи ID: node cli.js selection preview ID');
        const sel = selectionsStore.getSelection(db, id);
        if (!sel) return fail(`подборка ${id} не найдена`);
        const pv = lazy().previewSelection(db, sel);
        console.log(`Превью подборки #${pv.selection_id} «${pv.name}»`);
        console.log(`  область: ${pv.scanned} отзывов, подходит: ${pv.matched}${pv.has_ts_code ? ' (есть ts_code)' : ''}`);
        console.log(`  совпадение вопросов: ${pv.match_label}`);
        const printCards = (label, cards) => {
          console.log(`\n  ${label} (${cards.length}):`);
          if (!cards.length) console.log('    —');
          for (const c of cards) {
            console.log(`    #${c.review_id} [${c.app_key}/${c.store}] ★${c.rating} ${(c.review_date || '').slice(0, 10)}`);
            const text = (c.title ? `${c.title}. ` : '') + (c.body || '');
            console.log(`      «${text.slice(0, 140)}»`);
            if (c.why?.length) console.log(`      почему: ${c.why.join('; ').slice(0, 160)}`);
          }
        };
        printCards('ПОПАЛИ (in)', pv.in);
        printCards('ЗА БОРТОМ (out)', pv.out);
        return;
      }
      case 'create': {
        const o = args.opts;
        const name = o.name;
        const questionText = o.question; // текст вопроса пользователя своими словами
        if (!name || typeof name !== 'string') return fail('--name обязательно');
        if (!questionText || typeof questionText !== 'string') return fail('--question "текст" обязательно (вопрос пользователя)');
        const apps = splitList(o.app);
        if (!apps.length) return fail('--app КЛЮЧ[,КЛЮЧ] обязательно (app_key, см. status)');
        const questions = splitList(o.questions); // ключи/ID вопросов (jev-вопросов)
        // Пороги score-вопросов и варианты choice-вопросов: «ключ=значение»
        // (или числовой ID), значения через «+». Фикс по фидбеку support-аудита:
        // раньше score/choice-вопросы из CLI были «мертвы» (canonicalParams
        // ядро поддерживает, флагов не было — подборка severity давала 0).
        const parseKeyed = (raw) => {
          const out = {};
          for (const part of splitList(raw)) {
            const i = part.indexOf('=');
            if (i < 1) throw new Error(`ожидалось КЛЮЧ=значение[+значение], получено: «${part}»`);
            const k = part.slice(0, i).trim();
            const v = part.slice(i + 1).split('+').map((x) => x.trim()).filter(Boolean);
            if (!v.length) throw new Error(`пустое значение в «${part}»`);
            out[k] = v;
          }
          return out;
        };
        // canonicalParams ждёт числовые id вопросов в ключах — резолвим
        const resolveQId = db.prepare('SELECT id FROM questions WHERE key = ? OR id = ?');
        const keyedToIds = (raw) => {
          const out = {};
          for (const [k, v] of Object.entries(parseKeyed(raw))) {
            const row = Number.isInteger(Number(k)) && String(Number(k)) === k
              ? { id: Number(k) }
              : resolveQId.get(k, Number(k));
            if (!row) throw new Error(`вопрос «${k}» не найден (см. node cli.js status)`);
            out[row.id] = v;
          }
          return out;
        };
        const params = {
          apps,
          stores: splitList(o.store),
          dateFrom: o.from ? String(o.from) : null,
          dateTo: o.to ? String(o.to) : null,
          ratings: parseRatings(o.ratings),
          keywords: splitList(o.q), // FTS: перечисление через запятую, объединяются OR
          questions,
          question_values: o.values ? keyedToIds(o.values) : {},
          // score-вопросам нужен скаляр-порог: severity=major → {21: 'major'}
          question_scores: o.scores
            ? Object.fromEntries(Object.entries(keyedToIds(o.scores)).map(([id, v]) => [id, v[0]]))
            : {},
          // match: 'all' (И — дефолт) или 'any' (ИЛИ). createSelection сам
          // ставит 'all' при отсутствии флага; 'any' задаётся явно.
          match: o.match === 'any' ? 'any' : 'all',
        };
        // P1.5: правка отбора прямо при создании — include/exclude по ID
        // отзывов (из превью) и ts_code (JS-выражение, «доверенный код»).
        const parseIdList = (raw) => splitList(raw).map(Number).filter((x) => Number.isInteger(x) && x > 0);
        const overrides = {
          include: o.include ? parseIdList(o.include) : [],
          exclude: o.exclude ? parseIdList(o.exclude) : [],
        };
        if (overrides.include.length || overrides.exclude.length) {
          const known = db.prepare('SELECT COUNT(DISTINCT id) AS n FROM reviews WHERE id IN (' + [...new Set([...overrides.include, ...overrides.exclude])].join(',') + ')').get().n;
          if (known !== new Set([...overrides.include, ...overrides.exclude]).size) {
            return fail('--include/--exclude: часть review_id не найдена в базе');
          }
        }
        const sel = lazy().createSelection(db, {
          name,
          question_text: questionText,
          params,
          ts_code: o['ts-code'] ? String(o['ts-code']) : null,
          overrides: overrides.include.length || overrides.exclude.length ? overrides : null,
        });
        console.log(`Подборка создана: #${sel.id} «${sel.name}»`);
        console.log(`  приложения: ${(sel.params.apps || []).join(', ')}`);
        console.log(`  вопросы: ${(sel.params.question_keys || []).join(', ') || '—'}`);
        console.log(`  превью: node cli.js selection preview ${sel.id}; прогон: node cli.js selection run ${sel.id}`);
        return;
      }
      case 'edit': {
        // P1.5: правка отбора у существующей подборки — include/exclude
        // (ID отзывов из превью), ts_code, переименование. Что НЕ меняется:
        // params (область) — для этого создают новую подборку (прогон
        // старой обязан воспроизводиться, §6 ТЗ).
        const id = Number(args._[1]);
        if (!Number.isInteger(id)) return fail('укажи ID: node cli.js selection edit ID [--include 1,2] [--exclude 3] [--ts-code JS] [--clear-ts-code] [--set-name НОВОЕ]');
        const sel = selectionsStore.getSelection(db, id);
        if (!sel) return fail(`подборка ${id} не найдена`);
        const o = args.opts;
        const fields = {};
        if ('set-name' in o) fields.name = String(o['set-name']);
        const cur = sel.overrides || { include: [], exclude: [] };
        const parseIdList = (raw) => splitList(raw).map(Number).filter((x) => Number.isInteger(x) && x > 0);
        const inc = o.include ? [...new Set([...(cur.include || []), ...parseIdList(o.include)])] : (cur.include || []);
        const exc = o.exclude ? [...new Set([...(cur.exclude || []), ...parseIdList(o.exclude)])] : (cur.exclude || []);
        if (o.include || o.exclude) {
          const ids = [...new Set([...inc, ...exc])];
          if (ids.length) {
            const known = db.prepare('SELECT COUNT(DISTINCT id) AS n FROM reviews WHERE id IN (' + ids.join(',') + ')').get().n;
            if (known !== ids.length) return fail('--include/--exclude: часть review_id не найдена в базе');
          }
          fields.overrides_json = { include: inc, exclude: exc };
        }
        if ('clear-ts-code' in o) fields.ts_code = null;
        else if ('ts-code' in o) fields.ts_code = String(o['ts-code']);
        if (!Object.keys(fields).length) return fail('нечего менять: дай --include/--exclude/--ts-code/--clear-ts-code/--set-name');
        const updated = selectionsStore.updateSelection(db, id, fields);
        console.log(`Подборка #${id} обновлена:`);
        if (fields.overrides_json) console.log(`  overrides: include ${inc.length} (${inc.join(',') || '—'}), exclude ${exc.length} (${exc.join(',') || '—'})`);
        if ('ts-code' in fields || 'clear-ts-code' in fields) console.log(`  ts_code: ${updated.ts_code ? 'задан' : 'снят'}`);
        if (fields.name) console.log(`  название: ${updated.name}`);
        console.log(`  проверь результат: node cli.js selection preview ${id}`);
        return;
      }
      case 'themes': {
        // P1.8: автокластеризация тем — топ-N лексических кластеров
        // совпавших отзывов. По прогону (быстрее) или живому матчингу.
        const a = args._;
        const runId = Number(a[1]);
        if (Number.isInteger(runId) && db.prepare('SELECT id FROM selection_runs WHERE id = ?').get(runId)) {
          return printThemes(lazy().selectionThemes(db, { run_id: runId, limit: Number(args.opts.limit) || 10 }));
        }
        const selId = Number.isInteger(runId) ? null : Number(a[1]);
        if (!Number.isInteger(selId)) {
          return fail('укажи ID: node cli.js selection themes ID — ID прогона (из selection run) ИЛИ ID подборки (live-матчинг)');
        }
        if (!selectionsStore.getSelection(db, selId)) return fail(`подборка ${selId} не найдена`);
        return printThemes(lazy().selectionThemes(db, { selection_id: selId, limit: Number(args.opts.limit) || 10 }));
      }
      case 'run': {
        const id = Number(args._[1]);
        if (!Number.isInteger(id)) return fail('укажи ID: node cli.js selection run ID [--skip-quotes]');
        // Цитаты добывает deepseek → токен нужен до старта; иначе --skip-quotes
        const useQuotes = !('skip-quotes' in args.opts);
        if (useQuotes) requireApiToken();
        console.log(`Прогон подборки #${id}${useQuotes ? '' : ' (без цитат: --skip-quotes)'} — старт`);
        let lastDone = -1;
        const res = await lazy().runSelection(db, id, {
          skip_quotes: !useQuotes,
          jobCtx: {
            setProgress(done, total) {
              if (done !== lastDone) {
                lastDone = done;
                console.log(`  прогресс: обработано ${done}/${total}`);
              }
            },
          },
        });
        console.log('\nПрогон завершён:');
        console.log(`  run_id: ${res.run_id}`);
        console.log(`  найдено (matched): ${res.matched_count}, просмотрено (scanned): ${res.scanned_count}`);
        if (res.ts_errors) console.log(`  ошибок ts_code: ${res.ts_errors}`);
        if (res.quotes) {
          const q = res.quotes;
          if (q.skipped) console.log('  цитаты: пропущены (--skip-quotes)');
          else if (q.error) console.log(`  цитаты: ⚠ ошибка этапа цитат — ${String(q.error).slice(0, 160)}`);
          else console.log(`  цитаты: извлечено ${q.extracted}`);
        }
        console.log(`  отчёт: node cli.js report ${res.run_id} [--with-llm] [--compare RUN_OLD]`);
        return;
      }
      case 'diff': {
        const a = Number(args._[1]);
        const b = Number(args._[2]);
        if (!Number.isInteger(a) || !Number.isInteger(b)) {
          return fail('укажи два прогона: node cli.js selection diff RUN_A RUN_B');
        }
        const d = lazy().diffRuns(db, a, b);
        console.log(`Сравнение прогонов: A = #${a}, B = #${b}`);
        console.log(`  оба (повторяющиеся): ${d.both.length}`);
        console.log(`  только в A (ушли): ${d.onlyA.length}`);
        console.log(`  только в B (новые): ${d.onlyB.length}`);
        const themes = d.themes || [];
        console.log(`\n  Темы (сортировка по |Δ|):`);
        printTable(
          ['Вопрос', 'item', 'A', 'B', 'Δ', 'Статус', 'Повторяющаяся'],
          themes.map((t) => [
            t.question_key,
            t.item_key,
            t.countA,
            t.countB,
            (t.delta > 0 ? `+${t.delta}` : String(t.delta)),
            t.status_ru || t.status,
            t.recurring ? 'да' : 'нет',
          ])
        );
        if (!themes.length) console.log('  — тем с аннотациями в прогонах нет');
        return;
      }
      default:
        return fail(
          `неизвестная подкоманда selection: "${sub}" ` +
            '(list | show ID | preview ID | create … | run ID | diff A B)'
        );
    }
  } catch (err) {
    fail(err.message);
  } finally {
    db.close();
  }
}

// --- gold: мини-эталон качества разметки -----------------------------------------
// P1.6: выборка отзывов для ручной разметки + импорт меток + сводка точности.
// Метрика = per-question precision (доля совпадений модели с gold, ядро: gold.js).
async function cmdGold(args) {
  const sub = args._[0] || 'status';
  const o = args.opts;
  const db = openDefaultDb();
  try {
    const goldDb = require('./core/db/gold');
    const questionsDb = require('./core/db/questions');
    const reviewsDb = require('./core/db/reviews');
    switch (sub) {
      case 'status': {
        const rows = goldDb.precisionPerQuestion(db);
        console.log(`Gold-эталон: ${rows.length ? rows.length + ' вопрос(ов) с метками' : 'пуст — сделай выборку: node cli.js gold sample …'}`);
        if (rows.length) {
          printTable(
            ['Вопрос', 'Gold-меток', 'Совпало', 'Precision'],
            rows.map((r) => [r.key, r.gold_count, r.matched, r.precision == null ? '—' : (r.precision * 100).toFixed(1) + '%'])
          );
        } else {
          console.log('  точность разметки пока неизмерима (ТЗ требует 80+%) — нужны метки');
        }
        return;
      }
      case 'sample': {
        // Детерминированная выборка (seed по question_key): для РУЧНОЙ разметки.
        // В файл: review_id, ключ вопроса, текст (title+body, обрезан), рейтинг, дата.
        const qKeys = splitList(o.questions);
        if (!qKeys.length) return fail('укажи --questions k1,k2 (ключи вопросов, см. status)');
        const per = Number(o.per) || 50;
        if (per < 1 || per > 200) return fail('--per: 1..200');
        const qByKeys = questionsDb.listQuestions(db);
        const resolved = [];
        for (const k of qKeys) {
          const q = qByKeys.find((x) => x.key === k || String(x.id) === k);
          if (!q) return fail(`вопрос «${k}» не найден`);
          resolved.push(q);
        }
        // на каждый вопрос — свои отзывы (солёный детерминизм: hash ключа)
        const lines = ['review_id\tquestion_key\tquestion_title\tvalue\trating\tdate\ttext'];
        for (const q of resolved) {
          const seed = [...q.key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 100000, 7);
          const rows = db.prepare(
            `SELECT id, rating, review_date, COALESCE(r.title || '. ' || r.body, title, body, '') AS text
             FROM reviews r ${o.app ? 'WHERE r.app_key = ?' : ''}
             ORDER BY ((r.id * 1103515245 + ${seed}) % 2147483647) LIMIT ?`
          ).all(...(o.app ? [String(o.app)] : []), per);
          for (const r of rows) {
            lines.push([r.id, q.key, q.title.replace(/\t/g, ' '), '', r.rating, String(r.review_date || '').slice(0, 10), (r.text || '').replace(/\t|\n/g, ' ').slice(0, 400)].join('\t'));
          }
        }
        const out = o.out ? path.resolve(String(o.out)) : path.resolve(`gold-sample-${Date.now()}.tsv`);
        fs.writeFileSync(out, lines.join('\n'), 'utf8');
        console.log(`Выборка для разметки: ${lines.length - 1} строк (${resolved.length} вопрос(ов) × ≤${per}) → ${out}`);
        console.log('  заполни колонку value (4-я) и импортируй: node cli.js gold import --file ' + path.basename(out));
        console.log('  форматы value: noul → true|false; choice → имя варианта (negative/…); score → 0..3');
        return;
      }
      case 'import': {
        if (!o.file) return fail('укажи --FILE.tsv (из gold sample)');
        const raw = fs.readFileSync(path.resolve(String(o.file)), 'utf8');
        const rows = raw.split(/\r?\n/).filter((l) => l.trim());
        const head = rows.shift().split('\t');
        const iId = head.indexOf('review_id');
        const iQ = head.indexOf('question_key');
        const iV = head.indexOf('value');
        if (iId < 0 || iQ < 0 || iV < 0) return fail('ожидались колонки review_id, question_key, value');
        const qByKeys = questionsDb.listQuestions(db);
        let n = 0;
        const skipped = [];
        for (const line of rows) {
          const c = line.split('\t');
          const id = Number(c[iId]);
          const qk = c[iQ];
          const v = (c[iV] || '').trim();
          if (!Number.isInteger(id) || id <= 0 || !qk || !v) { skipped.push(line.slice(0, 60)); continue; }
          const q = qByKeys.find((x) => x.key === qk || String(x.id) === qk);
          if (!q) { skipped.push(qk); continue; }
          goldDb.setGoldLabel(db, id, q.id, v, 'cli-gold');
          n += 1;
        }
        console.log(`Импортировано gold-меток: ${n}${skipped.length ? `, пропущено: ${skipped.length} (пустое value или неизвестный вопрос)` : ''}`);
        if (n) {
          const rows2 = goldDb.precisionPerQuestion(db);
          if (rows2.length) {
            printTable(
              ['Вопрос', 'Gold-меток', 'Совпало', 'Precision'],
              rows2.map((r) => [r.key, r.gold_count, r.matched, r.precision == null ? '—' : (r.precision * 100).toFixed(1) + '%'])
            );
          }
        }
        return;
      }
      default:
        return fail('gold: status | sample --questions k1,k2 [--per 50] [--app k] [--out f.tsv] | import --file f.tsv');
    }
  } finally {
    db.close();
  }
}

// --- report / export -----------------------------------------------------------

async function cmdReport(args) {
  const db0 = openDefaultDb();
  // «report LAST» — последний прогон любой подборки (в SKILL.md документировано;
  // фикс по фидбеку pm/skill-аудита: алиас был заявлен, но CLI его отвергал)
  let runId = Number(args._[0]);
  if (String(args._[0] || '').toUpperCase() === 'LAST') {
    const row = db0.prepare('SELECT id FROM selection_runs ORDER BY id DESC LIMIT 1').get();
    if (!row) { db0.close(); return fail('прогонов ещё нет — подсказка: node cli.js selection run ID'); }
    runId = Number(row.id);
  }
  db0.close();
  if (!Number.isInteger(runId)) return fail('укажи RUN_ID: node cli.js report RUN_ID [--with-llm] [--compare RUN_OLD] [--out ФАЙЛ]');
  const o = args.opts;
  const withLlm = o['with-llm'] === true;
  const compare = o.compare !== undefined ? Number(o.compare) : undefined;
  if (o.compare !== undefined && !Number.isInteger(compare)) return fail('--compare — числовой RUN_OLD');
  if (withLlm) requireApiToken(); // выводы пишет LLM — токен нужен сразу

  const db = openDefaultDb();
  try {
    const report = require('./core/report/report');
    const md = await report.buildReport(db, runId, {
      withLLM: withLlm,
      compare_run_id: compare ?? null,
    });
    if (o.out) {
      fs.writeFileSync(path.resolve(String(o.out)), md, 'utf8');
      console.log(`Отчёт по прогону #${runId} сохранён: ${path.resolve(String(o.out))}`);
    } else {
      console.log(md);
    }
  } catch (err) {
    fail(err.message);
  } finally {
    db.close();
  }
}

function cmdExport(args) {
  const runId = Number(args._[0]);
  if (!Number.isInteger(runId)) return fail('укажи RUN_ID: node cli.js export RUN_ID [--out ФАЙЛ]');
  const db = openDefaultDb();
  try {
    const report = require('./core/report/report');
    const res = report.exportCSV(db, runId); // пишет в otklik/reviews-…-run-<id>.csv
    console.log(`CSV по прогону #${runId}: строк ${res.rows}, файл ${res.path}`);
    if (args.opts.out) {
      fs.writeFileSync(path.resolve(String(args.opts.out)), `\ufeff${res.csv}`, 'utf8');
      console.log(`Дополнительно сохранено: ${path.resolve(String(args.opts.out))}`);
    }
  } catch (err) {
    fail(err.message);
  } finally {
    db.close();
  }
}

function cmdExportReviews(args) {
  const o = args.opts;
  if (!o.out) return fail('--out ФАЙЛ обязательно: node cli.js export-reviews [--app k] [--from …] … --out f.csv');
  const filters = {
    apps: splitList(o.app),
    stores: splitList(o.store),
    dateFrom: o.from ? String(o.from) : undefined,
    dateTo: o.to ? String(o.to) : undefined,
    ratings: parseRatings(o.ratings),
    keywords: splitList(o.q),
  };
  const db = openDefaultDb();
  try {
    const report = require('./core/report/report');
    const res = report.exportCSVReviews(db, filters);
    const out = path.resolve(String(o.out));
    fs.writeFileSync(out, `\ufeff${res.csv}`, 'utf8');
    console.log(`Экспорт отзывов по фильтрам: ${res.total} строк → ${out}`);
  } catch (err) {
    fail(err.message);
  } finally {
    db.close();
  }
}

// --- jobs ---------------------------------------------------------------------

function cmdJobs(args) {
  const status = args.opts.status;
  const limit = args.opts.limit !== undefined ? Number(args.opts.limit) : 20;
  if (!Number.isInteger(limit) || limit < 1) return fail('--limit — целое число ≥ 1');
  const db = openDefaultDb();
  const rows = jobsDb.listJobs(db, { status: status || undefined, limit });
  console.log(`Джобы${status ? ` [${status}]` : ''}: ${rows.length}`);
  printTable(
    ['ID', 'Тип', 'Статус', 'Прогресс', 'Создана', 'Ошибка'],
    rows.map((j) => [
      j.id,
      j.type,
      j.status,
      j.progress_total ? `${j.progress_done}/${j.progress_total}` : j.progress_done ? `${j.progress_done}/?` : '—',
      (j.created_at || '').slice(0, 19).replace('T', ' '),
      j.error ? String(j.error).slice(0, 60) : '',
    ])
  );
  if (!rows.length) console.log('  — джоб нет');
  db.close();
}

// --- up / down / shutdown (сервер дашборда) ----------------------------------

// Порт: из --port, иначе сервер сам выберет (config server.port); URL берём из лога
function findServerUrl() {
  try {
    const log = fs.readFileSync(LOG_FILE, 'utf8');
    // берём ПОСЛЕДНИЙ URL из лога: при повторных запусках порт меняется (auto)
    const all = log.match(/https?:\/\/[^\s]+/g);
    return all && all.length ? all[all.length - 1] : null;
  } catch (_) {
    return null;
  }
}

function cmdUp(args) {
  const serverPath = path.join(ROOT, 'dashboard', 'server.js');
  if (!fs.existsSync(serverPath)) {
    // Сервер пишет параллельный агент — graceful-отказ без стека
    return fail('сервер ещё не реализован (dashboard/server.js не найден) — попробуй позже');
  }
  const srv = serverInfo();
  if (srv.alive) {
    console.log(`Сервер уже запущен (pid ${srv.pid})${findServerUrl() ? `, ${findServerUrl()}` : ''}`);
    return;
  }
  const port = args.opts.port !== undefined ? Number(args.opts.port) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return fail('--port — целое число 1–65535');
  }
  // чистый лог на новый запуск: findServerUrl() берёт ПОСЛЕДНИЙ url из лога,
  // записи прошлых запусков сбивают его (порт auto меняется)
  const logFd = fs.openSync(LOG_FILE, 'w');
  const envPort = port ? { ...process.env, PORT: String(port) } : process.env;
  const child = spawn(process.execPath, [serverPath], {
    cwd: ROOT,
    detached: true, // переживает выход CLI
    stdio: ['ignore', logFd, logFd],
    env: envPort,
  });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');
  console.log(`Сервер дашборда запускается (pid ${child.pid}, лог: ${path.relative(ROOT, LOG_FILE)})`);
  // Даём серверу секунду подняться и напечатать URL
  const deadline = Date.now() + 5000;
  (function waitUrl() {
    const url = findServerUrl();
    if (url) {
      console.log(`Дашборд: ${url}`);
      const s = serverInfo();
      if (s.alive) fs.writeFileSync(PID_FILE, String(s.pid ?? child.pid), 'utf8');
    } else if (Date.now() < deadline && serverInfo().alive !== false) {
      setTimeout(waitUrl, 500);
    } else {
      console.log('URL уточняется в логе: dashboard не успел ответить за 5 c — смотри .server.log (status — жив ли процесс)');
    }
  })();
}

// POST /shutdown на сервер; если не отвечает — kill по pid-файлу
function cmdDown() {
  const srv = serverInfo();
  const url = findServerUrl();
  const m = url ? url.match(/https?:\/\/([^:/]+):(\d+)/) : null;

  const killByPid = () => {
    try {
      process.kill(srv.pid, 'SIGTERM');
      console.log(`Сервер (pid ${srv.pid}) остановлен по SIGTERM (graceful-фоллбэк).`);
    } catch (err) {
      fail(`не удалось остановить pid ${srv.pid}: ${err.message}`);
    } finally {
      try { fs.unlinkSync(PID_FILE); } catch (_) {}
    }
  };

  if (!srv.alive && !m) {
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    return console.log('Сервер не запущен.');
  }
  if (!m) return killByPid(); // pid есть, URL нет — сразу фоллбэк

  const req = http.request(
    { host: m[1], port: Number(m[2]), path: '/shutdown', method: 'POST', timeout: 3000 },
    (res) => {
      console.log(`Сервер отвечает на /shutdown: ${res.statusCode} — мягкая остановка (текущий батч доиграет).`);
      try { fs.unlinkSync(PID_FILE); } catch (_) {}
    }
  );
  req.on('error', () => killByPid()); // /shutdown не ответил — kill по pid
  req.on('timeout', () => {
    req.destroy();
    killByPid();
  });
  req.end();
}

// --- help ---------------------------------------------------------------------

const KNOWN = {
  status: 'состояние БД: приложения, отзывы, аннотации, джобы, источники, сервер, ui_state',
  icons: 'подтянуть иконки приложений из сторов (по store_app_id; только там, где иконки нет)',
  sync:
    'сбор отзывов: sync [--app КЛЮЧ] [--pages N] [--store СТОР] [--adapter ID] [--deep] [--dry-run]; без --app — весь apps, нужен --all',
  profile:
    'разметка (jev): profile [--app КЛЮЧ] [--questions k1,k2|id1,id2] [--limit N] [--dry-run]; dry-run — оценка без API; токен — node cli.js token',
  search: 'поиск приложений по трём сторам: search "запрос" (кандидаты для add-app)',
  'add-app':
    'добавить приложение: add-app --name "Имя" [--gp ПАКЕТ] [--as ID] [--rustore ПАКЕТ] [--icon URL] [--dev "Разработчик"]',
  state: 'последний снапшот дашборда: state show | state view [имя-экрана]',
  'import-reviews': 'ручной импорт: import-reviews ФАЙЛ --app КЛЮЧ --store СТОР (staging из playwright)',
  selection:
    'подборки: list | show ID | preview ID | create --name Н --question "текст" --app КЛЮЧ[,…] [--from …] [--to …] ' +
    '[--ratings 1,2] [--q "fts"] [--questions k1,k2] [--scores k=…] [--values k=v1+v2] ' +
    '[--match all|any] (дефолт И) [--include 1,2] [--exclude 3] [--ts-code JS] | edit ID [--include/--exclude/--ts-code/--clear-ts-code/--set-name] | run ID [--skip-quotes] | themes ID [--limit N] | diff RUN_A RUN_B',
  gold: 'gold-эталон точности: gold status | sample --questions k1,k2 [--per 50] [--app k] [--out f.tsv] | import --file f.tsv',
  report: 'markdown-отчёт: report RUN_ID [--with-llm] [--compare RUN_OLD] [--out ФАЙЛ]',
  export: 'CSV отзывов прогона: export RUN_ID [--out ФАЙЛ]',
  'export-reviews':
    'CSV отзывов по фильтрам: export-reviews [--app k] [--store s] [--from …] [--to …] [--ratings 1,2] [--q …] --out f.csv',
  jobs: 'список джоб: jobs [--status ЧЕГО] [--limit N]',
  token:
    'токен LLM: token (статус каскада: env → ELIZA_TOKEN → .env → opencode.json) | token --set <ТОКЕН> (сохранить в .env) | token --clear',
  doctor:
    'проверка первого запуска: node, файлы пакета, БД, токен LLM, сеть [--skip-net — без сети]',
  up: 'поднять сервер дашборда: up [--port N] (фон, pid в .server.pid, лог в .server.log)',
  down: 'остановить сервер дашборда: POST /shutdown, при отказе — kill по pid-файлу',
  shutdown: 'синоним down',
  help: 'эта справка',
};

function usage() {
  console.log('Отклик — CLI агента (node cli.js <команда> [аргументы])');
  console.log('');
  console.log('Команды:');
  for (const [cmd, desc] of Object.entries(KNOWN)) {
    console.log(`  ${cmd.padEnd(16)} — ${desc}`);
  }
  console.log('');
  console.log('Старт: node cli.js status — что в базе; node cli.js help — эта справка.');
}

// --- диспетчер ----------------------------------------------------------------

// какие опции какой команды забирают значение (остальные — булевы)
const VALUE_OPTS = {
  sync: ['app', 'pages', 'store', 'adapter'],
  profile: ['app', 'limit', 'questions'],
  'add-app': ['name', 'gp', 'as', 'rustore', 'icon', 'dev'],
  'import-reviews': ['app', 'store'],
  gold: ['questions', 'per', 'app', 'file', 'out'],
  selection: SELECTION_VALUE_OPTS,
  report: ['compare', 'out'],
  export: ['out'],
  'export-reviews': ['app', 'store', 'from', 'to', 'ratings', 'q', 'out'],
  jobs: ['status', 'limit'],
  up: ['port'],
  token: ['set', 'clear'],
  doctor: ['skip-net'],
  state: [],
  search: [],
  status: [],
};

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'help'; // без аргументов — help + подсказка status
  const rest = argv.slice(1);
  // help-псевдонимы
  if (command === '--help' || command === '-h') return usage();
  if (command === 'help') {
    usage();
    return;
  }
  if (!KNOWN[command]) {
    console.error(`Неизвестная команда: "${command}"`);
    usage();
    process.exitCode = 1;
    return;
  }
  const args = parseArgs(rest, VALUE_OPTS[command] || []);

  try {
    switch (command) {
      case 'status': return cmdStatus();
      case 'icons': return await cmdIcons();
      case 'sync': return await cmdSync(args);
      case 'profile': return await cmdProfile(args);
      case 'search': return await cmdSearch(args);
      case 'add-app': return cmdAddApp(args);
      case 'state': return cmdState(args);
      case 'import-reviews': return cmdImportReviews(args);
      case 'selection': return await cmdSelection(args);
      case 'gold': return await cmdGold(args);
      case 'report': return await cmdReport(args);
      case 'export': return cmdExport(args);
      case 'export-reviews': return cmdExportReviews(args);
      case 'jobs': return cmdJobs(args);
      case 'token': return cmdToken(args);
      case 'doctor': return await cmdDoctor(args);
      case 'up': return cmdUp(args);
      case 'down':
      case 'shutdown': return cmdDown();
      default: return usage();
    }
  } catch (err) {
    fail(err && err.message ? err.message : String(err));
  }
}

main().catch((err) => {
  console.error('Фатальная ошибка:', err);
  process.exitCode = 1;
});
