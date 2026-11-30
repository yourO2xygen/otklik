#!/usr/bin/env node
'use strict';
// Сид 11 дефолтных приложений Яндекса (PLAN.md §2.24: дефолтные приложения).
// Список и ID (GP пакет + AS id) — из app-reviews/fetch-reviews.js APPS.
// RuStore: id = тот же package; наличие проверяется ЖИВЫМ запросом к web-api
// (404 → привязка рустора не добавляется, фиксируется в выводе).
//
// app_key — slug из имени: «Яндекс Музыка» → yandex-music.
// Запуск: node core/sources/seed-apps.js [--db path/to/reviews.db] [--offline]

const path = require('node:path');

const { openDb } = require('../db');
const appsDb = require('../db/apps');
const capabilitiesDb = require('../db/capabilities');

const { httpRequest, SourceError } = require('./http');

const ROOT = path.resolve(__dirname, '..', '..');

// 11 дефолтных приложений (fetch-reviews.js APPS). rustore: null —
// проверяется живым запросом (id = тот же packageName).
const DEFAULT_APPS = [
  { name: 'Яндекс Браузер',   gp: 'com.yandex.browser',      as: '483693909' },
  { name: 'Яндекс Карты',     gp: 'ru.yandex.yandexmaps',    as: '313877526' },
  { name: 'Яндекс Почта',     gp: 'ru.yandex.mail',          as: '441785419' },
  { name: 'Яндекс Музыка',    gp: 'ru.yandex.music',         as: '520797969' },
  { name: 'Яндекс GO',        gp: 'ru.yandex.taxi',          as: '472650686' },
  { name: 'Яндекс Диск',      gp: 'ru.yandex.disk',          as: '553266487' },
  { name: 'Яндекс Погода',    gp: 'ru.yandex.weatherplugin', as: '1041008044' },
  { name: 'Кинопоиск',        gp: 'ru.kinopoisk',            as: '477718890' },
  { name: 'Яндекс Маркет',    gp: 'ru.yandex.market',        as: '1369890634' },
  { name: 'Яндекс Календарь', gp: 'com.yandex.calendar.app', as: '6621180502' },
  { name: 'Алиса AI',         gp: 'ru.yandex.searchplugin',  as: '6621272550' },
];

// slug из русского имени: lower, транслит не нужен — берём латиницу имени?
// Нет: у Яндекса латинское имя устойчиво различимо, делаем простой slug
// по правилу: «Яндекс Музыка» → yandex-music (пишем маппинг явно, надёжнее
// автоматического транслита).
const NAME_TO_KEY = {
  'Яндекс Браузер': 'yandex-browser',
  'Яндекс Карты': 'yandex-maps',
  'Яндекс Почта': 'yandex-mail',
  'Яндекс Музыка': 'yandex-music',
  'Яндекс GO': 'yandex-go',
  'Яндекс Диск': 'yandex-disk',
  'Яндекс Погода': 'yandex-weather',
  'Кинопоиск': 'kinopoisk',
  'Яндекс Маркет': 'yandex-market',
  'Яндекс Календарь': 'yandex-calendar',
  'Алиса AI': 'alisa-ai',
};

// Живая проверка наличия приложения в RuStore (limit=1 — не тянем отзывы).
// Возвращает true/false или null (сеть недоступна — тихий фоллбэк offline).
async function checkRustore(pkg) {
  try {
    const { status } = await httpRequest(
      `https://web-api.rustore.ru/v1/showcase/web/feedbacks/comments/${pkg}?limit=1&sortBy=NEW_FIRST`,
      { headers: { Accept: 'application/json', Referer: 'https://www.rustore.ru' } },
      { retries: 2, timeoutMs: 15000 },
    );
    return status === 200;
  } catch (err) {
    if (err instanceof SourceError && err.code === 'not_found') return false;
    return null; // сеть/5xx — не знаем
  }
}

// Сид: приложения + привязки сторов + capabilities. Идемпотентен.
// offline=true — не проверять RuStore живыми запросами (привязка по факту
// прошлого прогона/без неё). Возвращает {seeded, rustore: {ok, missing, unknown}}.
async function seedDefaultApps(db, { offline = false } = {}) {
  capabilitiesDb.seedSourceCapabilities(db); // сид/обновление provenance полей

  const report = { seeded: 0, rustore: { ok: [], missing: [], unknown: [] } };
  for (const app of DEFAULT_APPS) {
    const appKey = NAME_TO_KEY[app.name];
    appsDb.addApp(db, {
      app_key: appKey,
      name: app.name,
      developer: 'Яндекс / Direct Cursus Computer Systems Trading',
      is_default: 1,
    });
    appsDb.addStoreId(db, appKey, 'google_play', app.gp,
      `https://play.google.com/store/apps/details?id=${app.gp}`);
    appsDb.addStoreId(db, appKey, 'app_store', String(app.as),
      `https://apps.apple.com/ru/app/id${app.as}`);

    // RuStore: живая проверка packageName (404 → нет приложения в сторе)
    if (offline) {
      appsDb.addStoreId(db, appKey, 'rustore', app.gp,
        `https://www.rustore.ru/catalog/app/${app.gp}`);
      report.rustore.ok.push(app.gp);
    } else {
      const exists = await checkRustore(app.gp);
      if (exists === true) {
        appsDb.addStoreId(db, appKey, 'rustore', app.gp,
          `https://www.rustore.ru/catalog/app/${app.gp}`);
        report.rustore.ok.push(app.gp);
      } else if (exists === false) {
        report.rustore.missing.push(app.gp); // 404: привязку не добавляем
      } else {
        report.rustore.unknown.push(app.gp); // сеть недоступна — не решаем
      }
    }
    report.seeded += 1;
  }
  return report;
}

// --- CLI ---
async function main() {
  const args = process.argv.slice(2);
  const dbArgIdx = args.indexOf('--db');
  const dbPath = dbArgIdx !== -1 ? path.resolve(args[dbArgIdx + 1]) : path.join(ROOT, 'reviews.db');
  const offline = args.includes('--offline');

  const db = openDb(dbPath);
  console.log(`Сид дефолтных приложений → ${path.relative(process.cwd(), dbPath)}`);
  const report = await seedDefaultApps(db, { offline });
  console.log(`Приложений: ${report.seeded}`);
  console.log(`RuStore: есть ${report.rustore.ok.length}, НЕТ (404, без привязки): ${report.rustore.missing.join(', ') || '—'}, не проверено: ${report.rustore.unknown.join(', ') || '—'}`);
  for (const app of DEFAULT_APPS) {
    const bindings = appsDb.listStoreIds(db, NAME_TO_KEY[app.name]).map((b) => b.store).join(', ');
    console.log(`  ${NAME_TO_KEY[app.name].padEnd(16)} ${app.name.padEnd(17)} сторы: ${bindings || '—'}`);
  }
  db.close();
}

if (require.main === module) {
  main().catch((e) => { console.error('ФАТАЛЬНО:', e); process.exit(1); });
}

module.exports = { DEFAULT_APPS, NAME_TO_KEY, seedDefaultApps, checkRustore };
