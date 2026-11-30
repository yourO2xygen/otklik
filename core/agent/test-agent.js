#!/usr/bin/env node
'use strict';
// Офлайн-тест Node-библиотеки скилла (core/agent) — замена python/test_otklik.py.
//
// База создаётся node-ядром (та же схема + 22 базовых вопроса), в неё кладётся
// синтетический корпус — и проверяется семантика зеркал QueryApi, форматы
// ответов и мутации без сети (создание подборки, превью, прогон с
// skip_quotes, постановка джобы, отчёт, CSV, gold-выборка). Сеть и LLM не
// вызываются; цитаты/разметка — только оффлайн-пути.
//
// Запуск:
//     node core/agent/test-agent.js          # офлайн-тесты (временная БД)
//     node core/agent/test-agent.js --real   # += чтение реальной reviews.db (READ-ONLY, без мутаций)

const fs = require('node:fs');
const path = require('node:path');

const DB_PATH = '/tmp/opencode/test-agent.sqlite';
const REPORTS_DIR = '/tmp/opencode/test-agent-reports';
const TMP_ROOT = '/tmp/opencode/test-agent-root';
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
fs.rmSync(REPORTS_DIR, { recursive: true, force: true });
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true }); // корень «скилла» без pid-файла: server не запущен

const { openDb } = require('../db');
const { seedBaseQuestions } = require('../annotate/base-questions');
const { textHash } = require('../db/normalize');
const coreQuery = require('../query');

const otk = require('./index');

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
  console.log(`\n== ${title}`);
}

// Сравнение без учета прототипов строк node:sqlite (null prototype).
const jsonEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- фикстура (зеркало python/test_otklik.py::seed_fixture) ------------------------

const db = openDb(DB_PATH);
const a = otk.createAgent(db); // привязанный API — как otk.<fn> в python

function seedFixture() {
  const now = '2026-11-29T00:00:00.000Z';
  const insApp = db.prepare(
    'INSERT INTO apps (app_key, name, source_mode, is_default, added_at) VALUES (?,?,?,?,?)'
  );
  insApp.run('test-a', 'Приложение А', 'auto', 0, now);
  insApp.run('test-b', 'Приложение Б', 'auto', 0, now);
  const insBind = db.prepare('INSERT INTO app_store_ids (app_key, store, store_app_id) VALUES (?,?,?)');
  insBind.run('test-a', 'google_play', 'a.gp');
  insBind.run('test-a', 'app_store', '111');
  insBind.run('test-b', 'google_play', 'b.gp');

  const reviews = [
    [1, 'test-a', 'google_play', 1, 'Не приходит код при входе после смены телефона', '2026-11-20T10:00:00Z'],
    [2, 'test-a', 'google_play', 2, 'Приложение жрёт батарею, телефон греется', '2026-11-21T10:00:00Z'],
    [3, 'test-a', 'app_store', 5, 'Лучшее приложение, всё работает', '2026-11-22T10:00:00Z'],
    [4, 'test-b', 'google_play', 3, 'Платёж не проходит второй раз за месяц', '2026-11-23T10:00:00Z'],
    [5, 'test-b', 'google_play', 4, 'Обновление хорошее, но добавьте тему', '2026-11-24T10:00:00Z'],
  ];
  const insRev = db.prepare(
    `INSERT INTO reviews (id, store, app_key, store_review_id, source, rating, body,
                          review_date, is_edited, is_rating_only, text_hash,
                          first_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const [rid, app, store, rating, body, date] of reviews) {
    insRev.run(rid, store, app, `r${rid}`, 'test', rating, body, date, 0, 0, textHash(body), now, now);
  }

  const qid = db.prepare("SELECT id FROM questions WHERE key = 'domain-auth'").get().id;
  const sentQ = db.prepare("SELECT id FROM questions WHERE key = 'sentiment'").get().id;
  const sevQ = db.prepare("SELECT id FROM questions WHERE key = 'severity'").get().id;
  const staleQ = db.prepare("SELECT id FROM questions WHERE key = 'domain-battery'").get().id;
  const ver = db.prepare('SELECT version FROM questions WHERE id = ?').get(qid).version;
  const itemOf = (q) => db.prepare('SELECT item_key FROM question_items WHERE question_id = ?').get(q).item_key;
  const hashOf = (rid) => db.prepare('SELECT text_hash FROM reviews WHERE id = ?').get(rid).text_hash;

  const insAnno = db.prepare(
    `INSERT INTO annotations (review_id, question_id, item_key, item_version, text_hash,
                              model, model_role, value_json, confidence, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  );
  const anno = (rid, q, itemKey, value, conf = 0.9) =>
    insAnno.run(rid, q, itemKey, ver, hashOf(rid), 'diffusiongemma-jev', 'primary', JSON.stringify(value), conf, now);

  const authItem = itemOf(qid);
  const sentItem = itemOf(sentQ);
  const sevItem = itemOf(sevQ);

  anno(1, qid, authItem, { noul: 0.98 }, 0.98);
  anno(4, qid, authItem, { noul: 0.1 }, 0.8);
  anno(1, sentQ, sentItem, { choice: 'negative' }, 0.95);
  anno(2, sentQ, sentItem, { choice: 'negative' }, 0.9);
  anno(3, sentQ, sentItem, { choice: 'positive' }, 0.97);
  anno(4, sentQ, sentItem, { choice: 'mixed' }, 0.85);
  anno(5, sentQ, sentItem, { choice: 'neutral' }, 0.8);
  anno(2, sevQ, sevItem, { score: 2.0 }, 0.9);

  // дедуп «актуальной» аннотации: fallback свежее primary — должна победить
  // primary; и аннотация с чужим text_hash (текст изменился) не считается
  // актуальной.
  insAnno.run(1, qid, authItem, ver, 'dead-hash', 'deepseek-v4-flash', 'fallback',
    JSON.stringify({ noul: 0.02 }), 0.5, '2026-11-29T12:00:00.000Z'); // свежее primary
  insAnno.run(3, staleQ, itemOf(staleQ), 1, 'dead-hash', 'diffusiongemma-jev', 'primary',
    JSON.stringify({ noul: 0.9 }), 0.9, now); // text_hash не совпал
}

(async () => {
  console.log('== Отклик: тест Node-библиотеки скилла (core/agent, офлайн) ==');
  console.log('БД:', DB_PATH);
  const seeded = seedBaseQuestions(db);
  seedFixture();
  check('фикстура: 22 базовых вопроса + 5 отзывов', seeded.created === 22, `created=${seeded.created}`);

  // --- семантика «тема сработала» -----------------------------------------------
  section('is_triggered (зеркало questionHit-семантики)');
  check('noul >= 0.5', otk.is_triggered({ jev_type: 'noul', noul: 0.5 }) === true);
  check('noul < 0.5', otk.is_triggered({ jev_type: 'noul', noul: 0.49 }) === false);
  check('choice set', otk.is_triggered({ jev_type: 'choice', choice: 'negative' }) === true);
  check('choice none', otk.is_triggered({ jev_type: 'choice', choice: null }) === false);
  check('score >= 1', otk.is_triggered({ jev_type: 'score', score: 1.0 }) === true);
  check('score < 1', otk.is_triggered({ jev_type: 'score', score: 0.9 }) === false);

  // --- state.snapshot --------------------------------------------------------------
  section('state.snapshot');
  const s = a.snapshot({ token_check: false, root: TMP_ROOT });
  const t = s.totals;
  check('apps=2', t.apps === 2);
  check('reviews=5', t.reviews === 5);
  check('annotated_reviews=5', t.annotated_reviews === 5, `получено ${t.annotated_reviews}`);
  check('questions=22', t.questions === 22);
  check('by_store', jsonEq(t.reviews_by_store, { app_store: 1, google_play: 4 }));
  check('annotation_gaps=0', t.annotation_gaps === 0);
  const qs = new Map(s.questions.map((q) => [q.key, q]));
  check('domain-auth annotated=2', qs.get('domain-auth').annotated === 2);
  check('domain-battery annotated=0 (text_hash не совпал)', qs.get('domain-battery').annotated === 0);
  check('sentiment annotated=5', qs.get('sentiment').annotated === 5);
  check('sentiment готово', qs.get('sentiment').status === 'готово');
  check(
    'sentiment values',
    jsonEq(new Set(qs.get('sentiment').items[0].values || []), new Set(['negative', 'positive', 'mixed', 'neutral'])),
  );
  check('severity score_levels', Array.isArray(qs.get('severity').items[0].score_levels));
  check('server not running', s.server.running === false);
  check('brief line', otk.brief(s).includes('Отклик — состояние базы'));
  check('root определён', s.root === otk.ROOT && s.root.endsWith('otklik') === false || s.root.length > 0);
  check('db_size_bytes', typeof s.db_size_bytes === 'number' || s.db_size_bytes === null);

  // --- читатели-зеркала ---------------------------------------------------------------
  section('query зеркала');
  const rv = a.get_reviews({ apps: ['test-a'], limit: 10 });
  check('get_reviews total=3', rv.total === 3);
  check('get_reviews no author', rv.rows.every((r) => !('author' in r)));
  check('get_reviews order desc', rv.rows[0].id === 3);

  const rvCore = coreQuery.getReviews(db, { app_keys: ['test-a'], limit: 10 });
  check('get_reviews == core QueryApi', jsonEq(rv.rows, rvCore.rows) && rv.total === rvCore.total);

  const rv2 = a.get_reviews({ q: '"код"' });
  check('fts q', rv2.total === 1 && rv2.rows[0].id === 1, `total=${rv2.total}`);
  const rv2b = a.get_reviews({ keywords: ['не приходит'] });
  check('fts keywords', rv2b.total === 1);
  const rv3 = a.get_reviews({ ratings: [1, 2] });
  check('ratings filter', rv3.total === 2);
  const rv4 = a.get_reviews({ date_from: '2026-11-23', date_to: '2026-11-24' });
  check('date filter', rv4.total === 2);
  const rv5 = a.get_reviews({ stores: ['app_store'] });
  check('stores filter', rv5.total === 1 && rv5.rows[0].id === 3);
  const rv6 = a.get_reviews({ limit: 2, offset: 1 });
  check('limit/offset', rv6.rows.length === 2 && rv6.offset === 1);
  const rv7 = a.get_reviews({ truncate: 10 });
  check('truncate', rv7.rows.every((r) => r.body.length <= 12));
  check('api_version в ответе', rv.api_version === '1');

  const cov = a.get_coverage({ apps: ['test-a'] });
  const covRows = new Map(cov.rows.map((r) => [r.store, r]));
  check('coverage gp scanned', covRows.get('google_play').scanned === 2);
  check('coverage as scanned', covRows.get('app_store').scanned === 1);
  check('coverage annotated', covRows.get('google_play').annotated === 2);
  check('store_total None', covRows.get('google_play').store_total === null);
  check('coverage period snake_case', 'date_from' in cov.period && 'date_to' in cov.period);

  const ts = a.get_topic_stats({ question_ids: ['sentiment'] });
  const sent = ts.questions.find((q) => q.question_key === 'sentiment');
  check('topic count=5', sent.count === 5);
  check('topic share=1.0', sent.share === 1);
  check('topic distribution', jsonEq(sent.distribution, { negative: 2, positive: 1, mixed: 1, neutral: 1 }));
  check('topic sentiment breakdown', sent.sentiment.negative === 2);
  const tsCore = coreQuery.getTopicStats(db, { question_ids: ['sentiment'] });
  check('topic_stats == core QueryApi (questions)', jsonEq(ts.questions, tsCore.questions));
  check('topic_stats total == core', ts.total === tsCore.total);
  const tsNeg = a.get_topic_stats({ question_ids: ['sentiment'], sentiment: 'negative' });
  check('sentiment filter total=2', tsNeg.total === 2);

  const comp = a.compare_apps({ app_keys: ['test-a', 'test-b'], question_ids: ['sentiment'] });
  const appRow = new Map(comp.questions[0].apps.map((x) => [x.app_key, x]));
  check('compare apps order', jsonEq(comp.apps, ['test-a', 'test-b']));
  check('compare counts', appRow.get('test-a').count === 3 && appRow.get('test-b').count === 2);

  const tser = a.get_timeseries({
    app_keys: ['test-a', 'test-b'], question_id: 'sentiment', bucket: 'day',
    date_from: '2026-11-20', date_to: '2026-11-24',
  });
  check(
    'timeseries buckets',
    jsonEq(tser.buckets, ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24']),
  );
  check('timeseries points=5', tser.series.reduce((s2, x) => s2 + x.points.reduce((p, c) => p + c, 0), 0) === 5);
  check('timeseries period snake_case', 'date_from' in tser.period);
  const tserM = a.get_timeseries({ question_id: 'sentiment', bucket: 'month' });
  check('month bucket', jsonEq(tserM.buckets, ['2026-11']));
  const tserW = a.get_timeseries({ question_id: 'sentiment', bucket: 'week', date_from: '2026-11-16', date_to: '2026-11-24' });
  check('week bucket monday', tserW.buckets[0] === '2026-11-16');
  const tserQ = a.get_timeseries({ question_id: 'sentiment', bucket: 'quarter' });
  check('quarter bucket', jsonEq(tserQ.buckets, ['2026-Q4']));

  const rt = a.get_rating_timeseries({ bucket: 'day', date_from: '2026-11-20', date_to: '2026-11-24' });
  check('rating ts count=5', rt.series[1].points.reduce((p, c) => p + c, 0) === 5);
  check('rating ts avg', rt.series[0].points[0] === 1);

  const qst = a.get_question_stats();
  const qStats = new Map(qst.questions.map((q) => [q.question_key, q]));
  check('qstats domain-auth', qStats.get('domain-auth').annotated === 2);
  check('qstats sentiment', qStats.get('sentiment').annotated === 5);
  check('qstats needs_human=0', qStats.get('domain-auth').needs_human === 0);
  check('qstats confidence buckets', qStats.get('sentiment').confidence['>=0.95'] === 2);

  const ex = a.get_question_examples({ question_ids: ['sentiment'], per_question: 2 });
  check('examples', ex.groups[0].total === 5 && ex.groups[0].rows.length === 2);
  check(
    'examples sentiment attr',
    ['negative', 'positive', 'mixed', 'neutral'].includes(ex.groups[0].rows[0].sentiment),
  );

  const ann = a.get_annotations({ review_id: 1 });
  const auth = ann.filter((x) => x.question_key === 'domain-auth');
  check('annotations of review', auth.length === 1);
  check(
    'primary beats newer fallback',
    auth[0].model_role === 'primary' && auth[0].noul === 0.98,
    `получено ${auth[0].model_role}, noul=${auth[0].noul}`,
  );
  check('get_review', a.get_review({ review_id: 1 }).body.startsWith('Не приходит код'));
  check('get_review no author', !('author' in a.get_review({ review_id: 1 })));
  check('question_criteria', 'values' in otk.question_criteria(a.get_question({ id_or_key: 'sentiment' })));
  check(
    'question_overview',
    a.question_overview({ question: 'domain-auth' }).count === 1
      && Array.isArray(a.question_overview({ question: 'domain-auth' }).examples),
  );

  // --- question_coverage -----------------------------------------------------------------
  section('question_coverage (per-app покрытие вопроса)');
  const qcov = a.question_coverage({ question: 'domain-auth' });
  const qrows = new Map(qcov.rows.map((r) => [r.app_key, r]));
  check('coverage test-a annotated=1', qrows.get('test-a').annotated === 1, JSON.stringify(qrows.get('test-a')));
  check('coverage test-a of=3', qrows.get('test-a').of === 3);
  check('coverage test-a missing=2', qrows.get('test-a').missing === 2);
  check('coverage test-b annotated=1', qrows.get('test-b').annotated === 1);
  check('total_missing=3', qcov.total_missing === 3);
  check('question meta', qcov.question.key === 'domain-auth');
  const qcov2 = a.question_coverage({ question: 'domain-auth', apps: ['test-a'] });
  check('scope apps filter', qcov2.rows.length === 1 && qcov2.rows[0].app_key === 'test-a');

  // --- подборки: читатели на пустых данных ---------------------------------------------------
  section('selection читатели на пустых данных');
  check('diff_counts empty', a.diff_counts({ run_a: 99, run_b: 100 }).both.count === 0);
  check('list_selections empty', a.list_selections().length === 0);
  check('get_run missing', a.get_run({ run_id: 999 }) === null);

  // --- мутации без сети: подборка -> превью -> прогон -> пакет ---------------------------------
  section('мутации: create/preview/run (skip_quotes — без сети)');
  const sel = a.create_selection({
    name: 'Проблемы входа',
    question: 'На что жалуются при входе?',
    apps: ['test-a', 'test-b'],
    questions: ['domain-auth'],
    match: 'all',
  });
  check('create_selection возвращает карточку', sel.id > 0 && sel.name === 'Проблемы входа');
  check('create_selection params канонизированы', jsonEq(sel.params.apps, ['test-a', 'test-b'])
    && jsonEq(sel.params.question_keys, ['domain-auth']) && sel.params.match === 'all');

  const pv = a.preview_selection({ id: sel.id });
  check('preview matched=1 scanned=5', pv.matched === 1 && pv.scanned === 5);
  check('preview in-карточка с why', pv.in.length === 1 && pv.in[0].why.some((l) => l.includes('domain-auth')));
  check('preview out-карточки', pv.out.length > 0 && !('author' in pv.out[0]));

  const run1 = await a.run_selection({ id: sel.id, skip_quotes: true });
  check('run_selection matched=1 scanned=5', run1.matched === 1 && run1.scanned === 5);
  check('run_selection share=0.2', run1.share === 0.2);
  check('run_selection цитаты пропущены', run1.quotes_stage.skipped === true && run1.quotes_count === 0);
  const run2 = await a.run_selection({ id: sel.id, skip_quotes: true });
  check('повторный прогон = новый run_id', run2.run_id > run1.run_id && run2.matched === 1);

  const rr = a.run_reviews({ run_id: run1.run_id });
  check('run_reviews total=1 без author', rr.total === 1 && rr.rows[0].id === 1 && !('author' in rr.rows[0]));

  const dcs = a.diff_counts({ run_a: run1.run_id, run_b: run2.run_id });
  check('diff_counts both=1', dcs.both.count === 1 && dcs.only_a.count === 0 && dcs.only_b.count === 0);
  const drn = a.diff_runs({ run_a: run1.run_id, run_b: run2.run_id });
  check('diff_runs темы есть', Array.isArray(drn.themes) && drn.themes.length >= 1);
  const thm = a.themes({ run_id: run1.run_id });
  check('themes структура', typeof thm.total === 'number' && Array.isArray(thm.clusters));

  // пакет для ответа
  const pack = a.analysis_pack({ run_id: run1.run_id });
  check('pack покрытие', pack.coverage.matched === 1 && pack.coverage.scanned === 5 && pack.coverage.share === 0.2);
  check('pack apps', pack.apps.length === 2 && pack.apps[0].matched + pack.apps[1].matched === 1);
  check(
    'pack topics',
    pack.topics.length === 1 && pack.topics[0].count === 1 && pack.topics[0].of_matched === 1
      && pack.topics[0].sentiment.negative === 1,
  );
  check('pack цитат нет (skip_quotes)', pack.quotes.length === 0);
  const packThemes = a.analysis_pack({ run_id: run1.run_id, themes_text: true });
  check('pack themes_text', packThemes.themes && typeof packThemes.themes.total === 'number');

  // --- мутации без сети: постановка джобы + исполнение очереди --------------------------------
  section('мутации: постановка джоб разметки/прогона + run_queued_jobs');
  const job = a.enqueue_profile_job({ questions: ['sentiment'] });
  check('enqueue_profile_job -> queued', job.type === 'profile' && job.status === 'queued');
  // охват разметки: app → payload.app_key (null/без app = все приложения)
  const jobApp = a.enqueue_profile_job({ questions: ['sentiment'], app: 'app-x' });
  const plApp = JSON.parse(jobApp.payload_json || '{}');
  check('enqueue_profile_job: app → payload.app_key', plApp.app_key === 'app-x');
  db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?")
    .run(new Date().toISOString(), jobApp.id); // отменяем — очередь ниже ждёт done=2
  const sJob = a.enqueue_selection_run({ id: sel.id, skip_quotes: true });
  check('enqueue_selection_run -> queued', sJob.type === 'selection_run' && sJob.status === 'queued');
  const { stats } = await a.run_queued_jobs();
  check('очередь исполнена (done=2)', stats.done === 2 && stats.failed === 0, JSON.stringify(stats));
  const runsAfter = a.get_selection({ id: sel.id }).runs.length;
  check('прогонов стало 3 (2 прямых + 1 из очереди)', runsAfter === 3, `runs=${runsAfter}`);

  // --- мутации без сети: отчёт / CSV / gold ----------------------------------------------------
  section('мутации: build_report / export_csv / export_reviews_csv / gold');
  const lastRunId = db.prepare('SELECT MAX(id) AS m FROM selection_runs').get().m;
  const rep = await a.build_report({ run_id: 'LAST', dir: REPORTS_DIR });
  check('build_report LAST', rep.ok && rep.report.run_id === lastRunId && fs.existsSync(rep.path));
  check('build_report markdown', rep.markdown.includes('# Отчёт по подборке'));
  check('build_report файл в dir', fs.existsSync(path.join(REPORTS_DIR, `report-run-${lastRunId}.md`)));
  const csv = a.export_csv({ run_id: run2.run_id, dir: REPORTS_DIR });
  check('export_csv', csv.ok && csv.rows === 1 && fs.existsSync(csv.path));
  const csvOut = path.join(REPORTS_DIR, 'reviews-out.csv');
  const csvRev = a.export_reviews_csv({ out: csvOut });
  check('export_reviews_csv', csvRev.ok && csvRev.total === 5 && fs.existsSync(csvOut));

  const goldOut = path.join(REPORTS_DIR, 'gold-sample.tsv');
  const gs = a.gold_sample({ questions: ['sentiment'], per: 5, out: goldOut });
  check('gold_sample файл', gs.ok && gs.rows === 5 && fs.existsSync(goldOut));
  const filled = fs.readFileSync(goldOut, 'utf8')
    .split('\n')
    .map((l, i) => (i === 0 ? l : l.replace(/^(\d+\t[^\t]+\t[^\t]+)\t/, '$1\tnegative')))
    .join('\n');
  const goldIn = path.join(REPORTS_DIR, 'gold-filled.tsv');
  fs.writeFileSync(goldIn, filled, 'utf8');
  const gi = a.gold_import({ file: goldIn });
  check('gold_import imported=5', gi.ok && gi.imported === 5, JSON.stringify({ imported: gi.imported, skipped: gi.skipped }));
  check('gold_import precision посчитан', Array.isArray(gi.precision) && gi.precision.length === 1);
  check('gold_status структура', a.gold_status().length === 1 && typeof a.gold_status()[0].precision === 'number');

  // --- templates (шаблоны отчётов/сравнений) ----------------------------------------------------
  section('templates (шаблоны отчётов/сравнений)');
  const tdir = path.join(TMP_ROOT, 'templates');
  fs.mkdirSync(tdir, { recursive: true });
  check('missing dir -> []', jsonEq(otk.templates({ root: path.join(TMP_ROOT, 'nope') }), []));
  fs.writeFileSync(
    path.join(tdir, 'payments-report.md'),
    '---\nname: Жалобы на платежи\nkind: report\nsummary: Срез жалоб на платежи\n' +
      'apps: kinopoisk, spotify\nquestions: domain-payments-v2\nperiod: last-month\n---\n\n# Тело шаблона\nРазделы отчёта...\n',
    'utf8'
  );
  fs.writeFileSync(path.join(tdir, 'broken.md'), '# просто заметка без шапки\n', 'utf8');
  fs.writeFileSync(path.join(tdir, 'README.md'), 'документация папки\n', 'utf8');
  const tpls = otk.templates({ root: TMP_ROOT });
  check('two files listed', tpls.length === 2, JSON.stringify(tpls.map((x) => x.file)));
  const g = tpls.find((x) => x.file === 'payments-report.md');
  check('name parsed', g.name === 'Жалобы на платежи');
  check('kind default/parsed', g.kind === 'report');
  check('apps list', jsonEq(g.apps, ['kinopoisk', 'spotify']));
  check('questions list', jsonEq(g.questions, ['domain-payments-v2']));
  check('period parsed', g.period === 'last-month');
  check('body not read', !otk.to_json(tpls).includes('Тело шаблона'));
  const b = tpls.find((x) => x.file === 'broken.md');
  check('broken flagged', Boolean(b.error));
  check('paths absolute', tpls.every((x) => path.isAbsolute(x.path)));

  // --- окружение/соединения -----------------------------------------------------------------------
  section('окружение: connect/set_db/токен');
  check('connect открывает БД', otk.connect(DB_PATH).prepare('SELECT COUNT(*) c FROM reviews').get().c === 5);
  otk.set_db(db); // «плоский» вызов без db в опциях — окружающее соединение
  const flat = otk.get_question({ id_or_key: 'sentiment' });
  check('flat get_question через set_db', Boolean(flat && flat.items));
  const n = otk.scalar(otk.connect(DB_PATH), 'SELECT COUNT(*) FROM reviews');
  check('scalar helper', typeof n === 'number' && n === 5);
  otk.close_db();
  const tok = otk.token_status();
  check('token_status форма', typeof tok.found === 'boolean' && typeof tok.text === 'string');
  const srv = otk.server_status({ root: TMP_ROOT });
  check('server_status форма', srv.running === false && srv.pid === null);

  // --- чтение реальной reviews.db (--real): READ-ONLY, без мутаций -------------------------------
  if (process.argv.includes('--real')) {
    section('чтение реальной reviews.db (read-only)');
    const real = otk.db_path();
    if (!fs.existsSync(real)) {
      console.log('  пропущено (БД не найдена)');
    } else {
      const ro = otk.connect(null, { readOnly: true });
      const ra = otk.createAgent(ro);
      const rs = ra.snapshot({ token_check: false, root: TMP_ROOT });
      check('real snapshot totals', Number.isInteger(rs.totals.reviews));
      const rrv = ra.get_reviews({ limit: 3 });
      check('real get_reviews', rrv.rows.length <= 3);
      const rqst = ra.get_question_stats();
      check('real qstats', rqst.questions.length > 0);
      const rcov = ra.get_coverage({});
      check('real coverage', Array.isArray(rcov.rows));
      const rsels = ra.list_selections({ limit: 5 });
      check('real selections', Array.isArray(rsels));
      const act = ra.list_questions({ active: true });
      const k = act.length ? act[0].key : 'sentiment';
      const qFlat = otk.set_db(ro) && otk.get_question({ id_or_key: k });
      check('real flat get_question', Boolean(qFlat && qFlat.items));
      const nReal = otk.scalar(ro, 'SELECT COUNT(*) FROM reviews');
      check('real scalar helper', Number.isInteger(nReal) && nReal > 0);
      const qc = ra.question_coverage({ question: k });
      check('real question_coverage', 'rows' in qc && qc.rows.length > 0);
      const selRun = ra.list_selections({ limit: 200 }).find((x) => x.runs && x.runs.length);
      if (selRun) {
        const rpack = ra.analysis_pack({ run_id: selRun.runs[0].id });
        check('real analysis_pack', 'coverage' in rpack && 'topics' in rpack);
      }
      ro.close();
      otk.close_db();
    }
  }

  console.log(`\n== ИТОГ: успешно ${passed}, провалено ${failed} ==`);
  process.exitCode = failed ? 1 : 0;
})().catch((err) => {
  console.error('Фатальная ошибка теста:', err);
  process.exitCode = 1;
});
