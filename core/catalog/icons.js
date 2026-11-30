'use strict';
// Backfill иконок приложений: иконка из стора по существующей привязке
// store_app_id, без поиска по каталогу. Приоритет каналов:
//   app_store  — официальный iTunes lookup API (artworkUrl512, ключей не нужно);
//   google_play — og:image со страницы приложения;
//   rustore     — страница каталога (мета-иконка).
// Иконки у приложения нет вообще → первый ответивший канал и побеждает.
// Одноразовая утилита вызывается из CLI: `node cli.js icons`.

const appsDb = require('../db/apps');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36';

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

async function getText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

// App Store: официальный lookup — самый надёжный и быстрый канал
async function fromAppStore(id) {
  const data = await getJson(`https://itunes.apple.com/ru/lookup?id=${encodeURIComponent(id)}`);
  const icon = data && data.results && data.results[0] && (data.results[0].artworkUrl512 || data.results[0].artworkUrl100);
  if (!icon) throw new Error('iTunes lookup: пустой ответ');
  return icon;
}

// Google Play: og:image со страницы приложения
async function fromGooglePlay(id) {
  const html = await getText(`https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}&hl=ru`);
  const m = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/) ||
            html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/);
  if (!m) throw new Error('GP: og:image не найден');
  return m[1].replace(/&amp;/g, '&');
}

// RuStore: страница каталога приложения содержит иконку через imgproxy
async function fromRustore(id) {
  const html = await getText(`https://www.rustore.ru/catalog/app/${encodeURIComponent(id)}`);
  const m = html.match(/https:\/\/static\.rustore\.ru\/imgproxy\/[^"'\\]+/)
    || html.match(/https:\/\/[^"'\\]+/i && (() => null)());
  if (!m) throw new Error('RuStore: иконка на странице не найдена');
  return m[0];
}

const FETCHERS = [
  ['app_store', fromAppStore],
  ['google_play', fromGooglePlay],
  ['rustore', fromRustore],
];

// Обновить icon_url у всех приложений, где его нет. Возвращает отчёт.
async function backfillIcons(db, { onlyMissing = true } = {}) {
  const apps = appsDb.listApps(db, { withHidden: true });
  const report = [];
  for (const app of apps) {
    if (onlyMissing && app.icon_url) continue;
    const binds = appsDb.listStoreIds(db, app.app_key);
    let icon = null;
    const errors = [];
    for (const [store, fn] of FETCHERS) {
      const b = binds.find((x) => x.store === store);
      if (!b) continue;
      try {
        icon = await fn(b.store_app_id);
        break; // первый успешный канал
      } catch (e) {
        errors.push(`${store}: ${e.message}`);
      }
    }
    if (icon) {
      db.prepare('UPDATE apps SET icon_url = ? WHERE app_key = ?').run(icon, app.app_key);
      report.push({ app_key: app.app_key, ok: true, icon });
    } else {
      report.push({ app_key: app.app_key, ok: false, errors });
    }
  }
  return report;
}

module.exports = { backfillIcons };
