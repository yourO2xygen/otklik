#!/usr/bin/env node
'use strict';
// Офлайн юнит-тест округления score к уровням шкалы (код-фикс дефекта jev-шлюза,
// калибровка v1/v2/v3: шлюз всегда возвращает НЕцелый score = мат. ожидание,
// из-за него ~25% severity-аннотаций падало в needs_human по confidence < 0.6).
//
// Проверяет (без сети/LLM, всё во временной БД /tmp/opencode):
//   A) snapScore: округление/клэмп к уровням, дистанция, число уровней из criteria_json;
//   B) saveJevAnswers (primary): score — целое, score_raw сохранён, confidence
//      режется ТОЛЬКО при |raw − score| > 0.25, needs_human по min_confidence;
//   C) noul/choice не задеты: значения и confidence без изменений;
//   D) saveDeepseekAnswers (fallback): дробный score тоже округляется.
//
// Запуск: node core/annotate/test-score-snap.js

const fs = require('node:fs');
const { openDb } = require('../db');
const apps = require('../db/apps');
const reviewsApi = require('../db/reviews');
const questionsApi = require('../db/questions');
const { getNeedsHuman } = require('./needs-human');

const {
  saveJevAnswers,
  saveDeepseekAnswers,
  snapScore,
  scoreLevelCount,
  SCORE_DIST_THRESHOLD,
} = require('./annotate');
const { seedBaseQuestions } = require('./base-questions');

const DB_PATH = '/tmp/opencode/test-score-snap.sqlite';
const APP_KEY = 'test-app';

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

// Контекст score-вопроса (как items из loadScope): severity = 4 уровня.
const sevX = () => ({
  q: { id: 0, key: 'severity', version: 1, layer: 'base' },
  i: {
    item_key: 'severity',
    jev_type: 'score',
    instructions: 'сколько',
    criteria_json: JSON.stringify(['info', 'minor', 'major', 'blocker']),
  },
});

// Контекст без criteria_json → дефолт 4 уровня (зеркально buildFallbackSchema).
const noCritX = () => ({
  q: { id: 0, key: 's2', version: 1, layer: 'base' },
  i: { item_key: 's2', jev_type: 'score', instructions: 'сколько', criteria_json: null },
});

async function main() {
  console.log('== Отклик: юнит-тест округления score (код-фикс шлюза) ==');

  // --- A) snapScore ----------------------------------------------------------
  const cases = [
    { raw: 0.5, want: 1, wantDist: 0.5, wantChanged: true }, // ровно середина → needs_human
    { raw: 1.5, want: 2, wantDist: 0.5, wantChanged: true },
    { raw: 0.9, want: 1, wantDist: 0.1, wantChanged: true }, // близко к уровню — conf не режется
    { raw: 1.24, want: 1, wantDist: 0.24, wantChanged: true }, // ещё в допуске (≤ 0.25)
    { raw: 1.26, want: 1, wantDist: 0.26, wantChanged: true }, // уже за допуском
    { raw: 2.75, want: 3, wantDist: 0.25, wantChanged: true, note: '0.25 ровно — не режем' },
    { raw: 3.7, want: 3, wantDist: 0, wantChanged: true, note: 'клэмп сверху (дистанция от clamped)' },
    { raw: -0.4, want: 0, wantDist: 0, wantChanged: true, note: 'клэмп снизу' },
    { raw: 2, want: 2, wantDist: 0, wantChanged: false, note: 'целое не трогаем' },
  ];
  for (const c of cases) {
    const s = snapScore(sevX(), c.raw);
    check(
      `snapScore(${c.raw}) → ${c.want}/${c.wantDist.toFixed(2)}`,
      s.score === c.want && Math.abs(s.dist - c.wantDist) < 1e-9 && s.changed === c.wantChanged,
      `факт ${s.score}/${s.dist.toFixed(2)}`
    );
  }
  check('число уровней из criteria_json (4)', scoreLevelCount(sevX()) === 4);
  check('число уровней без criteria — дефолт 4', scoreLevelCount(noCritX()) === 4);
  check('порог 0.25', SCORE_DIST_THRESHOLD === 0.25);

  // --- B) saveJevAnswers:primary score ---------------------------------------
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  const db = openDb(DB_PATH);
  apps.addApp(db, { app_key: APP_KEY, name: 'Test App' });
  seedBaseQuestions(db); // реальные вопросы: severity (score), sentiment (choice), noul и т.д.
  const severityQ = questionsApi.getQuestionWithItems(db, 'severity');
  const sentimentQ = questionsApi.getQuestionWithItems(db, 'sentiment');
  const authQ = questionsApi.getQuestionWithItems(db, 'domain-auth');
  reviewsApi.upsertReview(db, {
    store: 'google_play', app_key: APP_KEY, store_review_id: 'srv-1', source: 'test',
    rating: 1, body: 'Вылетает', review_date: '2026-11-01T10:00:00.000Z',
  });
  const review1 = db.prepare('SELECT id, text_hash FROM reviews WHERE store_review_id = ?').get('srv-1');

  // keyMap как в buildJevQuestions: jevKey → {q, i}
  const keyMap = new Map([
    [`severity:severity`, { q: { id: severityQ.id, key: 'severity', version: severityQ.version, layer: 'base' }, i: severityQ.items[0] }],
    [`sentiment:sentiment`, { q: { id: sentimentQ.id, key: 'sentiment', version: sentimentQ.version, layer: 'base' }, i: sentimentQ.items[0] }],
    [`domain-auth:domain-auth`, { q: { id: authQ.id, key: 'domain-auth', version: authQ.version, layer: 'base' }, i: authQ.items[0] }],
  ]);

  const saved = saveJevAnswers(db, review1, keyMap, {
    'severity:severity': { score: 2.7, confidence: 0.92 }, // |2.7−3|=0.3 > 0.25 → conf режем
    'sentiment:sentiment': { choice: 'negative', confidence: 0.9 },
    'domain-auth:domain-auth': { noul: 0.05 },
  }, { model: 'diffusiongemma-jev', request_id: 't1', elapsed_ms: 1 });
  check('primary: 3 аннотации записаны', saved === 3, `saved=${saved}`);

  const anns = db
    .prepare('SELECT q.key AS qk, a.value_json, a.confidence FROM annotations a JOIN questions q ON q.id = a.question_id WHERE a.review_id = ?')
    .all(review1.id);
  const sev = anns.find((a) => a.qk === 'severity');
  const sevVal = JSON.parse(sev.value_json);
  check('score округлён к уровню (2.7 → 3), целое', Number.isInteger(sevVal.score) && sevVal.score === 3, JSON.stringify(sevVal));
  check('score_raw сохранён (сырьё шлюза)', sevVal.score_raw === 2.7);
  check('conf ПОРЕЗАН при dist=0.3 > 0.25 (needs_human)', sev.confidence !== null && sev.confidence <= 0.5, `conf=${sev.confidence}`);

  // needs_human: эта severity-аннотация в очереди (confidence < min 0.6)
  const nh = getNeedsHuman(db, { app_key: APP_KEY, limit: 100 });
  check('needs_human: severity с dist>0.25 в очереди', nh.some((r) => r.question_key === 'severity'), `всего ${nh.length}`);

  // Отзыв 2: score близко к уровню — confidence НЕ режется
  reviewsApi.upsertReview(db, {
    store: 'google_play', app_key: APP_KEY, store_review_id: 'srv-2', source: 'test',
    rating: 2, body: 'Не приходят уведомления', review_date: '2026-11-02T10:00:00.000Z',
  });
  const review2row = db.prepare('SELECT id, text_hash FROM reviews WHERE store_review_id = ?').get('srv-2');
  const saved2 = saveJevAnswers(db, review2row, keyMap, {
    'severity:severity': { score: 1.9, confidence: 0.88 }, // dist 0.1 ≤ 0.25
    'sentiment:sentiment': { choice: 'negative', confidence: 0.85 },
    'domain-auth:domain-auth': { noul: 0.03 },
  }, { model: 'diffusiongemma-jev', request_id: 't2', elapsed_ms: 1 });
  check('primary (отзыв 2): 3 аннотации записаны', saved2 === 3, `saved=${saved2}`);
  const sev2 = db
    .prepare(`SELECT a.value_json, a.confidence FROM annotations a JOIN questions q ON q.id = a.question_id WHERE a.review_id = ? AND q.key = 'severity'`)
    .get(review2row.id);
  const sev2Val = JSON.parse(sev2.value_json);
  check('score 1.9 → 2, dist 0.1 — округлён', sev2Val.score === 2 && sev2Val.score_raw === 1.9);
  check('conf НЕ порезан при dist ≤ 0.25', sev2.confidence === 0.88, `conf=${sev2.confidence}`);
  // needs_human: severity ОТЗЫВА 2 (conf 0.88 ≥ 0.6) в очереди отсутствует
  const nh2 = getNeedsHuman(db, { app_key: APP_KEY, limit: 100 });
  const nh2sev2 = nh2.filter((r) => r.review_id === review2row.id && r.question_key === 'severity');
  check('needs_human: severity отзыва 2 (dist=0.1) НЕ в очереди', nh2sev2.length === 0, `в очереди: ${nh2sev2.length}`);

  // --- C) noul / choice не задеты -------------------------------------------
  const nh2sev1All = nh2.filter((r) => r.review_id === review1.id && r.question_key === 'severity');
  check('needs_human: severity отзыва 1 (dist=0.3, conf 0.5) В очереди', nh2sev1All.length === 1 && Math.abs(nh2sev1All[0].confidence - 0.5) < 1e-9);

  // --- C) noul / choice не задеты -------------------------------------------
  const sent = anns.find((a) => a.qk === 'sentiment');
  check('choice: значение и conf без изменений', JSON.parse(sent.value_json).choice === 'negative' && sent.confidence === 0.9);
  const auth = anns.find((a) => a.qk === 'domain-auth');
  check('noul: {noul:0.05}, conf = max(p,1-p) = 0.95', JSON.parse(auth.value_json).noul === 0.05 && Math.abs(auth.confidence - 0.95) < 1e-9);
  const rvtBefore = db
    .prepare(`SELECT COUNT(*) n FROM annotations a JOIN questions q ON q.id = a.question_id WHERE a.review_id = ? AND q.key = 'severity' AND json_extract(a.value_json, '$.score') IS NOT NULL`)
    .get(review1.id).n;
  check('SQL-правило $.score читает округлённое значение', rvtBefore === 1);

  // --- D) fallback deepseek тоже округляет ------------------------------------
  reviewsApi.upsertReview(db, {
    store: 'google_play', app_key: APP_KEY, store_review_id: 'srv-3', source: 'test',
    rating: 1, body: 'Не могу войти', review_date: '2026-11-03T10:00:00.000Z',
  });
  const review3 = db.prepare('SELECT id, text_hash FROM reviews WHERE store_review_id = ?').get('srv-3');
  const fbItems = [
    { q: { id: severityQ.id, key: 'severity', version: severityQ.version, layer: 'base' }, i: severityQ.items[0] },
    { q: { id: sentimentQ.id, key: 'sentiment', version: sentimentQ.version, layer: 'base' }, i: sentimentQ.items[0] },
  ];
  const savedFb = saveDeepseekAnswers(db, review3, fbItems, {
    'severity:severity': 2.4, // deepseek дал дробь — округляем к 2
    'sentiment:sentiment': 'negative',
  }, { model: 'deepseek', request_id: 't3', elapsed_ms: 1, cost: 0 });
  check('fallback: 2 аннотации записаны', savedFb === 2, `saved=${savedFb}`);
  const fbSev = db
    .prepare(`SELECT a.value_json, a.confidence FROM annotations a JOIN questions q ON q.id = a.question_id WHERE a.review_id = ? AND q.key = 'severity'`)
    .get(review3.id);
  const fbSevVal = JSON.parse(fbSev.value_json);
  check('fallback score 2.4 → 2 (целое), score_raw сохранён', fbSevVal.score === 2 && fbSevVal.score_raw === 2.4, JSON.stringify(fbSevVal));
  check('fallback confidence = NULL (needs_human по правилу «не измерена»)', fbSev.confidence === null);

  db.close();

  console.log(`\n${'='.repeat(72)}`);
  if (failed) {
    console.log(`FAILED: ${failed} провалено, ${passed} прошло`);
    process.exitCode = 1;
  } else {
    console.log(`OK — ${passed} проверок прошло`);
  }
}

main().catch((err) => {
  console.error('TEST CRASHED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
