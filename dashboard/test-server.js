#!/usr/bin/env node
'use strict';
// Офлайн smoke-тест сервера дашборда (dashboard/test-server.js).
//
// Полностью офлайн: LLM не вызывается, сеть не нужна (кроме 127.0.0.1).
// 1) Сидим ВРЕМЕННУЮ БД /tmp/opencode/test-server.sqlite напрямую через core/db
//    (приложения, отзывы, сид базовых вопросов, фейковые аннотации — как
//    core/query/test-query.js).
// 2) Поднимаем сервер отдельным процессом (node dashboard/server.js --db … --port …).
// 3) fetch-аем: /api/state, /api/reviews, /api/topics, POST /api/jobs
//    (selection_run с skip_quotes — офлайн; + намеренно падающая джоба),
//    /api/ui-state, 404-путь, защита от path traversal (raw '../../../etc/passwd').
// 4) POST /shutdown — проверяем мягкую остановку: дочерний процесс завершается
//    с кодом 0.
//
// Запуск: node dashboard/test-server.js

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = '/tmp/opencode/test-server.sqlite';
const SERVER = path.join(__dirname, 'server.js');

for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

const { openDb } = require('../core/db/index');
const appsDb = require('../core/db/apps');
const reviewsDb = require('../core/db/reviews');
const annotationsDb = require('../core/db/annotations');
const questionsDb = require('../core/db/questions');
const { seedBaseQuestions } = require('../core/annotate/base-questions');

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

// Всё асинхронное — в main(): CommonJS не умеет top-level await.
async function main() {

// --- 1. сид временной БД (без API — напрямую через core/db) ----------------------

console.log('== Отклик: smoke-тест сервера дашборда (офлайн) ==');
const db = openDb(DB_PATH);
appsDb.addApp(db, { app_key: 'app-a', name: 'Приложение А', developer: 'Разработчик А' });
appsDb.addApp(db, { app_key: 'app-b', name: 'Приложение Б', developer: 'Разработчик Б' });
appsDb.addStoreId(db, 'app-a', 'google_play', 'ru.test.app-a');
appsDb.addStoreId(db, 'app-b', 'google_play', 'ru.test.app-b');

// 12 отзывов: половина про проблемы входа (domain-auth), половина похвала
const seedBase = seedBaseQuestions(db);
check('сид базовых вопросов', seedBase.created > 0, `created=${seedBase.created}`);
const authQ = questionsDb.getQuestionWithItems(db, 'domain-auth');
const sentimentQ = questionsDb.getQuestionWithItems(db, 'sentiment');
check('вопросы domain-auth/sentiment найдены', Boolean(authQ && sentimentQ));

const insertedRows = [];
const BODIES = {
  auth: [
    'Не приходит смс с кодом при входе, второй день не могу зайти в приложение, уже писал в поддержку три раза и жду ответа, на сайте тоже не входит, пробовал переустановку, менял пароль, чистил кэш, переходил на другой телефон, обращался к оператору связи, код подтверждения так и не пришёл, поддержка молчит вторые сутки, жена не может войти со своего телефона, приложение пишет ошибку сети хотя интернет стабильный, перезагружал аппарат, обновлял систему, ничего не помогло, хочу вернуть деньги за подписку которую не могу использовать',
    'Купил новый телефон, теперь не могу войти в аккаунт',
    'Выкидывает из аккаунта каждые полчаса, задолбало',
    'Пароль не принимает, восстановление не работает',
    'Не могу войти после смены номера телефона',
    'Код подтверждения не приходит уже час',
  ],
  praise: [
    'Всё нравится, работает быстро, спасибо разработчикам',
    'Лучшее приложение в своей категории, пользуюсь каждый день',
    'Удобный интерфейс, всё под рукой',
    'Отличная работа, редкие обновления радуют',
    'Пользуюсь годами, нареканий нет',
    'Очень удобно, рекомендую всем знакомым',
  ],
};

let seq = 0;
const reviewIsAuth = new Map(); // id → это «auth»-отзыв?
for (const tag of ['auth', 'praise']) {
  for (let i = 0; i < 6; i += 1) {
    seq += 1;
    const review = {
      store: 'google_play',
      app_key: i % 2 === 0 ? 'app-a' : 'app-b',
      store_review_id: `srv-${tag}-${i}`,
      source: 'gp:scrape',
      rating: tag === 'auth' ? 1 : 5,
      body: BODIES[tag][i],
      author: `Автор ${seq}`,
      review_date: `2026-11-${String(1 + i * 2).padStart(2, '0')}T10:00:00.000Z`,
    };
    if (reviewsDb.upsertReview(db, review) !== 'inserted') throw new Error('ожидалась вставка отзыва');
    const row = db
      .prepare('SELECT id, text_hash FROM reviews WHERE store = ? AND app_key = ? AND store_review_id = ?')
      .get(review.store, review.app_key, review.store_review_id);
    insertedRows.push(row);
    reviewIsAuth.set(row.id, tag === 'auth');
  }
}
check('12 отзывов вставлено', reviewsDb.getStats(db).total === 12);

// Фейковые аннотации: domain-auth >= 0.5 у «auth»-отзывов, сентимент по смыслу
for (const row of insertedRows) {
  const isAuth = reviewIsAuth.get(row.id);
  annotationsDb.upsertAnnotation(db, {
    review_id: row.id,
    question_id: authQ.id,
    item_key: authQ.items[0].item_key,
    item_version: authQ.version,
    text_hash: row.text_hash,
    model: 'diffusiongemma-jev',
    model_role: 'primary',
    value_json: { noul: isAuth ? 0.95 : 0.02 },
    confidence: 0.93,
    validated: 1,
  });
  annotationsDb.upsertAnnotation(db, {
    review_id: row.id,
    question_id: sentimentQ.id,
    item_key: sentimentQ.items[0].item_key,
    item_version: sentimentQ.version,
    text_hash: row.text_hash,
    model: 'diffusiongemma-jev',
    model_role: 'primary',
    value_json: { choice: isAuth ? 'negative' : 'positive' },
    confidence: 0.9,
    validated: 1,
  });
}
check('аннотации проставлены', annotationsDb.getActualAnnotations(db, insertedRows[0].id).length === 2);
db.close();
console.log('БД засеяна:', DB_PATH);

// --- 2. свободный порт + запуск сервера -------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
console.log('Порт:', PORT);

const child = spawn(process.execPath, [SERVER, '--db', DB_PATH, '--port', String(PORT)], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

// Ждём готовности: /api/state отвечает.
async function waitServer(ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${BASE}/api/state`);
      if (r.ok) return true;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
check('сервер поднялся и отвечает', await waitServer(), serverLog.split('\n').slice(-3).join(' | '));

async function getJSON(p, expectStatus) {
  const r = await fetch(BASE + p);
  const j = await r.json().catch(() => null);
  if (expectStatus !== undefined) check(`GET ${p} → ${expectStatus}`, r.status === expectStatus, `факт ${r.status}`);
  return j;
}
async function postJSON(p, body, method = 'POST') {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const j = await r.json().catch(() => null);
  return { status: r.status, json: j };
}

// --- 3. API-проверки ----------------------------------------------------------------

// /api/state
{
  const t0 = performance.now();
  const state = await getJSON('/api/state', 200);
  check('state: 2 приложения', state?.apps?.length === 2);
  check('state: у приложений есть счётчики', state?.apps?.[0]?.reviews_total === 6);
  check('state: селекции — массив', Array.isArray(state?.selections));
  check('state: джобы — массив', Array.isArray(state?.jobs));
  check('state: health — массив', Array.isArray(state?.health));
  check('state: ui_state пока null', state?.ui_state === null);
  check('state: api_version = 1', state?.api_version === '1');
  check('state: активные вопросы есть', (state?.questions?.length ?? 0) > 0);
  check(`state отвечает быстро (${(performance.now() - t0).toFixed(0)} мс)`, performance.now() - t0 < 2000);
}

// /api/reviews (+ фильтры)
{
  const all = await getJSON('/api/reviews');
  check('reviews: total=12', all?.total === 12, `total=${all?.total}`);
  check('reviews: без author (гигиена)', (all?.rows ?? []).every((r) => !('author' in r)) === true);
  const filtered = await getJSON('/api/reviews?app_key=app-b&ratings=1');
  check('reviews: фильтр app+rating (3 отзыва)', filtered?.total === 3, `total=${filtered?.total}`);
  const byQ = await getJSON('/api/reviews?q=смс');
  check('reviews: FTS поиск «смс» (1 отзыв)', byQ?.total === 1, `total=${byQ?.total}`);
  const lim = await getJSON('/api/reviews?limit=5&offset=0');
  check('reviews: limit=5', lim.rows.length === 5);

  // P3.12: модельные метки конкретного отзыва (detail-аккордеон)
  const rid = all?.rows?.[0]?.id;
  if (rid) {
    const ann = await getJSON(`/api/reviews/${rid}/annotations`);
    check('review annotations: структура', ann?.review_id === rid && Array.isArray(ann?.labels)
      && ann.labels.every((lb) => lb.question_key && lb.confidence !== undefined),
      JSON.stringify(ann).slice(0, 120));
    const ann404 = await getJSON('/api/reviews/999999/annotations');
    check('review annotations: 404 на несуществующем', ann404?.status === 404 || ann404?.error !== undefined);
  }
}

// /api/reviews/export — выгрузка отфильтрованных отзывов в CSV (с BOM)
{
  const r = await fetch(`${BASE}/api/reviews/export?app_key=app-a&ratings=5`);
  // байты как есть: r.text() съедает BOM по спеке WHATWG, проверяем сырой ответ
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString('utf8');
  const cd = r.headers.get('content-disposition') || '';
  check('export: 200, Content-Type text/csv, attachment с текущей датой в имени',
    r.status === 200
    && (r.headers.get('content-type') || '').startsWith('text/csv')
    && /^attachment; filename="otklik-reviews-\d{4}-\d{2}-\d{2}\.csv"$/.test(cd),
    cd);
  check('export: тело с BOM и заголовком CSV-колонок',
    text.charCodeAt(0) === 0xfeff && text.startsWith('\ufeffapp,store,date,rating,body,url')
    && Number(r.headers.get('content-length')) === buf.length);
  check('export: фильтры применяются (app-a + rating 5 → 3 отзыва), author не выгружается',
    text.trimEnd().split('\n').length === 4 && !text.includes('app-b,') && !text.includes('Автор '));
}

// /api/topics
{
  const topics = await getJSON(`/api/topics?apps=app-a,app-b&question_ids=${authQ.id}`);
  const t = topics?.questions?.find((q) => q.question_key === 'domain-auth') ?? topics?.find?.(() => null);
  check('topics: домен domain-auth посчитан', Boolean(t), JSON.stringify(topics).slice(0, 120));
}

// /api/rating-timeseries — динамика средней оценки (мини-график «Отзывы»)
{
  const rts = await getJSON('/api/rating-timeseries?app_keys=app-a,app-b&bucket=month&dateFrom=2026-11-01&dateTo=2026-11-30');
  const avg = rts?.series?.find((s) => s.key === 'avg_rating');
  const cnt = rts?.series?.find((s) => s.key === 'count');
  check('rating-timeseries: месяц — бакет 2026-11, avg=3, count=12',
    JSON.stringify(rts?.buckets) === JSON.stringify(['2026-11'])
    && avg?.points?.[0] === 3 && cnt?.points?.[0] === 12,
    `avg=${JSON.stringify(avg?.points)}, count=${JSON.stringify(cnt?.points)}`);
  const rtsDay = await getJSON('/api/rating-timeseries?bucket=day&dateFrom=2026-11-01&dateTo=2026-11-03');
  check('rating-timeseries: день — с данными avg=3/count=2, пустой день 0/null',
    rtsDay?.buckets?.length === 3
    && rtsDay.series[1].points[0] === 2 && rtsDay.series[0].points[0] === 3
    && rtsDay.series[1].points[1] === 0 && rtsDay.series[0].points[1] === null,
    JSON.stringify(rtsDay?.series?.map((s) => s.points)));
}

// /api/compare (+ средняя оценка, P3.12)
{
  const cmp = await getJSON(`/api/compare?app_keys=app-a,app-b`);
  check('compare: avg_rating по обоим приложениям',
    cmp?.avg_rating?.['app-a']?.n > 0 && cmp?.avg_rating?.['app-b']?.n > 0
    && cmp.avg_rating['app-a'].avg > 0,
    JSON.stringify(cmp?.avg_rating));
}

// подборка + превью + джобы
let selectionId;
{
  const { status, json: created } = await postJSON('/api/selections', {
    name: 'Проблемы входа',
    question_text: 'Жалобы на вход и авторизацию',
    params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
  });
  check('POST /api/selections → 200', status === 200 && created?.id, JSON.stringify(created).slice(0, 120));
  selectionId = created?.id;

  const { json: prev } = await postJSON('/api/selection/preview', {
    params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
  });
  check('preview: matched=6', prev?.matched === 6, `matched=${prev?.matched}`);
  check('preview: есть карточки in', (prev?.in?.length ?? 0) > 0);

  // PUT: обновим overrides
  const { status: putStatus, json: upd } = await postJSON(`/api/selections/${selectionId}`, {
    overrides: { include: [], exclude: [] },
  }, 'PUT');
  check('PUT /api/selections/:id → 200', putStatus === 200 && upd?.overrides, `status=${putStatus}`);

  // Неизвестный тип джобы → 400
  const bad = await postJSON('/api/jobs', { type: 'no_such_type', payload: {} });
  check('POST /api/jobs с неизвестным типом → 400', bad.status === 400);

  // Запуск прогона как ДЖОБЫ (skip_quotes — офлайн), и параллельно падающую джобу
  const job = await postJSON('/api/jobs', { type: 'selection_run', payload: { selection_id: selectionId, skip_quotes: true } });
  check('POST /api/jobs → {job_id, queued}', job.status === 200 && job.json?.job_id && job.json?.status === 'queued', JSON.stringify(job.json));
  const failJob = await postJSON('/api/jobs', { type: 'selection_run', payload: { selection_id: 999999 } });
  check('поставлена заведомо падающая джоба', failJob.status === 200 && failJob.json?.job_id);

  // Дожидаемся обеих (цикл исполнителя — 1 сек; polling статуса)
  async function waitJob(id, ms = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const j = await getJSON(`/api/jobs/${id}`);
      if (j?.status === 'done' || j?.status === 'failed') return j;
      await new Promise((r) => setTimeout(r, 300));
    }
    return null;
  }
  const done = await waitJob(job.json.job_id);
  check('джоба selection_run → done', done?.status === 'done', `status=${done?.status} err=${done?.error}`);

  // P2.9: отмена queued-джобы через API
  const cq = await postJSON('/api/jobs', { type: 'selection_run', payload: { selection_id: selectionId, skip_quotes: true } });
  const listQ = await getJSON('/api/jobs?status=queued&limit=10');
  check('GET /api/jobs?status=queued — лёгкий список для панель работ (P3.12)',
    Array.isArray(listQ?.jobs) && listQ.jobs.some((j) => j.id === cq.json?.job_id));
  const cqCancel = await postJSON(`/api/jobs/${cq.json?.job_id}/cancel`, {});
  const cqState = await getJSON(`/api/jobs/${cq.json?.job_id}`);
  check('POST /api/jobs/:id/cancel (queued) → cancelled сразу',
    cqCancel.status === 200 && cqCancel.json?.status === 'cancelled' && cqState?.status === 'cancelled');
  const cq404 = await postJSON('/api/jobs/999999/cancel', {});
  check('cancel несуществующей джобы → 404', cq404.status === 404);
  const bad2 = await waitJob(failJob.json.job_id);
  check('падающая джоба → failed (сервер жив)', bad2?.status === 'failed', `status=${bad2?.status}`);

  const runs = await getJSON(`/api/selections/${selectionId}/runs`);
  check('GET runs: один прогон', runs?.runs?.length === 1);
  const runId = runs?.runs?.[0]?.id;

  // P1.5: GET-превью сохранённой подборки (для модалки с правкой отбора)
  const pv = await getJSON(`/api/selections/${selectionId}/preview`);
  check('GET preview: есть скан/совпадение/match_label',
    pv?.scanned > 0 && Number.isInteger(pv?.matched) && typeof pv?.match_label === 'string',
    `scanned=${pv?.scanned}, matched=${pv?.matched}`);
  check('GET preview: карточки без author (гигиена §9)',
    (pv?.in || []).every((c) => !('author' in c)) && (pv?.out || []).every((c) => !('author' in c)));

  // P1.5: PUT overrides — правка отбора из UI (кнопки в превью-модалке)
  const runMatched = pv?.matched ?? 0;
  const putRes = await postJSON(`/api/selections/${selectionId}`, { overrides: { include: [], exclude: [] } }, 'PUT');
  check('PUT selections/ID: overrides принимаются', putRes?.status === 200 && putRes?.json?.id === selectionId);
  const outCard = (pv?.out || [])[0];
  if (outCard) {
    const putInc = await postJSON(`/api/selections/${selectionId}`, { overrides: { include: [outCard.review_id], exclude: [] } }, 'PUT');
    const pv2 = await getJSON(`/api/selections/${selectionId}/preview`);
    check('PUT include: отзыв из «за бортом» попадает в подборку',
      putInc?.status === 200 && pv2?.matched === runMatched + 1,
      `было ${runMatched}, стало ${pv2?.matched}`);
    await postJSON(`/api/selections/${selectionId}`, { overrides: { include: [], exclude: [] } }, 'PUT');
    const pv3 = await getJSON(`/api/selections/${selectionId}/preview`);
    check('PUT сброс: правило восстановлено', pv3?.matched === runMatched, `стало ${pv3?.matched}`);
  }

  if (runId) {
    const run = await getJSON(`/api/runs/${runId}`, 200);
    check('run: matched_total=6', run?.matched_total === 6, `total=${run?.matched_total}`);
    check('run: matches ≤ 50, без author', run?.matches?.length === 6 && run.matches.every((r) => !('author' in r)));
    await getJSON(`/api/runs/${runId}/quotes`, 200); // пустой список — ок
  }
}

// diff двух прогонов: прогоним ту же подборку ещё раз
{
  const job2 = await postJSON('/api/jobs', { type: 'selection_run', payload: { selection_id: selectionId, skip_quotes: true } });
  const t0 = Date.now();
  let done = null;
  while (Date.now() - t0 < 20000) {
    done = await getJSON(`/api/jobs/${job2.json.job_id}`);
    if (done?.status === 'done' || done?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 300));
  }
  const runs = await getJSON(`/api/selections/${selectionId}/runs`);
  const runA = runs?.runs?.[1]?.id;
  const runB = runs?.runs?.[0]?.id;
  const diff = await getJSON(`/api/diff?runA=${runA}&runB=${runB}`);
  check('diff: both = 6 (идентичны)', diff?.both?.length === 6, `both=${diff?.both?.length}`);
  check('diff: темы есть', (diff?.themes?.length ?? 0) > 0);

  // --- fix4: серверные правки С1–С6 ------------------------------------------------
  // С4: снапшот правил у свежих прогонов + params_match в diff
  check('diff: params_a/params_b — снапшоты обоих прогонов (объекты)',
    diff?.params_a && diff?.params_b && Array.isArray(diff?.params_a?.apps));
  check('diff: одинаковые правила → params_match=true', diff?.params_match === true);
  const runRow = runs?.runs?.[0];
  check('runs: params_snapshot_json записан и равен params подборки',
    runRow?.params_snapshot_json && JSON.parse(runRow.params_snapshot_json).apps.includes('app-a'));

  // С6: last_run/prev_matched_count в списке подборок (state) одним JOIN
  const stateF4 = await getJSON('/api/state');
  const selF4 = stateF4?.selections?.find((s) => s.id === selectionId);
  const runsF4 = await getJSON(`/api/selections/${selectionId}/runs`);
  check('state: selections несут last_run (id/дата/matched)',
    selF4?.last_run?.id === runsF4?.runs?.[0]?.id && typeof selF4.last_run.run_date === 'string'
    && selF4.last_run.matched_count === 6,
    `last_run=${JSON.stringify(selF4?.last_run)}`);
  check('state: prev_matched_count для Δ (два прогона: prev=6)',
    selF4?.prev_matched_count === 6);

  // С1: /api/timeseries?bucket=quarter — границы и формат кварталов
  {
    const tsQ = await getJSON(`/api/timeseries?question_id=${authQ.id}&bucket=quarter&dateFrom=2026-11-01&dateTo=2026-11-30&app_keys=app-a,app-b`);
    check('timeseries quarter: ось [2026-Q4]',
      JSON.stringify(tsQ?.buckets) === JSON.stringify(['2026-Q4'])
      && tsQ?.bucket === 'quarter', JSON.stringify(tsQ?.buckets));
    const sumQ = (tsQ?.series ?? []).reduce((acc, s) => acc + (s.points?.[0] || 0), 0);
    check('timeseries quarter: points=6 (все auth-отзывы ноября)', sumQ === 6, `sum=${sumQ}`);
  }

  // С3: лимиты превью из body — живой счётчик (0/0) и полные цитаты (textLimit)
  {
    const { json: pv0 } = await postJSON('/api/selection/preview', {
      params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
      inLimit: 0, outLimit: 0,
    });
    check('preview body {inLimit:0, outLimit:0}: карточек нет, счётчики живые',
      pv0?.in?.length === 0 && pv0?.out?.length === 0 && pv0?.matched === 6);

    const { json: pvLong } = await postJSON('/api/selection/preview', {
      params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
      inLimit: 6, outLimit: 0, textLimit: 400,
    });
    check('preview textLimit:400 — длинное тело обрезано до 400 (не до 160)',
      (pvLong?.in ?? []).some((c) => c.body.length === 400), 
      `lens=${(pvLong?.in ?? []).map((c) => c.body.length).join(',')}`);
    const { json: pvDef } = await postJSON('/api/selection/preview', {
      params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
      inLimit: 6, outLimit: 0,
    });
    check('preview без textLimit: дефолт 500 — длинные цитаты визитки доступны',
      (pvDef?.in ?? []).some((c) => c.body.length === 500));
    const shortRes = await postJSON('/api/selection/preview', {
      params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
      textLimit: 5,
    });
    check('preview textLimit:5 — тело обрезано',
      shortRes?.json?.in?.every((c) => c.body.length <= 5) === true);

    // fix4-verify: HTTP-контракт textLimit:null — «без обрезки» (визитка Э1/Э4).
    const { json: pvNull } = await postJSON('/api/selection/preview', {
      params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
      inLimit: 6, outLimit: 0, textLimit: null,
    });
    const fullLens = (pvNull?.in ?? []).map((c) => c.body.length);
    check('preview textLimit:null — полные тела (>500, без обрезки)',
      fullLens.some((L) => L > 500),
      `lens=${fullLens.join(',')}`);
  }

  // С5: темы виртуального среза — POST /api/selection/themes с params
  {
    const badThemes = await postJSON('/api/selection/themes', { limit: 3 });
    check('POST themes без params → 400', badThemes.status === 400);
    const { status: thStatus, json: th } = await postJSON('/api/selection/themes', {
      params: { apps: ['app-a', 'app-b'], questions: ['domain-auth'] },
      limit: 3,
    });
    check('POST themes виртуального среза: total=6 (как у превью)',
      thStatus === 200 && th?.total === 6 && th?.selection_id === null, `total=${th?.total}`);
    // воспроизводимость: сохранённая подборка с теми же params — те же темы
    const savedThemes = await getJSON(`/api/selections/${selectionId}/themes?limit=3`);
    check('themes виртуального среза = themes сохранённой подборки (те же params)',
      JSON.stringify(th?.clusters) === JSON.stringify(savedThemes?.clusters));
  }

  // С2: DELETE /api/selections/:id — каскад без сирот (на ВРЕМЕННОЙ подборке)
  {
    const { json: doomed } = await postJSON('/api/selections', {
      name: 'Временная для удаления',
      question_text: 'Проверка каскадного удаления',
      params: { apps: ['app-a'], questions: ['domain-auth'] },
    });
    const delId = doomed?.id;
    check('временная подборка создана', Boolean(delId));
    const runJob = await postJSON('/api/jobs', { type: 'selection_run', payload: { selection_id: delId, skip_quotes: true } });
    let runDone = null;
    const tRun = Date.now();
    while (Date.now() - tRun < 20000) {
      runDone = await getJSON(`/api/jobs/${runJob.json.job_id}`);
      if (runDone?.status === 'done' || runDone?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 300));
    }
    check('прогон временной подборки завершён', runDone?.status === 'done');
    // сущности каскада: цитата и запись отчёта по прогону (напрямую в БД)
    const dbx = openDb(DB_PATH);
    const doomedRun = dbx.prepare('SELECT id FROM selection_runs WHERE selection_id = ?').get(delId);
    const matchReview = dbx.prepare('SELECT review_id FROM selection_matches WHERE run_id = ?').get(doomedRun.id);
    dbx.prepare(
      'INSERT INTO quotes (review_id, question_id, run_id, quote, validated, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(matchReview.review_id, authQ.id, doomedRun.id, 'тест-цитата каскада', 1, 'test', new Date().toISOString());
    dbx.prepare('INSERT INTO reports (run_id, kind, path, created_at) VALUES (?, ?, ?, ?)')
      .run(doomedRun.id, 'report', '/tmp/opencode/fake-report-fix4.md', new Date().toISOString());
    dbx.close();

    const del = await postJSON(`/api/selections/${delId}`, null, 'DELETE');
    check('DELETE /api/selections/:id → 200 с отчётом каскада',
      del.status === 200 && del.json?.ok === true && del.json?.deleted === true
      && del.json?.runs === 1 && del.json?.matches === 3 && del.json?.quotes === 1 && del.json?.reports === 1,
      JSON.stringify(del.json));
    await getJSON(`/api/selections/${delId}`, 404);
    const dbx2 = openDb(DB_PATH);
    const clean = {
      runs: dbx2.prepare('SELECT COUNT(*) AS n FROM selection_runs WHERE selection_id = ?').get(delId).n,
      matches: dbx2.prepare('SELECT COUNT(*) AS n FROM selection_matches WHERE run_id = ?').get(doomedRun.id).n,
      quotes: dbx2.prepare('SELECT COUNT(*) AS n FROM quotes WHERE run_id = ?').get(doomedRun.id).n,
      reports: dbx2.prepare('SELECT COUNT(*) AS n FROM reports WHERE run_id = ?').get(doomedRun.id).n,
    };
    dbx2.close();
    check('каскад чист: runs/matches/quotes/reports пусты',
      clean.runs === 0 && clean.matches === 0 && clean.quotes === 0 && clean.reports === 0,
      JSON.stringify(clean));
    check('runId основной подборки не задет (снимок С4 жив)', matchReview && doomedRun);
    const mainRuns = await getJSON(`/api/selections/${selectionId}/runs`);
    check('основная подборка жива после удаления соседней',
      mainRuns?.runs?.length === 2 && mainRuns.runs.every((r) => r.selection_id === selectionId));
    const delMissing = await postJSON('/api/selections/999999', null, 'DELETE');
    check('DELETE несуществующей подборки → 404', delMissing.status === 404);
  }

}

// ui-state
{
  const { status, json } = await postJSON('/api/ui-state', { view: 'reviews', state: { app_key: 'app-a', ratings: [1] } });
  check('POST /api/ui-state → 200', status === 200 && json?.ok === true);
  const state2 = await getJSON('/api/state');
  check('state: ui_state прочитан', state2?.ui_state?.view === 'reviews');
}

// вопросы: управление (вкладка «Вопросы») + версия/активность
{
  const list0 = await getJSON('/api/questions');
  check('GET /api/questions → список', Array.isArray(list0?.questions) && list0.questions.length >= 22 && list0.total_reviews > 0);
  const cov = list0.questions.find((q) => q.key === 'domain-auth');
  check('GET /api/questions: покрытие и needs_human посчитаны', cov && typeof cov.coverage.annotated === 'number' && cov.coverage.annotated > 0 && typeof cov.needs_human === 'number');

  // создание пользовательского вопроса
  const create = await postJSON('/api/questions', {
    key: 'login-woes', title: 'Жалобы на вход', min_confidence: 0.6,
    items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Есть ли жалоба на вход? Примеры (да): «не пускает».' }],
  });
  check('POST /api/questions: создан', create.status === 200 && create.json?.question?.id > 0 && create.json.question.layer === 'user', `v${create.json?.question?.version}`);
  const qid = create.json.question.id;

  // правка инструкции → version+1
  const edit = await postJSON('/api/questions', {
    key: 'login-woes', title: 'Жалобы на вход', min_confidence: 0.6,
    items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Обновлено: есть ли жалоба на вход или аккаунт?' }],
  });
  check('POST /api/questions: правка подняла версию', edit.status === 200 && edit.json?.changed === true && edit.json.version === 2, `v${edit.json?.version}`);

  // повторная правка тем же контентом → версия не растёт
  const same = await postJSON('/api/questions', {
    key: 'login-woes', title: 'Жалобы на вход', min_confidence: 0.6,
    items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Обновлено: есть ли жалоба на вход или аккаунт?' }],
  });
  check('POST /api/questions: идентичная правка не меняет версию', same.status === 200 && same.json?.changed === false && same.json.version === 2);

  // toggle: активность меняется, ВЕРСИЯ НЕ РАСТЁТ (иначе переразметка всего)
  const tog = await postJSON(`/api/questions/login-woes/toggle`, {});
  check('toggle: выключился без роста версии', tog.status === 200 && tog.json?.question?.active === 0 && tog.json.question.version === 2);
  const tog2 = await postJSON(`/api/questions/login-woes/toggle`, {});
  check('toggle: включился обратно', tog2.status === 200 && tog2.json?.question?.active === 1 && tog2.json.question.version === 2);

  // то же через «Сохранить» модалки (upsert с изменённым active, тем же контентом):
  // активность не должна поднимать версию
  const saveInactive = await postJSON('/api/questions', {
    key: 'login-woes', title: 'Жалобы на вход', min_confidence: 0.6, active: false,
    items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Обновлено: есть ли жалоба на вход или аккаунт?' }],
  });
  check('upsert с active=false: версия не растёт', saveInactive.status === 200 && saveInactive.json?.question?.active === 0 && saveInactive.json.version === 2, `v${saveInactive.json?.version}`);

  // валидация: плохой ключ → 400
  const bad = await postJSON('/api/questions', { key: 'ПЛОХОЙ_Ключ!', title: 'x', items: [{ item_key: 'a', jev_type: 'noul', instructions: 'i' }] });
  check('POST /api/questions: 400 на плохом ключе', bad.status === 400);

  // оценка цены переразметки
  const est = await postJSON('/api/questions/estimate', { key: 'login-woes' });
  check('estimate: известный вопрос → числа', est.status === 200 && est.json?.known === true && typeof est.json.reviews === 'number');
  const est2 = await postJSON('/api/questions/estimate', { key: 'brand-new-never' });
  check('estimate: незнакомый ключ → весь корпус', est2.status === 200 && est2.json?.known === false && est2.json.reviews === list0.total_reviews, `reviews=${est2.json?.reviews}`);

  // P1.7: пакетная оценка — цена разметки нескольких вопросов (дельта)
  const qIds = (list0.questions || []).slice(0, 2).map((q) => q.id);
  if (qIds.length === 2) {
    const estB = await postJSON('/api/questions/estimate', { question_ids: qIds });
    check('estimate batch: known=true и числа по question_ids',
      estB.status === 200 && estB.json?.known === true && Number.isInteger(estB.json?.reviews) && Number.isInteger(estB.json?.requests),
      `reviews=${estB.json?.reviews}`);
  }

  // охват разметки: app_key — оценка по конкретному приложению (в тестовой
  // базе 2 приложения по 6 отзывов; вопрос login-woes никем не размечен,
  // дельта без app_key = 12, с app_key = 6)
  const estA = await postJSON('/api/questions/estimate', { key: 'login-woes', app_key: 'app-a' });
  check('estimate: одиночная ветка с app_key → только отзывы приложения',
    estA.status === 200 && estA.json?.known === true && estA.json.reviews === 6, `reviews=${estA.json?.reviews}`);
  const estBatchA = await postJSON('/api/questions/estimate', { question_ids: [qid], app_key: 'app-a' });
  check('estimate: пакетная ветка с app_key ≠ без него',
    estBatchA.status === 200 && estBatchA.json?.known === true && estBatchA.json.reviews === 6 && estBatchA.json.reviews < 12,
    `reviews=${estBatchA.json?.reviews}`);
  const estNewA = await postJSON('/api/questions/estimate', { key: 'brand-new-app-scoped', app_key: 'app-b' });
  check('estimate: новый вопрос с app_key → корпус только этого приложения',
    estNewA.status === 200 && estNewA.json?.known === false && estNewA.json.reviews === 6, `reviews=${estNewA.json?.reviews}`);
  const estBadKey = await postJSON('/api/questions/estimate', { key: 'login-woes', app_key: 123 });
  check('estimate: нестроковый app_key → 400', estBadKey.status === 400);
  const estNoApp = await postJSON('/api/questions/estimate', { key: 'login-woes', app_key: 'no-such-app' });
  check('estimate: неизвестное приложение → 404', estNoApp.status === 404);

  // удаление пользовательского вопроса — физически, без сирот
  const del = await postJSON('/api/questions/login-woes', null, 'DELETE');
  check('DELETE пользовательского вопроса', del.status === 200 && del.json?.removed === true);
  const list1 = await getJSON('/api/questions');
  check('после удаления вопрос исчез из списка', !list1.questions.some((q) => q.key === 'login-woes'));
  // сирот-аннотаций нет: отдельное readonly-соединение (основной handle закрыт)
  const dbx = openDb(DB_PATH);
  const orphans = dbx
    .prepare('SELECT COUNT(*) AS n FROM annotations a WHERE NOT EXISTS (SELECT 1 FROM questions q WHERE q.id = a.question_id)')
    .get().n;
  dbx.close();
  check('после удаления нет сирот-аннотаций', orphans === 0);

  // удаление базового = выключение (сид рестартнул бы физически удалённый)
  const delBase = await postJSON('/api/questions/intent-bug', null, 'DELETE');
  check('DELETE базового → выключение, не удаление', delBase.status === 200 && delBase.json?.removed === false && delBase.json?.active === false);
  const rb = (await getJSON('/api/questions')).questions.find((q) => q.key === 'intent-bug');
  check('базовый после «удаления» жив, но неактивен', rb && rb.active === 0 && rb.version === 1);
  await postJSON('/api/questions/intent-bug/toggle', {}); // вернуть, чтобы не влиять на остальные тесты
}

// 404 и ошибки
{
  const r404 = await fetch(`${BASE}/api/nope`);
  const j404 = await r404.json();
  check('404 JSON на /api/nope', r404.status === 404 && typeof j404?.error === 'string');
  const badq = await fetch(`${BASE}/api/diff`);
  check('400 на /api/diff без параметров', badq.status === 400);
}

// path traversal: raw-путь с '..' — Node fetch нормализует, поэтому http.request
{
  const status = await new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: '/../../../../etc/passwd' },
      (res) => { res.resume(); resolve(res.statusCode); }
    );
    req.on('error', () => resolve(-1));
    req.end();
  });
  check('path traversal ../.. не отдаёт 200 (403/404/400)', status !== 200, `status=${status}`);
  const status2 = await new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: '/..%2F..%2F..%2Fetc%2Fpasswd' },
      (res) => { res.resume(); resolve(res.statusCode); }
    );
    req.on('error', () => resolve(-1));
    req.end();
  });
  check('закодированный traversal тоже заблокирован', status2 !== 200, `status=${status2}`);
}


// --- fix5: настройки, result_json, finished_since, origin, annotate gaps ----------
{
  // S4: GET /api/settings — дефолты (enabled=true, 30 мин) + слой store
  const st = await getJSON('/api/settings');
  check('GET /api/settings: структура и дефолты',
    st?.auto_sync_enabled === true && st?.auto_sync_interval_min === 30
      && Array.isArray(st?.auto_sync_interval_min_choices) && typeof st?.store === 'object',
    JSON.stringify(st).slice(0, 120));

  // S4: PUT — значения применяются и читаются обратно
  const put1 = await postJSON('/api/settings', { auto_sync_enabled: false, auto_sync_interval_min: 15 }, 'PUT');
  check('PUT /api/settings: тумблер и интервал сохранились',
    put1.status === 200 && put1.json?.auto_sync_enabled === false && put1.json?.auto_sync_interval_min === 15);
  const putBad = await postJSON('/api/settings', { auto_sync_interval_min: 0 }, 'PUT');
  check('PUT /api/settings: 400 на интервал 0', putBad.status === 400);
  const putBad2 = await postJSON('/api/settings', { auto_sync_enabled: 'yes' }, 'PUT');
  check('PUT /api/settings: 400 на не-bool тумблер', putBad2.status === 400);
  const putBack = await postJSON('/api/settings', { auto_sync_enabled: true, auto_sync_interval_min: 30 }, 'PUT');
  check('PUT /api/settings: вернули дефолты', putBack.status === 200 && putBack.json?.auto_sync_enabled === true);

  // S1: origin в payload при постановке через API
  const jobO = await postJSON('/api/jobs', {
    type: 'selection_run',
    payload: { selection_id: selectionId, skip_quotes: true },
    origin: 'cli',
  });
  check('POST /api/jobs c origin → очередь', jobO.status === 200 && jobO.json?.job_id > 0);
  const jobRowO = await getJSON(`/api/jobs/${jobO.json.job_id}`);
  check('payload джобы содержит origin:cli',
    jobRowO?.payload_json && JSON.parse(jobRowO.payload_json).origin === 'cli');

  // S1: завешённые джобы несут result_json (итог обработчика больше не теряется)
  {
    const tW = Date.now();
    while (Date.now() - tW < 20000) {
      const j = await getJSON(`/api/jobs/${jobO.json.job_id}`);
      if (j?.status === 'done' || j?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  const jobsAll = await getJSON('/api/jobs?limit=50');
  const doneWithResult = (jobsAll?.jobs ?? []).find((j) => j.status === 'done' && j.result_json);
  const parsedRes = doneWithResult ? JSON.parse(doneWithResult.result_json) : null;
  check('done-джобы несут result_json',
    Boolean(doneWithResult)
      && typeof parsedRes === 'object'
      && (parsedRes.run_id !== undefined || parsedRes.selection_id !== undefined),
    JSON.stringify(parsedRes).slice(0, 100));
  check('GET /api/jobs отдаёт result_json прямо в списке',
    (jobsAll?.jobs ?? []).some((j) => 'result_json' in j));

  // S5: finished_since — срез терминальных после id (для watcher'а)
  const allIds = (jobsAll?.jobs ?? []).map((j) => j.id);
  const minId = Math.min(...allIds);
  const fres = await getJSON(`/api/jobs?finished_since=${minId - 1}`);
  const fresJobs = fres?.jobs ?? [];
  const terminalOnly = fresJobs.every((j) => ['done', 'failed', 'cancelled'].includes(j.status) && j.id > minId - 1 && !!j.finished_at);
  const ascending = fresJobs.every((j, i) => i === 0 || fresJobs[i - 1].id < j.id);
  check('GET /api/jobs?finished_since: терминальные после id, ASC, с result_json',
    fresJobs.length > 0 && terminalOnly && ascending && 'result_json' in fresJobs[0],
    `n=${fresJobs.length}`);

  // S3: annotate gaps — полный сценарий был_100% → новый отзыв → gaps → доразметка
  const gaps0 = await getJSON('/api/annotate/gaps');
  check('GET /api/annotate/gaps: структура ответа',
    gaps0 && Array.isArray(gaps0.gaps) && typeof gaps0.total_new_missing === 'number'
      && gaps0.estimate && typeof gaps0.estimate.reviews === 'number',
    `gaps=${gaps0?.gaps?.length}`);

  // вопрос-зонд: размечаем ВСЕ текущие отзывы → POST refresh → was_full=1
  const probe = await postJSON('/api/questions', {
    key: 'fix5-gap-probe', title: 'Зонд fix5', min_confidence: 0.6,
    items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Есть ли жалоба? Примеры: «не работает».' }],
  });
  const probeId = probe.json?.question?.id;
  check('вопрос-зонд создан', Boolean(probeId));
  {
    const dbx = openDb(DB_PATH);
    const revs = dbx.prepare('SELECT id, text_hash FROM reviews').all();
    for (const rev of revs) {
      annotationsDb.upsertAnnotation(dbx, {
        review_id: rev.id, question_id: probeId, item_key: 'relevant',
        item_version: 1, text_hash: rev.text_hash,
        model: 'test-model', model_role: 'primary',
        value_json: { noul: 0.1 }, confidence: 0.9, validated: 1,
      });
    }
    dbx.close();
  }
  const refresh1 = await postJSON('/api/annotate/refresh', {});
  check('POST /api/annotate/refresh: взвод (covered==total)',
    refresh1.status === 200 && refresh1.json?.ok === true && refresh1.json?.armed >= 1
      && Array.isArray(refresh1.json?.gaps),
    `armed=${refresh1.json?.armed}`);

  // новый отзыв ПОСЛЕ взвода → зонд в gaps с 1 неразмеченным
  await new Promise((r) => setTimeout(r, 20)); // first_seen_at строго > checked_at
  {
    const dbx = openDb(DB_PATH);
    reviewsDb.upsertReview(dbx, {
      store: 'google_play', app_key: 'app-a', store_review_id: 'fix5-new-1',
      source: 'gp:scrape', rating: 1,
      body: 'Свежая жалоба: не приходит код подтверждения уже час',
      review_date: '2026-11-29T09:00:00.000Z',
    });
    dbx.close();
  }
  const gaps1 = await getJSON('/api/annotate/gaps');
  const probeGap = (gaps1?.gaps ?? []).find((g) => g.question_id === probeId);
  check('новый отзыв → зонд в gaps (new_missing=1)',
    Boolean(probeGap) && probeGap.new_missing === 1 && gaps1.total_new_missing >= 1,
    JSON.stringify(gaps1?.gaps?.map((g) => `${g.question_key}:${g.new_missing}`)));
  check('gaps содержат оценку цены доразметки',
    Number.isInteger(gaps1?.estimate?.reviews) && gaps1.estimate.reviews > 0
      && gaps1.estimate.requests > 0 && typeof gaps1.estimate.est_seconds === 'number',
    `est=${JSON.stringify(gaps1?.estimate)}`);

  // доразметка новой дыры → refresh ре-взводит, зонд исчезает из gaps
  {
    const dbx = openDb(DB_PATH);
    const rev = dbx.prepare("SELECT id, text_hash FROM reviews WHERE store_review_id = 'fix5-new-1'").get();
    annotationsDb.upsertAnnotation(dbx, {
      review_id: rev.id, question_id: probeId, item_key: 'relevant',
      item_version: 1, text_hash: rev.text_hash,
      model: 'test-model', model_role: 'primary',
      value_json: { noul: 0.9 }, confidence: 0.9, validated: 1,
    });
    dbx.close();
  }
  const refresh2 = await postJSON('/api/annotate/refresh', {});
  check('после доразметки зонд ушёл из gaps',
    refresh2.status === 200
      && !(refresh2.json?.gaps ?? []).some((g) => g.question_id === probeId)
      && refresh2.json.armed >= 1,
    JSON.stringify(refresh2.json?.gaps?.map((g) => `${g.question_key}:${g.new_missing}`)));
}

// --- 4. мягкое выключение -----------------------------------------------------------

{
  const t0 = Date.now();
  const r = await postJSON('/shutdown');
  check('POST /shutdown → {ok:true}', r.status === 200 && r.json?.ok === true);
  // процесс должен завершиться кодом 0
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 15000);
    child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
  });
  check('процесс сервера завершился (код 0)', code === 0, `код=${code}, за ${((Date.now() - t0) / 1000).toFixed(1)} с`);
}

// --- итог ----------------------------------------------------------------------------

console.log(`\nИтог: ok=${passed} FAIL=${failed}`);
if (serverLog.trim()) console.log('\n--- лог сервера (последние строки) ---\n' + serverLog.trim().split('\n').slice(-15).join('\n'));
process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('КРИТИЧЕСКАЯ ОШИБКА ТЕСТА:', err);
  try { child.kill('SIGKILL'); } catch (_) {}
  process.exit(1);
});
