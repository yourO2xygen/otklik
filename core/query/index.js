'use strict';
// QueryApi — типизированный аналитический слой «Отклика» (§9–§10 плана).
// ЕДИНСТВЕННОЕ место, где считаются числа для дашборда, отчётов и агента:
// LLM проценты не считает (журнал решений №1, №23). Только stdlib.
//
// Контракт версионирован: API_VERSION = '1' — версия форматов ответов.
// Подборки (selections) фиксируют api_version, с которым созданы; при
// несовместимости правило не исполняется (core/query/selection.js).
// Полный контракт (методы, форматы, инварианты) — core/docs/query-api.md.
//
// «Актуальные аннотации» — семантика core/db/annotations.getActualAnnotations:
// text_hash совпадает с текущим текстом отзыва, приоритет primary > fallback,
// затем свежее. Проверка item_version здесь НЕ делается (как в db-слое).
//
// Гигиена (решение №12): поле author из ответов QueryApi удалено —
// в промпты и отчёты оно не уходит.

const API_VERSION = '1';

const appsDb = require('../db/apps');
const questionsDb = require('../db/questions');
const syncState = require('../db/syncState');
const goldDb = require('../db/gold');

// --- маленькие помощники ------------------------------------------------------

// массив без null/undefined
const arr = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : []);

// Канонизация дат фильтров. review_date — полный ISO ('2026-11-05T10:00:00Z'),
// а фильтр может прийти датой: сравнение строк '2026-11-05T10:00' <= '2026-11-05'
// ложно, поэтому дату-границу расширяем до начала/конца суток.
function normDate(v, isEnd) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return isEnd ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
  }
  return s;
}

// FTS5-выражение по ключевым словам: "код" OR "не приходит" (tokenizer=trigram:
// поиск по подстрокам русского). Кавычки из слов вырезаются — они ломают MATCH.
function ftsQuery(keywords) {
  const kws = arr(keywords)
    .map((k) => String(k).replace(/"/g, '').trim())
    .filter(Boolean);
  return kws.length ? kws.map((k) => `"${k}"`).join(' OR ') : null;
}

// Условия области отзывов (WHERE для reviews r): приложения/сторы/период/оценки.
// Пустые списки = ограничение не действует. Возвращает {conds, params}.
function reviewConds({ app_keys, stores, dateFrom, dateTo, ratings } = {}) {
  const conds = [];
  const params = [];

  const apps = [...new Set(arr(app_keys).map(String))];
  if (apps.length) {
    conds.push(`r.app_key IN (${apps.map(() => '?').join(', ')})`);
    params.push(...apps);
  }
  const sts = [...new Set(arr(stores).map(String))];
  if (sts.length) {
    conds.push(`r.store IN (${sts.map(() => '?').join(', ')})`);
    params.push(...sts);
  }
  const from = normDate(dateFrom, false);
  const to = normDate(dateTo, true);
  if (from) { conds.push('r.review_date >= ?'); params.push(from); }
  if (to) { conds.push('r.review_date <= ?'); params.push(to); }
  const rts = arr(ratings).map(Number).filter((x) => Number.isInteger(x) && x >= 1 && x <= 5);
  if (rts.length) {
    conds.push(`r.rating IN (${rts.map(() => '?').join(', ')})`);
    params.push(...rts);
  }
  return { conds, params };
}

// Совмещённое FTS-условие: явное выражение q (уже в синтаксисе FTS5) И
// ключевые слова (собираются через OR). Возвращает строку MATCH или null.
function combineFts(q, keywords) {
  const qq = q ? String(q).trim() : null;
  const kw = ftsQuery(keywords);
  if (!qq && !kw) return null;
  return [qq ? `(${qq})` : null, kw ? `(${kw})` : null].filter(Boolean).join(' AND ');
}

// Отзывы в области (свежие сверху). Учитывает FTS (q/keywords).
// Внутренний строительный блок: getReviews / matchSelection / отчёты.
function loadScopeReviews(db, { app_keys, stores, dateFrom, dateTo, ratings, keywords, q } = {}) {
  const { conds, params } = reviewConds({ app_keys, stores, dateFrom, dateTo, ratings });
  let from = 'reviews r';
  const match = combineFts(q, keywords);
  if (match) {
    from = 'reviews_fts JOIN reviews r ON r.id = reviews_fts.rowid';
    conds.push('reviews_fts MATCH ?');
    params.push(match);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db.prepare(`SELECT r.* FROM ${from} ${where} ORDER BY r.review_date DESC, r.id DESC`).all(...params);
}

// --- «Актуальные» аннотации ---------------------------------------------------

const ANN_CHUNK = 800; // отзывов на один запрос (лимит параметров SQLite ~32k, берём с запасом)

// Плоские «актуальные» аннотации перечисленных отзывов (опционально — только
// вопросы из question_ids). Дедупликация — как в getActualAnnotations:
// (review, question, item) → primary > fallback, затем свежее; + text_hash.
// Значения распакованы через json_extract: noul / choice / score.
function loadActualAnnotationsForReviews(db, review_ids, question_ids = null) {
  const ids = [...new Set(arr(review_ids).map(Number))].filter((x) => Number.isInteger(x) && x > 0);
  if (!ids.length) return [];
  const qids = [...new Set(arr(question_ids).map(Number))].filter((x) => Number.isInteger(x) && x > 0);
  const qFilter = qids.length ? `AND a.question_id IN (${qids.map(() => '?').join(', ')})` : '';

  const out = [];
  for (let off = 0; off < ids.length; off += ANN_CHUNK) {
    const chunk = ids.slice(off, off + ANN_CHUNK);
    out.push(
      ...db
        .prepare(
          `WITH ranked AS (
             SELECT a.*, ROW_NUMBER() OVER (
               PARTITION BY a.review_id, a.question_id, a.item_key
               ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                        a.created_at DESC, a.id DESC
             ) AS rn
             FROM annotations a
             JOIN reviews rr ON rr.id = a.review_id
             WHERE a.review_id IN (${chunk.map(() => '?').join(', ')})
               AND a.text_hash = rr.text_hash
               ${qFilter}
           )
           SELECT a.review_id, a.question_id, a.item_key, a.item_version,
                  a.confidence, a.model, a.model_role, a.created_at,
                  q.key AS question_key, q.title AS question_title, q.layer,
                  q.min_confidence, q.active, q.version AS question_version,
                  i.jev_type,
                  json_extract(a.value_json, '$.noul')   AS noul,
                  json_extract(a.value_json, '$.choice') AS choice,
                  json_extract(a.value_json, '$.score')  AS score
           FROM ranked a
           JOIN questions q ON q.id = a.question_id
           JOIN question_items i ON i.question_id = a.question_id AND i.item_key = a.item_key
           WHERE a.rn = 1
           ORDER BY a.review_id, a.question_id, a.item_key`
        )
        .all(...chunk, ...qids)
    );
  }
  return out;
}

// Группировка плоских аннотаций: review_id → [строки].
function groupAnnosByReview(annos) {
  const map = new Map();
  for (const a of annos) {
    if (!map.has(a.review_id)) map.set(a.review_id, []);
    map.get(a.review_id).push(a);
  }
  return map;
}

// «Тема сработала» для строки аннотации (семантика по jev_type):
//   noul   → значение ≥ 0.5 («да»);
//   choice → класс проставлен (срез по конкретному классу — distribution /
//            параметр value у getTimeseries);
//   score  → оценка ≥ 1 (есть проблема; 0 = «проблемы нет»).
function isTriggered(a) {
  if (a.jev_type === 'noul') return a.noul !== null && a.noul !== undefined && Number(a.noul) >= 0.5;
  if (a.jev_type === 'choice') return a.choice !== null && a.choice !== undefined;
  if (a.jev_type === 'score') return a.score !== null && a.score !== undefined && Number(a.score) >= 1;
  return false;
}

// Распределение значений item по строкам аннотаций:
//   noul   → {yes, no};
//   choice → {класс: n};
//   score  → {mean, histogram: {уровень: n}}.
function distributionOf(jev_type, rows) {
  if (jev_type === 'noul') {
    let yes = 0;
    let no = 0;
    for (const a of rows) {
      if (a.noul === null || a.noul === undefined) continue;
      if (Number(a.noul) >= 0.5) yes += 1; else no += 1;
    }
    return { yes, no };
  }
  if (jev_type === 'choice') {
    const dist = {};
    for (const a of rows) {
      if (a.choice === null || a.choice === undefined) continue;
      const c = String(a.choice);
      dist[c] = (dist[c] || 0) + 1;
    }
    return dist;
  }
  // score
  const histogram = {};
  let sum = 0;
  let n = 0;
  for (const a of rows) {
    if (a.score === null || a.score === undefined) continue;
    const v = Math.round(Number(a.score));
    histogram[v] = (histogram[v] || 0) + 1;
    sum += Number(a.score);
    n += 1;
  }
  return { mean: n ? Math.round((sum / n) * 100) / 100 : null, histogram };
}

// Разбивка triggered-отзывов по сентименту (базовый вопрос 'sentiment');
// unknown — сентимент не размечен.
function sentimentBreakdown(triggeredIds, sentimentMap) {
  const out = { negative: 0, positive: 0, mixed: 0, neutral: 0, unknown: 0 };
  for (const id of triggeredIds) {
    const s = sentimentMap.get(id);
    if (s && Object.prototype.hasOwnProperty.call(out, s)) out[s] += 1;
    else out.unknown += 1;
  }
  return out;
}

const emptySentiment = () => ({ negative: 0, positive: 0, mixed: 0, neutral: 0, unknown: 0 });
const emptyDist = (jev_type) =>
  jev_type === 'noul' ? { yes: 0, no: 0 } : jev_type === 'choice' ? {} : { mean: null, histogram: {} };

// Вопросы области: явные ids/ключи или все активные. Со всеми items.
function resolveQuestions(db, question_ids) {
  const list = arr(question_ids);
  if (!list.length) {
    return questionsDb
      .listQuestions(db, { active: true })
      .map((q) => questionsDb.getQuestionWithItems(db, q.id));
  }
  return list.map((idOrKey) => questionsDb.getQuestionWithItems(db, idOrKey)).filter(Boolean);
}

// Сентимент по отзывам: актуальная аннотация вопроса-сентимента.
// Map review_id → 'negative'|'positive'|'mixed'|'neutral' (нет вопроса — пусто).
// Вопрос-сентимент резолвится по ПРЕДМЕТУ (item item_key='sentiment',
// jev_type='choice'), а не по ключу вопроса: базовый 'sentiment' (v1)
// удалён, текущий живой вопрос — уже другой ключ (sentiment-v2 и т.п.);
// хардкод ключа ломал виджет «Сентимент сработавших» (карта пустая →
// всё падало в unknown). Из нескольких подходящих берём последний (id max)
// — самый свежий по версии.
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

function loadSentimentMap(db, review_ids) {
  const q = resolveSentimentQuestion(db);
  if (!q) return new Map();
  const rows = loadActualAnnotationsForReviews(db, review_ids, [q.id]).filter(
    (a) => a.jev_type === 'choice' && a.choice !== null && a.choice !== undefined
  );
  return new Map(rows.map((r) => [r.review_id, String(r.choice)]));
}

// --- getReviews ---------------------------------------------------------------

// Обёртка над выборкой отзывов (семантика core/db/reviews.getReviews,
// расширена на массивы apps/stores) + total по тем же условиям.
// filters: {app_key | app_keys, store | stores, dateFrom, dateTo,
//           ratings, q (готовое FTS5-выражение), keywords, limit=50, offset=0}.
// Возвращает {api_version, total, limit, offset, rows} — rows БЕЗ поля author.
function getReviews(db, filters = {}) {
  const app_keys = arr(filters.app_keys).length
    ? arr(filters.app_keys)
    : filters.app_key
      ? [filters.app_key]
      : [];
  const stores = arr(filters.stores).length ? arr(filters.stores) : filters.store ? [filters.store] : [];
  const limit = Number.isFinite(filters.limit) ? filters.limit : 50;
  const offset = Number.isFinite(filters.offset) ? filters.offset : 0;

  const { conds, params } = reviewConds({
    app_keys,
    stores,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    ratings: filters.ratings,
  });
  let from = 'reviews r';
  const match = combineFts(filters.q, filters.keywords);
  if (match) {
    from = 'reviews_fts JOIN reviews r ON r.id = reviews_fts.rowid';
    conds.push('reviews_fts MATCH ?');
    params.push(match);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  const total = db.prepare(`SELECT COUNT(*) AS n FROM ${from} ${where}`).get(...params).n;
  const rows = db
    .prepare(`SELECT r.* FROM ${from} ${where} ORDER BY r.review_date DESC, r.id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);

  return {
    api_version: API_VERSION,
    total,
    limit,
    offset,
    rows: rows.map(({ author, ...rest }) => rest), // гигиена: author наружу не отдаём
  };
}

// --- getCoverage --------------------------------------------------------------

// Покрытие: по каждому приложению × стору за период —
//   scanned   — отзывов в базе («просмотрено»);
//   annotated — отзывов с хотя бы одной актуальной аннотацией («размечено»);
//   store_total — sync_state.last_total («всего в сторе», за всё время; null,
//                 если источник тотал не отдаёт — см. capabilities).
// Пары (app, store) без отзывов за период включаются нулями (из app_store_ids).
function getCoverage(db, { apps, dateFrom, dateTo } = {}) {
  const appList = arr(apps).map(String);
  const allApps = appsDb.listApps(db);
  const app_keys = appList.length ? appList : allApps.map((a) => a.app_key);
  const names = new Map(allApps.map((a) => [a.app_key, a.name]));

  const { conds, params } = reviewConds({ app_keys, dateFrom, dateTo });
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  const dbRows = db
    .prepare(
      `SELECT r.app_key, r.store, COUNT(*) AS scanned,
              SUM(EXISTS(
                SELECT 1 FROM annotations a
                WHERE a.review_id = r.id AND a.text_hash = r.text_hash
              )) AS annotated
       FROM reviews r ${where}
       GROUP BY r.app_key, r.store
       ORDER BY r.app_key, r.store`
    )
    .all(...params);

  const byKey = new Map(dbRows.map((row) => [`${row.app_key}|${row.store}`, row]));
  const rows = [];
  for (const app_key of app_keys) {
    for (const { store } of appsDb.listStoreIds(db, app_key)) {
      const found = byKey.get(`${app_key}|${store}`);
      rows.push({ app_key, store, scanned: found ? found.scanned : 0, annotated: found ? found.annotated ?? 0 : 0 });
    }
  }
  // пары из данных, которых нет в app_store_ids (на всякий случай)
  for (const row of dbRows) {
    if (!rows.some((x) => x.app_key === row.app_key && x.store === row.store)) {
      rows.push({ app_key: row.app_key, store: row.store, scanned: row.scanned, annotated: row.annotated ?? 0 });
    }
  }

  const out = rows
    .map((row) => {
      const st = syncState.get(db, row.app_key, row.store);
      return {
        app_key: row.app_key,
        app_name: names.get(row.app_key) ?? row.app_key,
        store: row.store,
        scanned: row.scanned,
        annotated: row.annotated,
        store_total: st && st.last_total !== null && st.last_total !== undefined ? st.last_total : null,
        last_sync_at: st ? st.last_run_at ?? null : null,
        last_sync_status: st ? st.last_status ?? null : null,
      };
    })
    .sort((a, b) => `${a.app_key}|${a.store}`.localeCompare(`${b.app_key}|${b.store}`));

  return { api_version: API_VERSION, period: { dateFrom: dateFrom ?? null, dateTo: dateTo ?? null }, rows: out };
}

// --- getTopicStats / compareApps ----------------------------------------------

// Общая загрузка для темы-статистики: вопросы, область, аннотации, сентимент.
function loadTopicData(db, { app_keys, stores, question_ids, dateFrom, dateTo, sentiment } = {}) {
  const questions = resolveQuestions(db, question_ids);
  const scope = loadScopeReviews(db, { app_keys, stores, dateFrom, dateTo });
  let ids = scope.map((r) => r.id);
  const sentimentMap = loadSentimentMap(db, ids);
  // Фильтр по сентименту: остаются только отзывы с размеченным сентиментом
  // нужного класса (отзывы без сентимент-аннотации из выборки выпадают).
  if (sentiment) {
    const allowed = new Set(
      [...sentimentMap.entries()].filter(([, v]) => v === sentiment).map(([k]) => k)
    );
    ids = ids.filter((id) => allowed.has(id));
  }
  const annos = loadActualAnnotationsForReviews(db, ids, questions.map((q) => q.id));
  const reviewApp = new Map(scope.map((r) => [r.id, r.app_key]));
  return { questions, scope, ids, annos, sentimentMap, reviewApp, sentimentFilter: sentiment ?? null };
}

// Складка тем по (question × item) с разбивкой по приложениям.
function computeTopics(questions, annos, reviewApp) {
  const byKey = new Map(); // `${question_id}|${item_key}` → строки аннотаций
  for (const a of annos) {
    const key = `${a.question_id}|${a.item_key}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(a);
  }
  const topics = [];
  for (const q of questions) {
    for (const item of q.items) {
      const rows = byKey.get(`${q.id}|${item.item_key}`) || [];
      const perApp = new Map(); // app_key → {rows, annotated:Set, triggered:Set}
      for (const a of rows) {
        const app = reviewApp.get(a.review_id) ?? null;
        if (!perApp.has(app)) perApp.set(app, { rows: [], annotated: new Set(), triggered: new Set() });
        const s = perApp.get(app);
        s.rows.push(a);
        s.annotated.add(a.review_id);
        if (isTriggered(a)) s.triggered.add(a.review_id);
      }
      topics.push({
        question_id: q.id,
        question_key: q.key,
        question_title: q.title,
        layer: q.layer,
        item_key: item.item_key,
        jev_type: item.jev_type,
        rows,
        perApp,
      });
    }
  }
  return topics;
}

// Итог по одному множеству отзывов (или срезу приложения).
function topicStats(rows, annotatedIds, triggeredIds, jev_type, sentimentMap) {
  const annotated = annotatedIds.size;
  const count = triggeredIds.size;
  return {
    annotated, // размечено по вопросу
    count, // «тема сработала» (см. isTriggered)
    share: annotated ? Math.round((count / annotated) * 10000) / 10000 : null, // доля от размеченных
    distribution: distributionOf(jev_type, rows),
    sentiment: sentimentBreakdown(triggeredIds, sentimentMap),
  };
}

// Тема-статистика по вопросам: по каждому question/item — count, доля от
// размеченных, распределение value, разбивка triggered по сентименту.
// filters: {apps, stores, question_ids, dateFrom, dateTo, sentiment?}.
function getTopicStats(db, filters = {}) {
  const data = loadTopicData(db, filters);
  const topics = computeTopics(data.questions, data.annos, data.reviewApp);
  const questions = topics.map((t) => {
    const annotated = new Set();
    const triggered = new Set();
    for (const s of t.perApp.values()) {
      for (const id of s.annotated) annotated.add(id);
      for (const id of s.triggered) triggered.add(id);
    }
    return {
      question_id: t.question_id,
      question_key: t.question_key,
      title: t.question_title,
      layer: t.layer,
      item_key: t.item_key,
      jev_type: t.jev_type,
      ...topicStats(t.rows, annotated, triggered, t.jev_type, data.sentimentMap),
    };
  });
  return {
    api_version: API_VERSION,
    period: { dateFrom: filters.dateFrom ?? null, dateTo: filters.dateTo ?? null },
    apps: arr(filters.apps).map(String).length
      ? arr(filters.apps).map(String)
      : [...new Set([...data.reviewApp.values()].filter(Boolean))],
    sentiment_filter: data.sentimentFilter,
    total: data.ids.length, // отзывов в области (после фильтра сентимента)
    questions,
  };
}

// Те же темы, но срез по приложениям рядом (сгруппированные бары дашборда, §10).
// Возвращает {questions: [{..., apps: [{app_key, count, share, ...}]}]}.
function compareApps(db, filters = {}) {
  const data = loadTopicData(db, filters);
  const topics = computeTopics(data.questions, data.annos, data.reviewApp);
  // порядок приложений: запрошенные, затем найденные в данных
  const requested = [...new Set(arr(filters.app_keys ?? filters.apps).map(String))];
  const found = [...new Set([...data.reviewApp.values()].filter(Boolean))];
  const appOrder = [...new Set([...requested, ...found])];

  const questions = topics.map((t) => ({
    question_id: t.question_id,
    question_key: t.question_key,
    title: t.question_title,
    layer: t.layer,
    item_key: t.item_key,
    jev_type: t.jev_type,
    apps: appOrder.map((app) => {
      const s = t.perApp.get(app);
      if (!s) {
        return { app_key: app, annotated: 0, count: 0, share: null, distribution: emptyDist(t.jev_type), sentiment: emptySentiment() };
      }
      return { app_key: app, ...topicStats(s.rows, s.annotated, s.triggered, t.jev_type, data.sentimentMap) };
    }),
  }));
  return {
    api_version: API_VERSION,
    period: { dateFrom: filters.dateFrom ?? null, dateTo: filters.dateTo ?? null },
    apps: appOrder,
    sentiment_filter: data.sentimentFilter,
    questions,
  };
}

// Примеры срабатываний вопросов в области одного приложения: топ-отзывы по
// конфиденсу аннотации. Для панели «примеры по строке» вкладки «Сравнение».
// filters: {app_keys, stores, question_ids, dateFrom, dateTo, sentiment?,
//           per_question = 6}.
// Возвращает {groups: [{question_id, question_key, title, total, rows}]};
// rows — отзывы без author (гигиена §9) + sentiment отзыва (для маркера).
function getQuestionExamples(db, filters = {}) {
  const perQuestion = Number.isFinite(filters.per_question) ? filters.per_question : 6;
  const data = loadTopicData(db, filters);
  const reviewById = new Map(data.scope.map((r) => [r.id, r]));
  const groups = [];
  for (const q of data.questions) {
    // лучшие по конфиденсу сработавшие отзывы вопроса
    const conf = new Map(); // review_id → max confidence сработавшей аннотации
    for (const a of data.annos) {
      if (a.question_id !== q.id || !isTriggered(a)) continue;
      const c = a.confidence === null || a.confidence === undefined ? -1 : Number(a.confidence);
      if (!conf.has(a.review_id) || c > conf.get(a.review_id)) conf.set(a.review_id, c);
    }
    const ids = [...conf.keys()].sort((a, b) => (conf.get(b) ?? 0) - (conf.get(a) ?? 0));
    const rows = ids
      .slice(0, perQuestion)
      .map((id) => reviewById.get(id))
      .filter(Boolean)
      .map(({ author, ...r }) => ({ ...r, sentiment: data.sentimentMap.get(r.id) ?? null }));
    groups.push({ question_id: q.id, question_key: q.key, title: q.title, total: ids.length, rows });
  }
  return {
    api_version: API_VERSION,
    sentiment_filter: data.sentimentFilter,
    period: { dateFrom: filters.dateFrom ?? null, dateTo: filters.dateTo ?? null },
    groups,
  };
}

// --- getTimeseries ------------------------------------------------------------

const dayOf = (iso) => (iso ? String(iso).slice(0, 10) : null);

// Метка бакета по дню: day → 'YYYY-MM-DD', week → понедельник недели,
// month → 'YYYY-MM', quarter → 'YYYY-QN' (fix4 С1: шаг «1 квартал»).
function bucketOfDay(dayStr, bucket) {
  if (bucket === 'day') return dayStr;
  if (bucket === 'month') return dayStr.slice(0, 7);
  if (bucket === 'quarter') {
    const [y, m] = dayStr.split('-').map(Number);
    return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
  }
  const d = new Date(`${dayStr}T00:00:00.000Z`);
  const monday = new Date(d);
  monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

// Следующая метка бакета (для генерации непрерывной оси).
function nextBucketLabel(label, bucket) {
  if (bucket === 'month') {
    const [y, m] = label.split('-').map(Number);
    return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); // 1-е число следующего
  }
  if (bucket === 'quarter') {
    // label 'YYYY-QN' → начало следующего квартала (+3 месяца)
    const [y, q] = label.split('-Q').map(Number);
    return `${q === 4 ? y + 1 : y}-Q${(q % 4) + 1}`;
  }
  const days = bucket === 'week' ? 7 : 1;
  const d = new Date(`${label}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Непрерывная ось бакетов от первого до последнего дня. Без дат и данных — [].
// who — имя метода для текста защитной ошибки (лимит бакетов).
function bucketRange(firstDay, lastDay, bucket, who = 'getTimeseries') {
  if (!firstDay || !lastDay) return [];
  let cur = bucketOfDay(firstDay, bucket);
  const end = bucketOfDay(lastDay, bucket);
  const out = [cur];
  while (cur < end) {
    cur = nextBucketLabel(cur, bucket);
    out.push(cur);
    if (out.length > 2000) {
      throw new Error(`${who}: слишком много бакетов (${out.length}+), возьмите bucket крупнее`);
    }
  }
  return out;
}

// Динамика темы во времени — формат готов для SVG-графика дашборда (§10):
// {buckets: [метка...], series: [{app_key, points: [n], shares: [n|null], annotated: [n]}]}.
// params: {app_keys, question_id (id или ключ), bucket: 'day'|'week'|'month'|'quarter',
//          dateFrom, dateTo, value (класс choice-вопроса, напр. 'negative'),
//          min_score (порог score-вопроса, по умолчанию 1)}.
// points — «тема сработала» (noul ≥ 0.5 / класс / score ≥ min_score);
// shares — доля points от annotated в бакете; annotated — размечено по вопросу.
function getTimeseries(db, params = {}) {
  const { app_keys, question_id, bucket = 'month', dateFrom, dateTo, value = null, min_score = 1 } = params;
  if (!['day', 'week', 'month', 'quarter'].includes(bucket)) {
    throw new Error(`getTimeseries: bucket должен быть day|week|month|quarter, получено "${bucket}"`);
  }
  const q = questionsDb.getQuestionWithItems(db, question_id);
  if (!q) throw new Error(`getTimeseries: вопрос не найден (${question_id})`);
  const item = q.items[0];
  if (!item) throw new Error(`getTimeseries: у вопроса ${q.key} нет items`);

  const scope = loadScopeReviews(db, { app_keys, dateFrom, dateTo });
  const reviewById = new Map(scope.map((r) => [r.id, r]));
  const annos = loadActualAnnotationsForReviews(db, scope.map((r) => r.id), [q.id]).filter(
    (a) => a.item_key === item.item_key
  );

  // триггер для этого вопроса (отличается от isTriggered: choice умеет
  // срезать по классу, score — по порогу)
  const trig = (a) => {
    if (item.jev_type === 'noul') return a.noul !== null && Number(a.noul) >= 0.5;
    if (item.jev_type === 'choice') {
      return value ? a.choice === value : a.choice !== null && a.choice !== undefined;
    }
    return a.score !== null && Number(a.score) >= Number(min_score);
  };

  // счётчики по (app → день): размечено по вопросу / сработало
  const annStats = new Map(); // app → Map(день → {annotated, triggered})
  for (const a of annos) {
    const r = reviewById.get(a.review_id);
    if (!r) continue;
    const d = dayOf(r.review_date);
    if (!d) continue;
    if (!annStats.has(r.app_key)) annStats.set(r.app_key, new Map());
    const m = annStats.get(r.app_key);
    const cur = m.get(d) || { annotated: 0, triggered: 0 };
    cur.annotated += 1;
    if (trig(a)) cur.triggered += 1;
    m.set(d, cur);
  }

  // ось бакетов: от dateFrom (или самого раннего отзыва) до dateTo (или позднего)
  const days = scope.map((r) => dayOf(r.review_date)).filter(Boolean).sort();
  const fromDay = normDate(dateFrom, false) ? String(dateFrom).slice(0, 10) : days[0] ?? null;
  const toDay = normDate(dateTo, true) ? String(dateTo).slice(0, 10) : days[days.length - 1] ?? null;
  const buckets = bucketRange(fromDay, toDay, bucket);
  const idx = new Map(buckets.map((b, i) => [b, i]));

  const requested = [...new Set(arr(app_keys).map(String))];
  const apps = requested.length ? requested : [...annStats.keys()];
  const series = apps.map((app) => {
    const points = new Array(buckets.length).fill(0);
    const annotated = new Array(buckets.length).fill(0);
    for (const [d, s] of annStats.get(app) || []) {
      const i = idx.get(bucketOfDay(d, bucket));
      if (i === undefined) continue;
      annotated[i] += s.annotated;
      points[i] += s.triggered;
    }
    const shares = points.map((n, i) => (annotated[i] ? Math.round((n / annotated[i]) * 10000) / 10000 : null));
    return { app_key: app, points, shares, annotated };
  });

  return {
    api_version: API_VERSION,
    question_id: q.id,
    question_key: q.key,
    item_key: item.item_key,
    jev_type: item.jev_type,
    value: value ?? null,
    bucket,
    period: { dateFrom: dateFrom ?? null, dateTo: dateTo ?? null },
    buckets,
    series,
  };
}

// --- getRatingTimeseries ------------------------------------------------------

// Динамика средней оценки (мини-график вкладки «Отзывы», §10): по каждому
// бакету — средний rating отзывов области (reviews с rating NOT NULL; нет
// отзывов с оценкой → null) и количество отзывов. Бакеты/диапазон — та же
// механика, что у getTimeseries (bucketOfDay/bucketRange, границы по
// dateFrom/dateTo или крайним отзывам области, тот же защитный лимит).
// params: {app_keys, stores, bucket: 'day'|'week'|'month', dateFrom, dateTo}.
// Возвращает {buckets: [метка...], series: [{key: 'avg_rating',
// title: 'Средняя оценка', points: [число 1..5 | null]}, {key: 'count',
// title: 'Отзывов', points: [n]}]} — точки выровнены по оси buckets.
function getRatingTimeseries(db, params = {}) {
  const { app_keys, stores, bucket = 'day', dateFrom, dateTo } = params;
  if (!['day', 'week', 'month'].includes(bucket)) {
    throw new Error(`getRatingTimeseries: bucket должен быть day|week|month, получено "${bucket}"`);
  }

  const scope = loadScopeReviews(db, { app_keys, stores, dateFrom, dateTo });

  // счётчики по дню: отзывов всего и сумма оценок (rating NOT NULL)
  const dayStats = new Map(); // день → {count, rated, sum}
  for (const r of scope) {
    const d = dayOf(r.review_date);
    if (!d) continue;
    const cur = dayStats.get(d) || { count: 0, rated: 0, sum: 0 };
    cur.count += 1;
    if (r.rating !== null && r.rating !== undefined) {
      cur.rated += 1;
      cur.sum += Number(r.rating);
    }
    dayStats.set(d, cur);
  }

  // ось бакетов: от dateFrom (или самого раннего отзыва) до dateTo (или позднего)
  const days = scope.map((r) => dayOf(r.review_date)).filter(Boolean).sort();
  const fromDay = normDate(dateFrom, false) ? String(dateFrom).slice(0, 10) : days[0] ?? null;
  const toDay = normDate(dateTo, true) ? String(dateTo).slice(0, 10) : days[days.length - 1] ?? null;
  const buckets = bucketRange(fromDay, toDay, bucket, 'getRatingTimeseries');
  const idx = new Map(buckets.map((b, i) => [b, i]));

  // складываем дни в бакеты (день за пределами оси игнорируется)
  const count = new Array(buckets.length).fill(0);
  const rated = new Array(buckets.length).fill(0);
  const sum = new Array(buckets.length).fill(0);
  for (const [d, s] of dayStats) {
    const i = idx.get(bucketOfDay(d, bucket));
    if (i === undefined) continue;
    count[i] += s.count;
    rated[i] += s.rated;
    sum[i] += s.sum;
  }

  const avgRating = (i) => (rated[i] ? Math.round((sum[i] / rated[i]) * 100) / 100 : null);

  return {
    api_version: API_VERSION,
    bucket,
    period: { dateFrom: dateFrom ?? null, dateTo: dateTo ?? null },
    buckets,
    series: [
      { key: 'avg_rating', title: 'Средняя оценка', points: buckets.map((_, i) => avgRating(i)) },
      { key: 'count', title: 'Отзывов', points: count },
    ],
  };
}

// --- getQuestionStats ---------------------------------------------------------

// Статистика по вопросам (вкладка «Вопросы»): размечено, распределение
// confidence, needs_human (confidence < min_confidence вопроса или NULL),
// gold precision (если есть gold-метки). {app_key?} — область одним приложением.
function getQuestionStats(db, { app_key } = {}) {
  const rows = db
    .prepare(
      `WITH ranked AS (
         SELECT a.*, ROW_NUMBER() OVER (
           PARTITION BY a.review_id, a.question_id, a.item_key
           ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                    a.created_at DESC, a.id DESC
         ) AS rn
         FROM annotations a
         JOIN reviews r ON r.id = a.review_id
         WHERE a.text_hash = r.text_hash ${app_key ? 'AND r.app_key = ?' : ''}
       )
       SELECT a.question_id, a.review_id, a.item_key, a.confidence,
              q.key AS question_key, q.title, q.layer, q.min_confidence, q.active, q.version
       FROM ranked a
       JOIN questions q ON q.id = a.question_id
       WHERE a.rn = 1`
    )
    .all(...(app_key ? [app_key] : []));

  // распределение confidence по аннотациям (items) вопроса
  const bucketOf = (c) => {
    if (c === null || c === undefined) return 'null';
    if (c < 0.5) return '<0.5';
    if (c < 0.7) return '0.5-0.7';
    if (c < 0.85) return '0.7-0.85';
    if (c < 0.95) return '0.85-0.95';
    return '>=0.95';
  };
  const CONF_BUCKETS = ['null', '<0.5', '0.5-0.7', '0.7-0.85', '0.85-0.95', '>=0.95'];

  const fold = new Map(); // question_id → агрегат
  for (const row of rows) {
    let f = fold.get(row.question_id);
    if (!f) {
      f = {
        question_id: row.question_id,
        question_key: row.question_key,
        title: row.title,
        layer: row.layer,
        active: Boolean(row.active),
        version: row.version,
        min_confidence: row.min_confidence,
        reviews: new Set(),
        needsHuman: new Set(),
        confidence: Object.fromEntries(CONF_BUCKETS.map((b) => [b, 0])),
        // кумулятивные пороги уверенности для «паспорта» вопроса в UI
        confLevels: Object.fromEntries(['95+', '80+', '60+', '40-', '20-'].map((k) => [k, 0])),
      };
      fold.set(row.question_id, f);
    }
    f.reviews.add(row.review_id);
    f.confidence[bucketOf(row.confidence)] += 1;
    const c = row.confidence;
    if (c === null || c === undefined) {
      f.confLevels['20-'] += 0; // без конфиденса — ни в один порог не попадаем
    } else {
      if (c >= 0.95) f.confLevels['95+'] += 1;
      if (c >= 0.8) f.confLevels['80+'] += 1;
      if (c >= 0.6) f.confLevels['60+'] += 1;
      if (c < 0.4) f.confLevels['40-'] += 1;
      if (c < 0.2) f.confLevels['20-'] += 1;
    }
    if (row.confidence === null || row.confidence === undefined || row.confidence < row.min_confidence) {
      f.needsHuman.add(row.review_id);
    }
  }

  const goldByQ = new Map(goldDb.precisionPerQuestion(db).map((g) => [g.question_id, g]));
  const questions = questionsDb
    .listQuestions(db)
    .map((q) => {
      const f = fold.get(q.id);
      const g = goldByQ.get(q.id) ?? null;
      return {
        question_id: q.id,
        question_key: q.key,
        title: q.title,
        layer: q.layer,
        active: Boolean(q.active),
        version: q.version,
        min_confidence: q.min_confidence,
        annotated: f ? f.reviews.size : 0, // отзывов с актуальной разметкой
        needs_human: f ? f.needsHuman.size : 0,
        confidence: f ? f.confidence : Object.fromEntries(CONF_BUCKETS.map((b) => [b, 0])),
        confidence_levels: f ? f.confLevels : Object.fromEntries(['95+', '80+', '60+', '40-', '20-'].map((k) => [k, 0])),
        gold: g ? { gold_count: g.gold_count, matched: g.matched, precision: g.precision } : null,
      };
    })
    .sort((a, b) => (a.layer + a.question_key).localeCompare(b.layer + b.question_key));

  return { api_version: API_VERSION, app_key: app_key ?? null, questions };
}

// --- цитаты -------------------------------------------------------------------

const QUOTE_SELECT = `
  SELECT q.id, q.review_id, q.question_id, q.run_id, q.quote, q.validated, q.model,
         q.request_id, q.created_at,
         r.app_key, apps.name AS app_name, r.store, r.review_date, r.rating,
         r.title, r.body, r.review_url
  FROM quotes q
  JOIN reviews r ON r.id = q.review_id
  JOIN apps ON apps.app_key = r.app_key`;

// Цитаты прогона (джойн отзывов и приложений; author не отдаём).
function getQuotesForRun(db, run_id, { limit = 200 } = {}) {
  return db
    .prepare(`${QUOTE_SELECT} WHERE q.run_id = ? ORDER BY q.review_id, q.question_id LIMIT ?`)
    .all(run_id, Number.isFinite(limit) ? limit : 200);
}

// Цитаты перечисленных отзывов (опционально — один вопрос).
function getQuotesForReviews(db, review_ids, { question_id = null, limit = 200 } = {}) {
  const ids = [...new Set(arr(review_ids).map(Number))].filter((x) => Number.isInteger(x) && x > 0);
  if (!ids.length) return [];
  const qCond = question_id !== null && question_id !== undefined ? 'AND q.question_id = ?' : '';
  const qParams = question_id !== null && question_id !== undefined ? [question_id] : [];
  return db
    .prepare(
      `${QUOTE_SELECT} WHERE q.review_id IN (${ids.map(() => '?').join(', ')}) ${qCond}
       ORDER BY q.review_id, q.question_id LIMIT ?`
    )
    .all(...ids, ...qParams, Number.isFinite(limit) ? limit : 200);
}

// --- фабрика ------------------------------------------------------------------

// Фабрика с привязанным db — удобно для сервера дашборда.
function createQueryApi(db) {
  return {
    api_version: API_VERSION,
    getReviews: (filters) => getReviews(db, filters),
    getCoverage: (filters) => getCoverage(db, filters),
    getTopicStats: (filters) => getTopicStats(db, filters),
    getTimeseries: (params) => getTimeseries(db, params),
    getRatingTimeseries: (params) => getRatingTimeseries(db, params),
    compareApps: (filters) => compareApps(db, filters),
    getQuestionExamples: (filters) => getQuestionExamples(db, filters),
    getQuestionStats: (filters) => getQuestionStats(db, filters),
    getQuotesForRun: (run_id, opts) => getQuotesForRun(db, run_id, opts),
    getQuotesForReviews: (review_ids, opts) => getQuotesForReviews(db, review_ids, opts),
  };
}

module.exports = {
  API_VERSION,
  // публичный QueryApi
  getReviews,
  getCoverage,
  getTopicStats,
  getTimeseries,
  getRatingTimeseries,
  compareApps,
  getQuestionExamples,
  getQuestionStats,
  getQuotesForRun,
  getQuotesForReviews,
  createQueryApi,
  // внутренние — для core/query/selection.js и core/report/report.js
  loadScopeReviews,
  loadActualAnnotationsForReviews,
  groupAnnosByReview,
  resolveQuestions,
  isTriggered,
  distributionOf,
  sentimentBreakdown,
  ftsQuery,
  normDate,
  dayOf,
  bucketOfDay,
};
