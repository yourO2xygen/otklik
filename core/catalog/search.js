'use strict';
// Поиск приложений по трём сторам для каталога «Отклика» (PLAN.md §7.5).
//
// Транспорт только на Node stdlib (fetch), без внешних зависимостей.
// Общие правила (PLAN §7.1): таймаут 10 с, 2 ретрая с мягким backoff,
// 4xx — ошибка данных, ретраить бессмысленно. Ошибка одного стора не валит
// общий поиск: секция этого стора становится {error: '...'}.

const { RPCID, PAYLOAD_TEMPLATE } = require('./gp-template');

// Браузерный UA: сторы фильтруют «голые» клиентские запросы
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_RETRIES = 2;
const GP_MAX_CANDIDATES = 20; // одна страница batchexecute ~ 1 точное совпадение + 19 карточек

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== Общий транспорт ====================

// fetch с таймаутом и ретраями; возвращает текст ответа.
// 4xx не ретраим (ошибка данных), ретраим только обрывы/5xx/таймауты.
async function fetchWithRetry(url, options = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(300 * attempt); // мягкий backoff 300/600 мс
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        if (res.status >= 400 && res.status < 500) throw err; // без ретрая
        throw err; // 5xx — уйдёт в ретрай
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      // 4xx — ошибка данных: дальше не пробуем
      if (/^HTTP 4\d\d/.test(String(err.message))) break;
    }
  }
  throw lastErr || new Error('fetch: неизвестная ошибка');
}

// ==================== App Store (iTunes Search API) ====================

// Официальный открытый API, ключей не требует.
// GET https://itunes.apple.com/search?term=…&entity=software&country=ru&limit=10
async function searchAppStore(query) {
  const url =
    'https://itunes.apple.com/search' +
    `?term=${encodeURIComponent(query)}&entity=software&country=ru&limit=10`;
  const text = await fetchWithRetry(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('AS: ответ iTunes Search API не парсится как JSON');
  }
  const results = Array.isArray(json && json.results) ? json.results : [];
  const out = [];
  for (const r of results) {
    if (!r || r.trackId == null || !r.trackName) continue;
    out.push({
      store: 'app_store',
      store_app_id: String(r.trackId),
      name: String(r.trackName),
      developer: r.artistName || null,
      icon_url: r.artworkUrl100 || null,
      url: r.trackViewUrl || null,
      extra: {
        average_rating: typeof r.averageUserRating === 'number' ? r.averageUserRating : null,
        user_rating_count: typeof r.userRatingCount === 'number' ? r.userRatingCount : null,
        genres: Array.isArray(r.genres) ? r.genres : r.primaryGenreName ? [r.primaryGenreName] : [],
      },
    });
  }
  return out;
}

// ==================== RuStore (suggests) ====================

// Внутренний шлюз веб-витрины (разведка 28.11.2026, core/docs/catalog.md):
// GET https://web-api.rustore.ru/v1/showcase/web/search/suggests?query=…
// → {"suggests":[{"text","packageName","iconUrl","versionId"}]}
// Разработчика suggests не отдают — ставим null (UI покажет имя+иконку).
async function searchRuStore(query) {
  const url =
    'https://web-api.rustore.ru/v1/showcase/web/search/suggests' +
    `?query=${encodeURIComponent(query)}`;
  const text = await fetchWithRetry(url, {
    // «Быть похожим на сайт»: UA + Accept + Referer (рекомендация разведки)
    headers: {
      'user-agent': UA,
      accept: 'application/json',
      referer: 'https://www.rustore.ru/',
    },
  });
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('RuStore: ответ suggests не парсится как JSON');
  }
  const suggests = Array.isArray(json && json.suggests) ? json.suggests : [];
  const out = [];
  for (const s of suggests) {
    if (!s || !s.packageName) continue;
    out.push({
      store: 'rustore',
      store_app_id: String(s.packageName),
      name: String(s.text || s.packageName),
      developer: null,
      icon_url: s.iconUrl || null,
      url: `https://www.rustore.ru/catalog/app/${s.packageName}`,
      extra: s.versionId ? { version_id: s.versionId } : null,
    });
  }
  return out;
}

// ==================== Google Play (batchexecute, rpcid lGYRle) ====================

// Основной путь — тот же транспорт, что и сбор отзывов (fetch-reviews.js):
// POST play.google.com/_/PlayStoreUi/data/batchexecute, тело f.req=…,
// rpcid поиска — lGYRle (снят с живой страницы /store/search, см. gp-template.js
// и core/docs/catalog.md). Фоллбэк — SSR HTML страницы поиска (ds:4).

async function searchGooglePlay(query) {
  try {
    return await searchGooglePlayBatchexecute(query);
  } catch (err) {
    // фоллбэк: прямой GET HTML страницы поиска
    return await searchGooglePlayHtml(query);
  }
}

// — шаг 1: batchexecute —
async function searchGooglePlayBatchexecute(query) {
  // подставляем запрос в шаблон payload (плейсхолдер @@QUERY@@)
  const payload = PAYLOAD_TEMPLATE.split('@@QUERY@@').join(JSON.stringify([query]));
  const freq = JSON.stringify([[[RPCID, payload, null, 'generic']]]);
  const url = `https://play.google.com/_/PlayStoreUi/data/batchexecute?rpcids=${RPCID}&hl=ru&gl=ru`;
  const text = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'user-agent': UA,
    },
    body: 'f.req=' + encodeURIComponent(freq),
  });
  return parseGpSearchResponse(text);
}

// — шаг 2 (фоллбэк): SSR-страница поиска —
async function searchGooglePlayHtml(query) {
  const url =
    'https://play.google.com/store/search' +
    `?q=${encodeURIComponent(query)}&c=apps&hl=ru&gl=ru`;
  const text = await fetchWithRetry(url, {
    headers: { 'user-agent': UA, 'accept-language': 'ru,en;q=0.9' },
  });
  // результаты лежат в AF_initDataCallback({key: 'ds:4', data: […]}) —
  // та же структура, что и ответ batchexecute
  const data = extractDs4(text);
  if (data) {
    const candidates = extractGpCandidates(data);
    if (candidates.length > 0) return candidates;
  }
  // последний рубеж: regex по карточкам в разметке
  return parseGpHtmlCards(text);
}

// Разбор ответа batchexecute: префикс )]}' + строки «NNN\n[[…]]».
// Ищем строку wrb.fr с нашим rpcid и парсим внутренний JSON.
function parseGpSearchResponse(text) {
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('[[')) continue;
    let envelope;
    try {
      envelope = JSON.parse(t);
    } catch {
      continue;
    }
    if (!Array.isArray(envelope)) continue;
    for (const row of envelope) {
      if (Array.isArray(row) && row[0] === 'wrb.fr' && row[1] === RPCID && typeof row[2] === 'string') {
        let data;
        try {
          data = JSON.parse(row[2]);
        } catch {
          continue;
        }
        const candidates = extractGpCandidates(data);
        if (candidates.length > 0) return candidates;
      }
    }
  }
  throw new Error('GP: в ответе batchexecute нет распознанных результатов (schema_changed?)');
}

// Извлечение данных ds:4 из HTML страницы (AF_initDataCallback).
// Возвращает массив-данные или null.
function extractDs4(html) {
  const marker = "AF_initDataCallback({key: 'ds:4'";
  const keyPos = html.indexOf(marker);
  if (keyPos === -1) return null;
  const dataPos = html.indexOf('data:', keyPos);
  if (dataPos === -1) return null;
  // начало JSON-значения — первая '[' после «data:»
  const start = html.indexOf('[', dataPos);
  if (start === -1) return null;
  const end = scanJsonEnd(html, start);
  if (end === -1) return null;
  try {
    return JSON.parse(html.slice(start, end));
  } catch {
    return null;
  }
}

// Конец сбалансированного JSON-значения (учитывает строки и экранирование).
function scanJsonEnd(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// Достать значение по пути из вложенных массивов (null-safe).
function getPath(node, path) {
  let cur = node;
  for (const k of path) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

// Кандидаты из «данных поиска» (одинаковы для batchexecute и ds:4 SSR):
// data[0][1] — массив секций; в одной из них section[22][0] — список карточек,
// в другой section[23] — карточка точного совпадения (featured).
// Маппинги полей сняты с живых ответов (28.11.2026) и совпадают с маппингами
// открытых скраперов GP — порядок секций нестабилен, поэтому сканируем все.
function extractGpCandidates(data) {
  const sections = getPath(data, [0, 1]);
  if (!Array.isArray(sections)) return [];

  const out = [];

  // 1) карточка точного совпадения (section[23], отдельная раскладка полей)
  let featured = null;
  for (const section of sections) {
    if (!Array.isArray(section) || section.length <= 23) continue;
    const card = section[23];
    if (!Array.isArray(card)) continue;
    const appId = getPath(card, [16, 3, 12, 0, 0]);
    const title = getPath(card, [16, 2, 0, 0]);
    if (typeof appId !== 'string' || typeof title !== 'string') continue;
    featured = {
      store: 'google_play',
      store_app_id: appId,
      name: title,
      developer: getPath(card, [16, 2, 68, 0]) || null,
      icon_url: getPath(card, [16, 2, 95, 0, 3, 2]) || null,
      url: `https://play.google.com/store/apps/details?id=${appId}`,
      extra: {
        average_rating: typeof getPath(card, [16, 2, 51, 0, 1]) === 'number' ? getPath(card, [16, 2, 51, 0, 1]) : null,
      },
    };
    break;
  }
  if (featured) out.push(featured);

  // 2) обычные карточки: первая секция, где section[22][0] — непустой массив карточек
  for (const section of sections) {
    if (!Array.isArray(section) || section.length <= 22) continue;
    const cards = getPath(section, [22, 0]);
    if (!Array.isArray(cards) || cards.length === 0) continue;
    let got = 0;
    for (const card of cards) {
      if (!Array.isArray(card)) continue;
      const appId = getPath(card, [0, 0, 0]);
      const title = getPath(card, [0, 3]);
      if (typeof appId !== 'string' || typeof title !== 'string') continue;
      if (featured && appId === featured.store_app_id) continue; // уже добавили
      out.push({
        store: 'google_play',
        store_app_id: appId,
        name: title,
        developer: getPath(card, [0, 14]) || null,
        icon_url: getPath(card, [0, 1, 3, 2]) || null,
        url: `https://play.google.com/store/apps/details?id=${appId}`,
        extra: {
          average_rating: typeof getPath(card, [0, 4, 1]) === 'number' ? getPath(card, [0, 4, 1]) : null,
        },
      });
      got++;
    }
    if (got > 0) break; // секцию с карточками нашли — дальше не ищем
  }

  return out.slice(0, GP_MAX_CANDIDATES);
}

// Последний рубеж фоллбэка: regex-парсинг карточек в HTML-разметке.
// Достаточно для МВП: packageName из href, имя из aria-label, разработчик/иконка
// из ближайшей разметки карточки.
function parseGpHtmlCards(html) {
  const out = [];
  const seen = new Set();
  const re = /<a href="\/store\/apps\/details\?id=([^"&]+)"\s+aria-label="([^"]*)"[^>]*>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const appId = m[1];
    if (seen.has(appId)) continue;
    seen.add(appId);
    // в ближайших 700 символах после ссылки: разработчик и иконка карточки
    const tail = html.slice(m.index, m.index + 700);
    const devMatch = tail.match(/<div class="LbQbAe">([^<]+)<\/div>/);
    const iconMatch = tail.match(/<img src="(https:\/\/play-lh\.googleusercontent\.com\/[^"]+)"/);
    out.push({
      store: 'google_play',
      store_app_id: appId,
      name: m[2] || appId,
      developer: devMatch ? devMatch[1] : null,
      icon_url: iconMatch ? iconMatch[1] : null,
      url: `https://play.google.com/store/apps/details?id=${appId}`,
      extra: { average_rating: null },
    });
  }
  if (out.length === 0) {
    throw new Error('GP: на HTML-странице поиска не найдено карточек приложений');
  }
  return out.slice(0, GP_MAX_CANDIDATES);
}

// ==================== Общий вход ====================

// Поиск по трём сторам параллельно.
// Возвращает {app_store: [...]|{error}, google_play: [...]|{error}, rustore: [...]|{error}}.
// Ошибка одного стора не валит остальные.
async function searchAllStores(query) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new Error('searchAllStores: пустой поисковый запрос');
  }
  const q = query.trim();
  const toErrorSection = (err) => ({ error: String((err && err.message) || err) });
  const [appStore, googlePlay, rustore] = await Promise.all([
    searchAppStore(q).catch(toErrorSection),
    searchGooglePlay(q).catch(toErrorSection),
    searchRuStore(q).catch(toErrorSection),
  ]);
  return { app_store: appStore, google_play: googlePlay, rustore };
}

module.exports = {
  searchAllStores,
  searchAppStore,
  searchGooglePlay,
  searchRuStore,
  // внутренние шаги GP — для диагностики и тестов фоллбэка
  searchGooglePlayBatchexecute,
  searchGooglePlayHtml,
};
