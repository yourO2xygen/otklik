'use strict';
// core/agent/selections.js — подборки: читатели (SQL) + мутации прямыми
// вызовами core/query/selection.js (зеркало python/otklik/selections.py,
// мост bridge не нужен — мы уже в Node).
//
// Правило отбора — канонический params_json с api_version; исполняет его
// ядро (createSelection/runSelection). Библиотека:
// - читает подборки/прогоны/совпадения/диффы структурированно (SQL);
// - создаёт/правит/запускает подборки вызовом ядра (одна реализация правила);
// - возвращает готовые факты (run_id, matched/scanned, цитаты) из БД.

const selectionsDb = require('../db/selections');
const questionsDb = require('../db/questions');
const { dbOf } = require('./env');
const agentQuery = require('./query');
const { asList, dedup } = require('./query');

const QUOTE_TOP_FOR_RUN = 30; // столько топ-отзывов обкладывается цитатами в ядре

const parseJsonMaybe = (s, fallback = null) => {
  if (s === null || s === undefined || s === '') return fallback;
  try { return JSON.parse(s); } catch (_) { return fallback; }
};

// --- читатели -----------------------------------------------------------------------

// Подборки: правила + счётчики прогонов + список прогонов. opts: {limit=50, db}.
function listSelections(opts = {}) {
  const db = dbOf(opts);
  const limit = Number.isFinite(opts.limit) ? opts.limit : 50;
  const rows = db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM selection_runs r WHERE r.selection_id = s.id) AS runs_count
       FROM selections s ORDER BY s.id DESC LIMIT ?`
    )
    .all(limit);
  for (const s of rows) {
    s.params = parseJsonMaybe(s.params_json, {});
    s.overrides = parseJsonMaybe(s.overrides_json, null);
    s.runs = db
      .prepare(
        'SELECT id, run_date, matched_count, scanned_count, report_path FROM selection_runs WHERE selection_id = ? ORDER BY id DESC'
      )
      .all(s.id);
  }
  return rows;
}

// Одна подборка с params/overrides (распарсены) и списком прогонов.
function getSelection(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.id);
  if (!Number.isInteger(id)) throw new Error('get_selection: укажите числовой id подборки');
  const s = db.prepare('SELECT * FROM selections WHERE id = ?').get(id);
  if (!s) return null;
  s.params = parseJsonMaybe(s.params_json, {});
  s.overrides = parseJsonMaybe(s.overrides_json, null);
  s.runs = db
    .prepare(
      'SELECT id, run_date, matched_count, scanned_count, report_path, params_snapshot_json FROM selection_runs WHERE selection_id = ? ORDER BY id DESC'
    )
    .all(s.id);
  for (const r of s.runs) r.params_snapshot = parseJsonMaybe(r.params_snapshot_json, null);
  return s;
}

// Прогон: счётчики matched/scanned, ссылка на подборку, цитаты, отчёт.
function getRun(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.run_id);
  if (!Number.isInteger(id)) throw new Error('get_run: укажите числовой run_id');
  const r = db.prepare('SELECT * FROM selection_runs WHERE id = ?').get(id);
  if (!r) return null;
  const sel = db
    .prepare('SELECT id, name, question_text, params_json, api_version FROM selections WHERE id = ?')
    .get(r.selection_id);
  r.selection = sel
    ? {
        id: sel.id, name: sel.name, question_text: sel.question_text,
        params: parseJsonMaybe(sel.params_json, {}), api_version: sel.api_version,
      }
    : null;
  r.quotes_count = db.prepare('SELECT COUNT(*) AS n FROM quotes WHERE run_id = ?').get(r.id).n || 0;
  return r;
}

// Отзывы прогона (matched) с total. author вырезан (нет в SELECT).
// opts: {run_id, limit=50, offset=0, truncate, db}.
function runReviews(opts = {}) {
  const db = dbOf(opts);
  const runId = Number(opts.run_id);
  if (!Number.isInteger(runId)) throw new Error('run_reviews: укажите числовой run_id');
  const limit = Number.isFinite(opts.limit) ? opts.limit : 50;
  const offset = Number.isFinite(opts.offset) ? opts.offset : 0;
  const total = db.prepare('SELECT COUNT(*) AS n FROM selection_matches WHERE run_id = ?').get(runId).n || 0;
  const rows = db
    .prepare(
      `SELECT r.id, r.app_key, a.name AS app_name, r.store, r.rating, r.title, r.body,
              r.review_date, r.app_version, r.review_url
       FROM selection_matches m
       JOIN reviews r ON r.id = m.review_id
       JOIN apps a ON a.app_key = r.app_key
       WHERE m.run_id = ?
       ORDER BY r.id LIMIT ? OFFSET ?`
    )
    .all(runId, limit, offset);
  if (opts.truncate) {
    for (const r of rows) {
      r.title = agentQuery.trunc(r.title, opts.truncate);
      r.body = agentQuery.trunc(r.body, opts.truncate);
    }
  }
  return { total, limit, offset, rows };
}

// Структурный дифф двух прогонов: both/onlyA/onlyB (counts + примеры id).
// opts: {run_a, run_b, sample_limit=20, db}.
function diffCounts(opts = {}) {
  const db = dbOf(opts);
  const runA = Number(opts.run_a);
  const runB = Number(opts.run_b);
  if (!Number.isInteger(runA) || !Number.isInteger(runB)) {
    throw new Error('diff_counts: укажите числовые run_a и run_b');
  }
  const sampleLimit = Number.isFinite(opts.sample_limit) ? opts.sample_limit : 20;
  const ids = (runId) =>
    new Set(
      db.prepare('SELECT review_id FROM selection_matches WHERE run_id = ?').all(runId).map((r) => r.review_id)
    );
  const a = ids(runA);
  const b = ids(runB);
  const both = [...a].filter((x) => b.has(x)).sort((x, y) => x - y);
  const onlyA = [...a].filter((x) => !b.has(x)).sort((x, y) => x - y);
  const onlyB = [...b].filter((x) => !a.has(x)).sort((x, y) => x - y);
  return {
    run_a: { id: runA, matched: a.size },
    run_b: { id: runB, matched: b.size },
    both: { count: both.length, sample: both.slice(0, sampleLimit) },
    only_a: { count: onlyA.length, sample: onlyA.slice(0, sampleLimit) },
    only_b: { count: onlyB.length, sample: onlyB.slice(0, sampleLimit) },
  };
}

// --- мутации (прямые вызовы ядра) ----------------------------------------------------

// Ключи вопросов -> числовые id (canonicalParams ждёт id в ключах
// question_values/question_scores). Бросает ошибку с именами ненайденных.
function resolveQuestionIds(db, tokens) {
  const out = {};
  const missing = [];
  for (const tok of tokens) {
    const q = questionsDb.getQuestionWithItems(db, tok);
    if (!q) missing.push(String(tok));
    else out[String(tok)] = q.id;
  }
  if (missing.length) throw new Error(`вопросы не найдены: ${missing.join(', ')} (см. snapshot().questions)`);
  return out;
}

// Создать подборку (правило отбора). Возвращает полную карточку из БД.
// opts: {name, question (текст вопроса пользователя), apps (обязателен),
//        questions (ключи/ids jev-вопросов), date_from, date_to, stores,
//        ratings, q (ключевые слова FTS: строка через запятую или список),
//        scores: {вопрос: порог 0..3 | 'info'|'minor'|'major'|'blocker'},
//        values: {вопрос: [классы choice]}, match: 'all'(И)|'any'(ИЛИ),
//        include/exclude: review_id поверх правила, ts_code, db}.
function createSelection(opts = {}) {
  const db = dbOf(opts);
  const { name, question } = opts;
  if (!name || !question) throw new Error('create_selection: обязательны name и question (текст вопроса)');
  const apps = dedup(asList(opts.apps).map(String));
  if (!apps.length) throw new Error('create_selection: apps обязателен — хотя бы один app_key (см. snapshot().apps)');
  const questions = dedup(asList(opts.questions).map((x) => String(x)));

  // q — ключевые слова FTS (через запятую или список), как --q в CLI.
  const keywords = asList(opts.q);
  const byId = resolveQuestionIds(db, questions);
  const toKeyed = (mapping) => {
    const out = {};
    for (const [k, v] of Object.entries(mapping || {})) {
      const id = byId[k] ?? (Number.isInteger(Number(k)) ? Number(k) : null);
      if (id === null || !questions.includes(String(k))) {
        throw new Error(`scores/values: вопрос «${k}» не входит в questions подборки`);
      }
      out[id] = v;
    }
    return out;
  };
  const questionValues = toKeyed(opts.values);
  const questionScores = toKeyed(opts.scores);

  const params = {
    apps,
    stores: dedup(asList(opts.stores).map(String)),
    dateFrom: opts.date_from ? String(opts.date_from) : null,
    dateTo: opts.date_to ? String(opts.date_to) : null,
    ratings: dedup(asList(opts.ratings).map(Number)).filter((x) => Number.isInteger(x) && x >= 1 && x <= 5),
    keywords,
    questions,
    question_values: questionValues,
    question_scores: questionScores,
    match: opts.match === 'any' ? 'any' : 'all',
  };
  const overrides = {
    include: dedup(asList(opts.include).map(Number)).filter((x) => Number.isInteger(x) && x > 0),
    exclude: dedup(asList(opts.exclude).map(Number)).filter((x) => Number.isInteger(x) && x > 0),
  };
  if (overrides.include.length || overrides.exclude.length) {
    const known = db
      .prepare(
        `SELECT COUNT(DISTINCT id) AS n FROM reviews WHERE id IN (${[...new Set([...overrides.include, ...overrides.exclude])].join(',')})`
      )
      .get().n;
    if (known !== new Set([...overrides.include, ...overrides.exclude]).size) {
      throw new Error('include/exclude: часть review_id не найдена в базе');
    }
  }

  const core = require('../query/selection');
  const sel = core.createSelection(db, {
    name,
    question_text: String(question),
    params,
    ts_code: opts.ts_code ? String(opts.ts_code) : null,
    overrides: overrides.include.length || overrides.exclude.length ? overrides : null,
  });
  return getSelection({ id: sel.id, db });
}

// Правка отбора поверх правила: overrides include/exclude (дополняют текущие),
// имя, ts_code. params (область) не меняется — для этого создают новую подборку.
// opts: {id, include, exclude, set_name, ts_code, clear_ts_code, db}.
function editSelection(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.id);
  if (!Number.isInteger(id)) throw new Error('edit_selection: укажите числовой id подборки');
  const sel = selectionsDb.getSelection(db, id);
  if (!sel) throw new Error(`edit_selection: подборка ${id} не найдена`);

  const fields = {};
  const parseIdList = (raw) =>
    dedup(asList(raw).map(Number)).filter((x) => Number.isInteger(x) && x > 0);
  const cur = sel.overrides || { include: [], exclude: [] };
  const inc = opts.include
    ? [...new Set([...(cur.include || []), ...parseIdList(opts.include)])]
    : cur.include || [];
  const exc = opts.exclude
    ? [...new Set([...(cur.exclude || []), ...parseIdList(opts.exclude)])]
    : cur.exclude || [];
  if (opts.include || opts.exclude) {
    const ids = [...new Set([...inc, ...exc])];
    if (ids.length) {
      const known = db
        .prepare(`SELECT COUNT(DISTINCT id) AS n FROM reviews WHERE id IN (${ids.join(',')})`)
        .get().n;
      if (known !== ids.length) throw new Error('include/exclude: часть review_id не найдена в базе');
    }
    fields.overrides_json = { include: inc, exclude: exc };
  }
  if (opts.clear_ts_code) fields.ts_code = null;
  else if (opts.ts_code !== undefined && opts.ts_code !== null) fields.ts_code = String(opts.ts_code);
  if (opts.set_name) fields.name = String(opts.set_name);
  if (!Object.keys(fields).length) {
    throw new Error('edit_selection: нечего менять — дайте include/exclude/ts_code/clear_ts_code/set_name');
  }
  selectionsDb.updateSelection(db, id, fields);
  return getSelection({ id, db });
}

// Превью «попал / за бортом» с объяснением — ДО прогона. Структурированный
// объект ядра (карточки отзывов + why-строки по каждому вопросу правила).
// opts: {id, in_limit=5, out_limit=5, text_limit=500, db}.
function previewSelection(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.id);
  if (!Number.isInteger(id)) throw new Error('preview_selection: укажите числовой id подборки');
  const sel = selectionsDb.getSelection(db, id);
  if (!sel) throw new Error(`preview_selection: подборка ${id} не найдена`);
  const core = require('../query/selection');
  return core.previewSelection(db, sel, {
    inLimit: Number.isFinite(opts.in_limit) ? opts.in_limit : 5,
    outLimit: Number.isFinite(opts.out_limit) ? opts.out_limit : 5,
    textLimit: opts.text_limit === undefined ? 500 : opts.text_limit,
  });
}

// Прогон подборки (правило + цитаты deepseek для топ-30 — нужен токен).
// Синхронно; возвращает факты прогона из БД (run_id, matched, scanned, цитаты).
// opts: {id, skip_quotes=false, quotes_limit, db}. При сетевой недоступности
// шлюза — skip_quotes=true и дословные цитаты смотрите в run_reviews.
async function runSelection(opts = {}) {
  const db = dbOf(opts);
  const id = Number(opts.id);
  if (!Number.isInteger(id)) throw new Error('run_selection: укажите числовой id подборки');
  const { requireApiToken } = require('./env');
  if (!opts.skip_quotes) requireApiToken(); // цитаты — deepseek, токен нужен до старта

  const core = require('../query/selection');
  const res = await core.runSelection(db, id, {
    skip_quotes: opts.skip_quotes === true,
    ...(opts.quotes_limit !== undefined ? { quotes_limit: opts.quotes_limit } : {}),
  });
  const runRow = getRun({ run_id: res.run_id, db });
  const quotes = agentQuery.getQuotesForRun({ run_id: res.run_id, limit: QUOTE_TOP_FOR_RUN, db });
  return {
    run_id: res.run_id,
    selection_id: id,
    matched: res.matched_count,
    scanned: res.scanned_count,
    share: res.scanned_count ? Math.round((res.matched_count / res.scanned_count) * 10000) / 10000 : null,
    ts_errors: res.ts_errors ?? 0,
    quotes,
    quotes_count: quotes.length,
    quotes_stage: res.quotes, // {skipped, extracted, error?} — итог этапа цитат
    run: runRow,
  };
}

// Топ-темы: автокластеризация словосочетаний (детерминированно, без LLM).
// По прогону (run_id) или live-матчингом подборки (selection_id).
// opts: {run_id | selection_id, limit=10, db}.
function themes(opts = {}) {
  const db = dbOf(opts);
  if (opts.run_id === undefined && opts.selection_id === undefined) {
    throw new Error('themes: укажите run_id или selection_id');
  }
  const core = require('../query/selection');
  return core.selectionThemes(db, {
    run_id: opts.run_id !== undefined ? Number(opts.run_id) : null,
    selection_id: opts.selection_id !== undefined ? Number(opts.selection_id) : null,
    limit: Number.isFinite(opts.limit) ? opts.limit : 10,
  });
}

// Сравнение прогонов ядром: both/onlyA/onlyB (массивы review_id) + темы
// (новые/выросли/упали) + снапшоты правил. opts: {run_a, run_b, db}.
function diffRuns(opts = {}) {
  const db = dbOf(opts);
  const core = require('../query/selection');
  return core.diffRuns(db, Number(opts.run_a), Number(opts.run_b));
}

module.exports = {
  QUOTE_TOP_FOR_RUN,
  listSelections,
  getSelection,
  getRun,
  runReviews,
  diffCounts,
  createSelection,
  editSelection,
  previewSelection,
  runSelection,
  themes,
  diffRuns,
};
