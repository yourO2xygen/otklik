'use strict';
// core/agent/query.js — читатели-зеркала python/otklik/query.py поверх
// core/query + core/db (api_version '1'). Числа считает SQL; здесь только
// адаптация фильтров (snake_case) и форм ответов к карте API python/README.
//
// Семантика — ядро core/ (как было продублировано в python/otklik):
// - «актуальная» аннотация = text_hash совпадает с текстом отзыва,
//   primary > fallback, затем свежее (ROW_NUMBER);
// - «тема сработала» (isTriggered): noul >= 0.5; choice — класс проставлен;
//   score >= 1;
// - author из ответов вырезан (гигиена).
//
// Отличия от прямого вызова core/query: фильтры в snake_case (apps,
// date_from/date_to), period в ответах тоже snake_case, у getReviews
// поддержка truncate, у тем — FTS (keywords/q) и ratings в области
// (как было в python-зеркале: loadScopeReviews их умеет, обёртки ядра
// для дашборда их в topic-статистику не прокидывают).

const queryCore = require('../query');
const appsDb = require('../db/apps');
const questionsDb = require('../db/questions');
const goldDb = require('../db/gold');
const reviewsDb = require('../db/reviews');
const { dbOf } = require('./env');

const API_VERSION = queryCore.API_VERSION;

// --- маленькие помощники -----------------------------------------------------------

// Список без пустых; строку «a,b,c» режет по запятой (как CLI-флаги).
function asList(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.filter((x) => x !== null && x !== undefined && String(x).trim() !== '');
  if (typeof v === 'string') {
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [v];
}

const dedup = (seq) => [...new Set(seq)];

// Обрезать строку до n символов с многоточием (компактные примеры).
function trunc(s, n) {
  if (s === null || s === undefined) return null;
  const str = String(s);
  return str.length <= n ? str : `${str.slice(0, n).replace(/\s+$/, '')}…`;
}

// Доля в процентах, 2 знака; total == 0 -> null.
function pct(part, total) {
  if (!total) return null;
  return Math.round((part * 100) / total * 100) / 100;
}

// period core/query ({dateFrom, dateTo}) -> snake_case ({date_from, date_to}).
const periodOf = (dateFrom, dateTo) => ({ date_from: dateFrom ?? null, date_to: dateTo ?? null });

// Даты фильтров в camelCase для ядра.
const dateFilters = ({ date_from, dateTo, dateFrom, date_to } = {}) => ({
  dateFrom: dateFrom ?? date_from ?? null,
  dateTo: dateTo ?? date_to ?? null,
});

// --- «актуальные» аннотации ---------------------------------------------------------

// Плоские актуальные аннотации отзывов (review_ids = null -> все отзывы).
// Дедуп (review, question, item): primary > fallback, затем свежее; + text_hash.
// Значения распакованы: noul/choice/score; + вопрос и item.
function actualAnnotations(opts = {}) {
  const db = dbOf(opts);
  let ids = opts.review_ids === undefined || opts.review_ids === null
    ? db.prepare('SELECT id FROM reviews').all().map((r) => r.id)
    : asList(opts.review_ids);
  ids = dedup(ids.map(Number)).filter((x) => Number.isInteger(x) && x > 0);
  const questionIds = opts.question_ids === undefined || opts.question_ids === null
    ? null
    : dedup(asList(opts.question_ids).map(Number)).filter((x) => Number.isInteger(x) && x > 0);
  return queryCore.loadActualAnnotationsForReviews(db, ids, questionIds);
}

// Группировка плоских аннотаций: review_id -> [строки].
const groupAnnosByReview = (annos) => queryCore.groupAnnosByReview(annos);

// «Тема сработала» (семантика ядра): noul >= 0.5 / choice проставлен / score >= 1.
const isTriggered = (a) => queryCore.isTriggered(a);

// Распределение значений item: noul {yes,no} / choice {класс: n} / score {mean, histogram}.
const distribution = (jevType, rows) => queryCore.distributionOf(jevType, rows);

const emptyDist = (jevType) =>
  jevType === 'noul' ? { yes: 0, no: 0 } : jevType === 'choice' ? {} : { mean: null, histogram: {} };
const emptySentiment = () => ({ negative: 0, positive: 0, mixed: 0, neutral: 0, unknown: 0 });

// Разбивка triggered-отзывов по сентименту (Map review_id -> класс).
const sentimentBreakdown = (triggeredIds, sentimentMap) =>
  queryCore.sentimentBreakdown(triggeredIds, sentimentMap);

// --- вопросы ------------------------------------------------------------------------

// Вопросы (ORDER BY layer, key — как ядро); with_items — с items.
function listQuestions(opts = {}) {
  const db = dbOf(opts);
  const filters = {};
  if (opts.layer !== undefined && opts.layer !== null) filters.layer = opts.layer;
  if (opts.active !== undefined && opts.active !== null) filters.active = opts.active;
  const rows = questionsDb.listQuestions(db, filters);
  if (opts.with_items === false) return rows;
  return rows.map((q) => questionsDb.getQuestionWithItems(db, q.id));
}

// Вопрос со всеми items (по числовому id или key); null, если не найден.
function getQuestion(opts = {}) {
  const db = dbOf(opts);
  if (opts.id_or_key === undefined || opts.id_or_key === null) {
    throw new Error('get_question: укажите id_or_key (id или ключ вопроса)');
  }
  return questionsDb.getQuestionWithItems(db, opts.id_or_key);
}

// Вопросы области: явные ids/ключи или все активные (с items).
function resolveQuestions(db, questionIds) {
  const list = asList(questionIds);
  if (!list.length) {
    return questionsDb
      .listQuestions(db, { active: true })
      .map((q) => questionsDb.getQuestionWithItems(db, q.id));
  }
  return list.map((x) => questionsDb.getQuestionWithItems(db, x)).filter(Boolean);
}

// Справка по критериям вопроса — чем отбирать подборкой:
// {values: {item: [классы...]}, scores: {item: [уровни...]}}.
function questionCriteria(q) {
  const out = { values: {}, scores: {} };
  for (const it of (q && q.items) || []) {
    let crit = it.criteria_json;
    if (typeof crit === 'string') {
      try { crit = JSON.parse(crit); } catch (_) { crit = null; }
    }
    if (it.jev_type === 'choice' && crit && typeof crit === 'object' && !Array.isArray(crit)) {
      out.values[it.item_key] = Object.keys(crit);
    } else if (it.jev_type === 'score' && Array.isArray(crit)) {
      out.scores[it.item_key] = crit;
    }
  }
  return out;
}

// --- приложения / отзыв --------------------------------------------------------------

// Карточки приложений с привязками сторов (ORDER BY app_key, как в python-карте).
function listApps(opts = {}) {
  const db = dbOf(opts);
  return appsDb
    .listApps(db)
    .slice()
    .sort((a, b) => String(a.app_key).localeCompare(String(b.app_key)))
    .map((a) => ({ ...a, stores: appsDb.listStoreIds(db, a.app_key) }));
}

// Один отзыв (без author); truncate=N — обрезать title/body.
function getReview(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.review_id);
  if (!Number.isInteger(id)) throw new Error('get_review: укажите числовой review_id');
  const r = reviewsDb.getReview(db, id);
  if (!r) return null;
  const { author, ...rest } = r;
  if (opts.truncate) {
    rest.title = trunc(rest.title, opts.truncate);
    rest.body = trunc(rest.body, opts.truncate);
  }
  return rest;
}

// --- getReviews ----------------------------------------------------------------------

// Отзывы по фильтрам + total по тем же условиям, свежие сверху. author нет.
// opts: {apps, stores, date_from, date_to, ratings, q (FTS5), keywords,
//        limit=50, offset=0, truncate, db}.
function getReviews(opts = {}) {
  const db = dbOf(opts);
  const filters = {
    app_keys: asList(opts.apps),
    stores: asList(opts.stores),
    ...dateFilters(opts),
    ratings: asList(opts.ratings),
    q: opts.q ?? null,
    keywords: asList(opts.keywords),
    limit: Number.isFinite(opts.limit) ? opts.limit : 50,
    offset: Number.isFinite(opts.offset) ? opts.offset : 0,
  };
  const res = queryCore.getReviews(db, filters);
  if (opts.truncate) {
    res.rows = res.rows.map((r) => ({
      ...r,
      title: trunc(r.title, opts.truncate),
      body: trunc(r.body, opts.truncate),
    }));
  }
  return res;
}

// --- getCoverage ---------------------------------------------------------------------

// Покрытие по (приложение × стор): scanned, annotated, store_total, синк.
// Зеркало queryCore.getCoverage (те же rows), period в snake_case.
function getCoverage(opts = {}) {
  const db = dbOf(opts);
  const { dateFrom, dateTo } = dateFilters(opts);
  const res = queryCore.getCoverage(db, {
    apps: asList(opts.apps),
    dateFrom,
    dateTo,
  });
  return { ...res, period: periodOf(dateFrom, dateTo) };
}

// --- тема-статистика (зеркало loadTopicData/computeTopics) ---------------------------

// Сентимент по отзывам: актуальная аннотация choice-вопроса с item
// item_key='sentiment'. Вопрос резолвится по ПРЕДМЕТУ, а не по ключу
// (базовый 'sentiment' в живой БД может быть удалён — актуальны -v2/-v3).
function resolveSentimentQuestion(db) {
  const row = db
    .prepare(
      `SELECT q.id AS id
         FROM questions q
         JOIN question_items i ON i.question_id = q.id
        WHERE i.item_key = 'sentiment' AND i.jev_type = 'choice' AND q.active = 1
        ORDER BY q.id DESC
        LIMIT 1`
    )
    .get();
  return row ? questionsDb.getQuestionWithItems(db, row.id) : null;
}

function loadSentimentMap(db, reviewIds) {
  const q = resolveSentimentQuestion(db);
  if (!q) return new Map();
  const rows = queryCore
    .loadActualAnnotationsForReviews(db, reviewIds, [q.id])
    .filter((a) => a.jev_type === 'choice' && a.choice !== null && a.choice !== undefined);
  return new Map(rows.map((r) => [r.review_id, String(r.choice)]));
}

// Общая загрузка тем: вопросы, область (с FTS/оценками), аннотации, сентимент.
function loadTopicData(db, o = {}) {
  const questions = resolveQuestions(db, o.question_ids);
  const scope = queryCore.loadScopeReviews(db, {
    app_keys: asList(o.apps),
    stores: asList(o.stores),
    ...dateFilters(o),
    ratings: asList(o.ratings),
    keywords: asList(o.keywords),
    q: o.q ?? null,
  });
  let ids = scope.map((r) => r.id);
  const sentimentMap = loadSentimentMap(db, ids);
  // Фильтр по сентименту: остаются отзывы с размеченным классом.
  if (o.sentiment) {
    const allowed = new Set(
      [...sentimentMap.entries()].filter(([, v]) => v === o.sentiment).map(([k]) => k)
    );
    ids = ids.filter((id) => allowed.has(id));
  }
  const annos = queryCore.loadActualAnnotationsForReviews(db, ids, questions.map((q) => q.id));
  const reviewApp = new Map(scope.map((r) => [r.id, r.app_key]));
  return { questions, scope, ids, annos, sentimentMap, reviewApp, sentimentFilter: o.sentiment ?? null };
}

// Складка тем по (question × item) с разбивкой по приложениям.
function computeTopics(questions, annos, reviewApp) {
  const byKey = new Map();
  for (const a of annos) {
    const key = `${a.question_id}|${a.item_key}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(a);
  }
  const topics = [];
  for (const q of questions) {
    for (const item of q.items || []) {
      const rows = byKey.get(`${q.id}|${item.item_key}`) || [];
      const perApp = new Map(); // app_key -> {rows, annotated:Set, triggered:Set}
      for (const a of rows) {
        const app = reviewApp.get(a.review_id) ?? null;
        if (!perApp.has(app)) perApp.set(app, { rows: [], annotated: new Set(), triggered: new Set() });
        const s = perApp.get(app);
        s.rows.push(a);
        s.annotated.add(a.review_id);
        if (queryCore.isTriggered(a)) s.triggered.add(a.review_id);
      }
      topics.push({ question: q, item, rows, perApp });
    }
  }
  return topics;
}

// Итог по одному множеству отзывов (или срезу приложения).
function topicStatsOf(rows, annotatedIds, triggeredIds, jevType, sentimentMap) {
  const annotated = annotatedIds.size;
  const count = triggeredIds.size;
  return {
    annotated,
    count,
    share: annotated ? Math.round((count / annotated) * 10000) / 10000 : null,
    distribution: queryCore.distributionOf(jevType, rows),
    sentiment: queryCore.sentimentBreakdown(triggeredIds, sentimentMap),
  };
}

// --- getTopicStats / compareApps ------------------------------------------------------

// Тема-статистика по вопросам: count («тема сработала»), share от размеченных,
// distribution, сентимент triggered. ⚠ ключ вопроса в ответе — question_key.
// opts: {apps, stores, question_ids, date_from, date_to, ratings, keywords,
//        q, sentiment, db}.
function getTopicStats(opts = {}) {
  const db = dbOf(opts);
  const { dateFrom, dateTo } = dateFilters(opts);
  const data = loadTopicData(db, opts);
  const topics = computeTopics(data.questions, data.annos, data.reviewApp);
  const questions = topics.map((t) => {
    const annotated = new Set();
    const triggered = new Set();
    for (const s of t.perApp.values()) {
      for (const id of s.annotated) annotated.add(id);
      for (const id of s.triggered) triggered.add(id);
    }
    return {
      question_id: t.question.id,
      question_key: t.question.key,
      title: t.question.title,
      layer: t.question.layer,
      item_key: t.item.item_key,
      jev_type: t.item.jev_type,
      ...topicStatsOf(t.rows, annotated, triggered, t.item.jev_type, data.sentimentMap),
    };
  });
  const appList = dedup(asList(opts.apps).map(String));
  return {
    api_version: API_VERSION,
    period: periodOf(dateFrom, dateTo),
    apps: appList.length ? appList : [...new Set([...data.reviewApp.values()].filter(Boolean))].sort(),
    sentiment_filter: data.sentimentFilter,
    total: data.ids.length,
    questions,
  };
}

// Те же темы со срезом по приложениям рядом (сгруппированные бары).
// Порядок приложений: запрошенные, затем найденные в данных.
function compareApps(opts = {}) {
  const db = dbOf(opts);
  const { dateFrom, dateTo } = dateFilters(opts);
  const data = loadTopicData(db, opts);
  const topics = computeTopics(data.questions, data.annos, data.reviewApp);
  const requested = dedup(asList(opts.apps).map(String));
  const found = [...new Set([...data.reviewApp.values()].filter(Boolean))].sort();
  const appOrder = dedup([...requested, ...found]);

  const questions = topics.map((t) => {
    const jt = t.item.jev_type;
    const appsOut = appOrder.map((app) => {
      const s = t.perApp.get(app);
      if (!s) {
        return {
          app_key: app, annotated: 0, count: 0, share: null,
          distribution: emptyDist(jt), sentiment: emptySentiment(),
        };
      }
      return { app_key: app, ...topicStatsOf(s.rows, s.annotated, s.triggered, jt, data.sentimentMap) };
    });
    return {
      question_id: t.question.id,
      question_key: t.question.key,
      title: t.question.title,
      layer: t.question.layer,
      item_key: t.item.item_key,
      jev_type: jt,
      apps: appsOut,
    };
  });
  return {
    api_version: API_VERSION,
    period: periodOf(dateFrom, dateTo),
    apps: appOrder,
    sentiment_filter: data.sentimentFilter,
    questions,
  };
}

// --- динамика -------------------------------------------------------------------------

// Динамика темы во времени: buckets + series по приложениям
// (points — «сработало», shares — доля от annotated, annotated — размечено).
// value — класс choice-вопроса; min_score — порог score-вопроса.
// opts: {app_keys, question_id, bucket: 'day'|'week'|'month'|'quarter',
//        date_from, date_to, value, min_score=1, db}.
function getTimeseries(opts = {}) {
  const db = dbOf(opts);
  const { dateFrom, dateTo } = dateFilters(opts);
  const res = queryCore.getTimeseries(db, {
    app_keys: asList(opts.app_keys),
    question_id: opts.question_id,
    bucket: opts.bucket ?? 'month',
    dateFrom,
    dateTo,
    value: opts.value ?? null,
    min_score: opts.min_score ?? 1,
  });
  return { ...res, period: periodOf(dateFrom, dateTo) };
}

// Динамика средней оценки: {buckets, series: [avg_rating, count]}.
// opts: {app_keys, stores, bucket: 'day'|'week'|'month', date_from, date_to, db}.
function getRatingTimeseries(opts = {}) {
  const db = dbOf(opts);
  const { dateFrom, dateTo } = dateFilters(opts);
  const res = queryCore.getRatingTimeseries(db, {
    app_keys: asList(opts.app_keys),
    stores: asList(opts.stores),
    bucket: opts.bucket ?? 'day',
    dateFrom,
    dateTo,
  });
  return { ...res, period: periodOf(dateFrom, dateTo) };
}

// --- getQuestionStats (+ gold precision) ------------------------------------------------

// По вопросам: annotated (отзывов с актуальной разметкой), needs_human,
// гистограмма confidence, gold precision. opts: {app_key, db}.
function getQuestionStats(opts = {}) {
  const db = dbOf(opts);
  return queryCore.getQuestionStats(db, { app_key: opts.app_key ?? null });
}

// Per-question precision по gold-меткам (зеркало gold.precisionPerQuestion).
function goldPrecisionPerQuestion(opts = {}) {
  const db = dbOf(opts);
  return goldDb.precisionPerQuestion(db);
}

// --- примеры срабатываний ----------------------------------------------------------------

// Примеры сработавших вопросов: топ-отзывы по confidence.
// opts: {apps, question_ids, stores, date_from, date_to, sentiment,
//        per_question=6, truncate, db}.
function getQuestionExamples(opts = {}) {
  const db = dbOf(opts);
  const { dateFrom, dateTo } = dateFilters(opts);
  const data = loadTopicData(db, {
    apps: opts.apps,
    stores: opts.stores,
    question_ids: opts.question_ids,
    dateFrom,
    dateTo,
    sentiment: opts.sentiment,
  });
  const perQuestion = Number.isFinite(opts.per_question) ? opts.per_question : 6;
  const reviewById = new Map(data.scope.map((r) => [r.id, r]));
  const groups = [];
  for (const q of data.questions) {
    const conf = new Map(); // review_id -> max confidence сработавшей аннотации
    for (const a of data.annos) {
      if (a.question_id !== q.id || !queryCore.isTriggered(a)) continue;
      const c = a.confidence === null || a.confidence === undefined ? -1 : Number(a.confidence);
      if (!conf.has(a.review_id) || c > conf.get(a.review_id)) conf.set(a.review_id, c);
    }
    const ids = [...conf.keys()].sort((a, b) => (conf.get(b) ?? 0) - (conf.get(a) ?? 0));
    const rows = [];
    for (const rid of ids.slice(0, perQuestion)) {
      const r = reviewById.get(rid);
      if (!r) continue;
      const { author, ...rest } = r;
      rest.sentiment = data.sentimentMap.get(rid) ?? null;
      if (opts.truncate) {
        rest.title = trunc(rest.title, opts.truncate);
        rest.body = trunc(rest.body, opts.truncate);
      }
      rows.push(rest);
    }
    groups.push({ question_id: q.id, question_key: q.key, title: q.title, total: ids.length, rows });
  }
  return {
    api_version: API_VERSION,
    sentiment_filter: data.sentimentFilter,
    period: periodOf(dateFrom, dateTo),
    groups,
  };
}

// --- цитаты ------------------------------------------------------------------------------

// Цитаты прогона (джойн отзывов/приложений; author не отдаётся).
function getQuotesForRun(opts = {}) {
  const db = dbOf(opts);
  return queryCore.getQuotesForRun(db, Number(opts.run_id), {
    limit: Number.isFinite(opts.limit) ? opts.limit : 200,
  });
}

// Цитаты перечисленных отзывов (опционально — один вопрос).
function getQuotesForReviews(opts = {}) {
  const db = dbOf(opts);
  return queryCore.getQuotesForReviews(db, asList(opts.review_ids), {
    question_id: opts.question_id ?? null,
    limit: Number.isFinite(opts.limit) ? opts.limit : 200,
  });
}

// --- аннотации одного отзыва ---------------------------------------------------------------

// Актуальные аннотации одного отзыва («почему попал/не попал в подборку»).
function getAnnotations(opts = {}) {
  return actualAnnotations({ ...opts, review_ids: [Number(opts.review_id)] });
}

// --- покрытие вопроса по приложениям ---------------------------------------------------------

// Покрытие разметки ОДНОГО вопроса по приложениям (чего не хватает профилю):
// rows: [{app_key, app_name, of, annotated, missing, pct}].
// Актуальность — text_hash + primary>fallback; быстрый CTE-проход.
function questionCoverage(opts = {}) {
  const db = dbOf(opts);
  const q = getQuestion({ id_or_key: opts.question, db });
  if (!q) throw new Error(`question_coverage: вопрос не найден (${opts.question})`);
  const { dateFrom, dateTo } = dateFilters(opts);
  const names = new Map(listApps({ db }).map((a) => [a.app_key, a.name]));

  const scope = queryCore.loadScopeReviews(db, {
    app_keys: asList(opts.apps),
    stores: asList(opts.stores),
    dateFrom,
    dateTo,
    ratings: asList(opts.ratings),
  });
  const of = new Map();
  for (const r of scope) of.set(r.app_key, (of.get(r.app_key) ?? 0) + 1);

  const placeholders = (n) => Array.from({ length: n }, () => '?').join(', ');
  const annParams = [q.id];
  const annConds = ['a.question_id = ?', 'a.text_hash = r.text_hash'];
  const appsFilter = dedup(asList(opts.apps).map(String));
  if (appsFilter.length) {
    annConds.push(`r.app_key IN (${placeholders(appsFilter.length)})`);
    annParams.push(...appsFilter);
  }
  const storesFilter = dedup(asList(opts.stores).map(String));
  if (storesFilter.length) {
    annConds.push(`r.store IN (${placeholders(storesFilter.length)})`);
    annParams.push(...storesFilter);
  }
  const fromNorm = queryCore.normDate(dateFrom, false);
  const toNorm = queryCore.normDate(dateTo, true);
  if (fromNorm) { annConds.push('r.review_date >= ?'); annParams.push(fromNorm); }
  if (toNorm) { annConds.push('r.review_date <= ?'); annParams.push(toNorm); }
  const rts = dedup(asList(opts.ratings).map(Number)).filter((x) => Number.isInteger(x) && x >= 1 && x <= 5);
  if (rts.length) {
    annConds.push(`r.rating IN (${placeholders(rts.length)})`);
    annParams.push(...rts);
  }
  const annRows = db
    .prepare(
      `WITH ranked AS (
         SELECT a.review_id, r.app_key AS app_key,
                ROW_NUMBER() OVER (
                  PARTITION BY a.review_id, a.item_key
                  ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                           a.created_at DESC, a.id DESC
                ) AS rn
         FROM annotations a
         JOIN reviews r ON r.id = a.review_id
         WHERE ${annConds.join(' AND ')}
       )
       SELECT app_key, COUNT(*) AS n FROM ranked WHERE rn = 1 GROUP BY app_key`
    )
    .all(...annParams);
  const ann = new Map(annRows.map((r) => [r.app_key, r.n]));

  const keys = [...new Set([...of.keys(), ...ann.keys()])].sort();
  const rows = keys.map((appKey) => {
    const o = of.get(appKey) ?? 0;
    const a = ann.get(appKey) ?? 0;
    return {
      app_key: appKey,
      app_name: names.get(appKey) ?? appKey,
      of: o,
      annotated: a,
      missing: Math.max(o - a, 0),
      pct: pct(a, o),
    };
  });
  return {
    api_version: API_VERSION,
    question: { id: q.id, key: q.key, title: q.title, layer: q.layer, version: q.version },
    total_missing: rows.reduce((s, r) => s + r.missing, 0),
    rows,
  };
}

// --- сводка по одному вопросу в области -------------------------------------------------------

// Компактная сводка одного вопроса (по ключу/id) в области: count/share/
// distribution/сентимент + примеры. Собирается из get_topic_stats + examples.
function questionOverview(opts = {}) {
  const { dateFrom, dateTo } = dateFilters(opts);
  const st = getTopicStats({
    apps: opts.apps,
    question_ids: [opts.question],
    dateFrom,
    dateTo,
    db: opts.db,
  });
  if (!st.questions.length) return null;
  const row = st.questions[0];
  const ex = getQuestionExamples({
    apps: opts.apps,
    question_ids: [opts.question],
    dateFrom,
    dateTo,
    per_question: 5,
    truncate: 280,
    db: opts.db,
  });
  row.examples = ex.groups.length ? ex.groups[0].rows : [];
  row.total_in_scope = st.total;
  return row;
}

module.exports = {
  API_VERSION,
  // утилиты
  asList,
  dedup,
  trunc,
  pct,
  // строительные блоки
  actualAnnotations,
  groupAnnosByReview,
  isTriggered,
  distribution,
  emptyDist,
  emptySentiment,
  sentimentBreakdown,
  resolveQuestions,
  resolveSentimentQuestion,
  loadTopicData,
  computeTopics,
  topicStatsOf,
  // вопросы
  listQuestions,
  getQuestion,
  questionCriteria,
  // приложения / отзывы
  listApps,
  getReview,
  // читатели
  getReviews,
  getCoverage,
  getTopicStats,
  compareApps,
  getTimeseries,
  getRatingTimeseries,
  getQuestionStats,
  goldPrecisionPerQuestion,
  getQuestionExamples,
  getQuotesForRun,
  getQuotesForReviews,
  getAnnotations,
  questionCoverage,
  questionOverview,
};
