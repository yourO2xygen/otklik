#!/usr/bin/env node
'use strict';
// Живой smoke-тест каталога (core/catalog): ходит в три стора по-настоящему.
//
// Запуск из корня скилл-пака: node core/catalog/test-catalog.js
// БД — временная в /tmp/opencode (reviews.db не трогаем).

const fs = require('node:fs');
const { openDb } = require('../db');
const { searchAllStores } = require('./search');
const { resolveByName } = require('./resolve');
const { addAppFromCatalog } = require('./addApp');
const { listStoreIds } = require('../db/apps');

const TEST_DB = '/tmp/opencode/test-catalog.sqlite';
const QUERIES = ['Яндекс Музыка', 'Spotify', 'Кинопоиск'];

const line = (s = '') => process.stdout.write(s + '\n');

// топ-N кандидата стора: id, имя, разработчик
function printTop(store, candidates, n = 3) {
  if (!Array.isArray(candidates)) {
    line(`  ${store}: ОШИБКА: ${candidates && candidates.error}`);
    return;
  }
  line(`  ${store} (найдено ${candidates.length}):`);
  for (const c of candidates.slice(0, n)) {
    line(`    • ${c.store_app_id} — ${c.name} — ${c.developer || '—'}`);
  }
}

async function main() {
  line('=== 1. searchAllStores: три запроса ===');
  const results = {};
  for (const q of QUERIES) {
    line(`\nЗапрос: «${q}»`);
    results[q] = await searchAllStores(q);
    printTop('app_store  ', results[q].app_store);
    printTop('google_play', results[q].google_play);
    printTop('rustore    ', results[q].rustore);
  }

  line('\n=== 2. resolveByName: «Яндекс Музыка» (группировка-догадка) ===');
  const groups = await resolveByName('Яндекс Музыка');
  for (const g of groups.slice(0, 3)) {
    const stores = ['google_play', 'app_store', 'rustore']
      .map((s) => (Array.isArray(g.candidates[s]) ? `${s}:${g.candidates[s].length}` : `${s}:ERR`))
      .join(' ');
    line(`  группа «${g.name_guess}» [guess] — ${stores}`);
  }

  line('\n=== 3. addAppFromCatalog: Яндекс Музыка во временную БД ===');
  fs.rmSync(TEST_DB, { force: true });
  fs.rmSync(TEST_DB + '-wal', { force: true });
  fs.rmSync(TEST_DB + '-shm', { force: true });
  const db = openDb(TEST_DB);

  // берём лучшие совпадения группы «Яндекс Музыка» — то, что выбрал бы пользователь
  const top = groups.find((g) => /яндекс/i.test(g.name_guess)) || groups[0];
  const ids = {};
  for (const store of ['google_play', 'app_store', 'rustore']) {
    const cands = top.candidates[store];
    if (Array.isArray(cands) && cands.length > 0) ids[store] = cands[0].store_app_id;
  }
  line(`  ids: ${JSON.stringify(ids)}`);

  const added = addAppFromCatalog(db, {
    name: 'Яндекс Музыка',
    ids,
    icon_url: top.candidates.google_play && top.candidates.google_play[0] ? top.candidates.google_play[0].icon_url : null,
    developer:
      top.candidates.google_play && top.candidates.google_play[0] ? top.candidates.google_play[0].developer : null,
  });
  line(`  apps: app_key=${added.app.app_key}, name=${added.app.name}, developer=${added.app.developer}`);

  const storeIds = listStoreIds(db, added.app.app_key);
  for (const row of storeIds) {
    line(`  app_store_ids: ${row.store} → ${row.store_app_id} (${row.store_url})`);
  }

  line('\nsmoke-тест завершён.');
}

main().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
