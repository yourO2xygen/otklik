#!/usr/bin/env node
'use strict';
// Smoke-тест слоя БД «Отклик»: временная БД в /tmp/opencode, накат схемы,
// основные сценарии (отзывы с UPSERT-детектом, джобы+раннер, ui_state,
// capabilities, sync_state, health, вопросы/версии, аннотации/дыры, gold,
// подборки/прогоны/дифф). Запуск: node core/db/test-db.js

const fs = require('node:fs');

const DB_PATH = '/tmp/opencode/test-otklik-db.sqlite';
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

const { openDb } = require('./index');
const { normalizeText, textHash } = require('./normalize');
const apps = require('./apps');
const reviews = require('./reviews');
const jobs = require('./jobs');
const health = require('./health');
const syncState = require('./syncState');
const uiState = require('./uiState');
const capabilities = require('./capabilities');
const questions = require('./questions');
const annotations = require('./annotations');
const gold = require('./gold');
const selections = require('./selections');
const runs = require('./runs');
const { runPendingJobs } = require('../jobs/runner');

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

function section(title) {
  console.log(`\n[${title}]`);
}


// fix5: первый item_key вопроса (для сид-аннотаций зонда)
const relevantKeyOf = (q) => q.items[0].item_key;
const row = (sql, ...params) => db.prepare(sql).get(...params);
const rows = (sql, ...params) => db.prepare(sql).all(...params);

console.log('== Отклик: smoke-тест слоя БД ==');
console.log('БД:', DB_PATH);

const db = openDb(DB_PATH);

(async () => {
  // ---------------------------------------------------------------- schema
  section('схема');
  const tables = rows("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  const expected = [
    'apps', 'app_store_ids', 'source_capabilities', 'reviews_raw', 'reviews',
    'reviews_fts', 'sync_state', 'jobs', 'source_health', 'questions',
    'question_items', 'annotations', 'quotes', 'gold_labels', 'selections',
    'selection_runs', 'selection_matches', 'ui_state', 'reports',
  ];
  check('все 19 таблиц созданы', expected.every((t) => tables.includes(t)),
    `найдено ${tables.length}`);
  const triggers = rows("SELECT name FROM sqlite_master WHERE type='trigger'").map((r) => r.name);
  check('триггеры синхронизации FTS созданы',
    ['reviews_fts_ai', 'reviews_fts_ad', 'reviews_fts_au'].every((t) => triggers.includes(t)));
  const indexes = rows("SELECT name FROM sqlite_master WHERE type='index'").map((r) => r.name);
  check('индексы из плана созданы',
    ['idx_reviews_app_date', 'idx_reviews_store', 'idx_annotations_review'].every((i) => indexes.includes(i)));

  // ------------------------------------------------------------- normalize
  section('normalize');
  check('NFC + lowercase + ё→е + схлопывание пробелов',
    normalizeText('  ЁЖИК   пролёт  ') === 'ежик пролет');
  check('textHash одинаков для вариантов написания', textHash('Вход') === textHash('  вход '));
  check('textHash различается для разных текстов', textHash('вход') !== textHash('выход'));

  // ------------------------------------------------------------------ apps
  section('приложения');
  const app = apps.addApp(db, { app_key: 'test-app', name: 'Тестовое приложение', developer: 'Тестовый разработчик' });
  check('addApp возвращает карточку', !!app && app.app_key === 'test-app');
  apps.addStoreId(db, 'test-app', 'google_play', 'ru.yandex.test', 'https://play.google.com/store/apps/details?id=ru.yandex.test');
  apps.addStoreId(db, 'test-app', 'app_store', '1122334455', null);
  check('listApps/listStoreIds', apps.listApps(db).length === 1 && apps.listStoreIds(db, 'test-app').length === 2);
  check('getApp по ключу', apps.getApp(db, 'test-app').name === 'Тестовое приложение');

  // --------------------------------------------------------------- отзывы
  section('отзывы: вставка и фильтры');
  const base1 = {
    store: 'google_play', app_key: 'test-app', store_review_id: 'gp-1', source: 'gp:scrape',
    rating: 1, body: 'Не работает вход после смены телефона', review_date: '2026-11-01T10:00:00.000Z',
    app_version: '26.10.0', thumbs_up: 3,
  };
  const base2 = {
    store: 'app_store', app_key: 'test-app', store_review_id: 'as-1', source: 'as:rss',
    rating: 5, title: 'Отличное приложение', body: 'Всё нравится, работает быстро',
    review_date: '2026-11-05T12:00:00.000Z',
  };
  const base3 = {
    store: 'rustore', app_key: 'test-app', store_review_id: 'rs-1', source: 'rustore:web',
    rating: 3, body: 'Ёжик пропал из профиля', review_date: '2026-11-10T09:30:00.000Z',
  };
  check('вставка gp-1 = inserted', reviews.upsertReview(db, base1) === 'inserted');
  check('вставка as-1 = inserted', reviews.upsertReview(db, base2) === 'inserted');
  check('вставка rs-1 = inserted', reviews.upsertReview(db, base3) === 'inserted');
  check('getStats: total=3', reviews.getStats(db).total === 3);

  const fts = reviews.getReviews(db, { q: 'вход' });
  check('FTS находит по слову', fts.length === 1 && fts[0].store_review_id === 'gp-1');
  check('FTS trigram находит по вхождению', reviews.getReviews(db, { q: 'работает' }).length === 2);
  const flt = reviews.getReviews(db, { store: 'app_store', rating: [4, 5] });
  check('фильтры стор+оценка', flt.length === 1 && flt[0].store_review_id === 'as-1');

  reviews.saveRaw(db, {
    store: 'google_play', store_app_id: 'ru.yandex.test', store_review_id: 'gp-1',
    source: 'gp:scrape', adapter_version: '0.1.0', raw_json: { hello: 'raw' },
  });
  const raw = row('SELECT raw_json FROM reviews_raw WHERE store = ? AND store_review_id = ?',
    'google_play', 'gp-1');
  check('saveRaw пишет сырьё', !!raw && JSON.parse(raw.raw_json).hello === 'raw');

  // ------------------------------------------------- отзывы: детект правок
  section('отзывы: UPSERT-детект изменений');
  const before = row('SELECT id, text_hash, is_edited FROM reviews WHERE store_review_id = ?', 'gp-1');
  check('повторный апсерт без изменений = updated',
    reviews.upsertReview(db, { ...base1 }) === 'updated');
  const mid = row('SELECT text_hash, is_edited FROM reviews WHERE store_review_id = ?', 'gp-1');
  check('is_edited не взведён, хэш тот же', mid.is_edited === 0 && mid.text_hash === before.text_hash);

  const upd = reviews.upsertReview(db, {
    ...base1, body: 'Не работает вход после смены телефона, пришлось переустанавливать',
  });
  check('апсерт с новым body = changed_text', upd === 'changed_text');
  const after = row('SELECT text_hash, is_edited FROM reviews WHERE store_review_id = ?', 'gp-1');
  check('is_edited=1', after.is_edited === 1);
  check('text_hash пересчитан', after.text_hash !== before.text_hash);
  check('FTS переиндексирован при UPDATE',
    reviews.getReviews(db, { q: 'переустанавливать' }).length === 1);

  const yo = reviews.upsertReview(db, { ...base3, body: 'ёжик пропал из профиля' });
  check('правка только регистра/ё не меняет хэш (updated)', yo === 'updated');

  // ---------------------------------------------------------------- джобы
  section('джобы: постановка → захват → финиш');
  const jid = jobs.enqueueJob(db, 'profile', { app_key: 'test-app' });
  const claimed = jobs.claimNextJob(db);
  check('claimNextJob атомарно забирает в running',
    !!claimed && claimed.id === jid && claimed.status === 'running');
  check('очередь пуста после захвата', jobs.listJobs(db, { status: 'queued' }).length === 0);
  jobs.updateJob(db, jid, { progress_done: 2, progress_total: 10 });
  jobs.finishJob(db, jid, true);
  const doneJob = row('SELECT status, progress_done, progress_total, finished_at FROM jobs WHERE id = ?', jid);
  check('finishJob → done с прогрессом',
    doneJob.status === 'done' && doneJob.progress_done === 2 && doneJob.progress_total === 10 && !!doneJob.finished_at);

  // ---------------------------------------------------------------- раннер
  section('раннер джоб (core/jobs/runner.js)');
  const jidOk = jobs.enqueueJob(db, 'profile', { marker: 'runner' });
  const jidBad = jobs.enqueueJob(db, 'unknown_type', {});
  const runStats = await runPendingJobs(db, {
    profile: async (payload, ctx) => {
      ctx.setProgress(1, 2);
      ctx.finish(true);
      return payload.marker;
    },
  }, { once: true });
  check('раннер: 1 done + 1 failed', runStats.stats.done === 1 && runStats.stats.failed === 1);
  const jOk = row('SELECT status, progress_done, progress_total FROM jobs WHERE id = ?', jidOk);
  check('раннер: прогресс и статус записаны',
    jOk.status === 'done' && jOk.progress_done === 1 && jOk.progress_total === 2);
  const jBad = row('SELECT status, error FROM jobs WHERE id = ?', jidBad);
  check('раннер: джоба без обработчика → failed с ошибкой',
    jBad.status === 'failed' && /обработчика/.test(jBad.error));

  // --------------------------------------------------- приоритет и отмена (P2.9)
  section('джобы: приоритет sync > profile > прочее; отмена');
  const jLo = jobs.enqueueJob(db, 'report', { m: 'lo' });       // priority 0
  const jSync = jobs.enqueueJob(db, 'sync', { m: 'sync' });     // 10
  const jProf = jobs.enqueueJob(db, 'profile', { m: 'prof' });  // 5
  const c1 = jobs.claimNextJob(db);
  const c2 = jobs.claimNextJob(db);
  const c3 = jobs.claimNextJob(db);
  check('приоритет: sync забирается первым', c1 && c1.id === jSync,
    `#1=${c1 && c1.id} (sync=${jSync})`);
  check('приоритет: profile раньше report', c2 && c2.id === jProf && c3 && c3.id === jLo);
  const priorityCol = row('SELECT priority FROM jobs WHERE id = ?', jidOk).priority;
  check('enqueueJob проставляет priority из справочника', priorityCol === 5, `priority=${priorityCol}`);
  const jCustom = jobs.enqueueJob(db, 'report', {}, { priority: 42 });
  check('enqueueJob: opts.priority переопределяет', row('SELECT priority FROM jobs WHERE id = ?', jCustom).priority === 42);

  // отмена queued → сразу cancelled
  const jQ = jobs.enqueueJob(db, 'profile', {});
  const rQ = jobs.cancelJob(db, jQ);
  check('отмена queued → cancelled сразу',
    rQ === 'cancelled' && row('SELECT status FROM jobs WHERE id = ?', jQ).status === 'cancelled'
    && !!row('SELECT finished_at FROM jobs WHERE id = ?', jQ).finished_at);
  // отмена running → cancel_requested, раннер ловит на setProgress → cancelled
  const jR = jobs.enqueueJob(db, 'profile', { m: 'cancel-me' });
  jobs.cancelJob(db, jCustom); // уводим high-priority report из очереди, чтобы взяли jR
  const cancelStats = await (async () => {
    // непрерывный режим: джоба выполняется, отмена прилетает посредине —
    // как вживую (сервер: HTTP-отмена параллельно работающему handler'у)
    const runner = await runPendingJobs(db, {
      profile: async (payload, ctx) => {
        await new Promise((res) => setTimeout(res, 60)); // имитация работы
        ctx.setProgress(1, 100); // здесь раннер должен увидеть отмену
        ctx.setProgress(2, 100); // не должен выполниться
      },
    }, { once: false, pollIntervalMs: 5 });
    setTimeout(() => { jobs.cancelJob(db, jR); }, 20); // параллельная отмена
    setTimeout(() => { runner.stop(); }, 300);
    await runner.done;
    return runner.stats;
  })();
  const jRrow = row('SELECT status, finished_at, progress_done FROM jobs WHERE id = ?', jR);
  check('отмена running → cancel_requested, раннер → cancelled',
    jRrow.status === 'cancelled' && !!jRrow.finished_at && jRrow.progress_done === 0,
    JSON.stringify(cancelStats));
  // повторная отмена завершённой — no-op
  check('отмена завершённой → её статус без изменений',
    jobs.cancelJob(db, jQ) === 'cancelled');
  check('отмена несуществующей → null', jobs.cancelJob(db, 999999) === null);

  // ---------------------------------------------------------------- ui_state
  section('ui_state');
  const sid = uiState.pushSnapshot(db, 'reviews', { app_key: 'test-app', rating: [1, 2] });
  const snap = uiState.lastSnapshot(db);
  check('снапшот записан и прочитан',
    !!snap && snap.id === sid && snap.view === 'reviews' && snap.state.app_key === 'test-app');

  // ----------------------------------------------------------- capabilities
  section('capabilities');
  capabilities.seedSourceCapabilities(db);
  const gpCaps = capabilities.getCapabilities(db, 'gp:scrape');
  check('сид: у gp:scrape все 11 полей', gpCaps.length === 11);
  const cap = (src, field) =>
    capabilities.getCapabilities(db, src).find((c) => c.field === field);
  check('gp:scrape title=never', cap('gp:scrape', 'title').availability === 'never');
  check('gp:scrape app_version=available', cap('gp:scrape', 'app_version').availability === 'available');
  check('rustore:web app_version=never c note про офиц. API',
    cap('rustore:web', 'app_version').availability === 'never'
    && /офиц/.test(cap('rustore:web', 'app_version').note));
  check('as:amp total_reviews=available', cap('as:amp', 'total_reviews').availability === 'available');
  const allCaps = capabilities.getCapabilities(db);
  check('сид: 9 источников', new Set(allCaps.map((c) => c.source)).size === 9,
    `${allCaps.length} строк`);

  // ------------------------------------------------------------- sync_state
  section('sync_state');
  syncState.set(db, 'test-app', 'google_play', 'RU',
    { watermark: '2026-11-01T10:00:00.000Z', last_status: 'ok', last_total: 3 });
  const st = syncState.get(db, 'test-app', 'google_play');
  check('sync_state записан',
    !!st && st.watermark === '2026-11-01T10:00:00.000Z' && st.last_total === 3 && !!st.last_run_at);
  syncState.set(db, 'test-app', 'google_play', 'RU',
    { watermark: '2026-11-05T00:00:00.000Z', last_status: 'ok', last_total: 5 });
  check('sync_state обновляется', syncState.get(db, 'test-app', 'google_play').watermark === '2026-11-05T00:00:00.000Z');

  // ------------------------------------------------------------------ health
  section('source_health');
  health.recordSourceOk(db, 'gp:scrape');
  check('ok после успеха', health.getHealth(db).some((h) => h.source === 'gp:scrape' && h.status === 'ok'));
  for (let i = 0; i < 3; i += 1) health.recordSourceError(db, 'as:rss', 'schema_changed', 'нет ключа feed.entry');
  const h = health.getHealth(db).find((r) => r.source === 'as:rss');
  check('3 ошибки подряд → broken', h.status === 'broken' && h.consecutive_errors === 3 && /schema_changed/.test(h.last_error));
  health.recordSourceOk(db, 'as:rss');
  const h2 = health.getHealth(db).find((r) => r.source === 'as:rss');
  check('успех сбрасывает счётчик', h2.status === 'ok' && h2.consecutive_errors === 0);

  // --------------------------------------------------------------- вопросы
  section('вопросы и версии');
  const q = questions.upsertQuestion(db, {
    key: 'login-after-device-change',
    layer: 'user',
    title: 'Жалобы на вход после смены телефона',
    description: 'Релевантность и тональность темы входа',
    items: [
      { item_key: 'relevant', jev_type: 'noul', instructions: 'Отзыв о проблеме входа после смены устройства?' },
      { item_key: 'sentiment', jev_type: 'choice', instructions: 'Тональность в рамках темы?',
        criteria_json: { negative: 'жалоба', positive: 'хвалит' } },
    ],
  });
  check('вопрос создан: version=1, changed', q.version === 1 && q.changed === true);
  const qAgain = questions.upsertQuestion(db, {
    key: 'login-after-device-change',
    layer: 'user',
    title: 'Жалобы на вход после смены телефона',
    description: 'Релевантность и тональность темы входа',
    items: [
      { item_key: 'relevant', jev_type: 'noul', instructions: 'Отзыв о проблеме входа после смены устройства?' },
      { item_key: 'sentiment', jev_type: 'choice', instructions: 'Тональность в рамках темы?',
        criteria_json: { negative: 'жалоба', positive: 'хвалит' } },
    ],
  });
  check('повтор без изменений: версия не растёт', qAgain.version === 1 && qAgain.changed === false);
  const qV2 = questions.upsertQuestion(db, {
    key: 'login-after-device-change',
    layer: 'user',
    title: 'Жалобы на вход после смены телефона и пароля',
    description: 'Релевантность и тональность темы входа',
    items: [
      { item_key: 'relevant', jev_type: 'noul', instructions: 'Отзыв о проблеме входа после смены устройства?' },
      { item_key: 'sentiment', jev_type: 'choice', instructions: 'Тональность в рамках темы?',
        criteria_json: { negative: 'жалоба', positive: 'хвалит' } },
    ],
  });
  check('правка title → version=2', qV2.version === 2 && qV2.changed === true);
  const itemSame = questions.upsertItem(db, q.id,
    { item_key: 'relevant', jev_type: 'noul', instructions: 'Отзыв о проблеме входа после смены устройства?' });
  check('upsertItem без изменений: версия не растёт', itemSame.changed === false);
  questions.upsertItem(db, q.id,
    { item_key: 'relevant', jev_type: 'noul', instructions: 'Про вход именно после смены телефона/пароля?' });
  const qFull = questions.getQuestionWithItems(db, q.id);
  check('правка item → version=3, items на месте', qFull.version === 3 && qFull.items.length === 2);
  check('listQuestions по слою', questions.listQuestions(db, { layer: 'user', active: true }).length === 1);

  // ------------------------------------------------------------ аннотации
  section('аннотации: кэш, актуальность, дыры');
  const revRows = rows('SELECT id, store_review_id, text_hash FROM reviews ORDER BY id');
  const qVersion = qFull.version;
  for (const rev of revRows) {
    for (const itemKey of ['relevant', 'sentiment']) {
      annotations.upsertAnnotation(db, {
        review_id: rev.id, question_id: q.id, item_key: itemKey, item_version: qVersion,
        text_hash: rev.text_hash, model: 'diffusiongemma-jev', model_role: 'primary',
        value_json: itemKey === 'relevant' ? { noul: 0.97 } : { choice: 'negative' },
        confidence: 0.93, validated: 1, request_id: 'req-1', elapsed_ms: 80, cost: 0.000008,
      });
    }
  }
  check('getMissingProfiles пуст, когда всё покрыто', annotations.getMissingProfiles(db, {}).length === 0);
  const as1 = revRows.find((r) => r.store_review_id === 'as-1');
  const actual = annotations.getActualAnnotations(db, as1.id);
  check('актуальные аннотации отдаются (2 items)', actual.length === 2);

  // фоллбэк-аннотация (deepseek, свежее) не должна вытеснить primary (jev)
  annotations.upsertAnnotation(db, {
    review_id: as1.id, question_id: q.id, item_key: 'relevant', item_version: qVersion,
    text_hash: as1.text_hash, model: 'deepseek-v4-flash', model_role: 'fallback',
    value_json: { noul: 0.91 }, confidence: 0.9, validated: 1,
  });
  const actual2 = annotations.getActualAnnotations(db, as1.id, q.id);
  const relevant = actual2.find((a) => a.item_key === 'relevant');
  check('приоритет primary > fallback при равной свежести', relevant.model === 'diffusiongemma-jev');

  // ---------------------------------------------------------------- gold
  section('gold и precision');
  const gp1 = revRows.find((r) => r.store_review_id === 'gp-1');
  gold.setGoldLabel(db, as1.id, q.id, 'negative', 'test');
  gold.setGoldLabel(db, gp1.id, q.id, 'positive', 'test'); // не совпадает с аннотацией
  const prec = gold.precisionPerQuestion(db);
  check('precision по вопросу = 0.5',
    prec.length === 1 && prec[0].gold_count === 2 && prec[0].matched === 1 && prec[0].precision === 0.5,
    `matched ${prec[0] && prec[0].matched}/${prec[0] && prec[0].gold_count}`);
  check('getGold возвращает метки', gold.getGold(db, q.id).length === 2);

  // ------------------------------- изменение текста → переразметка (дыры)
  section('чекпоинт: правка текста → только этот отзыв в дырах');
  reviews.upsertReview(db, { ...base2, body: 'Всё нравится, работает быстро и красиво' });
  check('после правки текста аннотации неактуальны',
    annotations.getActualAnnotations(db, as1.id, q.id).length === 0);
  const missing = annotations.getMissingProfiles(db, {});
  check('дыра — только изменённый отзыв',
    missing.length === 1 && missing[0].store_review_id === 'as-1'
    && missing[0].required_items === 2 && missing[0].covered_items === 0);

  questions.upsertQuestion(db, {
    key: 'login-after-device-change', layer: 'user',
    title: 'Жалобы на вход после смены телефона и пароля (уточнено)',
  });
  const missingAll = annotations.getMissingProfiles(db, {});
  check('правка вопроса (version+1) → все 3 отзыва в дырах',
    missingAll.length === 3 && missingAll.every((m) => m.required_items === 2));

  // ---------------------------------------------------- подборки и прогоны
  section('подборки, прогоны, дифф');
  const selId = selections.createSelection(db, {
    name: 'Вход после смены телефона',
    question_text: 'На что жалуются люди, которые не могут войти после смены телефона?',
    params_json: { apps: ['test-app'], questions: ['login-after-device-change'] },
    overrides_json: { include: [], exclude: [] },
    ts_code: 'getReviews({ q: "вход" })',
    api_version: '1',
  });
  const sel = selections.getSelection(db, selId);
  check('подборка создана и читается', !!sel && sel.name === 'Вход после смены телефона' && sel.params.apps[0] === 'test-app');
  check('listSelections', selections.listSelections(db).length === 1);

  const runA = runs.createRun(db, selId);
  const runB = runs.createRun(db, selId);
  runs.addMatches(db, runA, [gp1.id, as1.id]);
  runs.addMatches(db, runB, [as1.id, revRows.find((r) => r.store_review_id === 'rs-1').id]);
  runs.addMatches(db, runA, [gp1.id]); // дубликат — должен быть проигнорирован
  runs.setRunCounts(db, runA, 2, 3, '/tmp/opencode/report-a.md');
  const matchesA = runs.getRunMatches(db, runA);
  check('прогон A: 2 матча без дублей, счётчики записаны', matchesA.length === 2
    && row('SELECT matched_count, scanned_count, report_path FROM selection_runs WHERE id = ?', runA).matched_count === 2);
  const diff = runs.diffRuns(db, runA, runB);
  check('diff прогонов: both/onlyA/onlyB',
    diff.both.length === 1 && diff.both[0] === as1.id
    && diff.onlyA.length === 1 && diff.onlyA[0] === gp1.id
    && diff.onlyB.length === 1);

  // fix4 С4: снапшот params прогона (createRun, 4-й аргумент)
  section('fix4 С4: снапшот params прогона');
  const runSnap = runs.createRun(db, selId, null, { apps: ['test-app'], questions: ['login-after-device-change'] });
  const snapRow = row('SELECT params_snapshot_json FROM selection_runs WHERE id = ?', runSnap);
  check('createRun пишет params_snapshot_json',
    snapRow.params_snapshot_json !== null
    && JSON.parse(snapRow.params_snapshot_json).apps[0] === 'test-app');
  const runSnapStr = runs.createRun(db, selId, null, JSON.stringify({ apps: ['test-app'], m: 'str' }));
  check('createRun: снапшот готовой JSON-строкой принимается',
    JSON.parse(row('SELECT params_snapshot_json FROM selection_runs WHERE id = ?', runSnapStr).params_snapshot_json).m === 'str');
  const runNoSnap = runs.createRun(db, selId);
  check('createRun без снапшота → NULL (старые прогоны — честное «неизвестно»)',
    row('SELECT params_snapshot_json FROM selection_runs WHERE id = ?', runNoSnap).params_snapshot_json === null);
  // для С6: два свежих прогона со счётчиками → last_run и prev_matched_count
  runs.setRunCounts(db, runNoSnap, 2, 3);
  const runLast = runs.createRun(db, selId, null, null);
  runs.setRunCounts(db, runLast, 5, 9);
  // идемпотентность миграции: повторный вызов не падает («duplicate column»)
  runs.ensureRunsSchema(db);
  runs.ensureRunsSchema(db);
  const cols = rows("PRAGMA table_info(selection_runs)").map((c) => c.name);
  check('params_snapshot_json в таблице, повторный ALTER не падает',
    cols.includes('params_snapshot_json') && cols.includes('id'));
  check('индекс idx_selection_runs_selection создан',
    rows("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_selection_runs_selection'").length === 1);

  // fix4 С6: last_run/prev_matched_count одним запросом
  section('fix4 С6: listSelections с last_run');
  const selList0 = selections.listSelections(db);
  check('listSelections: у подборки есть last_run (последний прогон)',
    selList0.length === 1 && selList0[0].last_run !== null && typeof selList0[0].last_run.id === 'number',
    `last_run=${JSON.stringify(selList0[0].last_run)}`);
  // у selId последний прогон runLast (5), предыдущий runNoSnap (2) → prev=2
  check('last_run: последний прогон со счётчиками',
    selList0[0].last_run.id === runLast && selList0[0].last_run.matched_count === 5,
    `last_run=${JSON.stringify(selList0[0].last_run)}`);
  check('prev_matched_count: счётчик предпоследнего прогона (Δ = 5−2)',
    selList0[0].prev_matched_count === 2);

  const selOrphan = selections.createSelection(db, {
    name: 'Без прогонов', question_text: 'Пусто',
    params_json: { apps: ['test-app'], questions: ['login-after-device-change'] },
    api_version: '1',
  });
  const selOrphanList = selections.listSelections(db).find((s) => s.id === selOrphan);
  check('listSelections: без прогонов last_run=null, prev=null',
    selOrphanList.last_run === null && selOrphanList.prev_matched_count === null);

  // fix4 С2: каскадное удаление
  section('fix4 С2: deleteSelection (каскад)');
  const selDel = selections.createSelection(db, {
    name: 'На удаление', question_text: 'Проверка каскада',
    params_json: { apps: ['test-app'], questions: ['login-after-device-change'] },
    api_version: '1',
  });
  const runD1 = runs.createRun(db, selDel, null, { apps: ['test-app'] });
  const runD2 = runs.createRun(db, selDel, null, { apps: ['test-app'] });
  runs.addMatches(db, runD1, [gp1.id, as1.id]);
  runs.setRunCounts(db, runD1, 2, 3);
  db.prepare(
    'INSERT INTO quotes (review_id, question_id, run_id, quote, validated, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(gp1.id, q.id, runD1, 'не могу войти', 1, 'test', new Date().toISOString());
  db.prepare('INSERT INTO reports (run_id, kind, path, created_at) VALUES (?, ?, ?, ?)')
    .run(runD1, 'report', '/tmp/opencode/fake-report.md', new Date().toISOString());
  const delRes = selections.deleteSelection(db, selDel);
  check('deleteSelection: отчёт по удалённым сущностям',
    delRes && delRes.deleted === true && delRes.runs === 2 && delRes.matches === 2 && delRes.quotes === 1 && delRes.reports === 1,
    JSON.stringify(delRes));
  check('после удаления: подборки/прогоны/матчи/цитаты/отчёты чисты',
    selections.getSelection(db, selDel) === null
    && row('SELECT COUNT(*) AS n FROM selection_runs WHERE selection_id = ?', selDel).n === 0
    && row('SELECT COUNT(*) AS n FROM selection_matches WHERE run_id IN (?, ?)', runD1, runD2).n === 0
    && row('SELECT COUNT(*) AS n FROM quotes WHERE run_id IN (?, ?)', runD1, runD2).n === 0
    && row('SELECT COUNT(*) AS n FROM reports WHERE run_id IN (?, ?)', runD1, runD2).n === 0);
  check('deleteSelection несуществующей → null', selections.deleteSelection(db, 999999) === null);
  check('чужие сущности не задеты (runA подборки selId жив)',
    row('SELECT COUNT(*) AS n FROM selection_matches WHERE run_id = ?', runA).n === 2);


  // ============================== fix5 (S1–S3): result_json, annotate_state,
  // app_settings, авто-синк
  section('fix5 S1: миграция result_json старой БД (идемпотентно)');
  {
    const { DatabaseSync } = require('node:sqlite');
    const LEGACY = '/tmp/opencode/test-otklik-legacy.sqlite';
    for (const sfx of ['', '-wal', '-shm']) fs.rmSync(LEGACY + sfx, { force: true });
    const legacy = new DatabaseSync(LEGACY);
    // «старая» jobs-таблица без result_json
    legacy.exec(
      `CREATE TABLE jobs (
         id INTEGER PRIMARY KEY, type TEXT NOT NULL, payload_json TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'queued',
         progress_done INTEGER DEFAULT 0, progress_total INTEGER DEFAULT 0,
         error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
         priority INTEGER NOT NULL DEFAULT 0
       )`
    );
    legacy.prepare('INSERT INTO jobs (type, payload_json, created_at) VALUES (?, ?, ?)')
      .run('sync', '{"app_key":"legacy"}', new Date().toISOString());
    legacy.close();
    const dbOld = openDb(LEGACY);
    const cols = dbOld.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
    check('openDb добавляет result_json в старую jobs',
      cols.includes('result_json') && cols.includes('priority'));
    const annotateTables = dbOld
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('annotate_state','app_settings')")
      .all().map((r) => r.name);
    check('openDb создаёт annotate_state и app_settings',
      annotateTables.includes('annotate_state') && annotateTables.includes('app_settings'));
    dbOld.close();
    // идемпотентность: повторное открытие не падает
    const dbOld2 = openDb(LEGACY);
    check('повторное открытие мигрированной БД не падает', true);
    dbOld2.close();
  }

  section('fix5 S1: раннер фиксирует result_json');
  {
    const jRes = jobs.enqueueJob(db, 'profile', { marker: 'res' });
    await runPendingJobs(db, {
      profile: async () => ({ annotated: 3, total: 4, deepseek: { cost: 0.01 } }),
    }, { once: true });
    const rowRes = row('SELECT status, result_json FROM jobs WHERE id = ?', jRes);
    const parsed = JSON.parse(rowRes.result_json);
    check('result_json записан (annotated/total/cost)',
      rowRes.status === 'done' && parsed.annotated === 3 && parsed.total === 4 && parsed.deepseek.cost === 0.01);
    // не перетирается повторным вызовом
    jobs.setJobResult(db, jRes, { other: true });
    check('setJobResult не перетирает уже записанный итог',
      JSON.parse(row('SELECT result_json FROM jobs WHERE id = ?', jRes).result_json).annotated === 3);
    // failed-джоба без результата: error достаточно
    const jFail = jobs.enqueueJob(db, 'profile', { marker: 'fail-nores' });
    await runPendingJobs(db, {
      profile: async () => { throw new Error('упал без результата'); },
    }, { once: true });
    const rowFail = row('SELECT status, error, result_json FROM jobs WHERE id = ?', jFail);
    check('throw → failed без result_json (error достаточно)',
      rowFail.status === 'failed' && /упал/.test(rowFail.error) && rowFail.result_json === null);
  }

  section('fix5 S1: origin в payload sync-джобы');
  {
    jobs.cancelJob(db, jobs.enqueueJob(db, 'sync', { app_key: 'nope', store: 'google_play' })); // чистим возможные хвосты
    const { enqueueSyncJob } = require('../sources/sync');
    const sid = enqueueSyncJob(db, { app_key: 'test-app', store: 'google_play', origin: 'cli' });
    check('enqueueSyncJob принимает origin', Boolean(sid));
    const sp = JSON.parse(row('SELECT payload_json FROM jobs WHERE id = ?', sid).payload_json);
    check('payload содержит origin:cli', sp.origin === 'cli');
    jobs.cancelJob(db, sid);
  }

  section('fix5 S4: app_settings');
  {
    const settings = require('./settings');
    check('setSetting/getSetting: roundtrip',
      (settings.setSetting(db, settings.KEYS.AUTO_SYNC_ENABLED, false),
       settings.getSetting(db, settings.KEYS.AUTO_SYNC_ENABLED) === false));
    settings.setSetting(db, settings.KEYS.AUTO_SYNC_INTERVAL_MIN, 15);
    check('getSetting читает интервал', settings.getSetting(db, settings.KEYS.AUTO_SYNC_INTERVAL_MIN) === 15);
    const all = settings.listSettings(db);
    check('listSettings отдаёт оба ключа',
      all[settings.KEYS.AUTO_SYNC_ENABLED] === false && all[settings.KEYS.AUTO_SYNC_INTERVAL_MIN] === 15);
    check('несуществующий ключ → null', settings.getSetting(db, 'no-such-key') === null);
    settings.setSetting(db, settings.KEYS.AUTO_SYNC_ENABLED, true);
  }

  section('fix5 S3: annotate_state — взвод/детект/ре-взвод');
  {
    const annotateState = require('./annotateState');
    // отдельный вопрос-зонд: 1 item, покрываем ВСЕ отзывы → was_full=1
    const probe = questions.upsertQuestion(db, {
      key: 'fix5-gap-probe', layer: 'user', title: 'Зонд fix5',
      items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Есть ли жалоба?' }],
    });
    const probeFull = questions.getQuestionWithItems(db, probe.id);
    const allReviews = rows('SELECT id, text_hash FROM reviews').slice(0, 3); // 3 отзыва в этой БД
    for (const rev of allReviews) {
      annotations.upsertAnnotation(db, {
        review_id: rev.id, question_id: probe.id, item_key: relevantKeyOf(probeFull),
        item_version: probeFull.version, text_hash: rev.text_hash,
        model: 'diffusiongemma-jev', model_role: 'primary',
        value_json: { noul: 0.9 }, confidence: 0.9, validated: 1,
      });
    }
    const r1 = annotateState.refreshAnnotateState(db);
    const st1 = row('SELECT * FROM annotate_state WHERE question_id = ?', probe.id);
    check('взвод: полное покрытие → was_full=1 + checked_at',
      r1.armed >= 1 && st1.was_full === 1 && !!st1.checked_at && st1.covered === st1.total && st1.total > 0);
    // старых дыр не считаем: прошлого review-«дыры» (as-1 с изменённым текстом)
    // не существует для зонда, до взвода — просто было 100%.
    // новый отзыв ПОСЛЕ взвода → ровно 1 новая дыра зонда
    const beforeInsert = Date.now();
    await new Promise((res) => setTimeout(res, 15)); // first_seen_at строго > checked_at
    reviews.upsertReview(db, {
      store: 'google_play', app_key: 'test-app', store_review_id: 'gp-fix5-new',
      source: 'gp:scrape', rating: 2, body: 'Новое: не могу войти в приложение после обновления',
      review_date: '2026-11-29T10:00:00.000Z',
    });
    const gapsRes = annotateState.getAnnotateGaps(db, {
      estimateFn: (ids) => ({ reviews: 999, items: 1, requests: 999, batches: 1, est_seconds: 2, ids }),
    });
    const probeGap = gapsRes.gaps.find((g) => g.question_id === probe.id);
    check('после нового отзыва: зонд в gaps с ровно 1 неразмеченным',
      Boolean(probeGap) && probeGap.new_missing === 1
      && gapsRes.total_new_missing >= 1 && gapsRes.estimate.ids.includes(probe.id));
    check('countNewGaps: старые дыры не считаются (только новые)',
      annotations.countNewGaps(db, st1.checked_at, [probe.id]).get(probe.id) === 1
      && annotations.countNewGaps(db, st1.checked_at, [probe.id]).get(probe.id) !== undefined);
    // countNewGaps без since → ошибка контракта
    let threw = false;
    try { annotations.countNewGaps(db, null, [probe.id]); } catch (e) { threw = true; }
    check('countNewGaps без since → бросает', threw);
    // доразметали новый отзыв → refresh → ре-взвод с новой датой, gaps пуст для зонда
    const newRev = row('SELECT id, text_hash FROM reviews WHERE store_review_id = ?', 'gp-fix5-new');
    annotations.upsertAnnotation(db, {
      review_id: newRev.id, question_id: probe.id, item_key: relevantKeyOf(probeFull),
      item_version: probeFull.version, text_hash: newRev.text_hash,
      model: 'diffusiongemma-jev', model_role: 'primary',
      value_json: { noul: 0.2 }, confidence: 0.9, validated: 1,
    });
    annotateState.refreshAnnotateState(db);
    const st2 = row('SELECT * FROM annotate_state WHERE question_id = ?', probe.id);
    const gaps2 = annotateState.getAnnotateGaps(db, {
      estimateFn: (ids) => ({ reviews: 0, ids }),
    });
    check('после доразметки: ре-взвод (checked_at двигается), gaps пуст',
      st2.was_full === 1 && new Date(st2.checked_at).getTime() > new Date(st1.checked_at).getTime()
      && !gaps2.gaps.some((g) => g.question_id === probe.id));
    check('refreshAnnotateState идемпотентен при повторном вызове',
      annotateState.refreshAnnotateState(db).armed >= 1);
  }

  section('fix5 S2: autoSyncTick — постановка/дедуп/broken-скипы');
  {
    const { autoSyncTick } = require('../sources/autoSync');
    // as:rss объявляем broken (3 ошибки подряд)
    for (let i = 0; i < 3; i += 1) health.recordSourceError(db, 'as:rss', 'network', 'бой');
    // чистим возможные queued sync-джобы test-app
    rows("SELECT id FROM jobs WHERE type = 'sync' AND status = 'queued' AND payload_json LIKE '%\"app_key\":\"test-app\"%'")
      .forEach((j) => jobs.cancelJob(db, j.id));
    const t1 = autoSyncTick(db);
    check('тик 1: ставит по каждой живой паре (google_play), broken скипается',
      t1.pairs === 2 && t1.enqueued === 1 && t1.skipped_broken === 1,
      JSON.stringify(t1));
    const placed = row("SELECT payload_json FROM jobs WHERE type = 'sync' AND status = 'queued' AND payload_json LIKE '%\"app_key\":\"test-app\"%'");
    check('payload авто-джобы содержит origin:auto',
      JSON.parse(placed.payload_json).origin === 'auto' && JSON.parse(placed.payload_json).pages === undefined);
    const t2 = autoSyncTick(db);
    check('тик 2: дедуп не дублирует пару',
      t2.enqueued === 0 && t2.dup === 1 && t2.skipped_broken === 1, JSON.stringify(t2));
    // восстановление источника: после recordSourceOk тик опять ставит пару
    rows("SELECT id FROM jobs WHERE type = 'sync' AND status = 'queued' AND payload_json LIKE '%\"app_key\":\"test-app\"%'")
      .forEach((j) => jobs.cancelJob(db, j.id));
    health.recordSourceOk(db, 'as:rss');
    const t3 = autoSyncTick(db);
    check('после recordSourceOk источники не скипаются',
      t3.enqueued === 2 && t3.skipped_broken === 0, JSON.stringify(t3));
    rows("SELECT id FROM jobs WHERE type = 'sync' AND status = 'queued' AND payload_json LIKE '%\"app_key\":\"test-app\"%'")
      .forEach((j) => jobs.cancelJob(db, j.id));
  }

  // ---------------------------------------------------------------- итоги
  section('итоговая статистика');
  const stats = reviews.getStats(db);
  // fix5: тест S3 добавил 4-й отзыв (gp-fix5-new, google_play) — итог: total=4
  check('getStats: total=4 (3 прежних + gp-fix5-new), edited=2',
    stats.total === 4 && stats.edited === 2);
  check('getStats: byStore по сторам',
    stats.byStore.google_play === 2 && stats.byStore.app_store === 1 && stats.byStore.rustore === 1);
  check('getStats: annotatedReviews=4 (включая gp-fix5-new с аннотацией зонда)', stats.annotatedReviews === 4);
  check('getStats по приложению', reviews.getStats(db, 'test-app').total === 4);

  db.close();
  console.log(`\n== ИТОГ: ${failed ? 'FAIL' : 'ОК'} — успешно ${passed}, провалено ${failed} ==`);
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.error('\n== ИТОГ: FAIL — непредвиденная ошибка ==');
  console.error(err);
  process.exitCode = 1;
});
