#!/usr/bin/env node
'use strict';
// CLI-обход синка: все (или одно) приложения из apps по всем их сторам.
//
//   node core/sources/sync-all.js [--app yandex-music] [--pages 2] [--store google_play]
//     [--adapter as:amp] [--deep] [--db path] [--dry-run]
//
// --app     — одно приложение (по app_key; по умолчанию все из apps);
// --pages   — лимит страниц на стор (по умолчанию из config sources.*);
// --store   — один стор (по умолчанию все привязанные, кроме TBD);
// --adapter — конкретный адаптер (например as:amp — глубокая история Apple);
// --deep    — режим backfill: игнорировать watermark и идти вглубь истории
//             (осмысленно с --adapter as:amp и большим --pages);
// --dry-run — показать план (приложения × сторы) без запросов.

const path = require('node:path');

const { openDb } = require('../db');
const appsDb = require('../db/apps');
const { syncAppStore } = require('./sync');

const ROOT = path.resolve(__dirname, '..', '..');

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : null;
}
const hasFlag = (name) => process.argv.includes(name);

async function main() {
  const dbArgIdx = process.argv.indexOf('--db');
  const dbPath = dbArgIdx !== -1 ? path.resolve(process.argv[dbArgIdx + 1]) : path.join(ROOT, 'reviews.db');
  const appFilter = argValue('--app');
  const pages = process.argv.includes('--pages') ? Number(argValue('--pages')) : undefined;
  const storeFilter = argValue('--store');
  const adapterId = argValue('--adapter');
  const deep = hasFlag('--deep');
  const dryRun = hasFlag('--dry-run');

  const db = openDb(dbPath);
  const apps = appsDb.listApps(db).filter((a) => !appFilter || a.app_key === appFilter);
  if (appFilter && apps.length === 0) {
    console.error(`Приложение "${appFilter}" не найдено в apps (см. node cli.js status)`);
    process.exit(1);
  }
  if (apps.length === 0) {
    console.log('Приложения не добавлены (пустая база). Сид: node core/sources/seed-apps.js');
    db.close();
    return;
  }

  // План: приложение × стор(а) — только привязанные сторы
  const plan = [];
  for (const app of apps) {
    for (const b of appsDb.listStoreIds(db, app.app_key)) {
      if (storeFilter && b.store !== storeFilter) continue;
      plan.push({ app, store: b.store, store_app_id: b.store_app_id });
    }
  }

  console.log(`Синк: ${plan.length} прогонов (${apps.length} приложений)${pages ? `, лимит ${pages} стр.` : ''}`);
  for (const p of plan) {
    console.log(`  ${p.app.app_key} × ${p.store} (${p.store_app_id})`);
  }
  if (dryRun) { db.close(); return; }

  const results = [];
  for (const p of plan) {
    // Прогонов несколько — выводим краткий статус каждого прямо в консоль
    process.stdout.write(`→ ${p.app.app_key} × ${p.store}… `);
    const res = await syncAppStore(db, {
      app_key: p.app.app_key, store: p.store, pages, adapter: adapterId,
      ignoreWatermark: deep,
    });
    if (res.ok) {
      console.log(`OK: получено ${res.fetched}, новых ${res.added}, total ${res.total ?? '—'}, стоп ${res.stoppedBy}`);
    } else {
      console.log(`ОШИБКА ${res.error.code}: ${res.error.message.slice(0, 120)}`);
    }
    results.push({ ...p, res });
  }

  // Сводка
  const okCount = results.filter((r) => r.res.ok).length;
  const fetched = results.reduce((s, r) => s + (r.res.fetched || 0), 0);
  const added = results.reduce((s, r) => s + (r.res.added || 0), 0);
  const changed = results.reduce((s, r) => s + (r.res.changed_text || 0), 0);
  console.log(`\nСводка: прогонов ${results.length}, успешных ${okCount}, ошибок ${results.length - okCount}`);
  console.log(`Всего получено ${fetched}, новых ${added}, изменён текст ${changed}`);
  for (const r of results) {
    if (!r.res.ok) console.log(`  ✗ ${r.app.app_key} × ${r.store}: ${r.res.error.code} — ${r.res.error.message.slice(0, 140)}`);
  }

  db.close();
  if (results.length > 0 && okCount === 0) process.exitCode = 1;
}

main().catch((e) => { console.error('ФАТАЛЬНО:', e); process.exit(1); });
