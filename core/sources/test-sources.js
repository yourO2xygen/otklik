#!/usr/bin/env node
'use strict';
// ЖИВОЙ smoke-тест слоя источников (этап 1): Яндекс Музыка по трём сторам.
//   GP      ru.yandex.music      — 1 страница batchexecute
//   AS RSS  520797969            — 1-2 страницы RSS
//   RuStore ru.yandex.music      — 1 страница web-api
// По умолчанию пишет во ВРЕМЕННУЮ БД в /tmp/opencode (уникальный каталог,
// после прогона не удаляется — можно посмотреть руками). Живая reviews.db
// проекта НЕ открывается и НЕ трогается.
// Выводит по каждому стору: получено/добавлено, пример отзыва, total,
// min/max даты, валидность ключевых полей.
//
// Запуск: node core/sources/test-sources.js [--pages-gp 1] [--pages-as 2] [--pages-rs 1]
//         node core/sources/test-sources.js --db ПУТЬ [--i-know] [опции страниц]
//
//   --db ПУТЬ   — писать в указанную БД (создаст при отсутствии);
//                 если это reviews.db проекта — нужно ДОБАВИТЬ --i-know
//                 (иначе отказ с кодом 2; защита от фантомных дублей приложений).
//   --i-know    — явное «я знаю, что лью в живую базу» (только с --db).
//
// Коды выхода: 0 — прогон был (хотя бы один стор OK); 1 — все легли/фатал;
//              2 — небезопасный вызов (live reviews.db без --i-know).

const path = require('node:path');
const fs = require('node:fs');

const { openDb } = require('../db');
const appsDb = require('../db/apps');
const reviewsDb = require('../db/reviews');
const healthDb = require('../db/health');
const capabilitiesDb = require('../db/capabilities');

const { syncAppStore } = require('./sync');

const ROOT = path.resolve(__dirname, '..', '..');

// Аргументы CLI
function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? Number(process.argv[i + 1]) : fallback;
}

// Печать результата синка одного стора
function reportStore(store, res, db, appKey) {
  const line = (s) => console.log(s);
  line(`\n=== ${store} (адаптер ${res.adapter}) ===`);
  if (!res.ok) {
    line(`  ✗ ОШИБКА ${res.error.code}: ${res.error.message.slice(0, 160)}`);
    const h = healthDb.getHealth(db).find((x) => x.source === res.adapter);
    if (h) line(`  source_health: ${h.status} (ошибок подряд: ${h.consecutive_errors})`);
    return;
  }
  line(`  ✓ получено ${res.fetched}, добавлено новых ${res.added}, обновлено ${res.updated}, изменён текст ${res.changed_text}`);
  line(`  страниц ${res.pagesFetched}, стоп: ${res.stoppedBy}, gone_from_window: ${res.gone_from_window}`);
  line(`  total (источник): ${res.total !== null && res.total !== undefined ? res.total : '—'}`);
  line(`  min/max даты: ${res.min_date ?? '—'} … ${res.max_date ?? '—'}`);
  line(`  watermark: ${res.watermark ?? '—'}`);

  // Пример отзыва + валидность ключевых полей по свежезалитым
  const rows = reviewsDb.getReviews(db, { app_key: appKey, store, limit: 3 });
  if (rows.length) {
    const r = rows[0];
    const body = (r.body || '').replace(/\s+/g, ' ').slice(0, 100);
    line(`  пример: [${r.review_date}] ${r.rating}★ ${body}${(r.body || '').length > 100 ? '…' : ''}`);
    line(`          id=${r.store_review_id} автор=${JSON.stringify(r.author)} версия=${JSON.stringify(r.app_version)} title=${JSON.stringify((r.title || '').slice(0, 30))}`);
    line(`          лайки=${r.thumbs_up} диз=${r.thumbs_down} ответ=${r.reply_text ? 'есть' : 'нет'} правка=${r.is_edited} url=${r.review_url ? 'есть' : 'нет'}`);
  }

  // Валидность ключевых полей по всей выборке стора
  const all = reviewsDb.getReviews(db, { app_key: appKey, store, limit: 1000 });
  const n = all.length || 1;
  const pct = (v) => `${Math.round((v / n) * 100)}% (${v}/${all.length})`;
  line(`  валидность (n=${all.length}): id ${pct(all.filter((r) => r.store_review_id).length)}, оценка ${pct(all.filter((r) => r.rating >= 1 && r.rating <= 5).length)}, текст ${pct(all.filter((r) => (r.body || '').trim()).length)}, дата ${pct(all.filter((r) => r.review_date).length)}`);
}

// Выбор БД: по умолчанию — временная в /tmp/opencode (безопасно), --db —
// явный путь; reviews.db проекта без --i-know — отказ (код 2).
const TMP_BASE = '/tmp/opencode';
function resolveDbPath(argv) {
  const dbArgIdx = argv.indexOf('--db');
  if (dbArgIdx === -1) {
    // Безопасный дефолт: уникальный каталог (mkdtemp-style) во временной зоне
    fs.mkdirSync(TMP_BASE, { recursive: true });
    const dir = fs.mkdtempSync(path.join(TMP_BASE, 'test-sources-'));
    return { dbPath: path.join(dir, 'reviews-smoke.db'), explicit: false };
  }
  const dbPath = path.resolve(argv[dbArgIdx + 1]);
  const livePath = path.join(ROOT, 'reviews.db');
  const same =
    dbPath === livePath ||
    (fs.existsSync(dbPath) && fs.existsSync(livePath) &&
      fs.realpathSync(dbPath) === fs.realpathSync(livePath));
  if (same && !argv.includes('--i-know')) {
    console.error('⚠ ОТКАЗ: указана ЖИВАЯ reviews.db проекта (test-sources — это смоук,');
    console.error('  он создаёт приложение yandex-music и мог оставить фантомные дубли —');
    console.error('  такое уже случалось дважды). Живая база — только с явным двойным шагом:');
    console.error('  node core/sources/test-sources.js --db ' + livePath + ' --i-know');
    console.error('  Безопасный дефолт — без --db: временная БД в ' + TMP_BASE + '/test-sources-*/.');
    process.exit(2);
  }
  if (same) {
    console.log('⚠ --i-know принят: пишем в ЖИВУЮ базу ' + dbPath + ' (на свой страх и риск)');
  }
  return { dbPath, explicit: true };
}

async function main() {
  const { dbPath, explicit } = resolveDbPath(process.argv);
  const pagesGp = arg('--pages-gp', 1);
  const pagesAs = arg('--pages-as', 2);
  const pagesRs = arg('--pages-rs', 1);

  console.log('Живой smoke-тест источников «Отклика» (Яндекс Музыка)');
  console.log(`БД: ${dbPath}${explicit ? '' : '  (временная, без --db — безопасный дефолт)'}`);

  const db = openDb(dbPath);
  capabilitiesDb.seedSourceCapabilities(db);

  // Приложение (создаём, если нет)
  const APP_KEY = 'yandex-music';
  if (!appsDb.getApp(db, APP_KEY)) {
    appsDb.addApp(db, {
      app_key: APP_KEY, name: 'Яндекс Музыка',
      developer: 'Яндекс / Direct Cursus Computer Systems Trading', is_default: 1,
    });
  }
  appsDb.addStoreId(db, APP_KEY, 'google_play', 'ru.yandex.music', 'https://play.google.com/store/apps/details?id=ru.yandex.music');
  appsDb.addStoreId(db, APP_KEY, 'app_store', '520797969', 'https://apps.apple.com/ru/app/id520797969');
  appsDb.addStoreId(db, APP_KEY, 'rustore', 'ru.yandex.music', 'https://www.rustore.ru/catalog/app/ru.yandex.music');

  // --- Сторы по очереди (последовательные запросы, §7.1) ---
  const plan = [
    ['google_play', pagesGp],
    ['app_store', pagesAs],
    ['rustore', pagesRs],
  ];
  const summary = [];
  for (const [store, pages] of plan) {
    const res = await syncAppStore(db, { app_key: APP_KEY, store, pages });
    reportStore(store, res, db, APP_KEY);
    summary.push({ store, ok: res.ok, fetched: res.fetched, added: res.added, total: res.total });
  }

  // --- Сводка + итог по БД ---
  const stats = reviewsDb.getStats(db, APP_KEY);
  console.log('\n=== Сводка по БД (yandex-music) ===');
  console.log(`  всего отзывов: ${stats.total} (${Object.entries(stats.byStore).map(([k, v]) => `${k}: ${v}`).join(', ') || '—'})`);
  console.log(`  период: ${stats.firstDate ?? '—'} … ${stats.lastDate ?? '—'}`);
  console.log(`  по оценкам: ${Object.entries(stats.byRating).map(([k, v]) => `${k}★:${v}`).join(' ') || '—'}`);
  console.log('  source_health:');
  for (const h of healthDb.getHealth(db)) {
    console.log(`    ${h.source}: ${h.status}${h.last_error ? ` (${h.last_error.slice(0, 120)})` : ''}`);
  }

  console.log('\nИтог: ' + summary.map((s) => `${s.store} ${s.ok ? 'OK' : 'FAIL'} (получено ${s.fetched ?? 0}, новых ${s.added ?? 0}${s.total != null ? ', total ' + s.total : ''})`).join(' | '));

  db.close();
  const failed = summary.filter((s) => !s.ok);
  if (failed.length === summary.length) process.exitCode = 1; // все легли — совсем плохо
}

main().catch((e) => { console.error('ФАТАЛЬНО:', e); process.exit(1); });
