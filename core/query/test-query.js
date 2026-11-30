#!/usr/bin/env node
'use strict';
// Smoke-тест аналитического слоя «Отклик» (QueryApi + подборки + отчёты).
// ПОЛНОСТЬЮ офлайн: LLM не вызывается (runSelection с skip_quotes,
// buildReport с withLLM=false). Временная БД — /tmp/opencode; файлы отчётов
// пишутся в otklik/reports/ (runtime-каталог, в .gitignore).
// Запуск: node core/query/test-query.js
//
// Данные: 2 фейковых приложения × 3 стора, 40 отзывов за два периода
// (2026-09 и 2026-11), сид базовых вопросов (seedBaseQuestions), фейковые
// аннотации проставлены НАПРЯМУЮ через core/db annotations.upsertAnnotation
// (без API): домены по тегам текста, сентимент/серьёзность по смыслу.

const fs = require('node:fs');

const DB_PATH = '/tmp/opencode/test-otklik-query.sqlite';
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

const { openDb } = require('../db/index');
const appsDb = require('../db/apps');
const reviewsDb = require('../db/reviews');
const syncState = require('../db/syncState');
const annotationsDb = require('../db/annotations');
const questionsDb = require('../db/questions');
const goldDb = require('../db/gold');
const dbQuotes = require('../db/quotes');
const selectionsDb = require('../db/selections');
const runsDb = require('../db/runs');
const jobsDb = require('../db/jobs');
const { runPendingJobs } = require('../jobs/runner');
const { seedBaseQuestions } = require('../annotate/base-questions');

const query = require('./index');
const selection = require('./selection');
const report = require('../report/report');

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

const pad = (n) => String(n).padStart(2, '0');

// --- тестовые данные ----------------------------------------------------------

const STORES = ['google_play', 'app_store', 'rustore'];
const P1 = { from: '2026-09-01', to: '2026-09-30' };
const P2 = { from: '2026-11-01', to: '2026-11-30' };

const BODIES = {
  auth: [
    'Не приходит смс с кодом при входе, второй день не могу зайти',
    'Купил новый телефон, теперь не могу войти в аккаунт — код подтверждения не приходит',
    'Выкидывает из аккаунта каждые полчаса, задолбало перелогиниваться',
    'Пароль не принимает, восстановление не работает',
    'Смс с кодом не приходит уже час, поддержка молчит',
    'Не могу войти после смены номера телефона',
  ],
  pay: [
    'Списали дважды за подписку, верните деньги',
    'Не могу отменить подписку, опять сняли деньги',
    'После пробного периода сняли деньги без предупреждения',
    'Оплата не проходит, а деньги списались',
    'Дорогая подписка, за такую цену хочется большего',
  ],
  battery: [
    'Приложение жрёт батарею, телефон греется как утюг',
    'За час использования минус 40 процентов батареи',
    'В фоне садит аккумулятор, пришлось удалить',
    'Телефон греется и разряжается, когда приложение просто открыто',
  ],
  praise: [
    'Всё нравится, работает быстро, спасибо разработчикам',
    'Лучшее приложение в своей категории, пользуюсь каждый день',
    'Удобный интерфейс, всё под рукой',
    'Отличная работа, редкие обновления радуют',
    'Пользуюсь годами, нареканий нет',
    'Очень удобно, рекомендую всем знакомым',
    'Быстро работает и не греет телефон',
  ],
  neutral: [
    'Использую для проверки расписания, норм',
    'Обычное приложение, ничего особенного',
    'Ставлю три звезды, средненько',
    'Нормально, но без восторга',
  ],
};

const TAG_DOMAIN = { auth: 'domain-auth', pay: 'domain-payments', battery: 'domain-battery', praise: 'intent-praise', neutral: null };
const AUTHORS = ['Иван', 'Мария', 'Ольга', 'Пётр', 'Сергей'];

console.log('== Отклик: smoke-тест QueryApi / подборок / отчётов (офлайн) ==');
console.log('БД:', DB_PATH);
console.log('Каталог отчётов:', report.REPORTS_DIR);
fs.rmSync(report.REPORTS_DIR, { recursive: true, force: true }); // чистый прогон

const db = openDb(DB_PATH);

(async () => {
  // ---------------------------------------------------------------- приложения
  section('приложения и сторы');
  appsDb.addApp(db, { app_key: 'app-a', name: 'Приложение А', developer: 'Разработчик А' });
  appsDb.addApp(db, { app_key: 'app-b', name: 'Приложение Б', developer: 'Разработчик Б' });
  for (const app of ['app-a', 'app-b']) {
    appsDb.addStoreId(db, app, 'google_play', `ru.test.${app}`, `https://play.google.com/store/apps/details?id=ru.test.${app}`);
    appsDb.addStoreId(db, app, 'app_store', app === 'app-a' ? '111111111' : '222222222', null);
    appsDb.addStoreId(db, app, 'rustore', `ru.test.${app}`, `https://apps.rustore.ru/app/ru.test.${app}/reviews`);
  }
  check('6 привязок app×store', appsDb.listApps(db).length === 2
    && appsDb.listStoreIds(db, 'app-a').length === 3 && appsDb.listStoreIds(db, 'app-b').length === 3);

  // sync_state: тоталы «всего в сторе» для части пар
  syncState.set(db, 'app-a', 'google_play', 'RU', { last_status: 'ok', last_total: 1500 });
  syncState.set(db, 'app-a', 'app_store', 'RU', { last_status: 'ok', last_total: 900 });
  syncState.set(db, 'app-b', 'app_store', 'RU', { last_status: 'ok', last_total: 300 });

  // ------------------------------------------------------------------- отзывы
  section('отзывы: 2 периода, 40 отзывов');
  const inserted = { auth: { p1: [], p2: [] }, pay: { p1: [], p2: [] }, battery: { p1: [], p2: [] }, praise: { p1: [], p2: [] }, neutral: { p1: [], p2: [] } };
  let seq = 0;
  const bodyCycles = { auth: 0, pay: 0, battery: 0, praise: 0, neutral: 0 };

  function insertReviews(period, tag, app, n, { ratingOverride = null, lowConfidence = false } = {}) {
    for (let i = 0; i < n; i += 1) {
      seq += 1;
      const store = STORES[seq % 3];
      const list = BODIES[tag];
      const body = list[bodyCycles[tag] % list.length];
      bodyCycles[tag] += 1;
      let rating;
      if (tag === 'auth' || tag === 'pay') rating = (i % 2 === 0 ? 1 : 2);
      else if (tag === 'battery') rating = (i % 2 === 0 ? 2 : 3);
      else if (tag === 'praise') rating = 5;
      else rating = 3;
      if (ratingOverride !== null && i === n - 1) rating = ratingOverride; // последний отзыв серии
      const month = period === 'p1' ? '09' : '11';
      const day = 1 + (seq % 27);
      const review = {
        store,
        app_key: app,
        store_review_id: `${period}-${tag}-${app}-${i}`,
        source: store === 'google_play' ? 'gp:scrape' : store === 'app_store' ? 'as:rss' : 'rustore:web',
        rating,
        title: store === 'app_store' ? `Отзыв про ${tag}` : null,
        body,
        author: `${AUTHORS[seq % AUTHORS.length]} ${seq}`,
        review_date: `2026-${month}-${pad(day)}T${pad(8 + (seq % 10))}:${pad(seq % 60)}:00.000Z`,
        app_version: store === 'rustore' ? null : store === 'google_play' ? '26.9.1' : '4.0.2',
        review_url:
          store === 'google_play'
            ? `https://play.google.com/store/apps/details?id=ru.test.${app}&reviewId=${period}-${i}`
            : store === 'app_store'
              ? 'https://apps.apple.com/ru/app/id111111111?see-all=reviews'
              : `https://apps.rustore.ru/app/ru.test.${app}/reviews`,
      };
      const res = reviewsDb.upsertReview(db, review);
      if (res !== 'inserted') throw new Error(`ождалась вставка, получено ${res}`);
      const row = db.prepare('SELECT id, text_hash, rating FROM reviews WHERE store = ? AND app_key = ? AND store_review_id = ?')
        .get(review.store, review.app_key, review.store_review_id);
      inserted[tag][period].push({ ...row, body, rating: row.rating, app_key: app, store, lowConfidence: lowConfidence && i === n - 1 });
    }
  }

  // период 1 (2026-09): 20 отзывов — auth 6, battery 4, rest 10
  insertReviews('p1', 'auth', 'app-a', 4);
  insertReviews('p1', 'auth', 'app-b', 2, { ratingOverride: 3, lowConfidence: true }); // 3★ + conf 0.55 → needs_human
  insertReviews('p1', 'battery', 'app-a', 3);
  insertReviews('p1', 'battery', 'app-b', 1);
  insertReviews('p1', 'praise', 'app-a', 4);
  insertReviews('p1', 'neutral', 'app-a', 2);
  insertReviews('p1', 'praise', 'app-b', 2);
  insertReviews('p1', 'neutral', 'app-b', 2);
  // период 2 (2026-11): 20 отзывов — auth 4, pay 5, rest 11
  insertReviews('p2', 'auth', 'app-a', 3);
  insertReviews('p2', 'auth', 'app-b', 1);
  insertReviews('p2', 'pay', 'app-a', 3);
  insertReviews('p2', 'pay', 'app-b', 2);
  insertReviews('p2', 'praise', 'app-a', 4);
  insertReviews('p2', 'neutral', 'app-a', 3);
  insertReviews('p2', 'praise', 'app-b', 3);
  insertReviews('p2', 'neutral', 'app-b', 1);

  check('40 отзывов вставлено', reviewsDb.getStats(db).total === 40);
  const p1Count = query.getReviews(db, { dateFrom: P1.from, dateTo: P1.to, limit: 1 }).total;
  const p2Count = query.getReviews(db, { dateFrom: P2.from, dateTo: P2.to, limit: 1 }).total;
  check('периоды: 20 + 20', p1Count === 20 && p2Count === 20, `p1=${p1Count}, p2=${p2Count}`);

  // ------------------------------------------------------------ вопросы + сид
  section('базовые вопросы (сид)');
  const seeded = seedBaseQuestions(db);
  check('22 базовых вопроса засеяно', seeded.created === 22, `created=${seeded.created}`);
  const baseQuestions = questionsDb
    .listQuestions(db, { layer: 'base' })
    .map((q) => questionsDb.getQuestionWithItems(db, q.id));
  check('у каждого базового вопроса ровно 1 item', baseQuestions.every((q) => q.items.length === 1));

  // --------------------------------------------------------- фейковые аннотации
  section('фейковые аннотации (напрямую через core/db)');
  const sentimentOf = (tag, rating) => {
    if (tag === 'praise') return 'positive';
    if (tag === 'neutral') return 'neutral';
    if (tag === 'auth' && rating === 3) return 'mixed';
    return 'negative';
  };
  const severityOf = (tag, rating) => {
    if (tag === 'auth') return rating === 3 ? 2 : 3;
    if (tag === 'pay') return 2;
    if (tag === 'battery') return 2;
    return 0;
  };

  let annotationCount = 0;
  const allReviews = db.prepare('SELECT id, text_hash, rating FROM reviews ORDER BY id').all();
  const reviewTag = new Map();
  for (const period of ['p1', 'p2']) {
    for (const tag of ['auth', 'pay', 'battery', 'praise', 'neutral']) {
      for (const r of inserted[tag][period]) reviewTag.set(r.id, { tag, rating: r.rating, lowConfidence: r.lowConfidence });
    }
  }
  for (const review of allReviews) {
    const meta = reviewTag.get(review.id) || { tag: 'neutral', rating: 3, lowConfidence: false };
    for (const q of baseQuestions) {
      const item = q.items[0];
      let valueJson;
      let confidence;
      if (q.key === 'sentiment') {
        valueJson = { choice: sentimentOf(meta.tag, meta.rating) };
        confidence = 0.9;
      } else if (q.key === 'severity') {
        valueJson = { score: severityOf(meta.tag, meta.rating) };
        confidence = 0.88;
      } else if (q.key === 'intent-bug' && ['auth', 'pay', 'battery'].includes(meta.tag)) {
        // жалобы на вход/оплату/батарею — это ещё и жалобы «что-то не работает»
        valueJson = { noul: 0.9 };
        confidence = 0.9;
      } else if (q.key === TAG_DOMAIN[meta.tag]) {
        valueJson = { noul: 0.96 };
        confidence = meta.lowConfidence ? 0.55 : 0.95; // один отзыв ниже минималки 0.6
      } else {
        valueJson = { noul: 0.03 };
        confidence = 0.94;
      }
      annotationsDb.upsertAnnotation(db, {
        review_id: review.id,
        question_id: q.id,
        item_key: item.item_key,
        item_version: q.version,
        text_hash: review.text_hash,
        model: 'diffusiongemma-jev',
        model_role: 'primary',
        value_json: valueJson,
        confidence,
        validated: 1,
        request_id: 'test-req',
        elapsed_ms: 42,
        cost: 0.000008,
      });
      annotationCount += 1;
    }
  }
  check('880 аннотаций (40 × 22)', annotationCount === 880, `вставлено ${annotationCount}`);
  check('getActualAnnotations: 22 актуальные у первого отзыва',
    annotationsDb.getActualAnnotations(db, allReviews[0].id).length === 22);

  // gold-метки по domain-auth: одна совпадает, одна нет → precision 0.5
  const authQ = baseQuestions.find((q) => q.key === 'domain-auth');
  goldDb.setGoldLabel(db, inserted.auth.p1[0].id, authQ.id, 'true', 'test');
  goldDb.setGoldLabel(db, inserted.auth.p1[1].id, authQ.id, 'false', 'test');
  check('gold precision по domain-auth = 0.5',
    goldDb.precisionPerQuestion(db)[0].precision === 0.5);

  // --------------------------------------------------------------- getReviews
  section('QueryApi.getReviews');
  const gr1 = query.getReviews(db, {
    app_key: 'app-a', stores: ['google_play'], dateFrom: P1.from, dateTo: P1.to, ratings: [1, 2], limit: 5,
  });
  check('фильтры app+store+период+оценка: total и обрезка',
    gr1.total >= gr1.rows.length && gr1.rows.length <= 5 && gr1.rows.every((r) => r.app_key === 'app-a' && r.store === 'google_play' && r.rating <= 2 && r.review_date >= '2026-09'),
    `total=${gr1.total}, rows=${gr1.rows.length}`);
  check('total считается по тем же условиям (без limit)',
    query.getReviews(db, { app_key: 'app-a', stores: ['google_play'], dateFrom: P1.from, dateTo: P1.to, ratings: [1, 2], limit: 1, offset: 0 }).total === gr1.total);
  check('author вырезан из ответа (гигиена)', gr1.rows.every((r) => !('author' in r)));
  const grFts = query.getReviews(db, { q: 'батаре', limit: 100 });
  // из 4 battery-текстов слово «батаре» содержат только первые два
  check('FTS (trigram) по подстроке: 2 отзыва со словом «батаре»', grFts.total === 2, `total=${grFts.total}`);
  check('api_version в ответе', gr1.api_version === '1');

  // -------------------------------------------------------------- getCoverage
  section('QueryApi.getCoverage');
  const cov = query.getCoverage(db, { apps: ['app-a', 'app-b'], dateFrom: P1.from, dateTo: P1.to });
  const covSum = cov.rows.reduce((s, r) => s + r.scanned, 0);
  check('6 строк app×store, сумма scanned = 20', cov.rows.length === 6 && covSum === 20,
    `строк=${cov.rows.length}, scanned=${covSum}`);
  check('размечено = просмотрено (все аннотированы)',
    cov.rows.every((r) => r.annotated === r.scanned));
  const rowGpA = cov.rows.find((r) => r.app_key === 'app-a' && r.store === 'google_play');
  const rowRs = cov.rows.find((r) => r.store === 'rustore');
  check('store_total из sync_state («всего в сторе»)', rowGpA && rowGpA.store_total === 1500,
    `app-a/google_play=${rowGpA && rowGpA.store_total}`);
  check('store_total = null, если sync_state нет', cov.rows.some((r) => r.store_total === null),
    `rustore=${rowRs && rowRs.store_total}`);

  // ----------------------------------------------------------- getQuestionStats
  section('QueryApi.getQuestionStats');
  const qs = query.getQuestionStats(db);
  const qsAuth = qs.questions.find((q) => q.question_key === 'domain-auth');
  const qsSent = qs.questions.find((q) => q.question_key === 'sentiment');
  check('все 22 вопроса в статистике', qs.questions.length === 22);
  check('domain-auth: размечено 40, needs_human 1 (conf 0.55 < 0.6)',
    qsAuth.annotated === 40 && qsAuth.needs_human === 1, `annotated=${qsAuth.annotated}, needs=${qsAuth.needs_human}`);
  check('confidence-гистограмма: у domain-auth есть 0.85-0.95 и 0.5-0.7 (conf 0.55)',
    qsAuth.confidence['0.85-0.95'] > 0 && qsAuth.confidence['0.5-0.7'] === 1 && qsAuth.confidence['<0.5'] === 0,
    JSON.stringify(qsAuth.confidence));
  check('confidence_levels: 95+ = >=0.95, 40-/20- нули, 80+ ≥ 95+ (domain-auth)',
    qsAuth.confidence_levels['95+'] === qsAuth.confidence['>=0.95']
    && qsAuth.confidence_levels['40-'] === 0 && qsAuth.confidence_levels['20-'] === 0
    && qsAuth.confidence_levels['80+'] >= qsAuth.confidence_levels['95+']
    && qsAuth.confidence_levels['60+'] >= qsAuth.confidence_levels['80+'],
    JSON.stringify(qsAuth.confidence_levels));
  const qsSentLv = qs.questions.find((q) => q.question_key === 'sentiment').confidence_levels;
  check('confidence_levels: у sentiment все 40 аннотаций в 80+/60+, низов нет (все conf 0.9)',
    qsSentLv['95+'] === 0 && qsSentLv['80+'] === 40 && qsSentLv['60+'] === 40 && qsSentLv['40-'] === 0 && qsSentLv['20-'] === 0,
    JSON.stringify(qsSentLv));
  check('gold в статистике: precision 0.5', qsAuth.gold && qsAuth.gold.precision === 0.5);
  check('у sentiment нет gold', qsSent.gold === null);

  // ------------------------------------------------------------- getTopicStats
  section('QueryApi.getTopicStats (период 2)');
  const ts = query.getTopicStats(db, {
    apps: ['app-a', 'app-b'],
    question_ids: ['domain-auth', 'domain-payments', 'sentiment', 'severity'],
    dateFrom: P2.from, dateTo: P2.to,
  });
  const t = (key) => ts.questions.find((q) => q.question_key === key);
  check('total области = 20', ts.total === 20);
  check('domain-auth: count 4, share 0.2, {yes:4,no:16}',
    t('domain-auth').count === 4 && t('domain-auth').share === 0.2
    && t('domain-auth').distribution.yes === 4 && t('domain-auth').distribution.no === 16);
  check('domain-auth: сентимент triggered — 4 negative',
    t('domain-auth').sentiment.negative === 4 && t('domain-auth').sentiment.positive === 0);
  check('domain-payments: count 5, share 0.25', t('domain-payments').count === 5 && t('domain-payments').share === 0.25);
  check('sentiment (choice): распределение {neg:9, pos:7, neu:4}',
    t('sentiment').distribution.negative === 9 && t('sentiment').distribution.positive === 7
    && t('sentiment').distribution.neutral === 4);
  check('severity (score): count 9 (score≥1), mean 1.1 (по всем 20), histogram {0:11, 2:5, 3:4}',
    t('severity').count === 9 && t('severity').distribution.mean === 1.1
    && t('severity').distribution.histogram['0'] === 11
    && t('severity').distribution.histogram['2'] === 5 && t('severity').distribution.histogram['3'] === 4);

  const tsPos = query.getTopicStats(db, {
    apps: ['app-a', 'app-b'], question_ids: ['domain-auth'], dateFrom: P2.from, dateTo: P2.to, sentiment: 'positive',
  });
  check('фильтр sentiment=positive: domain-auth count 0, total 7',
    tsPos.total === 7 && tsPos.questions[0].count === 0, `total=${tsPos.total}`);

  console.log('\n  фрагмент getTopicStats (период 2):');
  for (const q of ts.questions) {
    console.log(
      `  ${q.question_key.padEnd(18)} count=${String(q.count).padStart(2)} share=${(q.share ?? 0).toFixed(2)} ` +
      `dist=${JSON.stringify(q.distribution)} sentiment=neg:${q.sentiment.negative}/pos:${q.sentiment.positive}`
    );
  }

  // ------------------------------------------------------------- getTimeseries
  section('QueryApi.getTimeseries (domain-auth, месяц)');
  const series = query.getTimeseries(db, {
    app_keys: ['app-a', 'app-b'], question_id: 'domain-auth', bucket: 'month',
    dateFrom: '2026-09-01', dateTo: '2026-11-30',
  });
  check('ось бакетов 2026-09..2026-11 (месяц)',
    JSON.stringify(series.buckets) === JSON.stringify(['2026-09', '2026-10', '2026-11']));
  const serA = series.series.find((s) => s.app_key === 'app-a');
  const serB = series.series.find((s) => s.app_key === 'app-b');
  check('app-a points [4,0,3] (динамика count)', JSON.stringify(serA.points) === JSON.stringify([4, 0, 3]));
  check('app-b points [2,0,1]', JSON.stringify(serB.points) === JSON.stringify([2, 0, 1]));
  check('shares: ≈4/13 (округление до 4 знаков) и null в пустом октябре',
    Math.abs(serA.shares[0] - 4 / 13) < 1e-4 && serA.shares[1] === null);
  check('annotated в бакетах: [13,0,13]', JSON.stringify(serA.annotated) === JSON.stringify([13, 0, 13]));

  const seriesWeek = query.getTimeseries(db, { question_id: 'domain-payments', bucket: 'week', dateFrom: P2.from, dateTo: P2.to });
  check('week-бакеты начинаются с понедельника',
    seriesWeek.buckets.length > 0
    && seriesWeek.buckets.every((b) => new Date(`${b}T00:00:00.000Z`).getUTCDay() === 1),
    `бакетов=${seriesWeek.buckets.length}`);

  // fix4 С1: шаг «1 квартал» — бакеты 'YYYY-QN', границы по кварталам
  const seriesQ = query.getTimeseries(db, {
    app_keys: ['app-a', 'app-b'], question_id: 'domain-auth', bucket: 'quarter',
    dateFrom: '2026-09-01', dateTo: '2026-11-30',
  });
  check('quarter: ось 2026-Q3..2026-Q4',
    JSON.stringify(seriesQ.buckets) === JSON.stringify(['2026-Q3', '2026-Q4']),
    JSON.stringify(seriesQ.buckets));
  const qA = seriesQ.series.find((s) => s.app_key === 'app-a');
  const qB = seriesQ.series.find((s) => s.app_key === 'app-b');
  check('quarter: месячные точки склеены в кварталы (app-a [4,3], app-b [2,1])',
    JSON.stringify(qA.points) === JSON.stringify([4, 3]) && JSON.stringify(qB.points) === JSON.stringify([2, 1]),
    `a=${JSON.stringify(qA.points)}, b=${JSON.stringify(qB.points)}`);
  check('quarter: annotated по кварталам [13,13] и bucket в ответе',
    JSON.stringify(qA.annotated) === JSON.stringify([13, 13]) && seriesQ.bucket === 'quarter');
  // квартальная ось без явных дат — считается по крайним отзывам области
  const seriesQAll = query.getTimeseries(db, { question_id: 'domain-auth', bucket: 'quarter' });
  check('quarter без дат: ось от раннего до позднего отзыва',
    seriesQAll.buckets.length === 2 && seriesQAll.buckets[0] === '2026-Q3',
    JSON.stringify(seriesQAll.buckets));
  let qErr = null;
  try { query.getTimeseries(db, { question_id: 'domain-auth', bucket: 'year' }); } catch (e) { qErr = e.message; }
  check('bucket=year по-прежнему отклонён (валидация)', Boolean(qErr) && /quarter/.test(qErr));

  console.log('\n  фрагмент getTimeseries:');
  console.log(`  buckets = ${JSON.stringify(series.buckets)}`);
  console.log(`  app-a   = points:${JSON.stringify(serA.points)} shares:${JSON.stringify(serA.shares)}`);
  console.log(`  app-b   = points:${JSON.stringify(serB.points)} shares:${JSON.stringify(serB.shares)}`);

  // --------------------------------------------------------- getRatingTimeseries
  section('QueryApi.getRatingTimeseries (динамика средней оценки)');
  const rts = query.getRatingTimeseries(db, {
    app_keys: ['app-a', 'app-b'], bucket: 'month',
    dateFrom: '2026-09-01', dateTo: '2026-11-30',
  });
  const rtsAvg = rts.series.find((s) => s.key === 'avg_rating');
  const rtsCnt = rts.series.find((s) => s.key === 'count');
  check('форма результата: buckets + серии avg_rating/count с заголовками',
    Array.isArray(rts.buckets) && rts.series.length === 2
    && rtsAvg.title === 'Средняя оценка' && rtsCnt.title === 'Отзывов'
    && rts.series.every((s) => Array.isArray(s.points) && s.points.length === rts.buckets.length));
  check('месяцы 2026-09..11: count [20,0,20], avg [3.05, null, 2.95]',
    JSON.stringify(rts.buckets) === JSON.stringify(['2026-09', '2026-10', '2026-11'])
    && JSON.stringify(rtsCnt.points) === JSON.stringify([20, 0, 20])
    && JSON.stringify(rtsAvg.points) === JSON.stringify([3.05, null, 2.95]),
    `avg=${JSON.stringify(rtsAvg.points)}, count=${JSON.stringify(rtsCnt.points)}`);
  const rtsDay = query.getRatingTimeseries(db, { bucket: 'day', dateFrom: P2.from, dateTo: P2.to });
  check('day-бакеты: сумма count по ноябрю = 20, avg в 1..5 или null',
    rtsDay.series[1].points.reduce((s, v) => s + v, 0) === 20
    && rtsDay.series[0].points.every((v) => v === null || (v >= 1 && v <= 5)),
    `бакетов=${rtsDay.buckets.length}`);
  const rtsEmpty = query.getRatingTimeseries(db, { bucket: 'day', dateFrom: '2026-10-01', dateTo: '2026-10-31' });
  check('пустой октябрь: ось есть, все count=0 и avg=null',
    rtsEmpty.buckets.length === 31
    && rtsEmpty.series[1].points.every((v) => v === 0)
    && rtsEmpty.series[0].points.every((v) => v === null));
  check('фильтр всё исключает: пустая ось и пустые серии',
    (() => {
      const none = query.getRatingTimeseries(db, { app_keys: ['no-such-app'] });
      return none.buckets.length === 0 && none.series.every((s) => s.points.length === 0);
    })());
  let rtsErr = null;
  try { query.getRatingTimeseries(db, { bucket: 'hour' }); } catch (e) { rtsErr = e.message; }
  check('невалидный bucket → понятная ошибка', Boolean(rtsErr && /bucket/.test(rtsErr)), rtsErr);

  console.log('\n  фрагмент getRatingTimeseries:');
  console.log(`  buckets  = ${JSON.stringify(rts.buckets)}`);
  console.log(`  avg      = ${JSON.stringify(rtsAvg.points)}`);
  console.log(`  count    = ${JSON.stringify(rtsCnt.points)}`);

  // --------------------------------------------------------------- compareApps
  section('QueryApi.compareApps (период 2)');
  const cmp = query.compareApps(db, {
    app_keys: ['app-a', 'app-b'], question_ids: ['domain-auth', 'domain-payments'],
    dateFrom: P2.from, dateTo: P2.to,
  });
  const payQ = cmp.questions.find((q) => q.question_key === 'domain-payments');
  const authCmp = cmp.questions.find((q) => q.question_key === 'domain-auth');
  check('domain-payments: app-a 3, app-b 2',
    payQ.apps.find((a) => a.app_key === 'app-a').count === 3
    && payQ.apps.find((a) => a.app_key === 'app-b').count === 2);
  check('domain-auth: app-a 3, app-b 1',
    authCmp.apps.find((a) => a.app_key === 'app-a').count === 3
    && authCmp.apps.find((a) => a.app_key === 'app-b').count === 1);
  console.log('\n  фрагмент compareApps (для сгруппированных баров):');
  for (const q of cmp.questions) {
    console.log(`  ${q.question_key}: ` + q.apps.map((a) => `${a.app_key}={count:${a.count}, share:${a.share}}`).join(' '));
  }

  // ---------------------------------------------------------- getQuestionExamples
  section('QueryApi.getQuestionExamples (app-a, период 2)');
  const ex = query.getQuestionExamples(db, {
    app_keys: ['app-a'], question_ids: ['domain-auth', 'domain-payments'],
    dateFrom: P2.from, dateTo: P2.to,
  });
  const exAuth = ex.groups.find((g) => g.question_key === 'domain-auth');
  const exPay = ex.groups.find((g) => g.question_key === 'domain-payments');
  check('группы по обоим вопросам, total = срабатываниям compareApps',
    ex.groups.length === 2 && exAuth.total === 3 && exPay.total === 3);
  check('rows: максимум 6, все из app-a, без author, с sentiment (гигиена §9)',
    exAuth.rows.length <= 6
    && exAuth.rows.every((r) => r.app_key === 'app-a' && r.author === undefined && 'sentiment' in r));
  check('фильтр по сентименту: позитивных срабатываний domain-auth в периоде 2 нет',
    query.getQuestionExamples(db, {
      app_keys: ['app-a'], question_ids: ['domain-auth'],
      dateFrom: P2.from, dateTo: P2.to, sentiment: 'positive',
    }).groups[0].total === 0);

  // ---------------------------------------------------------- подборка S1 (p1)
  section('подборка: createSelection → matchSelection');
  const sel = selection.createSelection(db, {
    name: 'Проблемы входа и оплат',
    question_text: 'На что жалуются люди, у которых проблемы со входом и оплатами?',
    params: {
      apps: ['app-a', 'app-b'], stores: [], dateFrom: P1.from, dateTo: P2.from === P2.from ? P1.to : P1.to,
      ratings: [], keywords: [], questions: ['domain-auth', 'domain-payments'],
      match: 'any', // историческая семантика ИЛИ — воспроизводимость старых подборок
    },
  });
  check('подборка создана с api_version 1 и каноническими params',
    sel.api_version === '1' && sel.params.questions.length === 2 && typeof sel.params.questions[0] === 'number'
    && sel.params.question_keys[0] === 'domain-auth',
    `questions=${JSON.stringify(sel.params.questions)}`);
  check('дефолт нового createSelection — режим И (match=all)',
    selection.createSelection(db, {
      name: 'Дефолт-И', question_text: 'проверка дефолта',
      params: { apps: ['app-a'], questions: ['domain-auth'] },
    }).params.match === 'all', 'match должен быть all');

  const m1 = selection.matchSelection(db, sel.id);
  check('правило: scanned 20, matched 6 (только auth за период 1)',
    m1.scanned === 20 && m1.matched.length === 6, `scanned=${m1.scanned}, matched=${m1.matched.length}`);
  const det1 = selection.matchWithDetails(db, sel.id);
  check('инвариант matched ⊆ scanned', det1.matched.every((id) => det1.scannedIds.has(id)));
  const batteryIds = [...inserted.battery.p1, ...inserted.battery.p2].map((r) => r.id);
  check('battery-отзывы не попадают (вопросы не сработали)',
    m1.matched.every((id) => !batteryIds.includes(id)));
  const authP1Ids = inserted.auth.p1.map((r) => r.id);
  check('matched = ровно auth-отзывы периода 1',
    m1.matched.length === authP1Ids.length && m1.matched.every((id) => authP1Ids.includes(id)));

  // Режим И (match=all, дефолт): вопрос сработал по ВСЕМ вопросам подборки.
  // Пересечение считаем по актуальным аннотациям — сверка SQL-ом.
  const selAnd = selection.createSelection(db, {
    name: 'И: auth × payments',
    question_text: 'Отзывы сразу про вход И оплату (пересечение)',
    params: {
      apps: ['app-a', 'app-b'], stores: [], dateFrom: P1.from, dateTo: P1.to,
      ratings: [], keywords: [], questions: ['domain-auth', 'domain-payments'],
    },
  });
  check('режим И сохранён в params', selAnd.params.match === 'all');
  const mAnd = selection.matchSelection(db, selAnd.id);
  const bothQids = db.prepare(
    "SELECT GROUP_CONCAT(id) AS ids FROM questions WHERE key IN ('domain-auth','domain-payments')"
  ).get().ids;
  const bothIds = db.prepare(
    `SELECT review_id, COUNT(DISTINCT question_id) AS nq FROM annotations
     WHERE question_id IN (${bothQids}) AND json_extract(value_json, '$.noul') >= 0.5
     GROUP BY review_id HAVING nq = 2`
  ).all().map((r) => r.review_id);
  const scopeBoth = new Set([...inserted.auth.p1, ...inserted.pay.p1]
    .map((r) => r.id));
  const expectedAnd = bothIds.filter((id) => scopeBoth.has(id));
  check('И: matched = пересечение (SQL-сверка)',
    mAnd.matched.length === expectedAnd.length
    && mAnd.matched.every((id) => expectedAnd.includes(id)),
    `matched=${mAnd.matched.length}, expected=${expectedAnd.length}`);
  check('И строго уже, чем ИЛИ (либо равен, если пересечение = объединение)',
    mAnd.matched.length <= m1.matched.length, `and=${mAnd.matched.length}, any=${m1.matched.length}`);

  // ------------------------------------------------------------ превью до прогона
  section('превью до прогона (in/out с «почему»)');
  const prev = selection.previewSelection(db, sel.id, { inLimit: 3, outLimit: 3 });
  check('превью: 3 in / 3 out, счётчики совпадают с matchSelection',
    prev.in.length === 3 && prev.out.length === 3 && prev.matched === 6 && prev.scanned === 20);
  check('у in-примеров есть why с domain-auth: да',
    prev.in.every((c) => c.why.some((w) => w.startsWith('domain-auth: да'))));
  check('у out-примеров почему-строки тоже есть', prev.out.every((c) => c.why.length >= 2));
  check('author в превью не отдаётся', [...prev.in, ...prev.out].every((c) => !('author' in c)));

  // fix4 С3: лимиты и длина текста из opts (живой счётчик шлёт 0/0)
  const prevLive = selection.previewSelection(db, sel.id, { inLimit: 0, outLimit: 0 });
  check('превью с inLimit:0/outLimit:0: карточек нет, счётчики живые',
    prevLive.in.length === 0 && prevLive.out.length === 0
    && prevLive.matched === 6 && prevLive.scanned === 20);
  const prevShort = selection.previewSelection(db, sel.id, { inLimit: 1, outLimit: 1, textLimit: 10 });
  check('textLimit: тело карточки обрезано до 10 символов',
    prevShort.in[0].body.length <= 10 && prevShort.out[0].body.length <= 10);
  const prevFull = selection.previewSelection(db, sel.id, { inLimit: 1, outLimit: 0, textLimit: null });
  const fullBody = db.prepare('SELECT body FROM reviews WHERE id = ?').get(prevFull.in[0].review_id).body;
  check('textLimit:null → полное тело без обрезки',
    prevFull.in[0].body === fullBody && fullBody.length > 0);
  console.log('\n  ПОПАЛИ (первые 2):');
  for (const c of prev.in.slice(0, 2)) {
    console.log(`   #${c.review_id} [${c.app_key}/${c.store} ${c.rating}★] ${c.body.slice(0, 60)}…`);
    for (const w of c.why) console.log(`      · ${w}`);
  }
  console.log('  ЗА БОРТОМ (первые 2):');
  for (const c of prev.out.slice(0, 2)) {
    console.log(`   #${c.review_id} [${c.app_key}/${c.store} ${c.rating}★] ${c.body.slice(0, 60)}…`);
    for (const w of c.why) console.log(`      · ${w}`);
  }

  // ------------------------------------------------------------------ overrides
  section('overrides include/exclude');
  const excludeId = m1.matched[0];
  const includeId = inserted.pay.p2[0].id; // отзыв периода 2 — вне области p1
  selectionsDb.updateSelection(db, sel.id, { overrides_json: { include: [includeId], exclude: [excludeId] } });
  const m2 = selection.matchSelection(db, sel.id);
  check('exclude убирает, include добавляет вне области',
    !m2.matched.includes(excludeId) && m2.matched.includes(includeId) && m2.matched.length === 6,
    `matched=${m2.matched.length}`);
  check('scanned вырос до 21 (область + include), matched ⊆ scanned',
    m2.scanned === 21 && m2.matched.length <= m2.scanned);
  selectionsDb.updateSelection(db, sel.id, { overrides_json: { include: [], exclude: [] } });
  check('сброс overrides возвращает исходное правило', selection.matchSelection(db, sel.id).matched.length === 6);

  // ------------------------------------------------------------------- прогон 1
  section('прогон 1 (skip_quotes: offline)');
  const run1 = await selection.runSelection(db, sel.id, { skip_quotes: true });
  check('прогон 1: matched 6 / scanned 20, quotes skipped',
    run1.matched_count === 6 && run1.scanned_count === 20 && run1.quotes.skipped === true,
    `run_id=${run1.run_id}`);
  const run1Row = db.prepare('SELECT * FROM selection_runs WHERE id = ?').get(run1.run_id);
  check('счётчики и матчи записаны в БД',
    run1Row.matched_count === 6 && run1Row.scanned_count === 20
    && db.prepare('SELECT COUNT(*) AS n FROM selection_matches WHERE run_id = ?').get(run1.run_id).n === 6);

  // цитаты для прогона 1 — вручную (extractQuotes не зовём: оффлайн)
  dbQuotes.saveQuotes(db, [
    { review_id: m1.matched[0], question_id: authQ.id, run_id: run1.run_id, quote: 'смс с кодом не приходит', validated: 1, model: 'deepseek-v4-flash' },
    { review_id: m1.matched[1], question_id: authQ.id, run_id: run1.run_id, quote: 'не могу войти в аккаунт', validated: 1, model: 'deepseek-v4-flash' },
  ]);
  const qRun = query.getQuotesForRun(db, run1.run_id);
  check('getQuotesForRun: 2 цитаты с app_name и review_url',
    qRun.length === 2 && qRun.every((q) => q.app_name && q.review_url && q.quote));
  const qRev = query.getQuotesForReviews(db, [m1.matched[0]], { question_id: authQ.id });
  check('getQuotesForReviews: 1 цитата по review_id+question', qRev.length === 1 && qRev[0].review_id === m1.matched[0]);

  // --------------------------------------------------------------- ts_code/FTS
  section('ts_code и ключевые слова');
  const selTs = selection.createSelection(db, {
    name: 'Вход, только низкие оценки',
    question_text: 'Проблемы входа у недовольных (оценка ≤ 2)',
    params: { apps: ['app-a', 'app-b'], dateFrom: P1.from, dateTo: P1.to, questions: ['domain-auth', 'domain-payments'], match: 'any' },
    ts_code: 'return review.rating <= 2;',
  });
  const mTs = selection.matchSelection(db, selTs.id);
  check('ts_code сужает правило: 5 из 6 (один auth с 3★ отсеян)',
    mTs.matched.length === 5 && mTs.matched.every((id) => m1.matched.includes(id) && id !== inserted.auth.p1[5].id),
    `matched=${mTs.matched.length}`);
  const selKw = selection.createSelection(db, {
    name: 'По слову «код»',
    question_text: 'Отзывы, где звучит слово «код»',
    params: { apps: ['app-a', 'app-b'], dateFrom: P1.from, dateTo: P1.to, keywords: ['код'], questions: ['domain-auth'] },
  });
  const mKw = selection.matchSelection(db, selKw.id);
  check('ключевые слова (FTS): scanned 3, matched 3', mKw.scanned === 3 && mKw.matched.length === 3,
    `scanned=${mKw.scanned}`);
  const selErr = selection.createSelection(db, {
    name: 'ts_code с ошибкой',
    question_text: 'Проверка устойчивости к ошибке ts_code',
    params: { apps: ['app-a'], dateFrom: P1.from, dateTo: P1.to, questions: ['domain-auth'] },
    ts_code: 'throw new Error("тест-бомба");',
  });
  const mErr = selection.matchSelection(db, selErr.id);
  // ts_code исполняется ПОВЕРХ params-правила → ошибки по matched-области.
  // В области только app-a (фильтр params.apps): 4 auth-отзыва в P1.
  // (раньше фильтр apps не применялся и область совпадала с 6 auth по обоим
  // приложениям — совпадение, маскировавшее баг; после хотфикса apps→app_keys
  // ожидание скорректировано под заявленную семантику)
  check('ошибка ts_code: matched 0, ts_errors = размеру matched-области',
    mErr.matched.length === 0 && mErr.ts_errors === 4, `ts_errors=${mErr.ts_errors}/${mErr.scanned}`);

  // несовместимый api_version — правило не исполняется
  selectionsDb.updateSelection(db, selTs.id, { api_version: '2' });
  let threw = false;
  try { selection.matchSelection(db, selTs.id); } catch (e) { threw = /api_version/.test(e.message); }
  check('api_version ≠ 1 → отказ исполнения правила', threw);

  // ---------------------------------------- choice/score-вопросы: правило попадания
  section('choice/score-вопросы в правиле (sentiment/severity)');
  // канонизация: варианты валидируются, порог score приводится (имя уровня → число)
  const sentimentQid = db.prepare("SELECT id FROM questions WHERE key = 'sentiment'").get().id;
  const severityQid = db.prepare("SELECT id FROM questions WHERE key = 'severity'").get().id;
  const canonS = selection.canonicalParams(db, {
    apps: ['app-a', 'app-b'], questions: ['sentiment'],
    question_values: { [sentimentQid]: ['negative', 'no-such-variant'] },
  });
  check('question_values: неизвестный вариант отброшен, известный сохранён',
    canonS.question_values[sentimentQid].length === 1 && canonS.question_values[sentimentQid][0] === 'negative');
  let threwScore = false;
  try {
    selection.canonicalParams(db, { apps: ['app-a'], questions: ['severity'], question_scores: { [severityQid]: 9 } });
  } catch (e) { threwScore = /question_scores/.test(e.message); }
  check('question_scores: порог вне 0..3 → ошибка канонизации', threwScore);
  const canonSev = selection.canonicalParams(db, {
    apps: ['app-a', 'app-b'], questions: ['severity'], question_scores: { [severityQid]: 'major' },
  });
  check('question_scores: имя уровня переводится в порог (major → 2)',
    canonSev.question_scores[severityQid] === 2);

  // sentiment БЕЗ вариантов — правило не задано, честный ноль
  const selSent0 = selection.createSelection(db, {
    name: 'Сентимент без правила',
    question_text: 'Ловушка: choice-вопрос без вариантов не должен молча матчить всё',
    params: { apps: ['app-a', 'app-b'], questions: ['sentiment'] },
  });
  const mSent0 = selection.matchSelection(db, selSent0.id);
  const pSent0 = selection.previewSelection(db, selSent0.id);
  check('sentiment без вариантов: matched 0, why честно просит задать правило',
    mSent0.matched.length === 0 && pSent0.out.some((c) => c.why.some((w) => w.includes('правило попадания не задано'))));

  // sentiment = negative: ровно негативные отзывы тестовой базы (9)
  const selSent = selection.createSelection(db, {
    name: 'Негативный тон',
    question_text: 'Отзывы с тональностью negative',
    params: {
      apps: ['app-a', 'app-b'], questions: ['sentiment'],
      question_values: { [sentimentQid]: ['negative'] },
    },
  });
  const mSent = selection.matchSelection(db, selSent.id);
  const pSent = selection.previewSelection(db, selSent.id);
  const negRows = db.prepare(
    "SELECT COUNT(DISTINCT a.review_id) AS n FROM annotations a JOIN questions q ON q.id = a.question_id WHERE q.key = 'sentiment' AND json_extract(a.value_json, '$.choice') = 'negative'"
  ).get().n;
  check('sentiment=negative: matched = числу negative-аннотаций',
    mSent.matched.length === negRows, `matched=${mSent.matched.length}, neg=${negRows}`);
  check('why: «да (вариант «negative»)» у in, «нет» у out',
    pSent.in.every((c) => c.why.some((w) => /sentiment: да .*negative/.test(w)))
    && pSent.out.every((c) => c.why.some((w) => /sentiment: нет/.test(w))));

  // severity: score-порог «≥ major» — 6 auth-жалоб с серьезными проблемами
  const selSev = selection.createSelection(db, {
    name: 'Серьёзные проблемы',
    question_text: 'Серьёзность ≥ major (score-порог)',
    params: {
      apps: ['app-a', 'app-b'], questions: ['severity'],
      question_scores: { [severityQid]: 'major' },
    },
  });
  const mSev = selection.matchSelection(db, selSev.id);
  const pSev = selection.previewSelection(db, selSev.id);
  check('severity ≥ major: matched = отзывы с score ≥ 2 по аннотациям',
    mSev.matched.length > 0
    && mSev.matched.every((id) => {
      const row = db.prepare(
        "SELECT json_extract(value_json,'$.score') AS s FROM annotations WHERE review_id = ? AND question_id = (SELECT id FROM questions WHERE key = 'severity') ORDER BY id DESC LIMIT 1"
      ).get(id);
      return row && Number(row.s) >= 2;
    }),
    `matched=${mSev.matched.length}`);
  check('why по score: правило «≥ 2» показано',
    pSev.in.every((c) => c.why.some((w) => /severity: да .*≥/.test(w))));

  // ------------------- user-вопросы: noul-item с именем домена (код-фикс)
  section("user-вопросы: noul-item = имя домена, не только 'relevant'");
  // живая конвенция БД: у user-вопросов item_key = имя домена (domain-auth, …),
  // а не 'relevant' (исключение — trudnosti-…-v2). Прогнано через полный путь
  // createSelection → matchSelection, т.к. именно он давал matched=0 на live.
  const uq = questionsDb.upsertQuestion(db, {
    key: 'user-auth-domain-item', title: 'Жалобы на вход (user, домен-item)',
    items: [{ item_key: 'domain-auth', jev_type: 'noul', instructions: 'Есть ли жалоба на вход?' }],
  });
  const uqFull = questionsDb.getQuestionWithItems(db, uq.id);
  check("userNoulItemKey: ключ noul-item'а = имя домена",
    selection.userNoulItemKey(uqFull) === 'domain-auth');
  const UQ_ID = 4200; // условный id для юнит-проверок questionHit
  const hitRows = (itemKey, noul) => [{ question_id: UQ_ID, item_key: itemKey, jev_type: 'noul', noul }];
  const domQ = { id: UQ_ID, layer: 'user', items: [{ item_key: 'domain-auth', jev_type: 'noul' }] };
  check('questionHit: домен-item noul=0.5 → да (граница)',
    selection.questionHit(hitRows('domain-auth', 0.5), domQ) === true);
  check('questionHit: домен-item noul=0.49 → нет',
    selection.questionHit(hitRows('domain-auth', 0.49), domQ) === false);
  check("questionHit: чужой item_key ('relevant') аннотации не считается",
    selection.questionHit(hitRows('relevant', 0.9), domQ) === false);

  // annotate: auth-отзывы периода 1 → noul 0.9; один battery → 0.45 (< 0.5)
  const upsertUserAnno = (reviewId, q, itemKey, valueJson, confidence = 0.95) => {
    annotationsDb.upsertAnnotation(db, {
      review_id: reviewId, question_id: q.id, item_key: itemKey, item_version: q.version,
      text_hash: db.prepare('SELECT text_hash FROM reviews WHERE id = ?').get(reviewId).text_hash,
      model: 'diffusiongemma-jev', model_role: 'primary', value_json: valueJson,
      confidence, validated: 1, request_id: 'test-req', elapsed_ms: 42, cost: 0.000008,
    });
  };
  const authP1All = [...inserted.auth.p1];
  for (const r of authP1All) upsertUserAnno(r.id, uqFull, 'domain-auth', { noul: 0.9 });
  const lowRow = inserted.battery.p1[0];
  upsertUserAnno(lowRow.id, uqFull, 'domain-auth', { noul: 0.45 });

  const selUserDom = selection.createSelection(db, {
    name: 'Вход (user-вопрос с домен-item)',
    question_text: 'Жалобы на вход через user-вопрос с item_key=domain-auth',
    params: { apps: ['app-a', 'app-b'], dateFrom: P1.from, dateTo: P1.to, questions: ['user-auth-domain-item'] },
  });
  const mUserDom = selection.matchSelection(db, selUserDom.id);
  check('user-вопрос с домен-item: matched = 6 auth-отзывов (noul ≥ 0.5)',
    mUserDom.matched.length === authP1All.length
    && authP1All.every((r) => mUserDom.matched.includes(r.id)),
    `matched=${mUserDom.matched.length}`);
  check('battery-отзыв с noul=0.45 не попадает', !mUserDom.matched.includes(lowRow.id));

  // trudnosti-кейс ('relevant') не сломан тем же фиксом
  const uqRel = questionsDb.upsertQuestion(db, {
    key: 'user-auth-relevant-item', title: 'Жалобы на вход (user, relevant-item)',
    items: [{ item_key: 'relevant', jev_type: 'noul', instructions: 'Есть ли жалоба на вход?' }],
  });
  const uqRelFull = questionsDb.getQuestionWithItems(db, uqRel.id);
  check("userNoulItemKey: у 'relevant'-вопроса ключ остаётся 'relevant'",
    selection.userNoulItemKey(uqRelFull) === 'relevant');
  for (const r of authP1All) upsertUserAnno(r.id, uqRelFull, 'relevant', { noul: 0.9 });
  const selUserRel = selection.createSelection(db, {
    name: 'Вход (user-вопрос с relevant-item)',
    question_text: 'Жалобы на вход через user-вопрос с item_key=relevant',
    params: { apps: ['app-a', 'app-b'], dateFrom: P1.from, dateTo: P1.to, questions: ['user-auth-relevant-item'] },
  });
  const mUserRel = selection.matchSelection(db, selUserRel.id);
  check("trudnosti-кейс ('relevant'): по-прежнему срабатывает (6 auth)",
    mUserRel.matched.length === 6 && authP1All.every((r) => mUserRel.matched.includes(r.id)),
    `matched=${mUserRel.matched.length}`);

  // сужение question_values у user-вопроса: noul-попадание + choice-фильтр
  const uqTone = questionsDb.upsertQuestion(db, {
    key: 'user-auth-tone', title: 'Жалобы на вход с тоном (user)',
    items: [
      { item_key: 'domain-auth', jev_type: 'noul', instructions: 'Есть ли жалоба на вход?' },
      { item_key: 'tone', jev_type: 'choice', instructions: 'Тон отзыва', criteria_json: { negative: 'негатив', positive: 'позитив' } },
    ],
  });
  const uqToneFull = questionsDb.getQuestionWithItems(db, uqTone.id);
  for (const [idx, r] of authP1All.entries()) {
    upsertUserAnno(r.id, uqToneFull, 'domain-auth', { noul: 0.9 });
    upsertUserAnno(r.id, uqToneFull, 'tone', { choice: idx % 2 === 0 ? 'negative' : 'positive' });
  }
  const selUserNarrow = selection.createSelection(db, {
    name: 'Вход, только негатив (user-сужение)',
    question_text: 'Жалобы на вход с негативным тоном',
    params: {
      apps: ['app-a', 'app-b'], dateFrom: P1.from, dateTo: P1.to, questions: ['user-auth-tone'],
      question_values: { [uqTone.id]: ['negative'] },
    },
  });
  check('question_values у user-вопроса канонизируется (вариант валиден)',
    selUserNarrow.params.question_values[uqTone.id][0] === 'negative');
  const mUserNarrow = selection.matchSelection(db, selUserNarrow.id);
  check('user-сужение: matched = только noul≥0.5 И тон=negative (3 из 6)',
    mUserNarrow.matched.length === 3
    && authP1All.filter((_, idx) => idx % 2 === 0).every((r) => mUserNarrow.matched.includes(r.id)),
    `matched=${mUserNarrow.matched.length}`);

  // base-слой не задет фиксом: базовая подборка из m1 матчится как раньше
  check('base-слой не задет: базовая подборка по-прежнему matched=6',
    selection.matchSelection(db, sel.id).matched.length === 6);

  // деактивируем тестовые user-вопросы: не должны влиять на «все активные
  // вопросы» в последующих проверках (exportCSVReviews и др.)
  for (const key of ['user-auth-domain-item', 'user-auth-relevant-item', 'user-auth-tone']) {
    questionsDb.upsertQuestion(db, { key, title: questionsDb.getQuestionWithItems(db, key).title, active: false });
  }
  check('тестовые user-вопросы деактивированы (не ломают «активные вопросы» ниже)',
    questionsDb.listQuestions(db, { layer: 'user', active: true })
      .every((q) => !q.key.startsWith('user-auth-')));


  // --------------------------------------------------------------- отчёт (run 1)
  section('buildReport (markdown, числа из SQL, без LLM)');
  const md = await report.buildReport(db, run1.run_id, { withLLM: false });
  // P2.10: отчёт обязан проговаривать движок цитат и состав кластеров
  check('отчёт: секция «Состав тем (кластеров)» с режимом И/ИЛИ',
    md.includes('## Состав тем (кластеров)') && /И \(все вопросы\)|ИЛИ \(любой из вопросов\)/.test(md));
  check('отчёт: состав кластеров = вопрос × item с типом пункта',
    /Item/.test(md) && /noul|choice|score/.test(md));
  const mdLines = md.split('\n');
  check('заголовок с вопросом подборки', md.includes('На что жалуются люди, у которых проблемы со входом и оплатами?'));
  check('секции: покрытие / темы / сегменты / цитаты / выводы',
    ['## Покрытие', '## Темы по приложениям', '## Сегменты', '## Топ-цитаты', '## Выводы'].every((s) => md.includes(s)));
  check('покрытие: найдено 6, просмотрено 20', md.includes('**6**') && md.includes('**20**'));
  check('цитаты из quotes с текстом', md.includes('смс с кодом не приходит'));
  check('author в отчёт не утекает (гигиена)', !md.includes('Иван') && !md.includes('Мария'));
  console.log('\n  ---- первые 60 строк отчёта ----');
  for (const line of mdLines.slice(0, 60)) console.log(`  ${line}`);
  console.log('  ---- (всего строк: ' + mdLines.length + ') ----');

  const saved = await report.saveReport(db, run1.run_id);
  check('saveReport: файл в otklik/reports + строка в reports',
    fs.existsSync(saved.path) && /report-run-\d+\.md$/.test(saved.path) && saved.report_id > 0,
    saved.path);
  check('report_path записан в прогон',
    db.prepare('SELECT report_path FROM selection_runs WHERE id = ?').get(run1.run_id).report_path === saved.path);

  // --------------------------------------------------------------------- CSV
  section('exportCSV / exportCSVReviews');
  const csvRes = report.exportCSV(db, run1.run_id);
  const csvLines = csvRes.csv.replace(/^\ufeff/, '').trimEnd().split('\n');
  check('CSV-файл записан в otklik/reports', fs.existsSync(csvRes.path) && /reviews-run-\d+\.csv$/.test(csvRes.path), csvRes.path);
  check('CSV: 7 строк (заголовок + 6 отзывов), колонки вопросов из подборки',
    csvLines.length === 7 && csvLines[0].startsWith('app,store,date,rating,body,url')
    && csvLines[0].endsWith('domain-auth,domain-payments'));
  check('CSV: экранирование кавычек для body с запятыми',
    csvLines.slice(1).some((l) => l.includes('"')) || csvLines.slice(1).some((l) => l.split(',').length >= 7));
  check('CSV: значения вопросов (да/нет)', csvLines.slice(1).some((l) => l.includes(',да,')));
  check('CSV: author не выгружается', !csvRes.csv.includes('Иван'));

  const csvReviews = report.exportCSVReviews(db, { app_key: 'app-a', dateFrom: P2.from, dateTo: P2.to });
  check('exportCSVReviews по фильтрам: total 13, строк 14 (все активные вопросы колонками)',
    csvReviews.total === 13 && csvReviews.csv.trimEnd().split('\n').length === 14
    && csvReviews.csv.split('\n')[0].split(',').length === 6 + 22,
    `total=${csvReviews.total}, колонок=${csvReviews.csv.split('\n')[0].split(',').length}`);

  // ------------------------------------------------------- прогон 2 (период 2)
  section('прогон 2 (период №2) и diffRuns');
  const p2params = selection.canonicalParams(db, {
    apps: ['app-a', 'app-b'], dateFrom: P2.from, dateTo: P2.to, questions: ['domain-auth', 'domain-payments'],
  });
  selectionsDb.updateSelection(db, sel.id, { params_json: p2params });
  const run2 = await selection.runSelection(db, sel.id, { skip_quotes: true });
  check('прогон 2: matched 9 (4 auth + 5 pay) / scanned 20',
    run2.matched_count === 9 && run2.scanned_count === 20, `run_id=${run2.run_id}`);

  const d = selection.diffRuns(db, run1.run_id, run2.run_id);
  check('diff: both 0 (периоды не пересекаются), onlyA 6, onlyB 9',
    d.both.length === 0 && d.onlyA.length === 6 && d.onlyB.length === 9);
  const dAuth = d.themes.find((x) => x.question_key === 'domain-auth');
  const dPay = d.themes.find((x) => x.question_key === 'domain-payments');
  const dBug = d.themes.find((x) => x.question_key === 'intent-bug');
  check('тема domain-auth: 6 → 4, Δ −2, упала, повторяющаяся',
    dAuth.countA === 6 && dAuth.countB === 4 && dAuth.delta === -2 && dAuth.status === 'fell' && dAuth.recurring === true);
  check('тема domain-payments: 0 → 5, новая',
    dPay.countA === 0 && dPay.countB === 5 && dPay.status === 'new' && dPay.recurring === false);
  check('тема intent-bug: 6 → 9, выросла', dBug.countA === 6 && dBug.countB === 9 && dBug.status === 'grew');
  check('статусы на русском для отчёта', dPay.status_ru === 'новая' && dAuth.status_ru === 'упала');

  // fix4 С4: снапшоты правил прогона в ответе diff
  check('diff: params_a/params_b — объекты снапшотов прогона',
    d.params_a && d.params_b && Array.isArray(d.params_a.apps) && d.params_a.apps.includes('app-a'),
    `a.dateFrom=${d.params_a?.dateFrom}, b.dateFrom=${d.params_b?.dateFrom}`);
  check('diff: правила изменились между прогонами → params_match=false',
    d.params_match === false && d.params_a.dateFrom !== d.params_b.dateFrom);
  const runNullSnap = runsDb.createRun(db, selKw.id); // «старый» прогон без снапшота
  const dNull = selection.diffRuns(db, runNullSnap, run2.run_id);
  check('diff: прогон без снапшота → params_a=null и params_match=null («без гарантии»)',
    dNull.params_a === null && dNull.params_b !== null && dNull.params_match === null);

  console.log('\n  diff прогонов — темы (топ-8):');
  console.log('  тема                 было→стало   Δ  статус');
  for (const th of d.themes.slice(0, 8)) {
    console.log(`  ${th.question_key.padEnd(20)} ${String(th.countA).padStart(3)}→${String(th.countB).padStart(3)}      ${String(th.delta).padStart(2)}  ${th.status_ru}`);
  }

  const md2 = await report.buildReport(db, run2.run_id, { withLLM: false, compare_run_id: run1.run_id });
  check('отчёт с диффом: секция «Повторяющиеся vs новые темы»',
    md2.includes('## Повторяющиеся vs новые темы') && md2.includes('domain-payments') && md2.includes('новая'));

  // --------------------------------------------------- автокластеризация тем (P1.8)
  section('автокластеризация: selection themes');
  const th1 = selection.selectionThemes(db, { selection_id: selAnd.id, limit: 5, minCount: 1 });
  check('themes по подборке: total = matched И-подборки', th1.total === mAnd.matched.length, `total=${th1.total}`);
  check('themes: доля каждого кластера ≤ 1, примеры без author',
    th1.clusters.every((c) => c.share <= 1 && c.examples.every((e) => !('author' in e))),
    `кластеров=${th1.clusters.length}`);
  const thRun = selection.selectionThemes(db, { run_id: run1.run_id, limit: 5, minCount: 1 });
  check('themes по прогону: total = matched прогона', thRun.total === run1.matched_count, `total=${thRun.total}`);
  // детерминизм: два вызова — одинаковый порядок
  const th2 = selection.selectionThemes(db, { selection_id: selAnd.id, limit: 5, minCount: 1 });
  check('themes детерминирован: повторы одинаковые',
    JSON.stringify(th2.clusters) === JSON.stringify(th1.clusters));
  let themesErr = null;
  try { selection.selectionThemes(db, {}); } catch (e) { themesErr = e.message; }
  check('themes без id → явная ошибка', Boolean(themesErr));

  // fix4 С5: темы ВИРТУАЛЬНОГО среза (params без selection_id) —
  // воспроизводимость: те же params, что у сохранённой → тот же результат
  const thParams = selection.selectionThemes(db, {
    params: selAnd.params, limit: 5, minCount: 1,
  });
  check('themes виртуального среза: total = matched того же правила',
    thParams.total === mAnd.matched.length && thParams.selection_id === null,
    `total=${thParams.total}, ожидалось ${mAnd.matched.length}`);
  check('themes виртуального среза: кластеры те же, что у сохранённой подборки',
    JSON.stringify(thParams.clusters) === JSON.stringify(th1.clusters));
  let thErr = null;
  try { selection.selectionThemes(db, { params: null }); } catch (e) { thErr = e.message; }
  check('themes без params/run_id/selection_id → явная ошибка', Boolean(thErr));

  // --------------------------------------------------------- джобы (registerHandlers)
  section('джобы: selection_run + report через runner');
  const handlers = { ...selection.registerHandlers(db), ...report.registerHandlers(db) };
  const jobIdRun = jobsDb.enqueueJob(db, 'selection_run', { selection_id: sel.id, skip_quotes: true });
  const jobIdRep = jobsDb.enqueueJob(db, 'report', { run_id: run2.run_id, compare_run_id: run1.run_id });
  const runStats = await runPendingJobs(db, handlers, { once: true });
  check('обе джобы done', runStats.stats.done === 2 && runStats.stats.failed === 0);
  const jRun = db.prepare('SELECT status, progress_done, progress_total FROM jobs WHERE id = ?').get(jobIdRun);
  const jRep = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobIdRep);
  check('selection_run: статус/прогресс записаны', jRun.status === 'done' && jRun.progress_done === 1);
  check('report: статус done', jRep.status === 'done');
  const runsOfSel = db.prepare('SELECT COUNT(*) AS n FROM selection_runs WHERE selection_id = ?').get(sel.id).n;
  const run3 = db.prepare('SELECT id, matched_count, scanned_count FROM selection_runs WHERE selection_id = ? ORDER BY id DESC LIMIT 1').get(sel.id);
  check('прогон 3 создан джобой: 9/20, всего прогонов 3', runsOfSel === 3 && run3.matched_count === 9 && run3.scanned_count === 20);
  const rep2 = db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT 1').get();
  check('отчёт по run 2 с диффом записан джобой report', /report-run-2-vs-1\.md$/.test(rep2.path) && fs.existsSync(rep2.path), rep2.path);

  // fix4 С4: одинаковые правила → params_match=true (прогон 3 джобой,
  // создан после обновления params на период 2 — те же правила, что run 2)
  const dSame = selection.diffRuns(db, run2.run_id, run3.id);
  check('diff: одинаковые снапшоты правил → params_match=true',
    dSame.params_match === true && dSame.params_a.dateFrom === dSame.params_b.dateFrom);

  // --------------------------------------------------------------------- итог
  section('итог');
  const reportsList = require('../db/reports').listReports(db);
  check('реестр reports: 3 файла (md, csv, md+diff)', reportsList.length === 3,
    reportsList.map((r) => r.kind).join(','));
  check('API_VERSION экспортирован', query.API_VERSION === '1' && selection.API_VERSION === '1');

  db.close();
  console.log(`\n== ИТОГ: ${failed ? 'FAIL' : 'ОК'} — успешно ${passed}, провалено ${failed} ==`);
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.error('\n== ИТОГ: FAIL — непредвиденная ошибка ==');
  console.error(err);
  process.exitCode = 1;
});
