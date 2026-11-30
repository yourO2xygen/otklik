'use strict';
// Подборки и прогоны (§9 плана) — ядро воспроизводимости ТЗ:
// «в следующем выпуске действуют те же правила отбора».
//
// Правило отбора = ДЕТЕРМИНИРОВАННАЯ функция над БД:
//   1) область params: приложения / сторы / период / оценки / ключевые слова (FTS);
//   2) вопросное правило: отзыв «попадает», если сработал хотя бы один вопрос
//      подборки — noul-item' (noul ≥ 0.5) пользовательского вопроса (имя item'а
//      любое: у большинства — имя домена, исторически 'relevant') ИЛИ
//      noul-значение самого вопроса у базового (layer='base');
//   3) overrides: exclude > include (ручные правки «на примере», §12);
//   4) ts_code (опционально): JS-фильтр (review, annotations) => truthy поверх
//      params-правила. Код ДОВЕРЕННЫЙ (пишет агент-компилятор), поэтому
//      исполняется через new Function без песочницы; api_version фиксируется
//      в подборке. Приоритет: exclude > include > ts_code > params-правило.
//
// Инвариант: matched ⊆ scanned. scanned («просмотрено») = область params
// + принудительно включённые overrides.include.
//
// Прогон (runSelection) фиксирует результат в selection_runs/selection_matches
// и (не офлайн) добывает цитаты через core/annotate/quotes.extractQuotes —
// этап выключается флагом skip_quotes (оффлайн-тесты, смоук без сети).

const {
  API_VERSION,
  loadScopeReviews,
  loadActualAnnotationsForReviews,
  groupAnnosByReview,
  distributionOf,
} = require('./index');
const selectionsDb = require('../db/selections');
const runsDb = require('../db/runs');
const questionsDb = require('../db/questions');
const reviewsDb = require('../db/reviews');
const { extractQuotes } = require('../annotate/quotes');

const QUOTES_LIMIT_DEFAULT = 30; // отзывов на этап цитат (лучшие по confidence)

// --- создание -----------------------------------------------------------------

// Канонизация params подборки: ключи вопросов → числовые id (детерминизм:
// правило ссылается на id; question_keys хранится рядом для читаемости).
// params: {apps: [app_key], stores: [...], dateFrom, dateTo, ratings: [1..5],
//          keywords: [...], questions: [id|key]}.
function canonicalParams(db, params) {
  const p = params || {};
  const apps = [...new Set((p.apps ?? []).map(String).filter(Boolean))];
  if (!apps.length) throw new Error('params.apps обязателен: хотя бы одно приложение (app_key)');

  const asked = (p.questions ?? []).filter((x) => x !== null && x !== undefined);
  const resolved = asked.map((idOrKey) => questionsDb.getQuestionWithItems(db, idOrKey)).filter(Boolean);
  if (asked.length !== resolved.length) {
    const missing = asked.filter((x) => !resolved.some((q) => q.id === Number(x) || q.key === String(x)));
    throw new Error(`params.questions: не найдены вопросы ${JSON.stringify(missing)}`);
  }

  // Варианты choice-вопросов: question_values = { [question_id]: [варианты] }.
  // Валидируются по критериям item'ов вопроса: неизвестный вариант — ошибка
  // (правило остаётся воспроизводимым: сохранить нельзя, пока не исправишь).
  const knownChoices = {};
  for (const q of resolved) {
    for (const it of q.items || []) {
      if (it.jev_type !== 'choice' || !it.criteria_json) continue;
      // criteria_json может быть строкой (как хранится в БД) — парсим
      let crit = it.criteria_json;
      if (typeof crit === 'string') {
        try { crit = JSON.parse(crit); } catch (e) { crit = null; }
      }
      if (crit && typeof crit === 'object') knownChoices[q.id] = new Set(Object.keys(crit));
    }
  }
  const question_values = {};
  const rawVals = p.question_values || {};
  for (const q of resolved) {
    const allowed = knownChoices[q.id];
    if (!allowed) continue;
    const vs = (rawVals[q.id] ?? rawVals[String(q.id)] ?? [])
      .map(String)
      .filter((v) => allowed.has(v));
    if (vs.length) question_values[q.id] = [...new Set(vs)];
  }

  // Пороги score-вопросов: question_scores = { [question_id]: порог 0..3 }.
  // Порог — число или имя уровня по критериям item'а: для severity критерии
  // вида «info — …», «major — …» → 'major' = 2 («≥ major»). Неизвестное
  // имя/вне диапазона — ошибка канонизации (правило воспроизводимо или его нет).
  const SCORE_LEVELS = ['info', 'minor', 'major', 'blocker'];
  const knownScores = {};
  for (const q of resolved) {
    for (const it of q.items || []) {
      if (it.jev_type === 'score') knownScores[q.id] = it.criteria_json;
    }
  }
  const question_scores = {};
  const rawScores = p.question_scores || {};
  for (const q of resolved) {
    if (!knownScores[q.id]) continue;
    let th = rawScores[q.id] ?? rawScores[String(q.id)];
    if (th === null || th === undefined || th === '') continue;
    if (typeof th === 'string') {
      const level = SCORE_LEVELS.indexOf(th.trim().toLowerCase());
      th = level >= 0 ? level : Number(th);
    } else th = Number(th);
    if (!Number.isFinite(th) || th < 0 || th > 3) {
      throw new Error(`params.question_scores[${q.id}]: порог должен быть 0..3 или info/minor/major/blocker`);
    }
    question_scores[q.id] = th;
  }

  // Режим совпадения вопросов: 'all' = И (все вопросы сработали), 'any' = ИЛИ.
  // ДЕФОЛТ 'all' (решение по итогам исследования 29.11.2026). Подборки,
  // сохранённые ДО введения режима (в params_json нет поля match), читаются
  // как 'any' — их правила отбора обязаны воспроизводиться одинаково (ТЗ §6).
  const match = p.match === 'any' || p.match === 'all' ? p.match : 'any';

  return {
    apps,
    stores: [...new Set((p.stores ?? []).map(String).filter(Boolean))],
    dateFrom: p.dateFrom ? String(p.dateFrom) : null,
    dateTo: p.dateTo ? String(p.dateTo) : null,
    ratings: [...new Set((p.ratings ?? []).map(Number))].filter((x) => Number.isInteger(x) && x >= 1 && x <= 5),
    keywords: (p.keywords ?? []).map(String).filter(Boolean),
    questions: resolved.map((q) => q.id),
    question_keys: resolved.map((q) => q.key),
    question_values,
    question_scores,
    match,
  };
}

// Создать подборку: пишет selections с api_version текущего QueryApi.// {name, question_text, params, ts_code?, overrides? = {include:[], exclude:[]}}.
// Возвращает строку подборки (params/overrides распарсены).
function createSelection(db, { name, question_text, params, ts_code = null, overrides = null } = {}) {
  if (!name || !question_text) throw new Error('createSelection: обязательны name и question_text');
  // Дефолт для НОВЫХ подборок — режим И (match='all'); явный 'any' уважаем.
  const canon = canonicalParams(db, { match: 'all', ...params });
  const id = selectionsDb.createSelection(db, {
    name,
    question_text,
    params_json: canon,
    overrides_json: overrides || { include: [], exclude: [] },
    ts_code: ts_code || null,
    api_version: API_VERSION,
  });
  return selectionsDb.getSelection(db, id);
}

// --- правило попадания --------------------------------------------------------

// Вопрос «сработал» для отзыва по его актуальным аннотациям:
//   layer='base', noul-вопрос     → noul-значение вопроса ≥ 0.5;
//   layer='base', choice-вопрос   → задан набор вариантов question_values[q.id]
//                                   (валидируется канонизатором) и аннотация
//                                   choice входит в него (sentiment: negative/…);
//   layer='base', score-вопрос    → задан порог question_scores[q.id] и аннотация
//                                   score ≥ порога (severity: ≥ major и т.п.);
//   layer='user'                  → аннотация noul-item'а вопроса с noul ≥ 0.5
//                                   (имя item'а НЕ контракт: у user-вопросов это
//                                   имя домена — domain-auth/intent-bug/… — или
//                                   исторически 'relevant'; см. userNoulItemKey),
//                                   а если для вопроса заданы question_values —
//                                   ДОПОЛНИТЕЛЬНО choice-аннотация входит в
//                                   набор (узкое сужение по тональности темы).
// Правило без параметров (choice без вариантов, score без порога) не определено —
// вопрос не срабатывает. Превью честно пишет «правило попадания не задано».

// Ключ noul-item'а пользовательского вопроса (layer='user'). Имя item'а —
// конвенция, а не контракт: в живой БД у 21 из 22 user-вопросов это имя
// домена (domain-auth, intent-bug, …), и только у trudnosti-…-v2 — 'relevant'.
// noul-item у user-вопроса ровно один (сверено по данным); если вдруг
// noul-item'ов несколько — берём первый item вопроса из question_items,
// не любой.
function userNoulItemKey(question) {
  const items = question.items || [];
  const noul = items.filter((it) => it.jev_type === 'noul');
  if (!noul.length) return null;
  return (noul.length === 1 ? noul[0] : items[0]).item_key;
}

function questionHit(annoRows, question, questionValues, questionScores) {
  const rows = (annoRows || []).filter((a) => a.question_id === question.id);
  if (question.layer === 'base') {
    const vs = questionValues ? questionValues[question.id] : null;
    if (Array.isArray(vs) && vs.length) {
      return rows.some((a) => a.jev_type === 'choice' && a.choice != null && vs.includes(String(a.choice)));
    }
    const th = questionScores ? Number(questionScores[question.id]) : NaN;
    if (Number.isFinite(th)) {
      return rows.some((a) => a.jev_type === 'score' && a.score != null && Number(a.score) >= th);
    }
    return rows.some((a) => a.jev_type === 'noul' && a.noul !== null && Number(a.noul) >= 0.5);
  }
  // user: попадание = аннотация noul-item'а вопроса (любое имя, см. справку
  // над функцией) с noul ≥ 0.5; вопрос без noul-item (choice/score) не срабатывает
  const noulKey = userNoulItemKey(question);
  const relevant =
    noulKey !== null &&
    rows.some((a) => a.item_key === noulKey && a.jev_type === 'noul' && a.noul !== null && Number(a.noul) >= 0.5);
  if (!relevant) return false;
  const vs = questionValues ? questionValues[question.id] : null;
  if (Array.isArray(vs) && vs.length) {
    // сужение по варианту choice-item'а (например, тональность темы = негатив)
    return rows.some((a) => a.jev_type === 'choice' && a.choice != null && vs.includes(String(a.choice)));
  }
  return true;
}

// Карточка отзыва для ts_code (author вырезан — гигиена §12).
function reviewCard(review) {
  if (!review) return null;
  const { author, ...rest } = review;
  return rest;
}

// Карточки аннотаций отзыва для ts_code: плоские строки с распакованными
// значениями (noul/choice/score) и ключами вопроса.
function annoCards(annoRows) {
  return (annoRows || []).map((a) => ({
    question_id: a.question_id,
    question_key: a.question_key,
    item_key: a.item_key,
    jev_type: a.jev_type,
    noul: a.noul,
    choice: a.choice,
    score: a.score,
    confidence: a.confidence,
  }));
}

// Полное исполнение правила (внутреннее): возвращает и множества, и детали
// для превью. Публичная обёртка — matchSelection.
function matchWithDetails(db, selection) {
  const sel =
    typeof selection === 'object' && selection !== null
      ? selection
      : selectionsDb.getSelection(db, Number(selection));
  if (!sel) throw new Error(`matchSelection: подборка не найдена (${selection})`);
  if (String(sel.api_version) !== API_VERSION) {
    throw new Error(
      `matchSelection: api_version подборки "${sel.api_version}" ≠ "${API_VERSION}" — ` +
        'правило исполняется только совместимым QueryApi'
    );
  }

  const params = sel.params || {};
  const overrides = sel.overrides || {};
  const include = new Set((overrides.include ?? []).map(Number).filter(Number.isInteger));
  const exclude = new Set((overrides.exclude ?? []).map(Number).filter(Number.isInteger));

  // 1) область params (приложения/сторы/период/оценки/ключевые слова FTS)
  // (params хранит apps, а loadScopeReviews ожидает app_keys — маппим)
  const scope = loadScopeReviews(db, { ...params, app_keys: params.apps });
  const scopeIds = new Set(scope.map((r) => r.id));

  // 2) кандидаты: область + принудительно включённые (просмотрено = они же)
  const candidates = new Map(scope.map((r) => [r.id, r]));
  for (const id of include) {
    if (!scopeIds.has(id)) {
      const r = reviewsDb.getReview(db, id);
      if (r) candidates.set(id, r); // review не существует — override игнорируется
    }
  }
  const scannedIds = new Set(candidates.keys()); // инвариант: matched ⊆ scanned

  // 3) вопросы подборки и их актуальные аннотации на кандидатах
  const questions = (params.questions ?? [])
    .map((id) => questionsDb.getQuestionWithItems(db, id))
    .filter(Boolean);
  const annosByReview = groupAnnosByReview(
    loadActualAnnotationsForReviews(db, [...scannedIds], questions.map((q) => q.id))
  );

  // 4) ts_code — компилируем один раз (код доверенный: генерирует агент)
  let tsFn = null;
  let ts_errors = 0;
  if (sel.ts_code) {
    tsFn = new Function('review', 'annotations', String(sel.ts_code));
  }

  // 5) правило: (совпадение вопросов — И при match='all', ИЛИ при 'any' —
  //    или include) → ts_code → не exclude
  const matched = [];
  const details = new Map(); // review_id → {hits, ts_passed, ts_error, override}
  for (const [id, review] of candidates) {
    const annos = annosByReview.get(id) || [];
    const hits = questions.filter((q) => questionHit(annos, q, params.question_values, params.question_scores));
    let tsPassed = true;
    let tsError = null;

    // Режим совпадения вопросов: 'all' — И (сработали ВСЕ вопросы подборки),
    // 'any' — ИЛИ (сработал хотя бы один). Плюс include-переопределения.
    const allHit = params.match === 'all' && questions.length
      ? hits.length === questions.length
      : hits.length > 0;
    let hit = allHit || include.has(id);
    if (tsFn && hit && !include.has(id)) {
      try {
        const v = tsFn(reviewCard(review), annoCards(annos));
        if (!v) {
          tsPassed = false;
          hit = false;
        }
      } catch (err) {
        // ошибка исполнения = «не попал» (джоба не падает, счётчик ошибок растёт)
        tsPassed = false;
        tsError = err && err.message ? err.message : String(err);
        ts_errors += 1;
        hit = false;
      }
    }
    if (exclude.has(id)) hit = false;

    details.set(id, { hits, tsPassed, tsError, include: include.has(id), excluded: exclude.has(id) });
    if (hit) matched.push(id);
  }

  return {
    selection: sel,
    params,
    questions,
    scope,
    candidates,
    scannedIds,
    matched: matched.sort((a, b) => a - b),
    scanned: scannedIds.size,
    ts_errors,
    details,
    annosByReview,
  };
}

// Детерминированное правило отбора: {matched: [review_id], scanned: n}.
// matched — возрастающие id; scanned = область + include (matched ⊆ scanned).
function matchSelection(db, selection) {
  const m = matchWithDetails(db, selection);
  return { matched: m.matched, scanned: m.scanned, ts_errors: m.ts_errors };
}

// --- превью до прогона --------------------------------------------------------

// Краткое «почему»: по каждому вопросу подборки — сработал/нет/не размечен,
// плюс пометки ts_code и overrides. Логика зеркалит questionHit:
//   noul-вопрос      → по noul ≥ 0.5;
//   choice-вопрос    → по заданным вариантам question_values[q.id];
//   score-вопрос     → по порогу question_scores[q.id] (score ≥ порога);
//   user-вопрос      → noul-item вопроса (любое имя, см. userNoulItemKey)
//                      ≥ 0.5, при заданных вариантах — ещё и выбор;
//   размечен, но без правила попадания — говорим об этом честно.
function whyLines(m, reviewId) {
  const annos = m.annosByReview.get(reviewId) || [];
  const qv = (m.params && m.params.question_values) || {};
  const qs = (m.params && m.params.question_scores) || {};
  const lines = m.questions.map((q) => {
    const rows = annos.filter((a) => a.question_id === q.id);
    const vs = Array.isArray(qv[q.id]) && qv[q.id].length ? qv[q.id] : null;
    const namedScore = Number.isFinite(Number(qs[q.id])) ? Number(qs[q.id]) : null;

    // choice-правило: base-вопрос или user-сужение по тональности темы
    // (user: сначала noul-попадание по noul-item'у, потом выбор)
    if (vs && (q.layer === 'base' || rows.some((a) => a.item_key === userNoulItemKey(q) && a.jev_type === 'noul' && Number(a.noul) >= 0.5))) {
      const ch = rows.find((a) => a.jev_type === 'choice' && a.choice !== null && a.choice !== undefined);
      if (!ch) return `${q.key}: ${q.layer === 'base' ? 'не размечен' : 'relevant да, но тон не размечен'}`;
      const yes = vs.includes(String(ch.choice));
      return `${q.key}: ${yes ? 'да' : 'нет'} (вариант «${ch.choice}»; правило — ${vs.join('/')})`;
    }

    // score-правило (severity: score ≥ порога)
    if (q.layer === 'base' && namedScore !== null) {
      const sc = rows.find((a) => a.jev_type === 'score' && a.score !== null && a.score !== undefined);
      if (!sc) return `${q.key}: не размечен`;
      const yes = Number(sc.score) >= namedScore;
      const LV = ['info', 'minor', 'major', 'blocker'];
      const rn = (x) => (Number.isInteger(x) && LV[x] ? LV[x] : Number(x).toFixed(2));
      return `${q.key}: ${yes ? 'да' : 'нет'} (score=${Number(sc.score).toFixed(2)}; правило — ≥ ${rn(namedScore)})`;
    }

    const relevantRows =
      q.layer === 'base'
        ? rows.filter((a) => a.jev_type === 'noul')
        : rows.filter((a) => a.item_key === userNoulItemKey(q) && a.jev_type === 'noul');
    if (!relevantRows.length) {
      if (rows.length) {
        const kind = rows.some((a) => a.jev_type === 'choice') ? 'отметьте варианты' : 'задайте порог';
        return `${q.key}: размечен, но правило попадания не задано (${kind})`;
      }
      return `${q.key}: не размечен`;
    }
    const a = relevantRows[0];
    const yes = Number(a.noul) >= 0.5;
    return `${q.key}: ${yes ? 'да' : 'нет'} (noul=${Number(a.noul).toFixed(2)})`;
  });
  const d = m.details.get(reviewId);
  if (d && d.excluded) lines.push('override: exclude (исключён вручную)');
  if (d && d.include) lines.push('override: include (добавлен вручную)');
  if (m.selection.ts_code) {
    if (d && d.tsError) lines.push(`ts_code: ошибка (${d.tsError})`);
    else if (d && !d.tsPassed) lines.push('ts_code: false');
    else lines.push('ts_code: ok');
  }
  return lines;
}

// Превью до полного прогона (ТЗ): примеры «попал / за бортом» с пояснением.
// {inLimit, outLimit} — сколько примеров каждой стороны (свежие сверху),
// {textLimit} — обрезка body карточек (fix4 С3: 500 по умолчанию — визитке
// нужны разворачиваемые цитаты; 0/отсутствие — не «ноль символов», лимит
// отключается только явным null). Лимиты из body валидируются сервером.
function previewSelection(db, selection, { inLimit = 5, outLimit = 5, textLimit = 500 } = {}) {
  const m = matchWithDetails(db, selection);
  const bodyLimit = textLimit === null || textLimit === undefined ? Infinity : Math.max(0, Number(textLimit));

  const card = (reviewId) => {
    const r = m.candidates.get(reviewId);
    if (!r) return null;
    const body = (r.body ?? '').slice(0, bodyLimit === Infinity ? undefined : bodyLimit);
    return {
      review_id: r.id,
      app_key: r.app_key,
      store: r.store,
      rating: r.rating,
      review_date: r.review_date,
      title: r.title ?? null,
      body,
      review_url: r.review_url ?? null,
      why: whyLines(m, reviewId),
    };
  };

  const matchedSet = new Set(m.matched);
  const in_ = [];
  const out = [];
  for (const id of m.candidates.keys()) {
    const c = card(id);
    if (!c) continue;
    if (matchedSet.has(id)) {
      if (in_.length < inLimit) in_.push(c);
    } else if (out.length < outLimit) {
      out.push(c);
    }
  }
  return {
    api_version: API_VERSION,
    selection_id: m.selection.id,
    name: m.selection.name,
    question_text: m.selection.question_text,
    has_ts_code: Boolean(m.selection.ts_code),
    match: m.params.match, // 'all' = И по всем вопросам, 'any' = ИЛИ
    match_label: m.params.match === 'all'
      ? `все вопросы (${(m.params.question_keys || []).length}) должны сработать — И`
      : 'хотя бы один вопрос — ИЛИ',
    scanned: m.scanned,
    matched: m.matched.length,
    in: in_,
    out: out,
  };
}

// --- прогон -------------------------------------------------------------------

// Лучшие отзывы для этапа цитат: по убыванию confidence аннотаций вопросов
// подборки (детерминизм: при равенстве — меньший review_id).
function bestReviewsForQuotes(db, matchedIds, questions, limit) {
  if (!matchedIds.length || !questions.length) return [];
  const annos = loadActualAnnotationsForReviews(db, matchedIds, questions.map((q) => q.id));
  const conf = new Map();
  for (const a of annos) {
    const c = a.confidence === null || a.confidence === undefined ? 0 : Number(a.confidence);
    conf.set(a.review_id, Math.max(conf.get(a.review_id) ?? 0, c));
  }
  return [...matchedIds]
    .sort((a, b) => (conf.get(b) ?? 0) - (conf.get(a) ?? 0) || a - b)
    .slice(0, limit)
    .map((id) => reviewsDb.getReview(db, id))
    .filter(Boolean);
}

// Прогон подборки: createRun → matchSelection → счётчики и матчи → цитаты.
// opts: {skip_quotes = false (оффлайн-тесты), quotes_limit = 30,
//        deepseek = overrides конфига провайдера, jobCtx = от runner}.
// Возвращает {run_id, selection_id, matched_count, scanned_count, ts_errors, quotes}.
// Ошибка этапа цитат НЕ роняет прогон (матчи уже зафиксированы) — попадает в quotes.error.
async function runSelection(db, selection_id, opts = {}) {
  const { skip_quotes = false, quotes_limit = QUOTES_LIMIT_DEFAULT, deepseek = {}, jobCtx = null } = opts;
  const sel = selectionsDb.getSelection(db, selection_id);
  if (!sel) throw new Error(`runSelection: подборка не найдена (${selection_id})`);
  if (String(sel.api_version) !== API_VERSION) {
    throw new Error(`runSelection: api_version "${sel.api_version}" ≠ "${API_VERSION}"`);
  }
  const questions = (sel.params?.questions ?? [])
    .map((id) => questionsDb.getQuestionWithItems(db, id))
    .filter(Boolean);

  // fix4 С4: снапшот правил прогона — ровно те params, по которым прогнали
  // (parsed params_json подборки на момент запуска). Старые прогоны без
  // колонки/значения — честный NULL в /api/diff.
  const run_id = runsDb.createRun(db, selection_id, null, sel.params ?? null);
  if (jobCtx) jobCtx.setProgress(0, 1);

  const m = matchWithDetails(db, sel);
  runsDb.setRunCounts(db, run_id, m.matched.length, m.scanned);
  runsDb.addMatches(db, run_id, m.matched);

  let quotes = { skipped: true, extracted: 0 };
  if (!skip_quotes && m.matched.length && questions.length) {
    // P2.10: сетевые ретраи этапа цитат — до QUOTES_ATTEMPTS попыток с паузой:
    // мимолётный сбой API не должен стоить прогону всех цитат.
    const QUOTES_ATTEMPTS = 2;
    const QUOTES_RETRY_MS = 2000;
    for (let attempt = 1; attempt <= QUOTES_ATTEMPTS; attempt++) {
      try {
        const reviews = bestReviewsForQuotes(db, m.matched, questions, quotes_limit);
        const res = await extractQuotes(db, reviews, questions.map((q) => q.id), {
          run_id,
          deepseek,
        });
        quotes = { skipped: false, extracted: res.quotes.length, stats: res.stats, attempts: attempt };
        break;
      } catch (err) {
        quotes = { skipped: false, extracted: 0, error: err && err.message ? err.message : String(err), attempts: attempt };
        if (attempt < QUOTES_ATTEMPTS) await new Promise((r) => setTimeout(r, QUOTES_RETRY_MS));
      }
    }
  }

  if (jobCtx) jobCtx.setProgress(1, 1);
  return {
    run_id,
    selection_id: Number(selection_id),
    matched_count: m.matched.length,
    scanned_count: m.scanned,
    ts_errors: m.ts_errors,
    quotes,
  };
}

// --- дифф прогонов ------------------------------------------------------------

// Отзывы прогона (id).
const matchIds = (db, run_id) =>
  db.prepare('SELECT review_id FROM selection_matches WHERE run_id = ?').all(run_id).map((r) => r.review_id);

// «тема сработала» для строки аннотации (та же семантика, что в query/index).
const isTrigRow = (a) => {
  if (a.jev_type === 'noul') return a.noul !== null && Number(a.noul) >= 0.5;
  if (a.jev_type === 'choice') return a.choice !== null && a.choice !== undefined;
  if (a.jev_type === 'score') return a.score !== null && Number(a.score) >= 1;
  return false;
};

// Сравнение прогонов (ТЗ «повторяющиеся vs новые темы»):
//   both/onlyA/onlyB — множества review_id (поверх core/db runs.diffRuns);
//   themes — темы (question×item) по matched отзывам ОБЕИХ прогонов:
//   countA/countB (triggered), delta = B−A, status:
//     new (появилась), gone (исчезла), grew (выросла), fell (упала), same;
//     recurring = тема есть в обоих прогонах.
//   diffRuns(db, runOld, runNew): A — старый прогон, B — новый.
//   {question_ids} — ограничить темы; по умолчанию все вопросы с аннотациями
//   среди matched отзывов (не только вопросы подборки — виден весь ландшафт).
function diffRuns(db, runA, runB, { question_ids } = {}) {
  const runRowA = db
    .prepare(
      'SELECT id, selection_id, run_date, matched_count, scanned_count, params_snapshot_json FROM selection_runs WHERE id = ?'
    )
    .get(runA);
  const runRowB = db
    .prepare(
      'SELECT id, selection_id, run_date, matched_count, scanned_count, params_snapshot_json FROM selection_runs WHERE id = ?'
    )
    .get(runB);
  if (!runRowA) throw new Error(`diffRuns: прогон ${runA} не найден`);
  if (!runRowB) throw new Error(`diffRuns: прогон ${runB} не найден`);

  const base = runsDb.diffRuns(db, runA, runB);
  const idsA = matchIds(db, runA);
  const idsB = matchIds(db, runB);

  let questions;
  if ((question_ids ?? []).length) {
    questions = question_ids.map((idOrKey) => questionsDb.getQuestionWithItems(db, idOrKey)).filter(Boolean);
  } else {
    // все вопросы, встречающиеся в аннотациях matched отзывов любого прогона
    const union = [...new Set([...idsA, ...idsB])];
    const seen = new Set(loadActualAnnotationsForReviews(db, union).map((a) => a.question_id));
    questions = [...seen].map((id) => questionsDb.getQuestionWithItems(db, id)).filter(Boolean);
  }

  const qFilter = questions.map((q) => q.id);
  const annosA = loadActualAnnotationsForReviews(db, idsA, qFilter);
  const annosB = loadActualAnnotationsForReviews(db, idsB, qFilter);

  const STATUS_RU = { new: 'новая', gone: 'исчезла', grew: 'выросла', fell: 'упала', same: 'стабильно' };
  const themes = [];
  for (const q of questions) {
    for (const item of q.items) {
      const rowsA = annosA.filter((a) => a.question_id === q.id && a.item_key === item.item_key);
      const rowsB = annosB.filter((a) => a.question_id === q.id && a.item_key === item.item_key);
      if (!rowsA.length && !rowsB.length) continue;

      const trigA = new Set(rowsA.filter(isTrigRow).map((a) => a.review_id));
      const trigB = new Set(rowsB.filter(isTrigRow).map((a) => a.review_id));
      const countA = trigA.size;
      const countB = trigB.size;
      if (countA === 0 && countB === 0) continue;

      const delta = countB - countA;
      const status =
        countA === 0 ? 'new' : countB === 0 ? 'gone' : delta > 0 ? 'grew' : delta < 0 ? 'fell' : 'same';
      themes.push({
        question_id: q.id,
        question_key: q.key,
        title: q.title,
        layer: q.layer,
        item_key: item.item_key,
        jev_type: item.jev_type,
        countA,
        countB,
        delta,
        status,
        status_ru: STATUS_RU[status],
        recurring: countA > 0 && countB > 0, // повторяющаяся тема (в обоих прогонах)
        distributionA: distributionOf(item.jev_type, rowsA),
        distributionB: distributionOf(item.jev_type, rowsB),
      });
    }
  }
  themes.sort(
    (a, b) => Math.abs(b.delta) - Math.abs(a.delta) || b.countB - a.countB || a.question_key.localeCompare(b.question_key)
  );

  // fix4 С4/Э4.3: снапшоты правил обоих прогонов для amber-баннера в UI.
  // Сравнение полей — НА КЛИЕНТЕ; сервер только отдаёт params_a/params_b и
  // общий params_match (нормализованный JSON). Хоть бы один NULL-снапшот
  // (прогон до fix4) — params_match: null, «сравнение без гарантии».
  const parseSnapshot = (s) => {
    if (s === null || s === undefined || s === '') return null;
    try { return typeof s === 'string' ? JSON.parse(s) : s; } catch (_) { return null; }
  };
  const params_a = parseSnapshot(runRowA.params_snapshot_json);
  const params_b = parseSnapshot(runRowB.params_snapshot_json);
  const params_match = params_a === null || params_b === null
    ? null
    : JSON.stringify(params_a) === JSON.stringify(params_b);

  return {
    api_version: API_VERSION,
    runA: {
      id: runRowA.id,
      selection_id: runRowA.selection_id,
      run_date: runRowA.run_date,
      matched_count: runRowA.matched_count,
      scanned_count: runRowA.scanned_count,
    },
    runB: {
      id: runRowB.id,
      selection_id: runRowB.selection_id,
      run_date: runRowB.run_date,
      matched_count: runRowB.matched_count,
      scanned_count: runRowB.scanned_count,
    },
    both: base.both, // повторяющиеся отзывы (попали в оба прогона)
    onlyA: base.onlyA,
    onlyB: base.onlyB,
    themes,
    params_a,
    params_b,
    params_match,
  };
}

// --- автокластеризация тем (P1.8) ---------------------------------------------

// Стоп-слова ru/en для лексической кластеризации: местоимения, союзы,
// служебные и «отзывы вообще» (они не несут темы).
const THEME_STOPWORDS = new Set(('и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по ' +
  'только ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если уже или ни быть был него до вас ' +
  'нибудь опять уж вам сказал ведь там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была ' +
  'сам чтоб без будто человек чего раз тоже себе под жизнь будет ж тогда кто этот говорил того этого какой совсем ' +
  'ним здесь этом один почти мой тем чтобы кажется сейчас были куда зачем всех можно при об хорошо этой перед иногда ' +
  'чуть том нельзя такой более конечно совсем очень приложение приложения приложении андроид телефон телефоне ' +
  'пожалуйста спасибо здравствуйте разработчики разработчиков версию версии версия обновление обновлений обновления ' +
  'the and for you this that with have not are was your app application please').split(/\s+/));

// Токенизация: слова ≥4 символов, нижний регистр, только буквы/цифры.
function themeTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !THEME_STOPWORDS.has(w));
}

// Топ-N тем подборки: лексическая кластеризация совпавших отзывов.
// Детерминированно, без LLM: биграммы ≥ minCount с примерами цитат.
// ids — review_id совпавших отзывов (из прогона или матчинга).
// fix4 С5: третий вход — params ВИРТУАЛЬНОГО среза (без записи в БД):
// матчащим живьём по pseudo-подборке, воспроизводимость = тем же правилам.
function selectionThemes(db, { selection_id = null, run_id = null, params = null, limit = 10, minCount = 3 } = {}) {
  if (!selection_id && !run_id && !params) {
    throw new Error('selectionThemes: нужен selection_id, run_id или params');
  }

  // 1) совпавшие отзывы
  let ids = [];
  let source = null;
  if (run_id) {
    const run = db.prepare('SELECT id, selection_id FROM selection_runs WHERE id = ?').get(run_id);
    if (!run) throw new Error(`прогон ${run_id} не найден`);
    ids = db.prepare('SELECT review_id FROM selection_matches WHERE run_id = ?').all(run_id).map((r) => r.review_id);
    source = { run_id: run.id, selection_id: run.selection_id };
  } else if (params) {
    // виртуальный срез (fix4 С5): правило настолько же детерминировано, как
    // у сохранённой подборки с теми же params — тот же matchWithDetails
    const pseudo = {
      id: null,
      name: null,
      question_text: '',
      params: canonicalParams(db, params),
      overrides: { include: [], exclude: [] },
      ts_code: null,
      api_version: API_VERSION,
    };
    ids = matchWithDetails(db, pseudo).matched;
    source = { selection_id: null };
  } else {
    const sel = selectionsDb.getSelection(db, selection_id);
    if (!sel) throw new Error(`подборка ${selection_id} не найдена`);
    ids = matchSelection(db, selection_id).matched;
    source = { selection_id };
  }
  if (!ids.length) return { ...source, total: 0, cited: 0, clusters: [] };

  // 2) тексты
  const texts = new Map();
  for (const r of db.prepare(`SELECT id, COALESCE(title || '. ' || body, title, body, '') AS t FROM reviews WHERE id IN (${ids.join(',')})`).all()) {
    texts.set(r.id, r.t);
  }

  // 3) частоты биграмм; отзыв учитывается один раз на биграмму
  const freq = new Map(); // bigram → count
  for (const t of texts.values()) {
    const w = themeTokens(t);
    const seen = new Set();
    for (let i = 0; i + 1 < w.length; i++) {
      const bg = w[i] + ' ' + w[i + 1];
      if (seen.has(bg)) continue;
      seen.add(bg);
      freq.set(bg, (freq.get(bg) || 0) + 1);
    }
  }
  const top = [...freq.entries()].filter(([bg, n]) => n >= minCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'))
    .slice(0, limit);

  // 4) примеры: до 2 цитат на тему (короткие, с review_id)
  const clusters = top.map(([bg, n]) => {
    const examples = [];
    for (const [id, t] of texts) {
      const low = t.toLowerCase();
      if (low.includes(bg) && examples.length < 2) {
        const at = low.indexOf(bg);
        const from = Math.max(0, at - 40);
        examples.push({ review_id: id, quote: (from > 0 ? '…' : '') + t.slice(from, at + bg.length + 50).trim() + (at + bg.length + 50 < t.length ? '…' : '') });
      }
      if (examples.length >= 2) break;
    }
    return { theme: bg, count: n, share: n / texts.size, examples };
  });
  return { ...source, total: ids.length, cited: texts.size, clusters };
}

// --- обработчик джобы ---------------------------------------------------------

// Обработчик джобы selection_run для core/jobs/runner.
// payload: {selection_id, skip_quotes?, quotes_limit?, deepseek?}.
function registerHandlers(db) {
  return {
    selection_run: async (payload, jobCtx) =>
      runSelection(db, payload?.selection_id, {
        skip_quotes: payload?.skip_quotes,
        quotes_limit: payload?.quotes_limit,
        deepseek: payload?.deepseek,
        jobCtx,
      }),
  };
}

module.exports = {
  API_VERSION,
  createSelection,
  canonicalParams,
  matchSelection,
  matchWithDetails,
  previewSelection,
  runSelection,
  diffRuns,
  selectionThemes,
  registerHandlers,
  questionHit,
  userNoulItemKey,
  bestReviewsForQuotes,
  QUOTES_LIMIT_DEFAULT,
};
