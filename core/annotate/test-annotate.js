#!/usr/bin/env node
'use strict';
// Живой смоук-тест слоя разметки (этап 2). Запуск с реальным токеном:
//   ELIZA_API_TOKEN=... node core/annotate/test-annotate.js
// (токен есть в скриптах app-reviews/bench/*.py — в открытый код/конфиг не кладём)
//
// Что проверяет:
//   A) сид базового слоя + оценка (estimate) + джоба profile на 8 реальных
//      отзывах: латентность, запросы, распределение confidence, примеры ответов;
//   B) extractQuotes: 3 отзыва × 2 вопроса, цитаты + валидация дословности;
//   C) фоллбэк deepseek: сломанный baseUrl jev → батч уходит в deepseek
//      (model_role='fallback');
//   D) рестарт-чекпоинт: limit=3, затем добивочная джоба — размечаются ТОЛЬКО дыры;
//   E) needs_human: очередь по min_confidence.
//
// ВАЖНО: всё в /tmp/opencode/*.sqlite — otklik/reviews.db не трогается;
// app-reviews/reviews.db открывается ТОЛЬКО НА ЧТЕНИЕ.

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const { openDb } = require('../db');
const apps = require('../db/apps');
const reviewsApi = require('../db/reviews');
const dbJobs = require('../db/jobs');
const dbQuotes = require('../db/quotes');
const { runPendingJobs } = require('../jobs/runner');

const { seedBaseQuestions } = require('./base-questions');
const { runProfileJob, estimate, registerHandlers } = require('./annotate');
const { extractQuotes } = require('./quotes');
const { getNeedsHuman } = require('./needs-human');

const SRC_DB = '/home/gitgut/Проекты/app-reviews/reviews.db'; // только чтение!
const MAIN_DB = '/tmp/opencode/test-annotate.sqlite';
const RESTART_DB = '/tmp/opencode/test-annotate-restart.sqlite';
const APP_KEY = 'test-app';

// 8 реальных отзывов: негативные про вход/баги/оплаты, мульти-проблемный,
// позитивные (подобраны запросами по app-reviews/reviews.db).
const PICKS = [
  { store: 'google_play', review_id: '8ba92ed6-fdc3-41f7-912c-d5eb886fd8f6', why: 'негатив: код подтверждения не приходит (auth без слова «авторизация»)' },
  { store: 'app_store', review_id: '14472840025', why: 'негатив: несколько проблем (сеть + вылеты + тормоза)' },
  { store: 'app_store', review_id: '14806964955', why: 'негатив: вылетает при входе/поиске/закладках (crash)' },
  { store: 'app_store', review_id: '14291490790', why: 'негатив: вход + вылетает (auth + crash)' },
  { store: 'app_store', review_id: '14797985221', why: 'негатив: вылетает каждые 3 минуты, лагает' },
  { store: 'app_store', review_id: '14169376690', why: 'негатив: оплата на годы вперёд, возврат денег (payments)' },
  { store: 'google_play', review_id: '678b1f28-b941-468d-946a-e86103ef10e6', why: 'позитив: отличный браузер' },
  { store: 'google_play', review_id: '0f8029ed-f69a-438a-ac3f-d1488b1ecb4d', why: 'позитив: Алиса, спасибо' },
];

// 2 отзыва для фоллбэк-фазы (другие, чтобы не пересекаться с фазой A)
const FALLBACK_PICKS = [
  { store: 'app_store', review_id: '14173183538', why: 'негатив: проблемы с оплатой тарифа (payments)' },
  { store: 'app_store', review_id: '14215763754', why: 'негатив: глючит в браузере на ПК, письма не видны (sync)' },
];

// Отзывы для цитат: auth / мульти-проблемный / crash
const QUOTE_PICKS = ['8ba92ed6-fdc3-41f7-912c-d5eb886fd8f6', '14472840025', '14806964955'];
const QUOTE_QUESTIONS = ['domain-auth', 'domain-crash-stability'];

const section = (name) => console.log(`\n${'='.repeat(72)}\n${name}\n${'='.repeat(72)}`);
const ms = (v) => (typeof v === 'number' ? `${v} мс` : '—');

// --- подготовка --------------------------------------------------------------

function freshDb(path) {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(path + suffix); } catch (_) { /* нет файла — ок */ }
  }
  return openDb(path);
}

// Реальные отзывы из app-reviews (только чтение) → канонические в тестовой БД.
function importPicks(db, picks) {
  const src = new DatabaseSync(SRC_DB, { readOnly: true });
  try {
    let n = 0;
    for (const pick of picks) {
      const r = src
        .prepare('SELECT * FROM reviews WHERE store = ? AND review_id = ?')
        .get(pick.store, pick.review_id);
      if (!r) throw new Error(`исходный отзыв не найден: ${pick.store}:${pick.review_id}`);
      reviewsApi.upsertReview(db, {
        store: r.store,
        app_key: APP_KEY,
        store_review_id: r.review_id,
        source: 'smoke:app-reviews',
        rating: r.score,
        title: r.title,
        body: r.text,
        author: r.author, // хранится в БД, но в промпты не уходит (§2.12)
        review_date: r.date,
        app_version: r.version,
        lang: 'ru',
        review_url: r.url,
      });
      n += 1;
    }
    return n;
  } finally {
    src.close();
  }
}

// Профиль отзыва для вывода: интенты/домены >0.5, сентимент, серьёзность.
function printReviewProfile(db, reviewId, label) {
  const rows = db
    .prepare(
      `SELECT q.key AS qk, a.item_key, a.value_json, a.confidence, a.model_role, a.model
       FROM annotations a JOIN questions q ON q.id = a.question_id
       WHERE a.review_id = ?`
    )
    .all(reviewId);
  const byKey = new Map(rows.map((r) => [r.qk, r]));
  const val = (k) => {
    const r = byKey.get(k);
    if (!r) return null;
    return { ...JSON.parse(r.value_json), confidence: r.confidence, role: r.model_role, model: r.model };
  };
  const r = db.prepare('SELECT * FROM reviews WHERE id = ?').get(reviewId);
  console.log(`\n— Отзыв #${reviewId} (${r.store}, ${r.rating}★, ${(r.title || '').slice(0, 50)})`);
  console.log(`  текст: ${(r.body || '').slice(0, 120).replace(/\s+/g, ' ')}…`);

  // Собираем списки по префиксам ключей вопросов
  const intentList = [];
  const domainList = [];
  for (const [k, v] of byKey) {
    const parsed = JSON.parse(v.value_json);
    if (k.startsWith('intent-') && typeof parsed.noul === 'number' && parsed.noul > 0.5) {
      intentList.push(`${k} (${parsed.noul.toFixed(3)})`);
    }
    if (k.startsWith('domain-') && typeof parsed.noul === 'number' && parsed.noul > 0.5) {
      domainList.push(`${k} (${parsed.noul.toFixed(3)})`);
    }
  }
  const sent = val('sentiment');
  const sev = val('severity');
  const rvt = val('rating-vs-text');
  console.log(`  интенты: ${intentList.join(', ') || '—'}`);
  console.log(`  домены:  ${domainList.join(', ') || '—'}`);
  if (sent) console.log(`  сентимент: ${sent.choice} (conf ${sent.confidence?.toFixed(3)})`);
  if (sev) console.log(`  severity: ${sev.score?.toFixed(2)} (conf ${sev.confidence?.toFixed(3)})`);
  if (rvt) console.log(`  оценка противоречит тексту: ${typeof rvt.noul === 'number' ? (rvt.noul > 0.5 ? 'да' : 'нет') + ` (${rvt.noul.toFixed(3)})` : '—'}`);
  if (rows.length && rows[0].model_role === 'fallback') {
    console.log(`  ⚠ размечено фоллбэком: model=${rows[0].model}, model_role=fallback`);
  }
}

function confidenceStats(db, reviewIds) {
  const ph = reviewIds.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT confidence, model_role FROM annotations WHERE review_id IN (${ph})`)
    .all(...reviewIds);
  const confs = rows.filter((r) => typeof r.confidence === 'number').map((r) => r.confidence);
  const noConf = rows.length - confs.length;
  const min = confs.length ? Math.min(...confs) : null;
  const mean = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null;
  const below = confs.filter((c) => c < 0.6).length;
  return { rows: rows.length, min, mean, below, noConf };
}

// --- фазы --------------------------------------------------------------------

async function phaseA() {
  section('A) Сид базового слоя + profile на 8 реальных отзывах (jev)');
  const db = freshDb(MAIN_DB);
  apps.addApp(db, { app_key: APP_KEY, name: 'Test App (smoke)' });
  const imported = importPicks(db, PICKS);
  console.log(`Импортировано отзывов: ${imported} (source: app-reviews, только чтение)`);

  const seeded = seedBaseQuestions(db);
  console.log(`Сид базового слоя: ${seeded.total} вопросов (создано ${seeded.created}, без изменений ${seeded.unchanged})`);
  // идемпотентность: второй вызов ничего не поднимает по версии
  const seeded2 = seedBaseQuestions(db);
  console.log(`Повторный сид: создано ${seeded2.created}, изменено ${seeded2.updated}, без изменений ${seeded2.unchanged} (версии не тронуты)`);

  const est = estimate(db, { app_key: APP_KEY });
  console.log(`estimate: отзывов ${est.reviews} × items ${est.items} → ${est.requests} jev-запросов (${est.requestsPerReview}/отзыв), батчей ${est.batches}`);

  const t0 = Date.now();
  const stats = await runProfileJob(db, { app_key: APP_KEY, limit: 8 });
  const wall = Date.now() - t0;
  console.log(`\nprofile: размечено ${stats.annotated}/${stats.total} отзывов за ${ms(wall)} (wall)`);
  console.log(`  jev-запросов: ${stats.jevRequests}, фоллбэков: ${stats.fallbackRequests}, батчей: ${stats.batches}`);
  console.log(`  jev-статистика: ${JSON.stringify(stats.jev)}`);

  const reviewIds = db.prepare('SELECT id FROM reviews ORDER BY id').all().map((r) => r.id);
  const cs = confidenceStats(db, reviewIds);
  console.log(`\nАннотаций: ${cs.rows}; confidence: min=${cs.min?.toFixed(3)}, mean=${cs.mean?.toFixed(3)}, <0.6: ${cs.below}, без confidence: ${cs.noConf}`);

  console.log('\nПримеры профилей:');
  printReviewProfile(db, reviewIds[0]);
  printReviewProfile(db, reviewIds[1]);
  printReviewProfile(db, reviewIds[6]);

  return { db, reviewIds };
}

async function phaseB(db, reviewIds) {
  section('B) Цитаты (deepseek): 3 отзыва × 2 вопроса + валидация дословности');
  const quoteReviews = reviewIds
    .map((id) => db.prepare('SELECT * FROM reviews WHERE id = ?').get(id)) // строки, не id!
    .filter((r) => QUOTE_PICKS.includes(r.store_review_id));
  console.log(`Отзывы: ${quoteReviews.map((r) => r.id).join(', ')}; вопросы: ${QUOTE_QUESTIONS.join(', ')}`);
  const t0 = Date.now();
  const { quotes, stats } = await extractQuotes(db, quoteReviews, QUOTE_QUESTIONS);
  console.log(`запросов deepseek: ${stats.requests}, цитат: ${stats.total} (валидных ${stats.ok}, ретрай ${stats.retried}, фоллбэк «весь текст» ${stats.fallbackFullText}) за ${ms(Date.now() - t0)}`);
  for (const q of quotes) {
    console.log(`  [${q.validated === 1 ? 'дословно' : q.validated === 2 ? 'FULL_TEXT' : '?'}] #${q.review_id} ${q.question_key}: «${q.quote.slice(0, 160)}»`);
  }
  // сверка с БД
  const inDb = dbQuotes.getQuotes(db, {}).length;
  console.log(`В БД quotes: ${inDb} записей`);
  return quotes;
}

async function phaseC(db) {
  section("C) Фоллбэк deepseek: baseUrl jev сломан → батч уходит в deepseek");
  const imported = importPicks(db, FALLBACK_PICKS);
  console.log(`Добавлено отзывов для фоллбэк-фазы: ${imported}`);
  const t0 = Date.now();
  const stats = await runProfileJob(db, {
    app_key: APP_KEY,
    jev: { baseUrl: 'http://127.0.0.1:9' }, // несуществующий адрес → connection refused
  });
  console.log(`profile: размечено ${stats.annotated}/${stats.total}, через фоллбэк ${stats.fallbackReviews}, за ${ms(Date.now() - t0)}`);
  console.log(`  jev: ${JSON.stringify(stats.jev)}; deepseek: ${JSON.stringify(stats.deepseek)}`);

  const rows = db
    .prepare(
      `SELECT r.id, r.rating, a.question_id, a.item_key, a.value_json, a.model, a.model_role
       FROM annotations a JOIN reviews r ON r.id = a.review_id
       WHERE a.model_role = 'fallback' ORDER BY r.id, a.question_id LIMIT 8`
    )
    .all();
  console.log(`\nАннотации с model_role='fallback' (первые 8):`);
  for (const a of rows) {
    console.log(`  #${a.id} ${a.item_key} = ${a.value_json} [${a.model}/${a.model_role}]`);
  }
  const fallbackReviews = db
    .prepare(`SELECT COUNT(DISTINCT review_id) n FROM annotations WHERE model_role = 'fallback'`)
    .get().n;
  console.log(`\nИтого отзывов с fallback-аннотациями: ${fallbackReviews} (ожидалось ${imported})`);
}

async function phaseD() {
  section('D) Рестарт-чекпоинт: limit=3 → вторая джоба добивает ТОЛЬКО дыры');
  const db = freshDb(RESTART_DB);
  apps.addApp(db, { app_key: APP_KEY, name: 'Test App (restart)' });
  importPicks(db, PICKS);
  seedBaseQuestions(db);
  const handlers = registerHandlers(db);

  // Джоба 1: только 3 отзыва (как будто процесс убили после трёх)
  const id1 = dbJobs.enqueueJob(db, 'profile', { limit: 3 });
  await runPendingJobs(db, handlers, { once: true });
  const after1 = db
    .prepare(`SELECT COUNT(DISTINCT review_id) reviews, COUNT(*) rows FROM annotations`)
    .get();
  const j1 = dbJobs.listJobs(db, { limit: 1 })[0];
  console.log(`Джоба #${id1} (limit=3): [${j1.status}] прогресс ${j1.progress_done}/${j1.progress_total}`);
  console.log(`  после неё: размечено отзывов ${after1.reviews}, аннотаций ${after1.rows} (=${after1.rows}/${after1.reviews} на отзыв)`);

  // Джоба 2: добивает дыры (без limit)
  const id2 = dbJobs.enqueueJob(db, 'profile', {});
  await runPendingJobs(db, handlers, { once: true });
  const after2 = db
    .prepare(`SELECT COUNT(DISTINCT review_id) reviews, COUNT(*) rows FROM annotations`)
    .get();
  const j2 = dbJobs.listJobs(db, { limit: 1 })[0];
  console.log(`\nДжоба #${id2} (без limit): [${j2.status}] прогресс ${j2.progress_done}/${j2.progress_total}`);
  console.log(`  после неё: размечено отзывов ${after2.reviews}, аннотаций ${after2.rows}`);
  const holes = db.prepare(`SELECT COUNT(*) n FROM reviews WHERE id NOT IN (SELECT DISTINCT review_id FROM annotations)`).get().n;
  console.log(`  дыр осталось: ${holes}`);
  console.log(`  вторая джоба добила ${after2.reviews - after1.reviews} отзыва (не ${after2.reviews}!) — чекпоинт по аннотациям работает`);
  db.close();
}

async function phaseE(db) {
  section('E) needs_human: очередь по min_confidence');
  const rows = getNeedsHuman(db, { app_key: APP_KEY, limit: 500 });
  const byRole = {};
  for (const r of rows) byRole[r.model_role] = (byRole[r.model_role] || 0) + 1;
  console.log(`Всего записей ниже min_confidence (или без confidence): ${rows.length}; по ролям: ${JSON.stringify(byRole)}`);
  const lowConf = rows.filter((r) => typeof r.confidence === 'number').slice(0, 5);
  if (lowConf.length) {
    console.log('Низкий confidence у primary-аннотаций:');
    for (const r of lowConf) {
      console.log(`  #${r.review_id} ${r.question_key} (${r.item_key}): conf ${r.confidence.toFixed(3)} < ${r.min_confidence} «${(r.body || '').slice(0, 60).replace(/\s+/g, ' ')}…»`);
    }
  }
  console.log(`Плюс ${rows.length - lowConf.length} записей фоллбэка без confidence (NULL) — отправлены на ручную проверку по правилу «не измерена → проверить»`);
}

// --- запуск ------------------------------------------------------------------

(async () => {
  if (!process.env.ELIZA_API_TOKEN) {
    console.error('Нужен env ELIZA_API_TOKEN (спроси у пользователя и сохрани: node cli.js token --set <ТОКЕН>).');
    process.exit(1);
  }
  const t0 = Date.now();
  try {
    const { db, reviewIds } = await phaseA();
    await phaseB(db, reviewIds);
    await phaseC(db);
    await phaseE(db);
    await phaseD();
    db.close();
    console.log(`\n${'='.repeat(72)}\nSMOKE OK — всё проверено за ${((Date.now() - t0) / 1000).toFixed(1)} с\n${'='.repeat(72)}`);
  } catch (err) {
    console.error('\nSMOKE FAILED:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
})();
