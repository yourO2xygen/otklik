'use strict';
// core/agent/index.js — Node-библиотека скилла «Отклик» для агентских скриптов
// (замена python/otklik: один Node-скрипт вместо одного Python-скрипта).
//
// Быстрый старт (агент пишет один скрипт и получает готовый результат):
//
//     const otk = require('<корень>/core/agent');
//
//     const s = otk.snapshot();         // 1. полная картина данных
//     console.log(otk.brief(s));
//
//     // 2. (если нужно) свежие данные и разметка — долгие операции:
//     // await otk.sync({ all_apps: true, pages: 4 });
//     // await otk.profile();           // нужен токен LLM
//
//     // 3. анализ: подборка -> превью -> прогон -> готовый пакет
//     const sel = otk.create_selection({
//       name: 'Вход после смены телефона',
//       question: 'На что жалуются при входе после смены телефона?',
//       apps: ['yandex-music', 'yandex-mail'],
//       questions: ['domain-auth', 'intent-bug'],
//       date_from: '2026-11-01', date_to: '2026-11-28',
//       match: 'all',
//     });
//     console.log(otk.preview_selection({ id: sel.id }));
//     const run = await otk.run_selection({ id: sel.id });   // цитаты — deepseek
//     const pack = otk.analysis_pack({ run_id: run.run_id, themes_text: true });
//     otk.pp(pack);                   // готовые числа + цитаты + ссылки
//
// Разделение труда (главный принцип):
//   читать/считать числа — SQL (числа всегда из БД, без парсинга stdout);
//   мутации — прямые вызовы ядра core/ (скраперы, jev/deepseek-пул, отчёты —
//   одна реализация, мост bridge не нужен: мы уже в Node);
//   факты после мутаций — снова из БД.
//
// Подключения: функции принимают опциональное db (свойство db в опциях) —
// иначе используется «окружающее» соединение (setDb) или лениво открывается
// БД по умолчанию (env OTKLIK_DB > config.json db > <корень>/reviews.db).
// Для тестов/копий: otk.connect(path), otk.setDb(db), otk.createAgent(db).
//
// Требования: Node ≥ 22.5 (node:sqlite), CommonJS, только stdlib, без npm.
// Переменные окружения: OTKLIK_ROOT (корень скилла), OTKLIK_DB (путь к БД).

const agentEnv = require('./env');
const agentState = require('./state');
const agentQuery = require('./query');
const selectionsAgent = require('./selections');
const opsAgent = require('./ops');
const packAgent = require('./pack');
const templatesAgent = require('./templates');

const API_VERSION = agentQuery.API_VERSION;

// Печать объекта как JSON с отступами — для чтения агентом.
function pp(obj, indent = 2) {
  console.log(JSON.stringify(obj, null, indent));
}

// Компактная JSON-строка.
function toJson(obj) {
  return JSON.stringify(obj);
}

// Фабрика с привязанным db — удобно, когда соединение уже открыто
// (тесты, копия БД): const otk = otkLib.createAgent(db); otk.snapshot().
function createAgent(db) {
  const bound = (fn) => (opts = {}) => fn({ ...opts, db });
  return {
    api_version: API_VERSION,
    // состояние
    snapshot: (opts = {}) => agentState.snapshot({ ...opts, db }),
    brief: (snap) => agentState.brief(snap),
    server_status: (opts = {}) => agentState.serverStatus(opts),
    token_status: () => agentState.tokenStatus(),
    jobs: (opts = {}) => agentState.jobs({ ...opts, db }),
    // чтение (QueryApi-зеркало)
    get_reviews: bound(agentQuery.getReviews),
    get_review: bound(agentQuery.getReview),
    get_coverage: bound(agentQuery.getCoverage),
    get_topic_stats: bound(agentQuery.getTopicStats),
    get_timeseries: bound(agentQuery.getTimeseries),
    get_rating_timeseries: bound(agentQuery.getRatingTimeseries),
    compare_apps: bound(agentQuery.compareApps),
    get_question_stats: bound(agentQuery.getQuestionStats),
    get_question_examples: bound(agentQuery.getQuestionExamples),
    get_quotes_for_run: bound(agentQuery.getQuotesForRun),
    get_quotes_for_reviews: bound(agentQuery.getQuotesForReviews),
    get_annotations: bound(agentQuery.getAnnotations),
    actual_annotations: bound(agentQuery.actualAnnotations),
    list_questions: bound(agentQuery.listQuestions),
    list_apps: bound(agentQuery.listApps),
    get_question: bound(agentQuery.getQuestion),
    question_criteria: (q) => agentQuery.questionCriteria(q),
    question_overview: bound(agentQuery.questionOverview),
    question_coverage: bound(agentQuery.questionCoverage),
    // подборки
    create_selection: bound(selectionsAgent.createSelection),
    edit_selection: bound(selectionsAgent.editSelection),
    preview_selection: bound(selectionsAgent.previewSelection),
    run_selection: async (opts = {}) => selectionsAgent.runSelection({ ...opts, db }),
    get_selection: bound(selectionsAgent.getSelection),
    get_run: bound(selectionsAgent.getRun),
    list_selections: bound(selectionsAgent.listSelections),
    run_reviews: bound(selectionsAgent.runReviews),
    diff_counts: bound(selectionsAgent.diffCounts),
    diff_runs: bound(selectionsAgent.diffRuns),
    themes: bound(selectionsAgent.themes),
    // операции (мутации)
    sync: async (opts = {}) => opsAgent.sync({ ...opts, db }),
    profile: async (opts = {}) => opsAgent.profile({ ...opts, db }),
    search_app: (opts = {}) => opsAgent.searchApp(opts),
    add_app: async (opts = {}) => opsAgent.addApp({ ...opts, db }),
    import_reviews: (opts = {}) => opsAgent.importReviews({ ...opts, db }),
    build_report: async (opts = {}) => opsAgent.buildReport({ ...opts, db }),
    export_csv: (opts = {}) => opsAgent.exportCsv({ ...opts, db }),
    export_reviews_csv: (opts = {}) => opsAgent.exportReviewsCsv({ ...opts, db }),
    gold_status: (opts = {}) => opsAgent.goldStatus({ ...opts, db }),
    gold_sample: (opts = {}) => opsAgent.goldSample({ ...opts, db }),
    gold_import: (opts = {}) => opsAgent.goldImport({ ...opts, db }),
    enqueue_profile_job: (opts = {}) => opsAgent.enqueueProfileJob({ ...opts, db }),
    enqueue_selection_run: (opts = {}) => opsAgent.enqueueSelectionRun({ ...opts, db }),
    enqueue_report_job: (opts = {}) => opsAgent.enqueueReportJob({ ...opts, db }),
    enqueue_sync_job: (opts = {}) => opsAgent.enqueueSyncJob({ ...opts, db }),
    run_queued_jobs: async (opts = {}) => opsAgent.runQueuedJobs({ ...opts, db }),
    dashboard_up: (opts = {}) => opsAgent.dashboardUp(opts),
    dashboard_down: () => opsAgent.dashboardDown(),
    token_set: (token) => opsAgent.tokenSet(token),
    // готовый пакет для ответа
    analysis_pack: bound(packAgent.analysisPack),
    // шаблоны отчётов
    templates: (opts = {}) => templatesAgent.templates(opts),
    // утилиты
    q: agentEnv.q,
    one: agentEnv.one,
    scalar: agentEnv.scalar,
    pp,
    to_json: toJson,
  };
}

module.exports = {
  API_VERSION,
  // подключение / окружение
  ROOT: agentEnv.ROOT,
  find_root: agentEnv.findRoot,
  db_path: agentEnv.dbPath,
  connect: agentEnv.connect,
  set_db: agentEnv.setDb,
  close_db: agentEnv.closeDb,
  createAgent,
  OtklikError: agentEnv.OtklikError,
  // состояние
  snapshot: agentState.snapshot,
  brief: agentState.brief,
  server_status: agentState.serverStatus,
  token_status: agentState.tokenStatus,
  jobs: agentState.jobs,
  // чтение (QueryApi-зеркало, api_version '1')
  get_reviews: agentQuery.getReviews,
  get_review: agentQuery.getReview,
  get_coverage: agentQuery.getCoverage,
  get_topic_stats: agentQuery.getTopicStats,
  get_timeseries: agentQuery.getTimeseries,
  get_rating_timeseries: agentQuery.getRatingTimeseries,
  compare_apps: agentQuery.compareApps,
  get_question_stats: agentQuery.getQuestionStats,
  get_question_examples: agentQuery.getQuestionExamples,
  get_quotes_for_run: agentQuery.getQuotesForRun,
  get_quotes_for_reviews: agentQuery.getQuotesForReviews,
  get_annotations: agentQuery.getAnnotations,
  actual_annotations: agentQuery.actualAnnotations,
  list_questions: agentQuery.listQuestions,
  list_apps: agentQuery.listApps,
  get_question: agentQuery.getQuestion,
  question_criteria: agentQuery.questionCriteria,
  question_overview: agentQuery.questionOverview,
  question_coverage: agentQuery.questionCoverage,
  // строительные блоки (сырой SQL-путь агента)
  q: agentEnv.q,
  one: agentEnv.one,
  scalar: agentEnv.scalar,
  is_triggered: agentQuery.isTriggered,
  distribution: agentQuery.distribution,
  resolve_questions: agentQuery.resolveQuestions,
  // подборки
  create_selection: selectionsAgent.createSelection,
  edit_selection: selectionsAgent.editSelection,
  preview_selection: selectionsAgent.previewSelection,
  run_selection: selectionsAgent.runSelection,
  get_selection: selectionsAgent.getSelection,
  get_run: selectionsAgent.getRun,
  list_selections: selectionsAgent.listSelections,
  run_reviews: selectionsAgent.runReviews,
  diff_counts: selectionsAgent.diffCounts,
  diff_runs: selectionsAgent.diffRuns,
  themes: selectionsAgent.themes,
  // операции (мутации — прямые вызовы ядра core/)
  sync: opsAgent.sync,
  profile: opsAgent.profile,
  search_app: opsAgent.searchApp,
  add_app: opsAgent.addApp,
  import_reviews: opsAgent.importReviews,
  build_report: opsAgent.buildReport,
  export_csv: opsAgent.exportCsv,
  export_reviews_csv: opsAgent.exportReviewsCsv,
  gold_status: opsAgent.goldStatus,
  gold_sample: opsAgent.goldSample,
  gold_import: opsAgent.goldImport,
  enqueue_profile_job: opsAgent.enqueueProfileJob,
  enqueue_selection_run: opsAgent.enqueueSelectionRun,
  enqueue_report_job: opsAgent.enqueueReportJob,
  enqueue_sync_job: opsAgent.enqueueSyncJob,
  run_queued_jobs: opsAgent.runQueuedJobs,
  dashboard_up: opsAgent.dashboardUp,
  dashboard_down: opsAgent.dashboardDown,
  token_set: opsAgent.tokenSet,
  // готовый пакет для ответа
  analysis_pack: packAgent.analysisPack,
  // шаблоны отчётов
  templates: templatesAgent.templates,
  // утилиты печати
  pp,
  to_json: toJson,
};
