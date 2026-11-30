/* ============================================================
   dashboard.js — «Отклик», page-module дашборда (vanilla JS).
   Глобально: loadDashboard(); внутренне mount(rootEl).
   Работает и встроенно в Платон (section#dashboard), и standalone
   (index.html вызывает loadDashboard() сам). Guard от повторной
   инициализации. Все данные — только через JSON API сервера.
   ============================================================ */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------- helpers

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v; // только строки, собранные через esc()
        else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, String(v));
      });
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtInt(v) { return (typeof v === 'number' && isFinite(v)) ? v.toLocaleString('ru-RU') : '—'; }
  function fmtPct(p, digits) {
    return (typeof p === 'number' && isFinite(p)) ? (p * 100).toFixed(digits == null ? 1 : digits).replace(/\.0$/, '') + '%' : '—';
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d)) return String(iso).slice(0, 10);
    return ('0' + d.getDate()).slice(-2) + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.' + d.getFullYear();
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d)) return '—';
    return fmtDate(iso) + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  // Короткая дата: 11.11.22 (без «период данных:», компактный год)
  function fmtDateShort(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d)) return String(iso).slice(0, 10);
    return ('0' + d.getDate()).slice(-2) + '.' + ('0' + (d.getMonth() + 1)).slice(-2) + '.' + String(d.getFullYear()).slice(-2);
  }
  function paramList(set) { return Array.from(set || []).join(','); }

  var STORE_NAMES = { google_play: 'Google Play', app_store: 'App Store', rustore: 'RuStore' };
  function storeName(s) { return STORE_NAMES[s] || s || '—'; }

  // --- API -------------------------------------------------------------------

  function apiGet(path) {
    return fetch(path).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) {
        throw new Error(j.error || ('HTTP ' + r.status));
      });
      return r.json();
    });
  }
  function apiSend(method, path, body) {
    return fetch(path, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error((j && j.error) || 'HTTP ' + r.status);
        return j;
      });
    });
  }

  function errNote(msg) {
    return el('div', { class: 'otk-note err', text: 'Ошибка загрузки: ' + msg, role: 'status' });
  }

  // P3.11 (1.7.1): toast — видимое подтверждение действия после закрытия
  // модалки (чинит «диалог то закрывался, то висел — непонятно, сработало ли»).
  // fix5 Ф1: необязательный action {label, onclick} — ОДНА кнопка (fix1 §6:
  // действия — кнопкой, текст — одной строкой).
  function toast(msg, ms, action) {
    document.querySelectorAll('.otk-toast').forEach(function (t) { t.remove(); });
    var t = el('div', { class: 'otk-toast', role: 'status', text: msg });
    if (action && action.label) {
      var b = el('button', {
        type: 'button', class: 'otk-toast__act', text: action.label,
        onclick: function () { t.remove(); action.onclick(); },
      });
      t.appendChild(document.createTextNode(' '));
      t.appendChild(b);
    }
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add('is-gone'); }, ms ?? 2600);
    setTimeout(function () { t.remove(); }, (ms ?? 2600) + 260);
  }

  // ---------------------------------------------------------------- состояние

  var S = {
    state: null,            // ответ /api/state
    tab: 'overview',
    filters: { apps: new Set(), stores: new Set(), dateFrom: '', dateTo: '', ratings: new Set(), q: '' },
    questionId: null,       // активный вопрос экрана «Вопросы»
    // вкладка «Аналитики»: build (Конструктор, ДЕФОЛТ) | saves (Мои подборки)
    selSubtab: 'build',
    savesSort: 'run',         // Э2.6: сортировка таблицы подборок run|name|updated
    // Э2: поиск по имени хранится в S.filters.q только для «Отзывов» — тут отдельное поле
    savesQuery: '',           // Э2.6: клиентский поиск по названию+зачем
    savesOpenId: null,        // Э2.3: раскрытая строка таблицы (id подборки)
    selQuestionValues: {},   // выбранные варианты choice-вопросов: id вопроса → Set(вариантов)
    selQuestionScores: {},   // пороги score-вопросов: id вопроса → число 0..3 (undefined = без правила)
    questionsSubtab: 'manage', // подвкладка «Вопросов»: manage (словарь) | slices (разрезы)
    compareFilters: { sentiment: null }, // fix1: у «Сравнения» остался только сентимент; приложения/магазины/период — глобальные (S.filters)
    bucket: 'week',
    tsMode: 'points',       // points | shares
    compareQuestionIds: new Set(), // вопросы для сравнения (по умолчанию — интенты)
    selQuestionIds: new Set(),     // вопросы в конструкторе подборки
    selMatch: 'all',               // режим совпадения вопросов: 'all' (И) | 'any' (ИЛИ)
    buildKeywords: '',             // fix3: ключевые слова конструктора (raw-строка, правило подборки; НЕ S.filters)
    reviews: { rows: [], total: 0, offset: 0, loading: false },
    selectedReview: null,
    // fix5 Ф1: watcher-состояние живёт модулем (см. блок «fix5 Ф1/Ф2» ниже)
    mounted: false,
  };

  var TABS = [
    ['overview', 'Обзор'], ['reviews', 'Отзывы'], ['questions', 'Вопросы'],
    ['selection', 'Аналитика'], ['compare', 'Сравнение'], ['settings', 'Настройки'],
  ];

  // --- ui_state: сохранение с debounce ---------------------------------------

  var uiSaveTimer = null;
  function saveUiState() {
    if (uiSaveTimer) clearTimeout(uiSaveTimer);
    uiSaveTimer = setTimeout(function () {
      var f = S.filters;
      apiSend('POST', '/api/ui-state', {
        view: 'dashboard',
        state: {
          tab: S.tab,
          filters: {
            apps: Array.from(f.apps), stores: Array.from(f.stores),
            dateFrom: f.dateFrom, dateTo: f.dateTo,
            ratings: Array.from(f.ratings), q: f.q,
          },
          questionId: S.questionId, bucket: S.bucket, tsMode: S.tsMode,
          selSubtab: S.selSubtab,
          savesQuery: String(S.savesQuery || '').slice(0, 200),
          savesSort: S.savesSort === 'name' || S.savesSort === 'updated' ? S.savesSort : 'run',
          questionsSubtab: S.questionsSubtab,
          compareSentiment: S.compareFilters.sentiment,
          compareQuestionIds: Array.from(S.compareQuestionIds),
          // fix3: правила конструктора подборки (не фильтры данных — «Сбросить» не трогает)
          buildKeywords: String(S.buildKeywords || '').slice(0, 500),
          selQuestionIds: Array.from(S.selQuestionIds),
          selMatch: S.selMatch === 'any' ? 'any' : 'all',
        },
      }).catch(function () { /* тихо: состояние не критично */ });
    }, 700);
  }

  function restoreUiState() {
    try {
      var st = S.state && S.state.ui_state;
      if (!st || st.view !== 'dashboard' || !st.state) return;
      var u = st.state;
      if (u.tab && TABS.some(function (t) { return t[0] === u.tab; })) S.tab = u.tab;
      if (u.filters) {
        var f = u.filters;
        if (Array.isArray(f.apps)) S.filters.apps = new Set(f.apps);
        if (Array.isArray(f.stores)) S.filters.stores = new Set(f.stores);
        S.filters.dateFrom = f.dateFrom || '';
        S.filters.dateTo = f.dateTo || '';
        if (Array.isArray(f.ratings)) S.filters.ratings = new Set(f.ratings);
        S.filters.q = f.q || '';
      }
      if (u.bucket) S.bucket = u.bucket;
      if (u.tsMode) S.tsMode = u.tsMode;
      // подвкладки «Аналитики»: 'saves' остаётся; легаси 'ask' (бывшая
      // «Спросить», теперь влит в «Конструктор») и 'build' → 'build'.
      if (u.selSubtab === 'saves') S.selSubtab = 'saves';
      else S.selSubtab = 'build';
      // fix4 Э2: поиск/сортировка таблицы подборок
      if (typeof u.savesQuery === 'string') S.savesQuery = u.savesQuery.slice(0, 200);
      if (u.savesSort === 'name' || u.savesSort === 'updated' || u.savesSort === 'run') S.savesSort = u.savesSort;
      if (u.questionsSubtab === 'manage' || u.questionsSubtab === 'slices') S.questionsSubtab = u.questionsSubtab;
      // fix1: sliceFilters/compareFilters старого формата тихо игнорируются
      if (['negative', 'positive', 'mixed', 'neutral'].indexOf(u.compareSentiment) !== -1) {
        S.compareFilters.sentiment = u.compareSentiment;
      }
      if (Array.isArray(u.compareQuestionIds) && u.compareQuestionIds.length) S.compareQuestionIds = new Set(u.compareQuestionIds);
      // fix3: правила конструктора подборки (старые снапшоты без них — тихо игнорируются)
      if (typeof u.buildKeywords === 'string') S.buildKeywords = u.buildKeywords.slice(0, 500);
      if (Array.isArray(u.selQuestionIds) && u.selQuestionIds.length) S.selQuestionIds = new Set(u.selQuestionIds.map(Number));
      if (u.selMatch === 'any' || u.selMatch === 'all') S.selMatch = u.selMatch;
      if (typeof u.questionId === 'number') S.questionId = u.questionId;
    } catch (e) { /* битый снапшот — игнорируем */ }
  }

  // --- джобы: поллинг -----------------------------------------------------------

  function jobProgressEl(job) {
    var p = job && typeof job.progress_total === 'number' && job.progress_total > 0
      ? Math.round(100 * (job.progress_done || 0) / job.progress_total) : null;
    var wrap = el('div', { class: 'otk-progress' });
    var track = el('div', { class: 'otk-progress__track' });
    var bar = el('div', { class: 'otk-progress__bar' + (job.status === 'done' ? ' done' : job.status === 'failed' ? ' failed' : job.status === 'running' ? ' is-running' : '') });
    if (p != null) bar.style.width = p + '%';
    else if (job.status === 'done') bar.style.width = '100%';
    else bar.style.width = '0%';
    track.appendChild(bar);
    wrap.appendChild(track);
    wrap.appendChild(el('small', {
      text: p != null ? p + '% (' + fmtInt(job.progress_done) + '/' + fmtInt(job.progress_total) + ')' : (job.status === 'done' ? 'готово' : 'в очереди'),
    }));
    if (job.error) wrap.title = job.error;
    return wrap;
  }

  function statusPill(status) {
    // P2.9: русские подписи + новые статусы cancel_requested/cancelled
    var map = {
      queued: { cls: 'muted', text: 'в очереди' },
      running: { cls: 'wait', text: 'выполняется' },
      cancel_requested: { cls: 'wait', text: 'отменяется' },
      done: { cls: 'ok', text: 'готово' },
      failed: { cls: 'err', text: 'ошибка' },
      cancelled: { cls: 'muted', text: 'отменена' },
      paused: { cls: 'muted', text: 'пауза' },
    };
    var m = map[status] || { cls: 'muted', text: status };
    return el('span', { class: 'otk-pill ' + m.cls, text: m.text });
  }

  function pollJob(jobId, onDone, onTick, tries) {
    tries = tries || 0;
    if (tries > 900) { onDone({ status: 'failed', error: 'таймаут ожидания' }); return; }
    apiGet('/api/jobs/' + jobId).then(function (job) {
      if (!job) { onDone({ status: 'failed', error: 'джоба исчезла' }); return; }
      if (onTick) onTick(job);
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') onDone(job);
      else setTimeout(function () { pollJob(jobId, onDone, onTick, tries + 1); }, 1000);
    }).catch(function (err) {
      setTimeout(function () { pollJob(jobId, onDone, onTick, tries + 1); }, 2000);
    });
  }

  // --- fix5 Ф1: центральный watcher уведомлений о джобах ------------------------
  // Единая модель (fix5-бриф §2): панель работ = ПРОГРЕСС, watcher = старт (в
  // месте клика), финал/ошибка (один раз). События — diff терминальных статусов
  // в существующем 5с-поллинге панели. Правила:
  //   origin:'cli'  — молчит всегда (джоба агента, не пользователя);
  //   failed        — toast всегда, с человеческим текстом ошибки (P2.9) + кнопка;
  //   done          — toast только для «своих» (запущены из этой вкладки) и для
  //                   авто-синка с новыми отзывами (Ф2); auto с added=0 — тихо;
  //   «свои» с локальным отслеживанием (прогон/отчёт) — watcher не дублирует их
  //     ин-плейс финалы, только помечает обработанными.
  // «Вкладка была закрыта» — unread по localStorage-маркеру (scanUnseenJobs).

  var SEEN_LS_KEY = 'otk-jobs-seen';
  var GAPS_SIG_LS_KEY = 'otk-gaps-sig';
  var watchedSeen = {};   // job_id → true: терминальное событие уже обработано
  var watchedStarted = {};  // job_id → true: запущено пользователем из этой вкладки
  var watchedLocal = {};  // job_id → true: свой ин-плейс финал (startRunWatch/отчёт)

  function markJobStarted(jobId) {
    if (typeof jobId === 'number') watchedStarted[jobId] = true;
  }
  function markJobLocal(jobId) {
    if (typeof jobId === 'number') { watchedStarted[jobId] = true; watchedLocal[jobId] = true; }
  }

  function parseJsonSafe(s) {
    try { return JSON.parse(s || 'null'); } catch (e) { return null; }
  }
  function jobPayload(j) { return parseJsonSafe(j.payload_json) || {}; }
  function jobResult(j) { return parseJsonSafe(j.result_json); }

  // P2.9-таксономия (health) → русский текст одной строкой; код приходит в
  // начале job.error («rate_limited: …») либо расшифровываем как есть.
  var JOB_ERROR_RU = {
    rate_limited: 'стор ограничил запросы — повторим позже',
    schema_changed: 'стор сменил разметку страницы (schema_changed)',
    auth_failed: 'не прошла авторизация стора',
    network: 'стор не ответил — проверьте связь',
    empty: 'источник вернул пустой ответ',
    not_found: 'источник ответил «не найдено»',
  };
  function humanJobError(j) {
    var e = String(j.error || '');
    var m = e.match(/^([a-z_]+):\s/);
    if (m && JOB_ERROR_RU[m[1]]) return JOB_ERROR_RU[m[1]];
    return e || 'операция не удалась';
  }

  // Человекочий итог ОДНОЙ джобы из result_json (fix1 §6: одна строка).
  function jobResultLine(j) {
    var r = jobResult(j);
    if (!r) return '';
    var p = jobPayload(j);
    if (j.type === 'sync') {
      if (typeof r.added !== 'number') return '';
      return 'новых отзывов: ' + fmtInt(r.added) + (p.store ? ' (' + storeName(p.store) + ')' : '');
    }
    if (j.type === 'profile') {
      var qs = (p.question_ids || []).length;
      var cost = r.deepseek && Number(r.deepseek.cost);
      if (typeof r.annotated !== 'number') return '';
      return 'размечено ' + fmtInt(r.annotated) + ' отзывов' +
        (qs ? ' по ' + qs + ' вопрос' + (qs % 10 === 1 && qs % 100 !== 11 ? 'у' : 'ам') : '') +
        (cost ? ' (~$' + cost.toFixed(2) + ')' : '');
    }
    if (j.type === 'report' && r.path) return 'отчёт: ' + r.path;
    if (j.type === 'selection_run' && typeof r.matched_count === 'number') return 'найдено: ' + fmtInt(r.matched_count);
    return '';
  }

  // Пере-постановка той же джобы (кнопка «Повторить» в failed-toast).
  function retryJob(j) {
    var p = jobPayload(j);
    apiSend('POST', '/api/jobs', { type: j.type, payload: p, origin: 'dashboard' })
      .then(function (res) {
        markJobStarted(res.job_id);
        toast('Повтор поставлен в очередь (джоба №' + res.job_id + ')');
      })
      .catch(function (err) { toast('Не удалось повторить: ' + err.message); });
  }

  // Дифф-обработка среза /api/jobs: терминальные статусы → события.
  function watchJobsDiff(jobs) {
    var syncDone = [], profileDone = [], failed = [], cancelOwn = [];
    var maxFin = null;
    (jobs || []).forEach(function (j) {
      if (['done', 'failed', 'cancelled'].indexOf(j.status) !== -1) {
        if (typeof j.id === 'number' && (maxFin == null || j.id > maxFin)) maxFin = j.id;
        if (watchedSeen[j.id]) return;
        watchedSeen[j.id] = true;
        if ((jobPayload(j).origin || '') === 'cli') return; // агент — молчим
        if (watchedLocal[j.id]) return;                     // свой ин-плейс финал
        if (j.status === 'failed') failed.push(j);
        else if (j.status === 'cancelled' && watchedStarted[j.id]) cancelOwn.push(j);
        else if (j.status === 'done') {
          var own = watchedStarted[j.id];
          var origin = jobPayload(j).origin || '';
          if (j.type === 'sync' && (own || origin === 'auto' || origin === 'dashboard')) syncDone.push(j);
          else if (j.type === 'profile' && (own || origin === 'dashboard')) profileDone.push(j);
          else if (own) profileDone.push(j); // прочие «свои» done — общим итогом
        }
      }
    });
    if (maxFin != null) saveSeenMarker(maxFin);

    // Ф2 3.2: агрегат по sync — «новых отзывов: N (Google Play 12, RuStore 3)»;
    // авто-синк с 0 новых — тихо (result_json сам говорит «пусто»).
    var added = 0, byStore = {};
    syncDone.forEach(function (j) {
      var r = jobResult(j) || {};
      added += Number(r.added) || 0;
      var st = jobPayload(j).store;
      if (st) byStore[st] = (byStore[st] || 0) + (Number(r.added) || 0);
    });
    if (syncDone.length) {
      if (added > 0) {
        var parts = Object.keys(byStore).filter(function (k) { return byStore[k] > 0; })
          .map(function (k) { return storeName(k) + ' ' + fmtInt(byStore[k]); });
        toast('Готово: новых отзывов ' + fmtInt(added) + (parts.length ? ' (' + parts.join(', ') + ')' : ''), 4200);
      } else if (syncDone.some(function (j) { return watchedStarted[j.id]; })) {
        toast('Синхронизация готова: новых отзывов нет', 3000);
      }
    }
    if (profileDone.length === 1) {
      var line = jobResultLine(profileDone[0]);
      toast('Разметка готова' + (line ? ': ' + line : ''), 4200);
    } else if (profileDone.length > 1) {
      var n = 0, q = 0;
      profileDone.forEach(function (j) {
        n += Number((jobResult(j) || {}).annotated) || 0;
        q += (jobPayload(j).question_ids || []).length;
      });
      toast('Разметка готова: ' + fmtInt(n) + ' отзывов по ' + q + ' вопросам', 4200);
    }
    if (cancelOwn.length) toast('Операция отменена', 3000);
    if (failed.length === 1) {
      toast('Операция не удалась: ' + humanJobError(failed[0]), 8000, {
        label: 'Повторить',
        onclick: function () { retryJob(failed[0]); },
      });
    } else if (failed.length > 1) {
      toast(failed.length + ' операций не удалось; последняя: ' + humanJobError(failed[failed.length - 1]), 8000, {
        label: 'Подробнее',
        onclick: function () { setTab('settings'); },
      });
    }
  }

  // fix5 §2.4: unread — «пока вас не было» (localStorage-маркер maxFinishedJobIdSeen).
  function loadSeenMarker() {
    try {
      var v = JSON.parse(localStorage.getItem(SEEN_LS_KEY) || 'null');
      return v && typeof v.maxFinishedJobIdSeen === 'number' ? v : null;
    } catch (e) { return null; }
  }
  function saveSeenMarker(maxId) {
    try {
      var v = loadSeenMarker() || { maxFinishedJobIdSeen: maxId };
      if (typeof maxId === 'number' && maxId > v.maxFinishedJobIdSeen) v.maxFinishedJobIdSeen = maxId;
      v.lastVisitTs = Date.now();
      localStorage.setItem(SEEN_LS_KEY, JSON.stringify(v));
    } catch (e) { /* приватный режим — без памяти, только сессия */ }
  }

  function scanUnseenJobs() {
    var marker = loadSeenMarker();
    var since = marker ? marker.maxFinishedJobIdSeen : null;
    if (since == null) {
      // первый визит: не заваливать историей — установить маркер молча
      apiGet('/api/jobs?limit=200').then(function (res) {
        var maxFin = null;
        ((res && res.jobs) || []).forEach(function (j) {
          if (['done', 'failed', 'cancelled'].indexOf(j.status) !== -1) {
            watchedSeen[j.id] = true;
            if (maxFin == null || j.id > maxFin) maxFin = j.id;
          }
        });
        if (maxFin != null) saveSeenMarker(maxFin);
      }).catch(function () {});
      return;
    }
    apiGet('/api/jobs?finished_since=' + since).then(function (res) {
      var jobs = ((res && res.jobs) || []).filter(function (j) {
        if ((jobPayload(j).origin || '') === 'cli') return false;
        var fin = j.finished_at ? new Date(j.finished_at).getTime() : 0;
        return Date.now() - fin < 24 * 3600 * 1000; // старше суток — мусор, молчим
      });
      jobs.forEach(function (j) { watchedSeen[j.id] = true; });
      var maxFin = null;
      jobs.forEach(function (j) { if (maxFin == null || j.id > maxFin) maxFin = j.id; });
      if (maxFin != null) saveSeenMarker(maxFin);
      if (!jobs.length) return;
      var done = jobs.filter(function (j) { return j.status === 'done'; });
      var failed = jobs.filter(function (j) { return j.status === 'failed'; });
      var other = jobs.length - done.length - failed.length;
      // Ф2: новые отзывы от авто-синка двух слов не молвят — включаем в строку
      var added = 0;
      done.forEach(function (j) {
        if (j.type === 'sync') added += Number((jobResult(j) || {}).added) || 0;
      });
      var bits = [];
      if (done.length) bits.push(utilsPlural(done.length, 'операция завершена', 'операции завершены', 'операций завершено'));
      if (failed.length) bits.push(utilsPlural(failed.length, 'ошибка', 'ошибки', 'ошибок'));
      if (other > 0) bits.push(utilsPlural(other, 'отменена', 'отменены', 'отменено'));
      var msg = 'Пока вас не было: ' + bits.join(', ');
      if (added > 0) msg += ' · новых отзывов: ' + fmtInt(added);
      toast(msg, 9000, {
        label: 'Подробнее',
        onclick: function () { setTab('settings'); },
      });
    }).catch(function () {});
  }

  function utilsPlural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    return n + ' ' + (m10 === 1 && m100 !== 11 ? one : (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many));
  }

  // --- fix5 Ф2 3.5: «появились новые неразмеченные» ------------------------------
  // Лёгкий GET /api/annotate/gaps (интервал 60с). total_new_missing>0 → ОДНО
  // aggregate-уведомление (toast с кнопкой, полос на «Обзоре» нет — решение
  // владельца). Дизмисс: сигнатура среза в localStorage — не спамить, пока
  // данные не изменились. Кнопка → confirm с ценой (estimate из ответа) →
  // POST /api/jobs profile + старт-флоу Ф1.

  var GAPS_POLL_ID = null;
  function gapsSignature(r) {
    return JSON.stringify(((r && r.gaps) || []).map(function (g) { return [g.question_id, g.new_missing]; }));
  }
  function runGapsAnnotate(r) {
    var ids = ((r && r.gaps) || []).map(function (g) { return g.question_id; });
    var est = (r && r.estimate) || {};
    var mm = Math.max(1, Math.round((est.est_seconds || 0) / 60));
    var msg = 'Доразметить новые отзывы по ' + ids.length + ' вопрос' + (ids.length === 1 ? 'у' : 'ам') + '?\n\n' +
      'новых неразмеченных отзывов: ' + fmtInt(r.total_new_missing) + '\n' +
      'запросов к модели: ' + fmtInt(est.requests) + ' (~' + mm + ' мин)';
    if (!window.confirm(msg)) return; // страховка: никаких LLM-запросов без подтверждения
    // Охват = все приложения (app_key не указан): гэпсы и их estimate
    // считаются /api/annotate/gaps по всей видимой базе, без среза.
    apiSend('POST', '/api/jobs', { type: 'profile', payload: { question_ids: ids }, origin: 'dashboard' })
      .then(function (job) {
        markJobStarted(job && job.job_id); // финал доведёт watcher Ф1
        toast('Разметка поставлена в очередь (джоба №' + (job && job.job_id) + ')');
      })
      .catch(function (err) { toast('Не удалось запустить разметку: ' + err.message); });
  }
  function pollGaps() {
    return apiGet('/api/annotate/gaps').then(function (r) {
      if (!r || !r.total_new_missing || !((r.gaps || []).length)) return;
      var sig = gapsSignature(r);
      var lastShown = null;
      try { lastShown = localStorage.getItem(GAPS_SIG_LS_KEY); } catch (e) { /* нет LS */ }
      if (sig === lastShown) return; // уже показано/скрыто — до изменения данных
      try { localStorage.setItem(GAPS_SIG_LS_KEY, sig); } catch (e2) { /* нет LS */ }
      var q = r.gaps.length;
      var msg = q === 1
        ? 'По «' + (r.gaps[0].title || 'вопросу') + '» появились новые неразмеченные: ' + fmtInt(r.gaps[0].new_missing) + ' отзывов'
        : 'Появились новые неразмеченные: ' + fmtInt(r.total_new_missing) + ' отзывов по ' + q + ' вопросам';
      toast(msg, 12000, { label: 'Доразметить все новые', onclick: function () { runGapsAnnotate(r); } });
    }).catch(function () { /* gaps-эндпоинт недоступен — тихо */ });
  }
  function startFix5Watchers() {
    if (!GAPS_POLL_ID) {
      GAPS_POLL_ID = setInterval(pollGaps, 60000);
      setTimeout(pollGaps, 4000); // первый срез — сразу, не через минуту
    }
    scanUnseenJobs();
    window.addEventListener('beforeunload', function () {
      // fix5 §2.4: маркер «видел» обновляется и на unload
      var jobs = (S.state && S.state.jobs) || [];
      var maxFin = null;
      jobs.forEach(function (j) {
        if (['done', 'failed', 'cancelled'].indexOf(j.status) !== -1 && (maxFin == null || j.id > maxFin)) maxFin = j.id;
      });
      if (maxFin != null) saveSeenMarker(maxFin);
    });
  }

  // ---------------------------------------------------------------- каркас

  function tabButtons() {
    var tabs = el('div', { class: 'otk-tabs', role: 'tablist', 'aria-label': 'Разделы дашборда' });
    TABS.forEach(function (t) {
      tabs.appendChild(el('button', {
        role: 'tab', type: 'button',
        'aria-selected': S.tab === t[0] ? 'true' : 'false',
        text: t[1],
        onclick: function () { setTab(t[0]); },
      }));
    });
    return tabs;
  }

  function renderTabbar(root) {
    var screensHost = $('.otk-screens', root);
    if (!screensHost) return;
    var old = $('.otk-tabs', root);
    if (old) old.remove();
    screensHost.insertBefore(tabButtons(), screensHost.firstChild);
  }

  function setTab(tab) {
    S.tab = tab;
    renderScreen();
    saveUiState();
  }

  function screenRoot() {
    var id = 'otk-screen-' + S.tab;
    var node = document.getElementById(id);
    if (!node) {
      node = el('section', { id: id, class: 'otk-screen' });
      $('#dashboard .otk-screens').appendChild(node);
    }
    return node;
  }

  function renderScreen() {
    $$('.otk-screen', $('#dashboard')).forEach(function (n) { n.hidden = n.id !== 'otk-screen-' + S.tab; });
    $$('.otk-tabs button', $('#dashboard')).forEach(function (b) { b.setAttribute('aria-selected', 'false'); });
    var cur = screenRoot();
    cur.hidden = false;
    // перерисовываем активный экран
    cur.textContent = '';
    // P3.11: смена вкладки — видимый отклик (panel-enter 180ms переигрывается)
    cur.classList.remove('otk-tab-anim');
    void cur.offsetWidth;
    cur.classList.add('otk-tab-anim');
    try {
      SCREENS[S.tab](cur);
    } catch (err) {
      cur.appendChild(errNote(err && err.message ? err.message : String(err)));
    }
    // fix1: глобальный бар фильтров — после рендера экрана (пер-вкладочная
    // зона может ссылаться на хуки экрана: S._buildForm, S._slicesCtx)
    renderFilterBar();
    $$('.otk-tabs button', $('#dashboard')).forEach(function (b) {
      if (b.textContent === (TABS.filter(function (t) { return t[0] === S.tab; })[0] || [])[1]) {
        b.setAttribute('aria-selected', 'true');
      }
    });
  }

  // fix1: глобальный бар фильтров — один, под табами. Общая зона (Приложения,
  // Магазин, Период = S.filters) + пер-вкладочная зона; на «Настройках» скрыт.
  // fix5 (решение владельца): «Обзор» — бар скрыт ПОЛНОСТЬЮ (ни общей, ни
  // пустой полосы). S.filters не трогаем: глобальные фильтры живут в
  // ui_state и применяются на остальных вкладках, как раньше.
  function renderFilterBar() {
    var screens = $('#dashboard .otk-screens');
    var tabs = $('.otk-tabs', screens);
    var old = $('#otk-filterbar');
    if (old) old.remove();
    if (!screens || !tabs || S.tab === 'settings' || S.tab === 'overview') return;
    var f = S.filters;
    var bar = el('div', { id: 'otk-filterbar', class: 'otk-filterbar-global' });
    var commonApply = function () { saveUiState(); renderScreen(); };

    var appItems = (S.state.apps || []).map(function (a) {
      return { key: a.app_key, label: a.name || a.app_key };
    });
    bar.appendChild(mkCheckDropdown('Приложения', appItems,
      function (k) { return f.apps.has(k); },
      function (k, on) { if (on) f.apps.add(k); else f.apps.delete(k); },
      function () { f.apps.clear(); },
      commonApply));
    bar.appendChild(mkCheckDropdown('Магазин приложений',
      ['app_store', 'google_play', 'rustore'].map(function (st) { return { key: st, label: storeName(st) }; }),
      function (k) { return f.stores.has(k); },
      function (k, on) { if (on) f.stores.add(k); else f.stores.delete(k); },
      function () { f.stores.clear(); },
      commonApply));
    // период живёт прямо в S.filters (глобальный)
    var periodDd = mkPeriodDd(f, commonApply);
    bar.appendChild(periodDd);

    var tabZone = null;
    if (S.tab === 'reviews') {
      tabZone = el('div', { class: 'otk-filter-bar', style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0' });
      tabZone.appendChild(mkCheckDropdown('Оценки',
        [1, 2, 3, 4, 5].map(function (n2) { return { key: n2, label: '★ ' + n2 }; }),
        function (k) { return f.ratings.has(k); },
        function (k, on) { if (on) f.ratings.add(k); else f.ratings.delete(k); },
        function () { f.ratings.clear(); },
        function () { S.reviews = { rows: [], total: 0, offset: 0, loading: false }; saveUiState(); renderScreen(); }));
      var search = el('input', {
        type: 'search', class: 'otk-search', placeholder: 'Поиск по тексту отзывов…',
        value: f.q, 'aria-label': 'Поиск по тексту отзывов',
      });
      var deb = null;
      search.addEventListener('input', function () {
        var v = this.value;
        if (deb) clearTimeout(deb);
        deb = setTimeout(function () {
          if (S.filters.q === v) return;
          S.filters.q = v;
          S.reviews = { rows: [], total: 0, offset: 0, loading: false };
          saveUiState();
          var w = $('#otk-screen-reviews [data-role="reviews-table-body"]');
          if (w) loadReviews(w, false);
        }, 450);
      });
      tabZone.appendChild(search);
      tabZone.appendChild(el('button', {
        type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Скачать CSV',
        title: 'Выгрузить отзывы текущего фильтра в CSV',
        // fix5 §2.1: fetch+blob вместо location.href — ошибка сервера больше
        // не «тихая»: не-200 → toast, успех = скачанный файл
        onclick: function () {
          fetch('/api/reviews/export?' + reviewsQueryBase().join('&'))
            .then(function (r) {
              if (!r.ok) return r.text().then(function (t) { throw new Error(t.slice(0, 120) || 'HTTP ' + r.status); });
              return r.blob();
            })
            .then(function (blob) {
              var a = document.createElement('a');
              a.href = URL.createObjectURL(blob);
              a.download = 'otklik-reviews.csv';
              document.body.appendChild(a); a.click(); a.remove();
              setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
            })
            .catch(function (err) { toast('Не удалось выгрузить CSV: ' + (err.message || 'сеть')); });
        },
      }));
    } else if (S.tab === 'selection' && S.selSubtab === 'saves') {
      // fix4 Э2.6: пер-вкладочная зона «Мои подборки» — поиск по имени+зачем
      // (паттерн поиска «Отзывов», debounce 450ms) и сортировка таблицы.
      tabZone = el('div', { class: 'otk-filter-bar', style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' });
      var savesSearch = el('input', {
        type: 'search', class: 'otk-search', placeholder: 'Поиск по названию/зачем…',
        value: S.savesQuery || '', 'aria-label': 'Поиск по подборкам',
      });
      var savesDeb = null;
      savesSearch.addEventListener('input', function () {
        var v = this.value;
        if (savesDeb) clearTimeout(savesDeb);
        savesDeb = setTimeout(function () {
          if (S.savesQuery === v) return;
          S.savesQuery = v;
          var host = $('#otk-screen-selection [data-role="saves-table"]');
          if (host) drawSavesTable(host);
        }, 450);
      });
      tabZone.appendChild(savesSearch);
      var sortSeg = el('div', { class: 'otk-segment', role: 'group', 'aria-label': 'Сортировка подборок' });
      [['run', 'по последнему выпуску'], ['name', 'по имени'], ['updated', 'по обновлению']].forEach(function (sv) {
        sortSeg.appendChild(el('button', {
          type: 'button', text: sv[1],
          'aria-pressed': S.savesSort === sv[0] ? 'true' : 'false',
          onclick: function () {
            if (S.savesSort === sv[0]) return;
            S.savesSort = sv[0];
            saveUiState();
            var host = $('#otk-screen-selection [data-role="saves-table"]');
            if (host) drawSavesTable(host);
          },
        }));
      });
      tabZone.appendChild(sortSeg);
    } else if (S.tab === 'selection' && S.selSubtab === 'build' && S._buildForm) {
      // конструкторские «Оценки» — локальные правила подборки (не глобальные).
      // fix3: сюда же переехали из карточки «Вопросы», режим И/ИЛИ,
      // значения/серьёзность и «Ключевые слова» (§3 fix1: пер-вкладочная зона).
      var bform = S._buildForm;
      var hooks = S._buildHooks || {};
      tabZone = el('div', { class: 'otk-filter-bar', style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0' });
      tabZone.appendChild(mkCheckDropdown('Оценки',
        [1, 2, 3, 4, 5].map(function (n2) { return { key: n2, label: '★ ' + n2 }; }),
        function (k) { return bform.ratings.has(k); },
        function (k, on) { if (on) bform.ratings.add(k); else bform.ratings.delete(k); },
        function () { bform.ratings.clear(); },
        function () { if (hooks.scheduleCount) hooks.scheduleCount(); }));
      // Вопросы — тот же wide+desc mkCheck, что был в карточке (данные глобальные)
      var bqItems = [];
      questionGroups().forEach(function (g) {
        if (!g[1].length) return;
        bqItems.push({ group: g[0] });
        g[1].forEach(function (q) { bqItems.push({ key: q.id, label: q.title, desc: q.description || '' }); });
      });
      tabZone.appendChild(mkCheckDropdown('Вопросы', bqItems,
        function (id) { return S.selQuestionIds.has(id); },
        function (id, on) { if (on) S.selQuestionIds.add(id); else S.selQuestionIds.delete(id); },
        function () { S.selQuestionIds.clear(); },
        function () {
          if (hooks.drawQuestionValueControls) hooks.drawQuestionValueControls();
          if (hooks.drawMatchMode) hooks.drawMatchMode();
          if (hooks.scheduleCount) hooks.scheduleCount(); // fix4 Э3.1: живой счётчик
          if (hooks.syncBridge) hooks.syncBridge();       // fix4 Э3.3: мостик следует за вопросами
          saveUiState(); // fix3: вопросы — в ui_state (приёмка №5)
        },
        { wide: true, showDesc: true }));
      // режим И/ИЛИ + значения/серьёзность рисуются замыканиями экрана в hosts бара
      if (hooks.matchHost) tabZone.appendChild(hooks.matchHost);
      if (hooks.drawMatchMode) hooks.drawMatchMode();
      if (hooks.valuesHost) tabZone.appendChild(hooks.valuesHost);
      if (hooks.drawQuestionValueControls) hooks.drawQuestionValueControls();
      // ключевые слова — правило подборки (OR-подстроки), применяется при
      // «Предпросмотр»/«Сохранить»; живёт в S.buildKeywords, НЕ в S.filters
      var kwInput = el('input', {
        type: 'search', class: 'otk-search otk-kw-input', value: S.buildKeywords || '',
        placeholder: 'ключевые слова: через запятую', 'aria-label': 'Ключевые слова',
        title: 'Подстроки через запятую, объединяются по ИЛИ',
      });
      kwInput.addEventListener('input', function () { S.buildKeywords = this.value; if (hooks.scheduleCount) hooks.scheduleCount(); });
      kwInput.addEventListener('change', function () { S.buildKeywords = this.value; saveUiState(); });
      kwInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); this.blur(); } });
      tabZone.appendChild(kwInput);
    } else if (S.tab === 'compare') {
      // вопросы-показатели и тональность — пер-вкладочная зона «Сравнения»
      tabZone = el('div', { class: 'otk-filter-bar', style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0' });
      var cq = [];
      questionGroups().forEach(function (g) {
        if (!g[1].length) return;
        cq.push({ group: g[0] });
        g[1].forEach(function (q) { cq.push({ key: q.id, label: q.title, desc: q.description || '' }); });
      });
      tabZone.appendChild(mkCheckDropdown('Вопросы', cq,
        function (id) { return S.compareQuestionIds.has(id); },
        function (id, on) { if (on) S.compareQuestionIds.add(id); else S.compareQuestionIds.delete(id); },
        function () { S.compareQuestionIds.clear(); },
        commonApply,
        { wide: true, showDesc: true }));
      tabZone.appendChild(mkRadioDropdown('Тональность', [
        { key: '__any__', label: 'любая', title: 'Любая тональность (без фильтра)', short: 'любая' },
        { key: 'negative', label: 'негатив', title: 'Только негативные отзывы' },
        { key: 'positive', label: 'позитив', title: 'Только позитивные отзывы' },
        { key: 'neutral', label: 'нейтральная', title: 'Только нейтральные отзывы' },
        { key: 'mixed', label: 'смешанная', title: 'Только смешанные отзывы' },
      ], function () { return S.compareFilters.sentiment || '__any__'; },
      function (v) { S.compareFilters.sentiment = v === '__any__' ? null : v; },
      { noneText: 'любая', offValue: '__any__', onChange: commonApply }));
    } else if (S.tab === 'questions' && S.questionsSubtab === 'slices' && S._slicesCtx) {
      // «Вопрос для разреза» — радио-дропдаун с badge готовности (паттерн P2)
      tabZone = el('div', { class: 'otk-filter-bar', style: 'display:flex;gap:8px;align-items:center' });
      tabZone.appendChild(mkRadioDropdown('Вопрос для разреза', S._slicesCtx.items,
        function () { return S.questionId; },
        function (v) { S._slicesCtx.pick(v); },
        { noneText: '—' }));
    }
    if (tabZone) {
      bar.appendChild(el('span', { class: 'otk-filterbar-sep' }));
      bar.appendChild(tabZone);
    }
    bar.appendChild(el('button', {
      type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Сбросить',
      title: 'Сбросить фильтры',
      onclick: function () {
        S.filters = { apps: new Set(), stores: new Set(), dateFrom: '', dateTo: '', ratings: new Set(), q: '' };
        S.compareFilters.sentiment = null;
        if (S._buildForm) S._buildForm.ratings.clear();
        saveUiState();
        renderScreen();
      },
    }));
    tabs.parentNode.insertBefore(bar, tabs.nextSibling);
    // fix1 §2.9: ручная смена дат перерисовала экран — снова открываем меню периода
    if (S._reopenPeriodMenu) {
      S._reopenPeriodMenu = false;
      periodDd._openMenu();
    }
  }

  // ---------------------------------------------------------------- чипы фильтров

  function chip(label, pressed, onclick, extra) {
    return el('button', Object.assign({
      type: 'button', class: 'otk-chip', 'aria-pressed': pressed ? 'true' : 'false',
      text: label, onclick: onclick,
    }, extra || {}));
  }

  // Дропдаун с чекбоксами: кнопка «Метка: все/выбрано N», меню закрывается по
  // клику вне и по Escape. items: [{key, label}], isOn(key) -> bool.
  // onApply() — применить накопленные выборы к данным (вызывается при закрытии
  // меню, если что-то менялось: это позволяет отметить сразу много пунктов
  // без перерисовки экрана на каждом клике).
  function mkCheckDropdown(label, items, isOn, onToggle, onAll, onApply, opts) {
    opts = opts || {};
    function selCount() { return items.filter(function (it) { return !it.group && isOn(it.key); }).length; }

    var btn = el('button', { type: 'button', class: 'otk-dd-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false' });
    var menu = el('div', { class: 'otk-dd-menu' + (opts.wide ? ' otk-dd-menu--wide' : '') + (opts.showDesc ? ' otk-dd-menu--desc' : ''), role: 'menu', style: 'display:none' });
    var dd = el('div', { class: 'otk-dd' }, [btn, menu]);
    var open = false;
    var hovering = false; // мышь над дропдауном (кнопка+меню)?

    function syncBtn() {
      var n = selCount();
      btn.classList.toggle('is-active', n > 0);
      btn.textContent = '';
      btn.appendChild(el('span', {}, [label]));
      btn.appendChild(el('span', { class: 'otk-dd-count', text: n ? 'выбрано: ' + n : 'все' }));
      btn.appendChild(el('span', { class: 'otk-dd-caret', text: '▾' }));
    }

    function renderMenu() {
      menu.textContent = '';
      menu.style.left = ''; menu.style.right = '';
      if (items.length > 1) {
        var allRow = el('button', {
          type: 'button', class: 'otk-dd-all', role: 'menuitem', text: 'Все (сбросить)',
          onclick: function (e) {
            e.stopPropagation();
            onAll();
            syncBtn();
            renderMenu(); // пересинхронизировать чекбоксы строк
            dirty = true;
            scheduleClose();
          },
        });
        menu.appendChild(allRow);
      }
      items.forEach(function (it) {
        if (it.group) {
          // заголовок группы (например, «базовые вопросы») — не кликается
          menu.appendChild(el('div', { class: 'otk-dd-group', text: it.group }));
          return;
        }
        var cb = el('input', { type: 'checkbox' });
        cb.checked = isOn(it.key);
        // сам чекбокс не ловит мышь: единая точка правды — клик по строке.
        // (иначе клик по чекбоксу внутри label + активация label дают
        // двойное переключение, а preventDefault отменяет тогл целиком)
        cb.style.pointerEvents = 'none';
        var row = el('label', { class: 'otk-dd-item', tabindex: '0', role: 'menuitemcheckbox', 'aria-checked': cb.checked ? 'true' : 'false' }, [
          cb,
          // название пункта; под ним — описание (если у пункта есть desc)
          el('span', { class: 'otk-dd-item__texts' },
            it.desc
              ? [el('span', { class: 'otk-dd-item__title', text: it.label }),
                 el('span', { class: 'otk-dd-item__desc', text: it.desc })]
              : [el('span', { text: it.label })]),
        ]);
        function toggle(e) {
          if (e) e.preventDefault();
          var on = !isOn(it.key);
          onToggle(it.key, on);
          cb.checked = on;
          row.setAttribute('aria-checked', on ? 'true' : 'false');
          syncBtn();
          dirty = true;
          scheduleClose();
        }
        row.addEventListener('click', toggle);
        row.addEventListener('keydown', function (e) {
          if (e.key === ' ' || e.key === 'Enter') toggle(e);
        });
        menu.appendChild(row);
      });
    }

    // (сброс «Все» пересобирает меню целиком — чекбоксы синхронны isOn)

    var closeTimer = null; // таймер отложенного закрытия после выбора
    function scheduleClose() {
      // После клика по пункту меню не закрываем сразу: даём отметить ещё.
      // Если мышь НЕ над меню 500 мс — закрываем; если наведена — ждём ещё
      // 250 мс и проверяем снова, пока не уберут.
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(function tick() {
        if (hovering) { closeTimer = setTimeout(tick, 250); return; }
        closeTimer = null;
        closeMenu();
      }, 500);
    }
    dd.addEventListener('mouseenter', function () { hovering = true; });
    dd.addEventListener('mouseleave', function () { hovering = false; });

    var dirty = false; // выбор менялся — при закрытии применить фильтры к данным
    function closeMenu() {
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      open = false;
      menu.style.display = 'none';
      btn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey, true);
      if (dirty) { dirty = false; if (onApply) onApply(); }
    }
    function onDocDown(e) { if (!dd.contains(e.target)) closeMenu(); }
    function onDocKey(e) { if (e.key === 'Escape') closeMenu(); }
    function openMenu() {
      if (open) return;
      open = true;
      renderMenu();
      menu.style.display = '';
      // fix1: не вылетать за правый край вьюпорта
      menu.style.left = ''; menu.style.right = '';
      var r = dd.getBoundingClientRect();
      if (r.right + 240 > window.innerWidth) { menu.style.left = 'auto'; menu.style.right = '0'; }
      btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onDocKey, true);
    }
    btn.addEventListener('click', function (e) { e.stopPropagation(); if (open) closeMenu(); else openMenu(); });

    syncBtn();
    return dd;
  }

  // fix1: радио-дропдаун — один выбранный пункт, checkmark справа, применяется
  // сразу и закрывает меню. items: [{key, label, desc?, badge?, title?}],
  // getVal() -> текущий ключ, setVal(key) -> применить. items могут содержать
  // {group: '...'} — заголовки групп (как в mkCheckDropdown).
  function mkRadioDropdown(label, items, getVal, setVal, opts) {
    opts = opts || {};
    var btn = el('button', { type: 'button', class: 'otk-dd-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false' });
    var menu = el('div', { class: 'otk-dd-menu' + (opts.wide ? ' otk-dd-menu--wide' : '') + (opts.menuMinWidth ? ' otk-dd-menu--min' : ''), role: 'menu', style: 'display:none' + (opts.menuMinWidth ? (';min-width:' + opts.menuMinWidth + 'px') : '') });
    var dd = el('div', { class: 'otk-dd' }, [btn, menu]);
    var open = false;
    function list() { return typeof items === 'function' ? items() : items; }

    function curItem() {
      var v = getVal();
      return list().filter(function (it) { return it.key === v; })[0] || null;
    }
    function syncBtn() {
      var cur = curItem();
      btn.classList.toggle('is-active', !!cur && cur.key !== opts.offValue);
      btn.textContent = '';
      btn.appendChild(el('span', {}, [label]));
      btn.appendChild(el('span', { class: 'otk-dd-count', text: cur ? cur.short || cur.label : (opts.noneText || 'любая') }));
      btn.appendChild(el('span', { class: 'otk-dd-caret', text: '▾' }));
    }

    function closeMenu() {
      open = false;
      menu.style.display = 'none';
      btn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey, true);
    }
    function onDocDown(e) { if (!dd.contains(e.target)) closeMenu(); }
    function onDocKey(e) { if (e.key === 'Escape') closeMenu(); }

    function renderMenu() {
      menu.textContent = '';
      list().forEach(function (it) {
        if (it.group) { menu.appendChild(el('div', { class: 'otk-dd-group', text: it.group })); return; }
        var sel = getVal() === it.key;
        var row = el('button', {
          type: 'button', role: 'menuitemradio', 'aria-checked': sel ? 'true' : 'false',
          class: 'otk-dd-item' + (sel ? ' is-sel' : ''),
          title: it.title || '',
        }, [
          el('span', { class: 'otk-dd-item__texts' }, [el('span', { text: it.label })]),
          it.badge ? el('span', { class: 'otk-dd-badge', text: it.badge, title: it.badgeTitle || '' }) : null,
          el('span', { class: 'otk-dd-check', text: '✓' }),
        ]);
        row.addEventListener('click', function (e) {
          e.stopPropagation();
          setVal(it.key);
          syncBtn();
          renderMenu();
          closeMenu();
          if (opts.onChange) opts.onChange();
        });
        menu.appendChild(row);
      });
    }

    function openMenu() {
      if (open) return;
      open = true;
      renderMenu();
      menu.style.display = '';
      menu.style.left = ''; menu.style.right = '';
      var r = dd.getBoundingClientRect();
      if (r.right + 240 > window.innerWidth) { menu.style.left = 'auto'; menu.style.right = '0'; }
      btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onDocKey, true);
    }
    btn.addEventListener('click', function (e) { e.stopPropagation(); if (open) closeMenu(); else openMenu(); });

    syncBtn();
    return dd;
  }

  // Фильтры — одна строка дропдаунов: Приложения / Магазин приложений / Оценки /
  // Даты (от и до). Все отметки сняты = данные без фильтра (все).
  function reviewsQueryBase() {
    var f = S.filters;
    var qs = [];
    if (f.apps.size) qs.push('app_key=' + encodeURIComponent(paramList(f.apps)));
    if (f.stores.size) qs.push('store=' + encodeURIComponent(paramList(f.stores)));
    if (f.dateFrom) qs.push('dateFrom=' + encodeURIComponent(f.dateFrom));
    if (f.dateTo) qs.push('dateTo=' + encodeURIComponent(f.dateTo));
    if (f.ratings.size) qs.push('ratings=' + encodeURIComponent(paramList(f.ratings)));
    if (f.q) qs.push('q=' + encodeURIComponent(f.q));
    return qs;
  }

  function appName(appKey) {
    var apps = (S.state && S.state.apps) || [];
    for (var i = 0; i < apps.length; i++) if (apps[i].app_key === appKey) return apps[i].name;
    return appKey;
  }

  // ================================================================ ЭКРАН 1: ОБЗОР

  // Человеческие названия источников для «Здоровья» (id адаптеров из core/sources).
  var SOURCE_LABELS = {
    'gp:scrape': 'Google Play — отзывы (открытый канал)',
    'as:rss': 'App Store — свежие отзывы (RSS)',
    'as:amp': 'App Store — глубокая история (AMP)',
    'rustore:web': 'RuStore — отзывы',
    'manual:playwright': 'Ручной импорт (playwright)',
    'tbd:appfollow': 'AppFollow API (не подключён)',
    'tbd:rustore-official': 'RuStore офиц. API (не подключён)',
    'tbd:asc-api': 'App Store Connect API (не подключён)',
    'tbd:gp-publisher': 'Google Play publisher API (не подключён)',
  };
  function sourceLabel(id) { return SOURCE_LABELS[id] || id || '—'; }

  function renderOverview(node) {
    var st = S.state || {};
    var apps = st.apps || [];
    var totalReviews = 0;
    apps.forEach(function (a) { totalReviews += Number(a.reviews_total) || 0; });

    // Размечено % и средний конфиденс: вопрос-статистика по всем приложениям.
    // /api/coverage принимает только apps/dateFrom/dateTo (НЕ app_key/store/ratings/q).
    var fOv = S.filters;
    var coverageQs = [];
    var appsArg = fOv.apps.size ? Array.from(fOv.apps)
      : (S.state.apps || []).map(function (a) { return a.app_key; });
    coverageQs.push('apps=' + encodeURIComponent(appsArg.join(',')));
    if (fOv.dateFrom) coverageQs.push('dateFrom=' + fOv.dateFrom);
    if (fOv.dateTo) coverageQs.push('dateTo=' + fOv.dateTo);

    // период данных: самый ранний первый отзыв … самый поздний последний
    var firsts = apps.map(function (a) { return a.first_date; }).filter(Boolean).sort();
    var lasts = apps.map(function (a) { return a.last_date; }).filter(Boolean).sort().reverse();

    var metrics = el('dl', { class: 'otk-metrics' });
    metrics.appendChild(el('div', {}, [
      el('dt', { text: 'Приложений' }),
      el('dd', { text: fmtInt(apps.length) }),
      el('small', { text: apps.length ? 'источники: App Store, Google Play, RuStore' : 'пока ни одного' }),
    ]));
    metrics.appendChild(el('div', {}, [
      el('dt', { text: 'Отзывов в базе' }),
      el('dd', { text: fmtInt(totalReviews) }),
      el('small', { text: firsts.length ? fmtDateShort(firsts[0]) + ' — ' + fmtDateShort(lasts[0]) : '—' }),
    ]));
    var annotatedDd = el('dd', { text: '…' });
    var confDd = el('dd', { text: '…' });
    metrics.appendChild(el('div', {}, [el('dt', { text: 'Размечено' }), annotatedDd, el('small', { text: 'актуальные аннотации' })]));
    metrics.appendChild(el('div', {}, [el('dt', { text: 'Ср. конфиденс' }), confDd, el('small', { text: 'по всем вопросам' })]));
    node.appendChild(metrics);

    apiGet('/api/coverage?' + coverageQs.join('&')).then(function (cov) {
      var sc = 0, an = 0;
      (cov.rows || []).forEach(function (r) { sc += Number(r.scanned) || 0; an += Number(r.annotated) || 0; });
      annotatedDd.textContent = sc ? fmtPct(an / sc, 1) : '—';
    }).catch(function () { annotatedDd.textContent = '—'; });

    apiGet('/api/question-stats').then(function (qs) {
      var mids = { '<0.5': 0.35, '0.5-0.7': 0.6, '0.7-0.85': 0.775, '0.85-0.95': 0.9, '>=0.95': 0.975 };
      var sum = 0, cnt = 0, need = 0;
      (qs.questions || []).forEach(function (q) {
        var c = q.confidence || {};
        Object.keys(c).forEach(function (k) { if (mids[k]) { sum += mids[k] * c[k]; cnt += c[k]; } });
        need += Number(q.needs_human) || 0;
      });
      confDd.textContent = cnt ? (sum / cnt).toFixed(2) : '—';
      confDd.title = 'needs_human (конфиденс ниже минималки вопроса): ' + need;
    }).catch(function () { confDd.textContent = '—'; });

    // ------------------------------------------------------------- приложения
    // Таблица + редактирование списка: убрать приложение (×) и добавить
    // новые по названию через поиск по трём сторам (чекбоксы у кандидатов).
    var activeJobs = ((st.jobs || []).filter(function (j) {
      return j.type === 'sync' && (j.status === 'queued' || j.status === 'running');
    })).length;
    var statusNote = el('div', { class: 'otk-note', style: 'display:none' });

    // Разметка по одному приложению: ВСЕ активные вопросы × только отзывы
    // этого приложения (payload profile с app_key). Цена — через
    // /api/questions/estimate с тем же app_key, запуск — после confirm.
    function annotateAppReviews(a, noteEl) {
      var ids = ((st.questions || []).filter(function (q) { return q.active; })).map(function (q) { return q.id; });
      if (!ids.length) {
        noteEl.style.display = '';
        noteEl.textContent = 'Нет активных вопросов — размечать нечего';
        return;
      }
      apiSend('POST', '/api/questions/estimate', { question_ids: ids, app_key: a.app_key })
        .then(function (est) {
          var mm = Math.max(1, Math.round((est.est_seconds || 0) / 60));
          var msg = 'Разметить все активные вопросы (' + ids.length + ') по приложению «' + (a.name || a.app_key) + '»?\n\n' +
            'Будет размечено только недостающее (дельта; охват — только это приложение):\n' +
            'отзывов с дырами: ' + fmtInt(est.reviews) + '\n' +
            'запросов к модели: ' + fmtInt(est.requests) + ' (~' + mm + ' мин)';
          if (!window.confirm(msg)) return null;
          return apiSend('POST', '/api/jobs', { type: 'profile', payload: { question_ids: ids, app_key: a.app_key }, origin: 'dashboard' })
            .then(function (job) {
              markJobStarted(job && job.job_id); // финал доведёт watcher Ф1
              toast('«' + (a.name || a.app_key) + '»: разметка поставлена в очередь (джоба №' + (job && job.job_id) + ')');
            });
        })
        .catch(function (err) {
          noteEl.style.display = '';
          noteEl.textContent = 'Не удалось запустить разметку: ' + err.message;
        });
    }

    var appRows = apps.map(function (a) {
      // иконка из стора (fallback — кружок с первой буквой, если иконки нет)
      var ico = a.icon_url
        ? el('img', {
            class: 'otk-app-ico', src: a.icon_url, alt: '', loading: 'lazy',
            title: a.name || a.app_key,
          })
        : el('span', { class: 'otk-app-ico otk-app-ico-fallback', text: (a.name || a.app_key || '?').slice(0, 1).toUpperCase() });
      ico.addEventListener('error', function () {
        // иконка не загрузилась — подменяем на букву, не оставляем «битую» картинку
        var fb = el('span', { class: 'otk-app-ico otk-app-ico-fallback', text: (a.name || a.app_key || '?').slice(0, 1).toUpperCase() });
        ico.replaceWith(fb);
      });
      return el('tr', {}, [
        el('td', {
          class: 'otk-cell-strong is-clickable', tabindex: '0',
          onclick: function () { selectSingleApp(a.app_key); },
          onkeydown: function (e) { if (e.key === 'Enter') selectSingleApp(a.app_key); },
          title: 'Открыть отзывы этого приложения',
        }, [
          el('span', { class: 'otk-app-cell' }, [
            ico,
            el('span', { text: a.name || a.app_key }),
          ]),
        ]),
        el('td', { class: 'otk-cell-muted', text: a.stores && a.stores.length ? a.stores.map(storeName).join(', ') : '—' }),
        el('td', { class: 'num', text: fmtInt(a.reviews_total) }),
        el('td', { class: 'otk-cell-muted', text: fmtDate(a.first_date) + ' — ' + fmtDate(a.last_date) }),
        el('td', { style: 'text-align:right;white-space:nowrap' }, [
          el('button', {
            class: 'otk-btn otk-btn-small otk-btn-secondary',
            text: 'Разметить',
            title: 'Разметить по этому приложению: все активные вопросы по отзывам только «' + (a.name || a.app_key) + '» (дельта, после оценки цены)',
            onclick: function (ev) { ev.stopPropagation(); annotateAppReviews(a, statusNote); },
          }),
          ' ',
          el('button', {
            class: 'otk-btn otk-btn-small otk-btn-secondary',
            text: '×', title: 'Убрать «' + (a.name || a.app_key) + '» из списка (данные останутся в базе)',
            onclick: function (ev) {
              ev.stopPropagation();
              if (!window.confirm('Убрать «' + (a.name || a.app_key) + '» из списка приложений?\nОтзывы и разметка останутся в базе — приложение можно вернуть через агента.')) return;
              apiSend('DELETE', '/api/apps/' + encodeURIComponent(a.app_key) + '/hide', {}).then(function () {
                reloadState().then(renderScreen);
              }).catch(function (e) {
                statusNote.style.display = '';
                statusNote.textContent = 'Не удалось убрать: ' + e.message;
              });
            },
          }),
        ]),
      ]);
    });

    // --- добавление приложений: кнопка «Добавить» открывает модальное окно
    var addTrigger = el('button', {
      class: 'otk-btn otk-btn-secondary',
      text: 'Добавить', title: 'Найти приложение по названию и добавить его',
      onclick: function () { openAddAppModal(statusNote); },
    });

    node.appendChild(el('div', { class: 'otk-card' }, [
      el('div', { class: 'otk-flex-between' }, [
        el('h3', { text: 'Приложения' }),
        addTrigger,
      ]),
      statusNote,
      activeJobs ? el('div', { class: 'otk-note', text: 'Сейчас загружаются отзывы (' + activeJobs + ' джоб sync) — счётчики обновятся по мере сбора.' }) : null,
      el('div', { class: 'otk-table-wrap' }, [
        el('table', { class: 'otk-table' }, [
          el('thead', {}, [el('tr', {}, [
            el('th', { text: 'Приложение' }), el('th', { text: 'Сторы' }),
            el('th', { class: 'num', text: 'Отзывов' }), el('th', { text: 'Период' }), el('th', { text: '' }),
          ])]),
          el('tbody', {}, appRows),
        ]),
      ]),
    ]));

    // --------------------------------------------------------- здоровье источников
    var SOURCE_STATUS_RU = {
      ok: 'работает',
      error: 'ошибка',
      broken: 'сломан',
      unknown: 'нет данных',
    };
    var healthRows = (st.health || []).map(function (h) {
      var broken = h.status && h.status !== 'ok';
      return el('tr', {}, [
        el('td', { class: 'otk-cell-strong', text: sourceLabel(h.source) }),
        el('td', {}, [
          el('span', { class: 'otk-pill ' + (broken ? 'err' : 'ok'), text: SOURCE_STATUS_RU[h.status] || h.status || '—' }),
        ]),
        el('td', { class: 'otk-cell-muted', text: h.last_ok_at ? 'успех: ' + fmtTime(h.last_ok_at) : '—' }),
        // прежние ошибки показываем ТОЛЬКО пока канал реально сломан:
        // «работает» не должно соседствовать с текстом ошибки
        el('td', { class: 'otk-cell-muted', text: broken && h.last_error ? (h.last_error + (h.consecutive_errors ? ' (подряд: ' + h.consecutive_errors + ')' : '')) : '—' }),
      ]);
    });
    node.appendChild(el('div', { class: 'otk-card', style: 'margin-top:16px' }, [
      el('h3', { text: 'Здоровье источников' }),
      el('div', { class: 'otk-table-wrap' }, [
        el('table', { class: 'otk-table' }, [
          el('thead', {}, [el('tr', {}, [
            el('th', { text: 'Канал' }), el('th', { text: 'Статус' }),
            el('th', { text: 'Последний успех' }), el('th', { text: 'Ошибка' }),
          ])]),
          el('tbody', {}, healthRows.length ? healthRows : [el('tr', {}, [el('td', { colspan: '4', class: 'otk-cell-muted', text: 'пока нет данных — запустите сбор' })])]),
        ]),
      ]),
    ]));
  }

  // Модальное окно добавления приложения: поиск по трём сторам с группировкой
  // «одно приложение × его сторы» (точное совпадение c запросом — первой
  // группой), чекбоксы по строкам, «Добавить выбранные» → карточка + джобы sync.
  function openAddAppModal(statusNote) {
    // защита от повторного открытия (mount-guard в духе остального кода)
    if (document.querySelector('.otk-modal-backdrop')) return;

    var backdrop = el('div', { class: 'otk-modal-backdrop' });
    var modal = el('div', { class: 'otk-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Добавить приложение' });
    backdrop.appendChild(modal);

    var selectedCands = new Map(); // key -> {name, store, store_app_id, icon_url, developer}
    var resultsHost = el('div', {});
    var submitBtn = el('button', { class: 'otk-btn', text: 'Добавить выбранные', disabled: 'disabled' });
    var modalNote = el('div', { class: 'otk-cell-muted', text: 'Введите название — поиск идёт по App Store, Google Play и RuStore одновременно.' });
    var searchInput = el('input', {
      type: 'search', class: 'otk-modal-search',
      placeholder: 'Название приложения (минимум 2 символа)', 'aria-label': 'Название приложения',
    });

    function close() { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });

    function syncSubmit() {
      submitBtn.disabled = !selectedCands.size || null;
      submitBtn.textContent = 'Добавить выбранные' + (selectedCands.size ? ' (' + selectedCands.size + ')' : '');
    }

    function renderGroups(data) {
      resultsHost.textContent = '';
      selectedCands.clear(); syncSubmit();
      var groups = (data && data.groups) || [];
      if (!groups.length) {
        resultsHost.appendChild(el('div', { class: 'otk-cell-muted', text: 'ничего не нашлось — попробуйте другое написание' }));
        return;
      }
      groups.slice(0, 6).forEach(function (g) {
        var rows = [];
        Object.keys(g.candidates || {}).forEach(function (store) {
          var sec = g.candidates[store];
          if (sec && sec.error) {
            rows.push(el('div', { class: 'otk-cand-row' }, [
              el('span', { class: 'otk-cell-muted', text: storeName(store) + ': нет ответа (' + sec.error + ')' }),
            ]));
            return;
          }
          (Array.isArray(sec) ? sec : []).forEach(function (c) {
            var key = (c.name || '').toLowerCase() + '|' + store + '|' + c.store_app_id;
            var cb = el('input', { type: 'checkbox', title: 'Отметить для добавления' });
            cb.addEventListener('change', function () {
              if (cb.checked) selectedCands.set(key, { name: c.name, store: store, store_app_id: c.store_app_id, icon_url: c.icon_url || null, developer: c.developer || null });
              else selectedCands.delete(key);
              syncSubmit();
            });
            rows.push(el('label', { class: 'otk-cand-row' }, [
              cb,
              el('span', {}, [
                el('span', { class: 'otk-cell-strong', text: c.name || '—' }),
                c.developer ? el('span', { class: 'otk-cell-muted', text: ' · ' + c.developer }) : null,
              ]),
              el('span', { class: 'otk-pill muted', text: storeName(store) }),
              el('code', { class: 'otk-cell-muted', text: String(c.store_app_id), title: 'ID приложения в сторе' }),
            ]));
          });
        });
        if (!rows.length) return;
        var foundStores = Object.keys(g.candidates || {}).filter(function (s) { return Array.isArray(g.candidates[s]) && g.candidates[s].length; });
        resultsHost.appendChild(el('div', { class: 'otk-cand-group' }, [
          el('div', { class: 'otk-cand-group-head' }, [
            el('span', { class: 'otk-cand-group-title', text: g.name_guess || '—' }),
            el('span', { class: 'otk-cell-muted', text: foundStores.map(storeName).join(' · ') }),
          ]),
        ]));
        var wrap = resultsHost.lastChild;
        rows.forEach(function (r) { wrap.appendChild(r); });
      });
    }

    var debounceTimer = null;
    searchInput.addEventListener('input', function () {
      clearTimeout(debounceTimer);
      var q = searchInput.value.trim();
      if (q.length < 2) {
        resultsHost.textContent = ''; selectedCands.clear(); syncSubmit();
        modalNote.textContent = 'Введите название — поиск идёт по App Store, Google Play и RuStore одновременно.';
        return;
      }
      modalNote.textContent = 'поиск «' + q + '»…';
      // debounce: даём пользователю закончить ввод (500 мс) и только потом идём в сторы
      debounceTimer = setTimeout(function () {
        apiGet('/api/catalog/resolve?q=' + encodeURIComponent(q)).then(function (r) {
          renderGroups(r);
          modalNote.textContent = 'Точная группа — сверху; ниже похожие. Отметьте нужные строки.';
        }).catch(function (e) {
          modalNote.textContent = 'поиск не удался: ' + e.message;
        });
      }, 500);
    });

    submitBtn.addEventListener('click', function () {
      if (!selectedCands.size) return;
      submitBtn.disabled = 'disabled';
      apiSend('POST', '/api/apps/candidates', { items: Array.from(selectedCands.values()) }).then(function (r) {
        close();
        // fix5 Ф1 №1: единый старт-флоу — «началось» toast'ом, финал доводит
        // watcher (по result_json: «+N новых отзывов»)
        (r.apps || []).forEach(function (a) {
          (a.jobs || []).forEach(function (id) { markJobStarted(id); });
        });
        toast('Скачивание отзывов запущено — прогресс в панели работ');
        if (statusNote) {
          statusNote.style.display = '';
          statusNote.textContent = 'Добавлено приложений: ' + ((r.apps || []).length) + '. Загрузка отзывов запущена — прогресс в «Настройках» (джобы sync); после сбора прогоните разметку (агент: node cli.js profile).';
        }
        reloadState().then(renderScreen);
      }).catch(function (e) {
        modalNote.textContent = 'Не удалось добавить: ' + e.message;
        submitBtn.disabled = null;
      });
    });

    modal.appendChild(el('div', { class: 'otk-modal-head' }, [
      el('h3', { text: 'Добавить приложение' }),
      el('button', { class: 'otk-modal-close', text: '×', 'aria-label': 'Закрыть', onclick: close }),
    ]));
    modal.appendChild(searchInput);
    modal.appendChild(modalNote);
    modal.appendChild(resultsHost);
    modal.appendChild(el('div', { class: 'otk-flex-between', style: 'margin-top:14px' }, [
      el('button', { class: 'otk-btn otk-btn-secondary', text: 'Отмена', onclick: close }),
      submitBtn,
    ]));

    document.body.appendChild(backdrop);
    searchInput.focus();
  }

  function selectSingleApp(appKey) {
    S.filters.apps = new Set([appKey]);
    saveUiState();
    setTab('reviews');
  }

  // P2.9: подписи джоб — «что делает / для чего» + ETA по темпу прогресса.
  var JOB_META = {
    sync: { what: 'Подтянуть отзывы из сторов', why: 'регулярный срез данных: новые отзывы, оценки, ответы', noTotal: true },
    profile: { what: 'Разметить отзывы вопросами', why: 'довести разметку: только новые/неразмеченные отзывы (дельта)' },
    selection_run: { what: 'Прогон подборки', why: 'отобрать отзывы под правило, собрать цитаты и отчёт' },
  };
  function jobEta(j) {
    if (j.status !== 'running' || !j.progress_total || j.progress_done <= 0) return null;
    var started = new Date(j.started_at || j.created_at).getTime();
    if (!started) return null;
    var elapsed = (Date.now() - started) / 1000;
    if (elapsed <= 0) return null;
    var eta = Math.round(((j.progress_total - j.progress_done) * elapsed) / j.progress_done);
    return eta < 60 ? eta + ' с' : Math.round(eta / 60) + ' мин';
  }
  function renderJobsList(wrap, jobs, compact) {
    wrap.textContent = '';
    if (!jobs || !jobs.length) {
      wrap.appendChild(el('div', { class: 'otk-empty', text: 'Джоб ещё не было.' }));
      return;
    }
    jobs.forEach(function (j) {
      var payload = '';
      try { payload = JSON.stringify(JSON.parse(j.payload_json || '{}')); } catch (e) { payload = j.payload_json || ''; }
      var meta = JOB_META[j.type] || { what: j.type, why: '' };
      var eta = jobEta(j);
      var head = el('div', { class: 'otk-flex-between' }, [
        el('span', {}, [
          el('span', { class: 'otk-cell-strong', text: meta.what }),
          // fix5-verify: длинный payload_json рвал вёрстку «Настроек» на 375px —
          // переносим строку, а не растягиваем карточку
          el('span', { class: 'otk-cell-muted', style: 'word-break:break-all', text: '  #' + j.id + (compact ? '' : ' · ' + payload) }),
        ]),
        el('span', { style: 'display:flex;gap:6px;align-items:center' }, [
          eta ? el('span', { class: 'otk-pill muted', title: 'Оценка по темпу прогресса', text: '≈ ' + eta }) : null,
          statusPill(j.status),
          (j.status === 'queued' || j.status === 'running' || j.status === 'cancel_requested')
            ? el('button', {
                type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small',
                text: j.status === 'cancel_requested' ? 'отменяется…' : 'Отменить',
                disabled: j.status === 'cancel_requested',
                title: j.status === 'running'
                  ? 'Текущий шаг доиграет до конца — джоба остановится на ближайшем обновлении прогресса'
                  : 'Убрать джобу из очереди',
                onclick: function (ev) {
                  var b = ev.target;
                  b.disabled = true;
                  apiSend('POST', '/api/jobs/' + j.id + '/cancel', {})
                    .then(function (r) { b.textContent = r.status === 'cancelled' ? 'отменена' : 'отменяется…'; })
                    .catch(function (err) { b.disabled = false; b.textContent = 'ошибка: ' + err.message; });
                },
              })
            : null,
        ].filter(Boolean)),
      ]);
      var prog = jobProgressEl(j);
      // fix5 Ф1: итог терминальной джобы из result_json одной строкой (детали
      // unread-баннера «Подробнее» ведут сюда же)
      var resLine = ['done'].indexOf(j.status) !== -1 ? jobResultLine(j) : '';
      var row = el('div', { class: 'otk-card otk-card-row', style: compact ? 'padding:10px 14px' : '' }, [
        el('div', { style: 'display:grid;gap:6px' }, [
          head,
          el('small', { class: 'otk-cell-muted', text: (meta.why ? meta.why + ' · ' : '') + fmtTime(j.started_at || j.created_at) + ' → ' + (j.finished_at ? fmtTime(j.finished_at) : '…') }),
          j.error ? el('small', { class: 'otk-cell-muted', style: 'color:var(--red)', text: '⚠ ' + j.error }) : null,
          resLine ? el('small', { class: 'otk-cell-strong', text: '✔ ' + resLine }) : null,
        ]),
        prog,
      ]);
      wrap.appendChild(row);
    });
  }

  // ================================================================ ЭКРАН 2: ОТЗЫВЫ

  // fix1: мини-график «Оценка во времени» над таблицей отзывов (бюджет ≈ 212px
  // итоговой высоты карточки; изменено по просьбе пользователя 30.11.2026:
  // было ≤ 80px → ≤ 160px → ≈ 212px).
  // Следует за общими фильтрами (приложения/магазины/период); «Оценки» и поиск
  // на него не влияют — /api/rating-timeseries не принимает ratings/q (осознанно).
  function renderRatingSpark(host) {
    var f = S.filters;
    var card = el('div', { class: 'otk-spark' });
    var header = el('div', { class: 'otk-spark__head' });
    var headVal = el('span', { class: 'otk-spark__val' });
    header.appendChild(el('h3', { text: 'Оценка во времени' }));
    header.appendChild(headVal);
    card.appendChild(header);
    var chartHost = el('div', {});
    chartHost.appendChild(el('div', { class: 'otk-skeleton', style: 'height:138px;margin:2px 0' }));
    card.appendChild(chartHost);
    host.appendChild(card);

    var qs = [];
    var appKeys = f.apps.size ? Array.from(f.apps) : (S.state.apps || []).map(function (a) { return a.app_key; });
    qs.push('app_keys=' + encodeURIComponent(appKeys.join(',')));
    if (f.stores.size) qs.push('stores=' + encodeURIComponent(paramList(f.stores)));
    if (f.dateFrom) qs.push('dateFrom=' + f.dateFrom);
    if (f.dateTo) qs.push('dateTo=' + f.dateTo);
    qs.push('bucket=' + ((f.dateFrom || f.dateTo) ? 'week' : 'month'));

    apiGet('/api/rating-timeseries?' + qs.join('&')).then(function (ts) {
      chartHost.textContent = '';
      var buckets = ts.buckets || [];
      var avg = (((ts.series || []).filter(function (x) { return x.key === 'avg_rating'; })[0]) || {}).points || [];
      var cnt = (((ts.series || []).filter(function (x) { return x.key === 'count'; })[0]) || {}).points || [];
      if (!buckets.length || !avg.some(function (v) { return v != null; })) {
        chartHost.appendChild(el('div', { style: 'margin:2px 0 4px;font-size:13px;color:var(--muted)', text: 'Нет отзывов в текущем фильтре' }));
        return;
      }
      var li = -1, maxCount = 0, i;
      for (i = 0; i < avg.length; i++) { if (avg[i] != null) li = i; if (cnt[i] > maxCount) maxCount = cnt[i]; }
      headVal.textContent = '';
      headVal.appendChild(el('b', {
        text: (Math.round(avg[li] * 10) / 10).toFixed(1).replace('.', ','),
        title: 'Средняя по приложениям, магазинам и периоду — фильтры «Оценки» и поиск не учитываются',
      }));
      headVal.appendChild(el('span', { text: ' · ' + fmtInt(cnt[li] || 0) + ' отзывов' }));

      var svgNS = 'http://www.w3.org/2000/svg';
      var W = Math.max(200, (chartHost.clientWidth || 600) - 28), H = 138;
      var svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
      svg.setAttribute('style', 'width:100%;height:138px;display:block;color:var(--ink)');
      svg.setAttribute('role', 'img');
      var n = buckets.length;
      function sx(k) { return 2 + (n <= 1 ? (W - 4) / 2 : (k * (W - 4)) / (n - 1)); }
      function sy(v) { return 2 + (5 - v) / 4 * 110; } // ось 1–5 → y 112..2
      // опорные линии y=3 и y=5
      [3, 5].forEach(function (lvl) {
        var g = document.createElementNS(svgNS, 'line');
        g.setAttribute('x1', 2); g.setAttribute('x2', W - 2);
        g.setAttribute('y1', sy(lvl)); g.setAttribute('y2', sy(lvl));
        g.setAttribute('stroke', 'currentColor'); g.setAttribute('opacity', '.12');
        svg.appendChild(g);
      });
      // полоски количества — не доминируют (макс 40px из 112px плота)
      var bw = Math.max(2, Math.min(8, (W - 4) / Math.max(n, 1) * 0.5));
      var j;
      for (j = 0; j < n; j++) {
        if (!cnt[j]) continue;
        var rect = document.createElementNS(svgNS, 'rect');
        var h2 = Math.min(40, cnt[j] / (maxCount || 1) * 40);
        rect.setAttribute('x', (sx(j) - bw / 2).toFixed(1)); rect.setAttribute('y', (112 - h2).toFixed(1));
        rect.setAttribute('width', bw.toFixed(1)); rect.setAttribute('height', h2.toFixed(1));
        rect.setAttribute('fill', 'var(--track-fill)');
        svg.appendChild(rect);
      }
      // линия средней (null — разрыв), последняя непустая точка — маркер
      var d = '', started = false;
      for (j = 0; j < n; j++) {
        if (avg[j] == null) { started = false; continue; }
        d += (started ? ' L ' : ' M ') + sx(j).toFixed(1) + ' ' + sy(avg[j]).toFixed(1);
        started = true;
      }
      if (d) {
        var pl = document.createElementNS(svgNS, 'path');
        pl.setAttribute('d', d); pl.setAttribute('fill', 'none');
        pl.setAttribute('stroke', 'var(--violet-strong)'); pl.setAttribute('stroke-width', '1.5');
        pl.setAttribute('stroke-linecap', 'round'); pl.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(pl);
        var dot = document.createElementNS(svgNS, 'circle');
        dot.setAttribute('cx', sx(li).toFixed(1)); dot.setAttribute('cy', sy(avg[li]).toFixed(1));
        dot.setAttribute('r', '2.5'); dot.setAttribute('fill', 'var(--violet-strong)');
        svg.appendChild(dot);
      }
      // hover: невидимые точки с нативным <title>
      for (j = 0; j < n; j++) {
        if (avg[j] == null) continue;
        var hv = document.createElementNS(svgNS, 'circle');
        hv.setAttribute('cx', sx(j).toFixed(1)); hv.setAttribute('cy', sy(avg[j]).toFixed(1));
        hv.setAttribute('r', '10'); hv.setAttribute('fill', 'transparent');
        var ht = document.createElementNS(svgNS, 'title');
        ht.textContent = Dsvg.fmtDate(buckets[j]) + ' · средняя '
          + (Math.round(avg[j] * 10) / 10).toFixed(1).replace('.', ',')
          + ' · ' + fmtInt(cnt[j] || 0) + ' отзывов';
        hv.appendChild(ht);
        svg.appendChild(hv);
      }
      // подписи дат по правилам P4 (крайние + адаптивные)
      Dsvg.xTicks(buckets, 2, W - 2, sx).forEach(function (tk) {
        var tx = document.createElementNS(svgNS, 'text');
        tx.setAttribute('x', tk.x); tx.setAttribute('y', 134);
        tx.setAttribute('text-anchor', tk.anchor);
        tx.setAttribute('style', 'fill:currentColor;font-size:10px;opacity:.75');
        tx.textContent = tk.text;
        svg.appendChild(tx);
      });
      chartHost.appendChild(svg);
    }).catch(function () {
      // фича сводочная: при недоступности API тихо прячем карточку
      card.style.display = 'none';
    });
  }

  function renderReviews(node) {
    // fix1: фильтры и поиск — в глобальном баре под табами; здесь —
    // мини-график оценки + таблица
    renderRatingSpark(node);
    // fix5-verify: на узких экранах таблица шире вьюпорта — скролл внутри карточки,
    // а не горизонтальный скролл всей страницы (ТЗ-плотность экранов, 375px)
    var tableWrap = el('div', { class: 'otk-card', style: 'padding:0;overflow-x:auto', 'data-role': 'reviews-table' });
    var tableHost = el('div', { 'data-role': 'reviews-table-body' });
    tableWrap.appendChild(tableHost);
    node.appendChild(tableWrap);

    loadReviews(tableHost, false);
  }

  function loadReviews(wrap, append) {
    if (S.reviews.loading) return;
    S.reviews.loading = true;
    if (!append) wrap.appendChild(el('div', { class: 'otk-skeleton', style: 'margin:14px' }));
    var limit = 25;
    var qs = reviewsQueryBase().concat(['limit=' + limit, 'offset=' + (append ? S.reviews.offset : 0)]);
    apiGet('/api/reviews?' + qs.join('&')).then(function (res) {
      S.reviews.loading = false;
      S.reviews.total = res.total || 0;
      var rows = (res.rows || []);
      S.reviews.rows = append ? S.reviews.rows.concat(rows) : rows;
      S.reviews.offset = (append ? S.reviews.offset : 0) + rows.length;
      drawReviewsTable(wrap);
    }).catch(function (err) {
      S.reviews.loading = false;
      wrap.textContent = '';
      wrap.appendChild(errNote(err.message));
    });
  }

  function drawReviewsTable(wrap) {
    wrap.textContent = '';
    var rows = S.reviews.rows;
    if (!rows.length) {
      wrap.appendChild(el('div', { class: 'otk-empty', style: 'margin:16px', text: 'Отзывов по фильтрам не найдено.' }));
      return;
    }
    var tbody = el('tbody', {});
    rows.forEach(function (r) {
      var textCell = el('td', {}, [
        el('div', { class: 'otk-clamp-1', text: ((r.title ? r.title + ' — ' : '') + (r.body || '')) || '(без текста)' }),
      ]);
      textCell.title = 'Клик — раскрыть';
      textCell.style.cursor = 'pointer';
      var tr = el('tr', { class: 'is-clickable' }, [
        el('td', { class: 'otk-cell-strong', text: appName(r.app_key) }),
        el('td', { class: 'otk-cell-muted', text: storeName(r.store) }),
        el('td', { class: 'otk-cell-muted', style: 'white-space:nowrap', text: fmtDate(r.review_date) }),
        ratingCell(r.rating),
        textCell,
      ]);
      tr.addEventListener('click', function (e) {
        if (e.target.closest('a,button')) return;
        // клик по строке — раскрыть/свернуть деталь: полный текст в отдельной
        // строке-аккордеоне (всегда видимый эффект: раньше toggle clamp-а на
        // коротких отзывах выглядел как «клик ничего не делает» — находка ТЗ-аудита)
        var existing = tbody.querySelector('tr[data-detail-for="' + r.id + '"]');
        if (existing) {
          existing.remove();
          tr.classList.remove('is-selected');
          return;
        }
        tbody.querySelectorAll('tr[data-detail-row]').forEach(function (x) { x.remove(); });
        tbody.querySelectorAll('tr.is-selected').forEach(function (x) { x.classList.remove('is-selected'); });
        tr.classList.add('is-selected');
        var full = (r.title ? r.title + '\n\n' : '') + (r.body || '(без текста)');
        // P3.12 (2.11.1): в раскрытии — модельные метки этого отзыва
        // (главная ценность системы была «неинспектируема из UI»)
        var labelsHost = el('div', { class: 'otk-labels', style: 'margin-top:10px;display:flex;gap:6px;flex-wrap:wrap' });
        labelsHost.appendChild(el('span', { class: 'otk-pill muted', text: 'метки модели: загружаю…' }));
        apiGet('/api/reviews/' + r.id + '/annotations').then(function (res) {
          labelsHost.textContent = '';
          var labels = (res && res.labels) || [];
          if (!labels.length) {
            labelsHost.appendChild(el('span', { class: 'otk-pill muted', title: 'У отзыва нет актуальных аннотаций: разметка по этим вопросам для него не запускалась', text: 'разметки нет' }));
            return;
          }
          labels.forEach(function (lb) {
            labelsHost.appendChild(el('span', {
              class: 'otk-chip',
              title: lb.question_title + ' — уверенность модели: ' + (lb.confidence != null ? lb.confidence.toFixed(2) : '—'),
              text: lb.question_key + ': ' + (lb.value == null ? '—' : lb.value) + (lb.confidence != null ? ' · ' + lb.confidence.toFixed(2) : ''),
            }));
          });
        }).catch(function () { labelsHost.textContent = ''; });
        var detail = el('tr', { 'data-detail-row': '1', 'data-detail-for': String(r.id) }, [
          el('td', { colspan: '6', style: 'padding:10px 16px 14px' }, [
            el('div', { class: 'otk-detail-text', text: full }),
            labelsHost,
            el('div', { class: 'otk-cell-muted', style: 'margin-top:8px;font-size:12px' }, [
              document.createTextNode('Оценка ' + (r.rating != null ? '★ ' + r.rating : '—') + ' · ' + fmtDate(r.review_date) + ' · ' + storeName(r.store)),
            ]),
          ]),
        ]);
        tr.after(detail);
      });
      tbody.appendChild(tr);
    });
    var moreBtnRow = el('tr', {}, [
      el('td', { colspan: '6', style: 'text-align:center;padding:12px' }, [
        (S.reviews.offset < S.reviews.total) ? el('button', {
          type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small',
          text: 'Загрузить ещё (' + fmtInt(S.reviews.total - S.reviews.offset) + ')',
          onclick: function () {
            var wrap2 = $('#otk-screen-reviews [data-role="reviews-table-body"]');
            loadReviews(wrap2, true);
          },
        }) : el('span', { class: 'otk-cell-muted', text: 'Показаны все: ' + fmtInt(S.reviews.total) }),
      ]),
    ]);
    tbody.appendChild(moreBtnRow);
    wrap.appendChild(el('table', { class: 'otk-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'Приложение' }), el('th', { text: 'Стор' }), el('th', { text: 'Дата' }),
        el('th', { text: 'Оценка' }), el('th', { text: 'Текст' }),
      ])]),
      tbody,
    ]));
    wrap.insertBefore(el('div', {
      class: 'otk-cell-muted', style: 'padding:12px 16px 0',
      text: 'Найдено: ' + fmtInt(S.reviews.total) + ' · показано: ' + fmtInt(S.reviews.offset),
    }), wrap.firstChild);
  }

  function ratingCell(rating) {
    var color = rating <= 2 ? 'var(--red)' : rating === 3 ? 'var(--amber)' : 'var(--green)';
    return el('td', { class: 'num otk-cell-strong', style: 'color:' + color, text: rating != null ? '★ ' + rating : '—' });
  }

  // ================================================================ вопросы

  function questionGroups() {
    var groups = { intents: [], domains: [], rest: [] };
    (S.state.questions || []).forEach(function (q) {
      var k = String(q.key || '');
      if (k.indexOf('intent-') === 0) groups.intents.push(q);
      else if (k.indexOf('domain-') === 0) groups.domains.push(q);
      else groups.rest.push(q);
    });
    return [['Интенты', groups.intents], ['Домены', groups.domains], ['Сентимент и метрики', groups.rest]];
  }

  function pickDefaultQuestion() {
    var q = (S.state.questions || [])[0];
    return q ? q.id : null;
  }

  // ================================================================ ЭКРАН 3: ВОПРОСЫ

  // --- Вкладка «Вопросы»: две подвкладки, как в «Аналитике» — ----------
  // (1) «Словарь вопросов»: управление (CRUD, версии, разметка);
  // (2) «Разрезы по вопросам»: что вопрос находит — со СВОИМИ фильтрами,
  //     не зависящими от глобальных фильтров и конструктора.
  function renderQuestions(node) {
    var SUBTABS = [
      ['manage', 'Управление вопросами', 'Добавление и правка вопросов, версии, запуск разметки'],
      ['slices', 'Разрезы по вопросам', 'Что находит выбранный вопрос: сентимент, динамика, качество разметки — в своей области фильтров'],
    ];
    var sub = el('div', { class: 'otk-subtabs', role: 'tablist', 'aria-label': 'Разделы вопросов' });
    SUBTABS.forEach(function (t) {
      sub.appendChild(el('button', {
        role: 'tab', type: 'button',
        'aria-selected': S.questionsSubtab === t[0] ? 'true' : 'false',
        title: t[2],
        text: t[1],
        onclick: function () { S.questionsSubtab = t[0]; saveUiState(); renderScreen(); },
      }));
    });
    node.appendChild(sub);
    var subPanel = el('div', {}, []);
    node.appendChild(subPanel);

    if (S.questionsSubtab === 'slices') { renderQuestionSlices(node); return; }

    var head = el('div', { class: 'otk-flex-between', style: 'margin-bottom:20px' }, [
      el('h3', { text: 'Вопросы' }),
      el('button', { type: 'button', class: 'otk-btn', text: '+ Добавить вопрос', onclick: function () { openQuestionModal(null, refresh); } }),
    ]);
    node.appendChild(head);
    var host = el('div', { class: 'otk-stack' });
    node.appendChild(host);

    function refresh() {
      // fix2: таблице нужен список активных джоб, чтобы статус «размечается»
      // был честным (не второй поллер — разовый запрос, панель работ
      // продолжает обновлять S.state.jobs своим интервалом)
      Promise.all([
        apiGet('/api/questions'),
        apiGet('/api/jobs?limit=50').catch(function () { return null; }),
      ]).then(function (rs) {
        var data = rs[0];
        var jobs = (rs[1] && rs[1].jobs) || (S.state && S.state.jobs) || [];
        renderQuestionsTable(host, (data && data.questions) || [], data && data.total_reviews, refresh, jobs);
      }).catch(function (err) { host.appendChild(errNote(err.message)); });
    }
    refresh();
  }

  // --- «Разрезы по вопросам»: паспорт одного вопроса в ГЛОБАЛЬНОЙ области
  // фильтров (fix1: своя область фильтров удалена — общий бар фильтров).
  // Селектор вопроса — радио-дропдаун в пер-вкладочной зоне глобального бара.
  function renderQuestionSlices(node) {
    if (S.questionId == null) S.questionId = pickDefaultQuestion();
    var right = el('div', { class: 'otk-stack' });
    node.appendChild(right);
    // маркеры готовности требуют coverage (отдаёт /api/questions, не /api/state)
    var covById = {};
    apiGet('/api/questions').then(function (qq) {
      ((qq && qq.questions) || []).forEach(function (x) { covById[x.id] = x.coverage; });
    }).catch(function () {});
    function ddItems() {
      var arr = [];
      questionGroups().forEach(function (g) {
        if (!g[1].length) return;
        arr.push({ group: g[0] });
        g[1].forEach(function (q) {
          var cov = q.coverage || covById[q.id];
          var total = cov && cov.total, have = cov ? cov.annotated : 0;
          var mark = !total || !have ? '—' : have >= total ? '100%' : Math.round(100 * have / total) + '%';
          var tip = mark === '—' ? 'Разметка не запускалась — цифрам верить нельзя'
            : mark === '100%' ? 'Размечен весь корпус — цифры полные'
            : 'Размечено ' + have + ' из ' + total + ' — цифры неполные';
          arr.push({ key: q.id, label: q.title, badge: mark, badgeTitle: tip, title: tip });
        });
      });
      return arr;
    }
    // хук для радио-дропдауна «Вопрос для разреза» в глобальном баре
    S._slicesCtx = {
      items: ddItems,
      pick: function (id) {
        S.questionId = Number(id);
        saveUiState();
        renderQuestionAnalytics(right, S.questionId, 'question', S.filters);
      },
    };
    renderQuestionAnalytics(right, S.questionId, 'question', S.filters);
  }

  function renderQuestionsTable(host, questions, totalReviews, refresh, activeJobs) {
    host.textContent = '';

    // fix2 (1б): активная profile-джоба по этому вопросу? payload из
    // /api/jobs — JSON-строка, парсим аккуратно
    function activeJobFor(qid) {
      return (activeJobs || []).find(function (j) {
        if (j.type !== 'profile') return false;
        if (j.status !== 'running' && j.status !== 'queued' && j.status !== 'cancel_requested') return false;
        var p = j.payload; if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { p = null; } }
        return p && Array.isArray(p.question_ids) && p.question_ids.indexOf(qid) !== -1;
      }) || null;
    }

    // fix2 (1в): точечная доразметка одного вопроса — тот же флоу, что и
    // пакетный P1.7, но с one-item question_ids
    function rerunQuestion(q, btn) {
      btn.disabled = true;
      btn.textContent = 'Считаю цену…';
      var annotatedN = q.coverage ? q.coverage.annotated : 0;
      var scope = annotateScopeKey(); // охват разметки (select в баре P1.7)
      apiSend('POST', '/api/questions/estimate', { question_ids: [q.id], app_key: scope || undefined })
        .then(function (est) {
          if (!est.reviews) {
            batchNote.textContent = 'Разметка по вопросу «' + q.title + '» актуальна — доразметка не нужна';
            btn.disabled = false; btn.textContent = 'Пересчитать';
            return null;
          }
          var mm = Math.max(1, Math.round((est.est_seconds || 0) / 60));
          var msg = 'Доразметать вопрос «' + q.title + '»?\n\n' +
            'Охват: ' + (scope ? appName(scope) : 'все приложения') + '\n\n' +
            'Размечено ' + fmtInt(annotatedN) + ' из ' + fmtInt(totalReviews) + ' отзывов.\n' +
            'Будет размечено только недостающее (дельта):\n' +
            'отзывов с дырами: ' + fmtInt(est.reviews) + '\n' +
            'запросов к модели: ' + fmtInt(est.requests) + ' (~' + mm + ' мин)';
          if (!window.confirm(msg)) { btn.disabled = false; btn.textContent = 'Пересчитать'; return null; }
          return apiSend('POST', '/api/jobs', { type: 'profile', payload: { question_ids: [q.id], app_key: scope || undefined }, origin: 'dashboard' })
            .then(function (job) {
              // fix5 Ф1 №4: старт-флоу — toast + регистрация для watcher-финала
              markJobStarted(job && job.job_id);
              toast('«' + q.title + '»: разметка поставлена в очередь (джоба №' + (job && job.job_id) + ')');
              batchNote.textContent = '«' + q.title + '»: разметка в очереди (джоба ' + (job && job.job_id) + '). Прогресс — панель работ сверху';
              btn.disabled = false; btn.textContent = 'Пересчитать';
              refresh();
            });
        })
        .catch(function (err) {
          batchNote.textContent = 'Ошибка: ' + err.message;
          btn.disabled = false; btn.textContent = 'Пересчитать';
        });
    }

    // P1.7+: охват разметки — «Все приложения» или конкретное приложение
    // (apps из state; их немного, списка хватает). Выбранный app_key уходит
    // и в /api/questions/estimate, и в payload джобы profile — можно
    // разметить только отзывы своего приложения, а не весь корпус.
    var scopeSel = el('select', {
      class: 'otk-btn otk-btn-secondary otk-btn-small',
      'aria-label': 'Охват разметки',
      title: 'По каким приложениям считать дыры и пускать разметку. «Все приложения» — весь корпус.',
    });
    scopeSel.appendChild(el('option', { value: '', text: 'Охват: все приложения' }));
    ((S.state && S.state.apps) || []).forEach(function (a) {
      scopeSel.appendChild(el('option', { value: a.app_key, text: 'Охват: ' + (a.name || a.app_key) }));
    });
    // Текущий охват: null = все приложения, иначе app_key.
    function annotateScopeKey() { return scopeSel.value || null; }

    // P1.7: пакетный запуск разметки. Отмеченные вопросы → одна джоба
    // profile с question_ids. Джоба закрывает только ДЫРЫ («только новые»
    // отзывы), уже размеченное не трогает —Core §8.
    var batchBar = el('div', { class: 'otk-flex-between', style: 'margin-bottom:10px' });
    var picked = new Set();
    var batchNote = el('span', { class: 'otk-cell-muted', text: 'Разметка идёт только по новым отзывам (дельта)' });
    var batchBtn = el('button', {
      type: 'button', class: 'otk-btn', style: 'display:none',
      text: 'Разметить выбранные',
      title: 'Ставит джобу profile по отмеченным вопросам. Считаются только отзывы без актуальной разметки.',
    });
    function syncBatch() {
      batchBtn.style.display = picked.size ? '' : 'none';
      batchBtn.textContent = 'Разметить выбранные (' + picked.size + ')';
    }
    // Смена охвата — сразу пересчёт цены по отмеченным вопросам (иначе
    // пользователь видел бы цифру прошлого охвата до клика).
    scopeSel.addEventListener('change', function () {
      var label = scopeSel.value ? appName(scopeSel.value) : 'все приложения';
      if (!picked.size) {
        batchNote.textContent = 'Разметка идёт только по новым отзывам (дельта) · охват: ' + label;
        return;
      }
      batchNote.textContent = 'Пересчитываю цену по охвату «' + label + '»…';
      apiSend('POST', '/api/questions/estimate', { question_ids: Array.from(picked), app_key: scopeSel.value || undefined })
        .then(function (est) {
          batchNote.textContent = 'Дельта по охвату «' + label + '»: отзывов с дырами ' + fmtInt(est.reviews) + ', запросов ' + fmtInt(est.requests);
        })
        .catch(function () { batchNote.textContent = 'Не удалось пересчитать цену'; });
    });
    batchBtn.addEventListener('click', function () {
      var ids = Array.from(picked);
      var scope = annotateScopeKey();
      batchBtn.disabled = true;
      batchBtn.textContent = 'Считаю цену…';
      apiSend('POST', '/api/questions/estimate', { question_ids: ids, app_key: scope || undefined })
        .then(function (est) {
          var mm = Math.max(1, Math.round((est.est_seconds || 0) / 60));
          var msg = 'Запустить разметку по ' + ids.length + ' вопрос(ам)?\n\n' +
            'Охват: ' + (scope ? appName(scope) : 'все приложения') + '\n\n' +
            'Будет размечено только то, чего ещё нет (дельта):\n' +
            'отзывов с дырами: ' + fmtInt(est.reviews) + '\n' +
            'запросов к модели: ' + fmtInt(est.requests) + ' (~' + mm + ' мин)';
          if (!window.confirm(msg)) { batchBtn.disabled = false; syncBatch(); return null; }
          return apiSend('POST', '/api/jobs', { type: 'profile', payload: { question_ids: ids, app_key: scope || undefined }, origin: 'dashboard' })
            .then(function (job) {
              // fix5 Ф1 №3: старт-флоу — toast + регистрация для watcher-финала
              markJobStarted(job && job.job_id);
              toast('Разметка поставлена в очередь (джоба №' + (job && job.job_id) + ') — итог придёт уведомлением');
              batchNote.textContent = 'Разметка поставлена в очередь (джоба ' + (job && job.job_id) + ') — прогресс в «Настройках».';
              batchBtn.disabled = false;
              syncBatch();
            });
        })
        .catch(function (err) {
          batchNote.textContent = 'Ошибка: ' + err.message;
          batchBtn.disabled = false;
          syncBatch();
        });
    });
    // Группа «охват + запуск»: селект и кнопка в одной обводке — связанные
    // настройки одного действия, читается как единый контрол
    var scopeGroup = el('div', { class: 'otk-annotate-group' }, [scopeSel, batchBtn]);
    batchBar.appendChild(batchNote);
    batchBar.appendChild(scopeGroup);
    host.appendChild(batchBar);

    // otk-table--questions: fixed-раскладка + явные ширины колонок —
    // сетка ровная на любой ширине, заголовки/статусы не переносятся криво
    // (сама таблица на узких экранах уезжает в горизонтальный скролл
    // .otk-table-wrap, как «Отзывы»/«Сравнение»)
    var table = el('table', { class: 'otk-table otk-table--questions' });
    table.appendChild(el('thead', {}, [el('tr', {}, [
      '✓', 'Вопрос', 'Слой', 'Метки', 'Покрытие', 'На проверку', 'Версия', 'Активен', '',
    ].map(function (h) { return el('th', { text: h }); }))]));

    var tbody = el('tbody');
    var layerNames = { base: 'базовый', user: 'свой' };
    var typeNames = { noul: 'да/нет', choice: 'выбор', score: 'шкала' };
    // выключенные — в конец списка: рабочие вопросы всегда сверху,
    // «спящие» не мешаются среди активных
    var sorted = questions.slice().sort(function (a, b) { return (a.active === b.active) ? 0 : (a.active ? -1 : 1); });
    sorted.forEach(function (q) {
      // P1.7: чекбокс для пакетного запуска (только активные — выключенные
      // вопросы не размечаются по определению)
      var cb = el('input', { type: 'checkbox', 'aria-label': 'Отметить ' + q.title, style: q.active ? '' : 'visibility:hidden' });
      cb.checked = picked.has(q.id);
      cb.addEventListener('change', function () {
        if (cb.checked) picked.add(q.id); else picked.delete(q.id);
        syncBatch();
      });
      var cov = q.coverage ? (totalReviews ? Math.round(100 * q.coverage.annotated / totalReviews) : 0) : 0;
      var annotatedN = q.coverage ? q.coverage.annotated : 0;
      // P0.2 + fix2 (1б): честная лестница статусов — «в процессе» без
      // реальной джобы больше не показывается: частичное покрытие без
      // активной работы — это «частично · P%», с работой — «размечается · P%»
      var job = activeJobFor(q.id);
      var covState = totalReviews === 0 ? null
        : annotatedN === 0 ? { cls: 'muted', text: 'нет данных', tip: 'Разметка по этому вопросу ещё не выполнялась — цифр нет' }
        : annotatedN < totalReviews ? (job
          ? { cls: 'warn', text: 'размечается · ' + cov + '%', tip: 'Разметка идёт: джоба ' + job.id + ', ' + fmtInt(annotatedN) + ' из ' + fmtInt(totalReviews) + ' отзывов размечено. Прогресс — панель работ сверху' }
          : { cls: 'wait', text: 'частично · ' + cov + '%', tip: 'Размечено ' + fmtInt(annotatedN) + ' из ' + fmtInt(totalReviews) + ' отзывов (' + cov + '%). Работа не запущена — доразметать можно кнопкой «Пересчитать»' })
        : { cls: 'ok', text: 'готово', tip: 'Размечены все ' + fmtInt(totalReviews) + ' отзывов' };
      // в таблице — только статус; управляет активностью тумблер
      // в окне правки вопроса («Правка»)
      var activeCell = el('td', { title: q.active
        ? 'Активен: размечается на новых отзывах, виден в подборках и аналитике. Изменить — «Правка».'
        : 'Выключен: впредь не размечается, разметка сохранена. Включить обратно — «Правка».' }, [
        el('span', { class: 'otk-pill ' + (q.active ? 'ok' : 'muted'), text: q.active ? 'вкл' : 'выкл' }),
      ]);
      tbody.appendChild(el('tr', {}, [
        el('td', {}, [cb]),
        el('td', { class: 'otk-cell-strong' }, [
          el('span', { text: q.title }),
          // владелец: на вкладке «Вопросы» вместо слага (q.key) показываем
          // человеческое описание вопроса — то же, что в карточке/конструкторе.
          // Длинное — обрезается одной строкой ellipsis (otk-clamp-1),
          // полный текст — в title.
          q.description ? el('div', { class: 'otk-clamp-1 otk-cell-muted', title: q.description }, [
            el('span', { style: 'font-weight:400', text: q.description }),
          ]) : null,
        ]),
        el('td', {}, [el('span', { class: 'otk-pill muted', text: layerNames[q.layer] || q.layer })]),
        el('td', {}, [el('span', { class: 'otk-cell-muted', text: (q.items || []).map(function (i) { return typeNames[i.jev_type] || i.jev_type; }).join(' + ') || '—' })]),
        el('td', { title: covState ? covState.tip : '' }, [
          covState && covState.cls === 'ok'
            ? el('span', { class: 'otk-pill ok', text: fmtInt(annotatedN) })
            : el('span', { text: fmtInt(annotatedN) }),
          el('span', { class: 'otk-cell-muted', text: ' · ' + cov + '%' }),
          covState ? el('span', { class: 'otk-pill ' + covState.cls, style: 'margin-left:6px', text: covState.text }) : null,
        ]),
        el('td', {}, [el('span', { class: q.needs_human ? 'otk-pill wait' : '', text: fmtInt(q.needs_human) }), q.needs_human ? el('span', { class: 'otk-cell-muted', text: ' (конф. < ' + q.min_confidence + ')' }) : null]),
        el('td', {}, [el('span', { class: 'otk-cell-muted', text: 'v' + q.version })]),
        el('td', {}, [activeCell]),
        el('td', {}, [
          el('button', {
            type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small',
            text: 'Пересчитать',
            title: 'Доразметать только недостающее по этому вопросу (дельта): отзывы без актуальной разметки. Уже размеченное не трогается',
            onclick: function () { rerunQuestion(q, this); },
          }),
          ' ',
          el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Правка', onclick: function () { openQuestionModal(q, refresh); } }),
        ]),
      ]));
    });
    table.appendChild(tbody);
    // как на «Отзывах»/«Сравнении»: широкая таблица сворачивается в
    // .otk-table-wrap overflow-x:auto — не распирает страницу на 375px
    host.appendChild(el('div', { class: 'otk-table-wrap' }, [table]));
  }

  // Типовые метки для конструктора нового вопроса: релевантность обязательна,
  // серьёзность/тональность добавляются галочкой (критерии — редактируемые).
  var TOPIC_ITEM_PRESETS = {
    severity_topic: {
      item_key: 'severity_topic', jev_type: 'score',
      instructions: 'Если отзыв относится к теме, насколько серьёзна проблема? 0 — нет проблемы, 3 — пользоваться невозможно.',
      criteria_json: ['info — упомянуто без боли', 'minor — неудобство', 'major — функция недоступна', 'blocker — пользоваться невозможно'],
    },
    sentiment_topic: {
      item_key: 'sentiment_topic', jev_type: 'choice',
      instructions: 'Тональность отзыва в части темы (не всего отзыва).',
      criteria_json: ['negative', 'positive', 'mixed', 'neutral'],
    },
    // P1.8: чеклист «какая функция» — свободный choice: модель называет
    // затронутую функцию своими словами; частоты собираются автокластеризацией
    // («Темы» у подборки / selection themes в CLI).
    feature_topic: {
      item_key: 'feature_topic', jev_type: 'choice',
      instructions: 'Какая функция/возможность приложения затронута в отзыве? Ответь названием функции одним-двумя словами (например: «плейлисты», «офлайн-режим», «тёмная тема», «оплата»). Если конкретной функции нет — «прочее».',
      criteria_json: ['название функции 1–2 словами', '«прочее» — если функция не названа'],
    },
  };
  var RELEVANT_TEMPLATE = {
    item_key: 'relevant', jev_type: 'noul',
    instructions: 'Относится ли отзыв к теме «…»? Примеры (да): «…». Анти-примеры (нет): «…».',
  };

  function slugifyText(s) {
    s = String(s || '').toLowerCase()
      .replace(/[^a-z0-9а-яё\s-]/g, '').trim()
      .replace(/[\s-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
    // транслитерация для читаемого ключа, если в названии кириллица
    var tr = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya' };
    var out = '';
    for (var i = 0; i < s.length; i++) out += tr[s[i]] || s[i];
    out = out.replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    return out || 'question';
  }

  // Модалка создания/правки вопроса. q === null → создание.
  // Карточка для новичка: «Название вопроса» → «Описание» → «Вопрос»
  // (тип ответа + сам вопрос + варианты/градации). Ключ, порог уверенности,
  // тумблер «Активен», правило отбора по теме и доп. метки — свёрнуты в
  // раздел «Дополнительно» (на правке раскрывается, если заполнено
  // нестандартное). Контракт POST /api/questions не меняется: из простых
  // полей items собираются здесь же (relevant — фильтр «по теме», noul).
  function openQuestionModal(q, onSaved) {
    if (document.querySelector('.otk-modal-backdrop')) return;
    var isNew = !q;
    var isBase = !isNew && q.layer === 'base';
    var backdrop = el('div', { class: 'otk-modal-backdrop' });
    var modal = el('div', { class: 'otk-modal otk-qmodal', role: 'dialog', 'aria-modal': 'true', 'aria-label': isNew ? 'Новый вопрос' : 'Правка вопроса' });
    backdrop.appendChild(modal);

    // Примеры вынесены из placeholder в подсказки рядом с полем (ТЗ по
    // валидации): поле честно пустое, дефолтный/примерный текст в базу не
    // уедет — кнопки сохранения его не пропустят.
    var EXAMPLE_TITLE = 'Жалобы на вход после смены телефона';
    var EXAMPLE_QUESTION = 'Не может войти в аккаунт после смены номера телефона?';
    var EXAMPLE_DESC = 'Например: «Сюда относим отзывы, где пользователь не может войти после смены номера телефона».';
    var TEMPLATES = [EXAMPLE_TITLE, EXAMPLE_QUESTION, RELEVANT_TEMPLATE.instructions];

    // --- состояние: relevant — служебная метка-фильтр «относится ли отзыв
    // к теме» (уходит в items как item_key='relevant'); order — прочие
    // метки; main — метка, к которой привязан блок «Вопрос» (обычно сам
    // фильтр «да/нет» или отдельная метка выбора/шкалы).
    function cloneItem(i) {
      var c = i && i.criteria_json;
      return Object.assign({}, i, { criteria_json: Array.isArray(c) ? c.slice() : (c == null ? null : c) });
    }
    var relevant = null;
    var order = [];
    if (isNew) {
      relevant = { item_key: 'relevant', jev_type: 'noul', instructions: '', criteria_json: null };
    } else {
      (q.items || []).forEach(function (i0) {
        if (!relevant && i0.item_key === 'relevant') relevant = cloneItem(i0);
        else order.push(cloneItem(i0));
      });
    }
    var main = relevant || order.shift()
      || { item_key: slugifyText(q && q.title) + '-x', jev_type: 'noul', instructions: '', criteria_json: null };
    var detached = null; // метка, «отцепленная» от блока «Вопрос» сменой типа

    // --- простые поля ---
    var titleInput = el('input', { type: 'text', maxlength: '160' });
    titleInput.value = q ? (q.title || '') : '';
    var descInput = el('textarea', { rows: '2', maxlength: '400' });
    if (q && q.description) descInput.value = q.description;
    var typeSel = el('select', { 'aria-label': 'Тип ответа' },
      [['noul', 'Да или нет'], ['choice', 'Выбор из вариантов'], ['score', 'Оценка по шкале']]
        .map(function (o) { return el('option', { value: o[0], text: o[1] }); }));
    typeSel.value = ['noul', 'choice', 'score'].indexOf(main.jev_type) >= 0 ? main.jev_type : 'noul';
    if (isBase) typeSel.disabled = true;
    var qText = el('textarea', { rows: '2', maxlength: '600' });
    qText.value = main.instructions || '';
    var critInput = el('textarea', { rows: '3', 'aria-label': 'Варианты ответа или градации шкалы' });
    var critWrap = el('label', { class: 'full' });

    // --- «Дополнительно» ---
    var keyInput = el('input', { type: 'text', maxlength: '60', placeholder: 'автоматически из названия' });
    keyInput.value = q ? (q.key || '') : '';
    if (!isNew) keyInput.readOnly = true;
    var keyTouched = false;
    var confInput = el('input', { type: 'number', min: '0.3', max: '0.99', step: '0.05', value: q ? q.min_confidence : 0.6 });
    // Тумблер «Активен» — ЕДИНСТВЕННОЕ место управления активностью
    // (в таблице — только статус). upsert принимает active, но изменение
    // active не входит в расчёт changed, поэтому версия вопроса не растёт.
    var activeCb = el('input', { type: 'checkbox' });
    activeCb.checked = q ? !!q.active : true;
    var activeState = el('span', { class: 'otk-form-hint' });
    function drawActiveState() {
      activeState.textContent = activeCb.checked
        ? 'размечается на новых отзывах, виден в подборках и аналитике'
        : 'не размечается впредь; собранная разметка сохранена';
    }
    activeCb.addEventListener('change', drawActiveState);
    // правило фильтра «по теме» — редактируется, только пока сам главный
    // вопрос не «да/нет» (тогда вопросом является сам фильтр)
    var relInstrTa = el('textarea', { rows: '3' });
    if (relevant) relInstrTa.value = relevant.instructions || '';
    var relFilterWrap = el('div');
    var relTouched = !isNew; // на правке своё правило уже есть — молча не подменяем
    var othersHost = el('div', { class: 'otk-stack' });
    var addHost = el('div', { class: 'otk-flex-between', style: 'margin-top:10px' });
    var estNote = el('div', { class: 'otk-cell-muted', text: '…' });
    var saveBtn = el('button', { type: 'button', class: 'otk-btn', text: isNew ? 'Создать' : 'Сохранить' });
    var rerunBtn = el('button', { type: 'button', class: 'otk-btn', text: isNew ? 'Создать и разметить' : 'Сохранить и разметить (только новые)', title: 'Сохранить и поставить в очередь джобу разметки. Размечаются только отзывы без актуальной разметки этого вопроса (дельта) — уже готовое не трогается' });
    var closeBtn = el('button', { type: 'button', class: 'otk-btn otk-btn-secondary', text: 'Закрыть' });
    var modalNote = el('div', { class: 'otk-cell-muted', style: 'min-height:20px', role: 'status' });
    var valNote = el('div', { class: 'otk-form-hint', style: 'min-height:18px;font-weight:600', role: 'alert' });

    function close() { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });

    function slugTitle() { return titleInput.value.trim() || 'тема'; }
    // автосборка правила релевантности из названия/описания — показывается
    // пользователю в «Дополнительно» и правится руками, без тайного текста
    function autoRelInstr() {
      return 'Относится ли отзыв к теме «' + slugTitle() + '»? Ответь строго «да» или «нет».'
        + (descInput.value.trim() ? ' Что относится к теме: ' + descInput.value.trim() + '.' : '');
    }
    function liveAutoRel() {
      if (isNew && !relTouched && relevant && main !== relevant) {
        relevant.instructions = autoRelInstr();
        relInstrTa.value = relevant.instructions;
      }
    }
    function syncKey() {
      if (isNew && !keyTouched) keyInput.value = slugifyText(titleInput.value);
    }
    function critLines(v) {
      return String(v == null ? '' : v).split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    }
    function hasCrit(it) {
      return Array.isArray(it.criteria_json) ? it.criteria_json.length > 0 : !!String(it.criteria_json || '').trim();
    }
    function defCrit(it, v) {
      if (v === 'choice') it.criteria_json = ['negative', 'positive'];
      if (v === 'score') it.criteria_json = ['info', 'minor', 'major', 'blocker'];
    }
    function bindCrit() {
      var c = main.criteria_json;
      critInput.value = Array.isArray(c) ? c.join('\n') : (typeof c === 'string' ? c : '');
    }
    function drawCritWrap() {
      critWrap.textContent = '';
      if (!main || main.jev_type === 'noul') { critWrap.style.display = 'none'; return; }
      critWrap.style.display = '';
      var isChoice = main.jev_type === 'choice';
      critWrap.appendChild(document.createTextNode(isChoice ? 'Варианты ответа' : 'Градации шкалы'));
      critWrap.appendChild(critInput);
      critWrap.appendChild(el('span', { class: 'otk-form-hint', text: isChoice
        ? 'По одному варианту в строке — ИИ выберет один из них. Например: «не работает», «работает», «иногда».'
        : 'По одной градации в строке, от лёгкой к серьёзной. Например: «замечание», «неудобство», «не работает».' }));
    }
    function drawRelFilter() {
      relFilterWrap.textContent = '';
      if (!relevant || main === relevant) return;
      relInstrTa.value = relevant.instructions || '';
      relFilterWrap.appendChild(el('div', { class: 'full', style: 'display:grid;gap:6px;margin-top:10px' }, [
        'Правило отбора по теме (для опытных)',
        relInstrTa,
        el('span', { class: 'otk-form-hint', text: 'Сначала ИИ по этому правилу решает, относится ли отзыв к теме, и только потом отвечает на вопрос. Собирается автоматически из названия и описания — можно поправить руками.' }),
      ]));
    }

    // смена типа ответа: всё, что уже было, сохраняется — метки не теряются
    function applyType(v) {
      if (!relevant) { // экзотика legacy: единственная метка и есть вопрос
        main.jev_type = v;
        if (!hasCrit(main)) defCrit(main, v);
      } else if (main === relevant) {
        if (v === 'noul') { relevant.jev_type = 'noul'; } // фильтр был не «да/нет» — возвращаем
        else {
          // да/нет → выбор/шкала: сам вопрос уезжает в отдельную метку,
          // фильтр «по теме» остаётся фоном (его правило — в «Дополнительно»)
          relevant.jev_type = 'noul';
          if (detached) {
            order = order.filter(function (x) { return x !== detached; });
            main = detached;
            detached = null;
          } else {
            main = Object.assign({}, relevant, {
              item_key: slugifyText(titleInput.value) + '-q',
              criteria_json: null,
            });
          }
          main.jev_type = v;
          if (!hasCrit(main)) defCrit(main, v);
          qText.value = main.instructions || '';
          // на новом вопросе правило фильтра собираем из названия/описания
          if (isNew && !String(relevant.instructions || '').trim()) {
            relevant.instructions = autoRelInstr();
          }
        }
      } else if (v === 'noul') {
        // выбор/шкала → да/нет: вопросом становится сам фильтр по теме;
        // прежняя метка не теряется — уезжает в «Дополнительно»
        if (order.indexOf(main) < 0) order.push(main);
        detached = main;
        main = relevant;
        qText.value = relevant.instructions || '';
      } else {
        main.jev_type = v;
        if (!hasCrit(main)) defCrit(main, v);
      }
      bindCrit();
      drawCritWrap();
    }

    function payloadCount() {
      var n = (relevant ? 1 : 0) + (main && main !== relevant ? 1 : 0);
      order.forEach(function (x) { if (x !== main) n++; });
      return n;
    }

    // прочие метки (только в «Дополнительно») — редактор без потерь
    function otherForm(item) {
      var sel = el('select', {},
        [['noul', 'Да или нет'], ['choice', 'Выбор из вариантов'], ['score', 'Оценка по шкале']]
          .map(function (o) { return el('option', { value: o[0], text: o[1], selected: item.jev_type === o[0] ? 'selected' : null }); }));
      sel.value = ['noul', 'choice', 'score'].indexOf(item.jev_type) >= 0 ? item.jev_type : 'noul';
      if (isBase) sel.disabled = true;
      sel.addEventListener('change', function () {
        item.jev_type = sel.value;
        if (!hasCrit(item)) defCrit(item, sel.value);
        renderAdvanced();
      });
      var instr = el('textarea', { rows: '2', 'aria-label': 'Инструкция модели' });
      instr.value = item.instructions || '';
      instr.addEventListener('input', function () { item.instructions = instr.value; });
      var crit = el('textarea', { rows: '2', placeholder: 'по одному варианту в строке' });
      var c0 = item.criteria_json;
      crit.value = Array.isArray(c0) ? c0.join('\n') : (typeof c0 === 'string' ? c0 : '');
      crit.addEventListener('input', function () {
        var lines = critLines(crit.value);
        item.criteria_json = lines.length ? lines : null;
      });
      var head = el('div', { class: 'otk-flex-between' }, [
        el('strong', { text: 'Метка «' + (item.item_key || 'без ключа') + '»' }),
        (isNew || q.layer === 'user') && payloadCount() > 1
          ? el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: '×', title: 'Удалить метку', onclick: function () {
              order = order.filter(function (x) { return x !== item; });
              renderAdvanced();
            } })
          : null,
      ].filter(Boolean));
      return el('div', { class: 'otk-qitem' }, [
        head,
        el('label', {}, ['Тип ответа', sel]),
        el('label', {}, ['Инструкция модели', instr, el('span', { class: 'otk-form-hint', text: 'Модель видит текст отзыва без автора.' })]),
        el('label', {}, ['Варианты/шкала', crit]),
      ]);
    }

    function drawAddBtns() {
      addHost.textContent = '';
      addHost.appendChild(el('span', { class: 'otk-cell-muted', text: 'Меток: ' + payloadCount() + ' из 3' }));
      var btns = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' });
      [
        [TOPIC_ITEM_PRESETS.severity_topic, '+ серьёзность', 'Добавить оценку серьёзности по шкале'],
        [TOPIC_ITEM_PRESETS.sentiment_topic, '+ тональность', 'Добавить оценку тональности по вариантам'],
        [TOPIC_ITEM_PRESETS.feature_topic, '+ какая функция', 'Чеклист «какая функция затронута»: модель называет функцию 1–2 словами; частоты — кнопкой «Темы» у подборки'],
      ].forEach(function (p) {
        if (payloadCount() >= 3) return;
        btns.appendChild(el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: p[1], title: p[2], onclick: function () {
          order.push(cloneItem(p[0]));
          renderAdvanced();
        } }));
      });
      addHost.appendChild(btns);
    }

    function renderAdvanced() {
      othersHost.textContent = '';
      order.forEach(function (it) { if (it !== main) othersHost.appendChild(otherForm(it)); });
      drawRelFilter();
      drawAddBtns();
      syncEstimate();
    }

    // --- цена правки: сколько отзывов придётся переразметить ---
    var estCache = null;
    function syncEstimate() {
      estCache = null;
      apiSend('POST', '/api/questions/estimate', { key: q ? q.key : null, items_count: payloadCount() })
        .then(function (est) {
          estCache = est;
          var mm = Math.max(1, Math.round((est.est_seconds || 0) / 60));
          estNote.textContent = isNew
            ? 'После сохранения разметка займёт ~' + mm + ' мин и ~' + fmtInt(est.requests) + ' запросов к ИИ (весь корпус, ~' + fmtInt(est.reviews) + ' отзывов).'
            : (est.reviews
              ? 'После сохранения переразметка займёт ~' + mm + ' мин и ~' + fmtInt(est.requests) + ' запросов к ИИ (~' + fmtInt(est.reviews) + ' отзывов).'
              : 'Разметка по этому вопросу актуальна — переразмечать ничего не нужно.');
        })
        .catch(function () { estNote.textContent = 'оценка недоступна'; });
    }

    // --- валидация: пустое поле или текст из подсказки не пропускаем.
    // На правке проверяем только реально изменённое — в существующих
    // вопросах может лежать любой текст, их сохранение не блокируется.
    var initTitle = titleInput.value;
    var initQText = qText.value;
    var initCrit = '';
    function validate() {
      var errs = [];
      var t = titleInput.value.trim();
      if (!t && (isNew || t !== initTitle.trim())) errs.push('Заполните «Название вопроса» — под ним вопрос появится в фильтрах.');
      else if (isNew && TEMPLATES.indexOf(t) >= 0) errs.push('В названии — пример из подсказки. Напишите название своими словами.');
      var qt = qText.value.trim();
      if (!qt && (isNew || qt !== initQText.trim())) errs.push('Заполните «Вопрос» — его ИИ будет задавать к каждому отзыву.');
      else if (isNew && TEMPLATES.indexOf(qt) >= 0) errs.push('В вопросе — пример из подсказки. Сформулируйте свой вопрос.');
      if (main && main.jev_type !== 'noul') {
        var lines = critLines(critInput.value);
        if (!lines.length && (isNew || critInput.value !== initCrit)) {
          errs.push(main.jev_type === 'choice'
            ? 'Добавьте варианты ответа — по одному в строке.'
            : 'Задайте градации шкалы — по одной в строке.');
        }
      }
      if (isNew && !keyInput.value.trim()) errs.push('Не получилось собрать ключ из названия — поправьте название или заполните «Ключ» в «Дополнительно».');
      valNote.textContent = errs[0] || '';
      valNote.style.color = errs.length ? 'var(--red)' : '';
      saveBtn.disabled = rerunBtn.disabled = errs.length > 0;
      return errs.length > 0;
    }

    // --- сборка payload POST /api/questions (контракт прежний) ---
    function serializeItem(it) {
      return {
        item_key: it.item_key || (slugifyText(titleInput.value) + '-x'),
        jev_type: it.jev_type,
        instructions: it.instructions,
        criteria_json: it.criteria_json == null ? null : it.criteria_json,
      };
    }
    function collect() {
      var itemsOut = [];
      if (relevant) itemsOut.push(serializeItem(relevant));
      if (main && main !== relevant) itemsOut.push(serializeItem(main));
      order.forEach(function (it) { if (it !== main) itemsOut.push(serializeItem(it)); });
      return {
        key: keyInput.value.trim(),
        title: titleInput.value.trim(),
        layer: q ? q.layer : 'user',
        description: descInput.value.trim() || null,
        min_confidence: Number(confInput.value),
        active: activeCb.checked ? 1 : 0,
        items: itemsOut,
      };
    }

    function doSave(withRerun) {
      if (validate()) return; // кнопки и так disabled — но на всякий случай
      var body = collect();
      apiSend('POST', '/api/questions', body).then(function (res) {
        if (res && res.error) { modalNote.textContent = res.error; return; }
        var savedId = res.question && res.question.id;
        var finish = function () {
          toast('Вопрос сохранен' + (withRerun ? ' · разметка поставлена в очередь' : ''));
          modalNote.textContent = 'Сохранено' + (withRerun ? ', разметка поставлена в очередь' : '') + '.';
          if (withRerun) onSaved();
          setTimeout(close, withRerun ? 600 : 350);
          if (!withRerun) onSaved();
        };
        if (withRerun && savedId) {
          apiSend('POST', '/api/jobs', { type: 'profile', payload: { question_ids: [savedId], app_key: null }, origin: 'dashboard' })
            .then(function (job) {
              markJobStarted(job && job.job_id); // fix5 Ф1 №6: финал — через watcher
              modalNote.textContent = 'Разметка в очереди (джоба ' + (job && job.job_id) + ')…';
              finish();
            })
            .catch(function (err) { modalNote.textContent = 'Сохранено, но джоба не создалась: ' + err.message; });
        } else {
          modalNote.textContent = 'Сохранено.';
          finish();
        }
      }).catch(function (err) { modalNote.textContent = err.message; });
    }

    titleInput.addEventListener('input', function () { syncKey(); liveAutoRel(); validate(); });
    descInput.addEventListener('input', function () { liveAutoRel(); });
    keyInput.addEventListener('input', function () { keyTouched = true; validate(); });
    qText.addEventListener('input', function () { main.instructions = qText.value; validate(); });
    critInput.addEventListener('input', function () {
      var lines = critLines(critInput.value);
      main.criteria_json = lines.length ? lines : null;
      validate();
    });
    typeSel.addEventListener('change', function () {
      applyType(typeSel.value);
      renderAdvanced();
      validate();
    });
    relInstrTa.addEventListener('input', function () {
      relTouched = true;
      if (relevant) relevant.instructions = relInstrTa.value;
    });
    saveBtn.addEventListener('click', function () { doSave(false); });
    rerunBtn.addEventListener('click', function () { doSave(true); });
    closeBtn.addEventListener('click', close);

    var actions = el('div', { class: 'otk-flex-between', style: 'margin-top:14px' });

    // удаление — только для пользовательских вопросов: у базовых «удаление»
    // и так означало бы выключение, а выключением управляет тумблер «Активен»
    // в списке (одно состояние — одно место)
    var leftActs = el('div', { style: 'display:flex;gap:8px' });
    if (!isNew && q.layer === 'user') {
      var delBtn = el('button', {
        type: 'button', class: 'otk-btn otk-btn-secondary',
        text: 'Удалить вопрос',
        title: 'Удаляет вопрос вместе со всей его разметкой. Действие необратимо.',
      });
      delBtn.addEventListener('click', function () {
        var msg = 'Удалить вопрос «' + q.title + '» вместе со всей его разметкой? Действие необратимо.';
        if (!window.confirm(msg)) return;
        apiSend('DELETE', '/api/questions/' + encodeURIComponent(q.key)).then(function (res) {
          modalNote.textContent = (res && res.note) || 'Готово.';
          onSaved();
          setTimeout(close, 400);
        }).catch(function (err) { modalNote.textContent = err.message; });
      });
      leftActs.appendChild(delBtn);
    }
    actions.appendChild(leftActs);
    actions.appendChild(el('div', { style: 'display:flex;gap:8px' }, [closeBtn, saveBtn, rerunBtn]));

    // --- простая карточка: три блока, которые нужны новичку ---
    var formGrid = el('div', { class: 'otk-form-grid' });
    formGrid.appendChild(el('label', { class: 'full' }, [
      'Название вопроса',
      titleInput,
      el('span', { class: 'otk-form-hint', text: 'Так вопрос будет выводиться в фильтрах и подборках аналитики. Например: «' + EXAMPLE_TITLE + '»' }),
    ]));
    formGrid.appendChild(el('label', { class: 'full' }, [
      'Описание',
      descInput,
      el('span', { class: 'otk-form-hint', text: 'Так вопрос будет подписан в менеджере вопросов. ' + EXAMPLE_DESC }),
    ]));
    formGrid.appendChild(el('label', { class: 'full' }, ['Тип ответа', typeSel,
      el('span', { class: 'otk-form-hint', text: 'Как ИИ отвечает на вопрос: «да или нет», выбирает один из ваших вариантов или ставит градацию по шкале.' })]));
    formGrid.appendChild(el('label', { class: 'full' }, ['Вопрос', qText,
      el('span', { class: 'otk-form-hint', text: 'Сам вопрос — его ИИ задаст к каждому отзыву. Например: «' + EXAMPLE_QUESTION + '»' })]));
    formGrid.appendChild(critWrap);

    // --- «Дополнительно»: для опытных, по умолчанию свёрнуто ---
    var adv = el('details', { class: 'otk-qadv', style: 'margin-top:6px' });
    adv.appendChild(el('summary', { text: 'Дополнительно — ключ, тонкая настройка, доп. метки' }));
    var advGrid = el('div', { class: 'otk-form-grid' });
    advGrid.appendChild(el('label', {}, ['Ключ (slug)', keyInput, el('span', { class: 'otk-form-hint', text: 'Технический идентификатор для API и агента; собирается из названия, после создания не меняется.' })]));
    advGrid.appendChild(el('label', {}, ['Порог уверенности', confInput, el('span', { class: 'otk-form-hint', text: 'Отзывы, где модель менее уверена, попадают в «На проверку».' })]));
    // тумблер «Активен»: визуальный переключатель + подпись под положением
    var activeTrack = el('span', { class: 'otk-switch__track' });
    var activeSwitch = el('span', { class: 'otk-switch otk-switch--form' }, [activeTrack, activeCb, ' Активен']);
    activeCb.addEventListener('change', function () {
      activeSwitch.setAttribute('aria-checked', activeCb.checked ? 'true' : 'false');
    });
    activeSwitch.setAttribute('aria-checked', activeCb.checked ? 'true' : 'false');
    activeSwitch.addEventListener('click', function (e) {
      if (e.target !== activeCb) { e.preventDefault(); activeCb.checked = !activeCb.checked; }
      activeSwitch.setAttribute('aria-checked', activeCb.checked ? 'true' : 'false');
      drawActiveState();
    });
    advGrid.appendChild(el('label', { class: 'full' }, ['Вопрос активен', activeSwitch, activeState]));
    adv.appendChild(advGrid);
    adv.appendChild(relFilterWrap);
    adv.appendChild(el('h4', { text: 'Дополнительные метки', style: 'margin:12px 0 2px' }));
    adv.appendChild(el('div', { class: 'otk-form-hint', style: 'margin-bottom:8px', text: 'Вдобавок к вопросу можно собирать «серьёзность» (насколько проблема тяжёлая), «тональность» (окраска отзыва) или «какая функция затронута».' }));
    adv.appendChild(othersHost);
    adv.appendChild(addHost);
    // на правке раскрываем, если уже заполнено нестандартное
    adv.open = !isNew && (
      order.length > 0
      || (typeof q.min_confidence === 'number' && q.min_confidence !== 0.6)
      || !q.active
      || !!(relevant && relevant.criteria_json)
    );

    modal.appendChild(el('h3', { text: isNew ? 'Новый вопрос' : 'Правка: ' + q.title }));
    if (!isNew) {
      modal.appendChild(el('p', {
        class: 'otk-form-hint',
        text: q.layer === 'base'
          ? 'Базовый (общий для всех приложений) вопрос. Правка текста повлияет на разметку всего корпуса — не правьте без необходимости.'
          : 'Пользовательский вопрос — виден в фильтрах, подборках и аналитике.',
      }));
    }
    modal.appendChild(formGrid);
    modal.appendChild(el('div', { class: 'otk-card-hint', style: 'margin:10px 0 0' }, [estNote]));
    modal.appendChild(adv);
    modal.appendChild(actions);
    modal.appendChild(valNote);
    modal.appendChild(modalNote);
    document.body.appendChild(backdrop);
    bindCrit();
    initCrit = critInput.value;
    if (isNew && titleInput.value.trim()) syncKey();
    drawCritWrap();
    drawActiveState();
    renderAdvanced();
    validate();
    titleInput.focus();
  }

  // --- Разрез по вопросу (аналитическая карточка; живёт на вкладке «Аналитика») --
  // Портировано с бывшей вкладки «Вопросы»: числа срабатываний, распределение,
  // сентимент, динамика, качество разметки — для ОДНОГО выбранного вопроса.
  // right — контейнер; mode: 'build' (конструктор: метрики+распределение)
  // или 'question' (разрез по вопросу: сентимент сработавших, динамика,
  // качество разметки). scope — своя область для подсчётов
  // {apps:Set, stores:Set, dateFrom, dateTo}: конструктор передаёт область
  // своих правил, «Разрезы по вопросам» — свои фильтры. От глобальных
  // фильтров вкладок не зависит.
  function renderQuestionAnalytics(right, questionId, mode, scope) {
    mode = mode || 'build';
    scope = scope || { apps: new Set(), stores: new Set(), dateFrom: null, dateTo: null };
    right.textContent = '';

    var qObj = null;
    (S.state.questions || []).forEach(function (q) { if (q.id === questionId) qObj = q; });
    if (!qObj) { right.appendChild(el('div', { class: 'otk-empty', text: 'Вопрос не найден.' })); return; }

    // большие цифры: count/share из topics. fix2 (3.2): показываем и в
    // разрезе по вопросу — «что нашёл вопрос», с честными знаменателями
    // P0.3 («из N за период»); в конструкторе подписи те же
    var metrics = el('dl', { class: 'otk-metrics', style: 'margin-bottom:16px' });
    var countDd = el('dd', { text: '…' });
    var shareDd = el('dd', { text: '…' });
    var annotatedDd = el('dd', { text: '…' });
    var countSm = el('small', { text: 'triggered по правилу вопроса' });
    var shareSm = el('small', { text: 'среди размеченных в области' });
    var annSm = el('small', { text: 'отзывов в области фильтров' });
    metrics.appendChild(el('div', {}, [el('dt', { text: 'Сработало' }), countDd, countSm]));
    metrics.appendChild(el('div', {}, [el('dt', { text: 'Доля' }), shareDd, shareSm]));
    metrics.appendChild(el('div', {}, [el('dt', { text: 'Размечено' }), annotatedDd, annSm]));
    right.appendChild(metrics);

    // Компактная строка качества (режим 'question'): одна полоска сразу под
    // селектором вопроса — «насколько вопрос попадает в цель». Подробности —
    // в тултипах; никакой простыни с гистограммой на пол-экрана.
    var qualityLine = null;
    if (mode === 'question') {
      qualityLine = el('div', { class: 'otk-quality-line', 'aria-label': 'Качество разметки вопроса' });
      qualityLine.appendChild(el('span', { class: 'otk-quality-line__label', text: 'Качество разметки' }));
      qualityLine.appendChild(el('span', { class: 'otk-cell-muted', text: '…' }));
      right.appendChild(qualityLine);
    }

    var f = scope;
    var topicsQs = [];
    if (f.apps.size) topicsQs.push('apps=' + encodeURIComponent(paramList(f.apps)));
    if (f.stores.size) topicsQs.push('stores=' + encodeURIComponent(paramList(f.stores)));
    if (f.dateFrom) topicsQs.push('dateFrom=' + f.dateFrom);
    if (f.dateTo) topicsQs.push('dateTo=' + f.dateTo);
    topicsQs.push('question_ids=' + questionId);

    var distCard = el('div', { class: 'otk-card' });
    var sentimentCard = el('div', { class: 'otk-card' });
    right.appendChild(distCard);
    if (mode === 'question') right.appendChild(sentimentCard);

    apiGet('/api/topics?' + topicsQs.join('&')).then(function (t) {
      var q = (t.questions || [])[0];
      var totalN = t.total != null ? t.total : null;
      var annN = t.annotated != null ? t.annotated : (q ? q.annotated : 0);
      annotatedDd.textContent = fmtInt(annN);
      // P0.3: честные знаменатели в подписях — «из N за период»,
      // «от M размеченных из N»
      annSm.textContent = totalN != null ? 'из ' + fmtInt(totalN) + ' отзывов в области' : 'отзывов в области фильтров';
      countSm.textContent = 'из ' + fmtInt(annN) + ' размеченных';
      shareSm.textContent = 'от ' + fmtInt(annN) + ' размеченных' + (totalN != null ? ' из ' + fmtInt(totalN) + ' за период' : '');
      // P0.2: «нет данных» ≠ «0/0». Если вопрос в этой области ещё не
      // размечен — честно говорим об этом, а не «сработало 0».
      if (!q || !(q.annotated > 0)) {
        countDd.textContent = '—';
        countSm.textContent = '';
        shareDd.textContent = 'нет данных';
        shareSm.textContent = '';
        shareDd.title = 'Вопрос ещё не размечен в этой области — доля неизвестна, это не «0 из 0»';
        return;
      }
      shareDd.title = 'Сработало ' + fmtInt(q.count) + ' из ' + fmtInt(q.annotated) + ' размеченных' +
        (totalN != null ? ' (всего отзывов в области — ' + fmtInt(totalN) + ')' : '');
      countDd.textContent = fmtInt(q.count);
      shareDd.textContent = fmtPct(q.share);
      // distribution-бары
      distCard.textContent = '';
      distCard.appendChild(el('h3', { text: 'Распределение' }));
      // P3.12 (2.6.4): порог срабатывания проговорён явно — «42 vs 47»
      // без подписи читались как ошибка данных (порог берём из словаря
      // вопросов: в topics его нет)
      var thQ = qObj && qObj.min_confidence != null ? qObj : q;
      if (thQ.min_confidence != null) {
        distCard.appendChild(el('div', {
          class: 'otk-cell-muted', style: 'font-size:0.75rem;margin-bottom:6px',
          title: 'Уверенность модели при разметке — от 0 до 1. Пункт считается сработавшим при уверенности не ниже порога.',
          text: 'Срабатывает при уверенности ≥ ' + thQ.min_confidence,
        }));
      }
      var bars = el('div', { class: 'otk-bars' });
      var dist = q.distribution || {};
      var keys = Object.keys(dist);
      if (!keys.length) bars.appendChild(el('span', { class: 'otk-cell-muted', text: 'нет распределения' }));
      keys.forEach(function (k) {
        bars.appendChild(distBarRow(k, dist[k], Math.max.apply(null, keys.map(function (x) { return dist[x]; }))));
      });
      distCard.appendChild(bars);

      // sentiment сработавших — только в паспорте вопроса
      if (mode !== 'question') return;
      sentimentCard.textContent = '';
      sentimentCard.appendChild(el('h3', { text: 'Сентимент сработавших' }));
      var sBars = el('div', { class: 'otk-bars' });
      var sent = q.sentiment || {};
      var sKeys = ['negative', 'positive', 'mixed', 'neutral', 'unknown'];
      var sMax = Math.max.apply(null, sKeys.map(function (x) { return Number(sent[x]) || 0; }));
      var sNames = { negative: 'негатив', positive: 'позитив', mixed: 'смешанный', neutral: 'нейтральный', unknown: 'не размечен' };
      sKeys.forEach(function (k) {
        sBars.appendChild(distBarRow(sNames[k], Number(sent[k]) || 0, sMax || 1, { negative: 'neg', positive: 'pos', mixed: 'mixed' }[k]));
      });
      sentimentCard.appendChild(sBars);
    }).catch(function (err) { distCard.appendChild(errNote(err.message)); });

    // динамика: timeseries line-SVG — только в паспорте вопроса
    if (mode !== 'question') return;
    var tsCard = el('div', { class: 'otk-card otk-chart-card' });
    var head = el('div', { class: 'otk-flex-between' }, [
      el('h3', { text: 'Динамика' }),
      el('div', { style: 'display:flex;gap:10px;align-items:center' }, [
        el('div', { class: 'otk-segment', role: 'group', 'aria-label': 'Масштаб' }, [
          segBtn('День', 'day'), segBtn('Неделя', 'week'), segBtn('Месяц', 'month'),
        ]),
        el('div', { class: 'otk-segment', role: 'group', 'aria-label': 'Значение' }, [
          segBtn('Кол-во', 'points'), segBtn('Доля', 'shares'),
        ]),
      ]),
    ]);
    function segBtn(label, val) {
      return el('button', {
        type: 'button', text: label,
        'aria-pressed': (val === 'month' || val === 'week' || val === 'day' ? S.bucket === val : S.tsMode === val) ? 'true' : 'false',
        onclick: function () {
          if (val === 'day' || val === 'week' || val === 'month') S.bucket = val; else S.tsMode = val;
          saveUiState(); renderScreen();
        },
      });
    }
    var chartHost = el('div', {});
    var legend = el('div', { class: 'otk-legend' });
    tsCard.appendChild(head);
    tsCard.appendChild(chartHost);
    tsCard.appendChild(legend);
    right.appendChild(tsCard);

    var tsQs = [];
    var appKeys = f.apps.size ? Array.from(f.apps) : (S.state.apps || []).map(function (a) { return a.app_key; });
    tsQs.push('app_keys=' + encodeURIComponent(appKeys.join(',')));
    tsQs.push('question_id=' + questionId);
    // fix1: без заданного периода day-бакеты дают тысячи пустых точек —
    // автоматически укрупняем до месяца (ручной сегмент-контроль сильнее)
    var effBucket = (f.dateFrom || f.dateTo) ? S.bucket : (S.bucket === 'day' ? 'month' : S.bucket);
    tsQs.push('bucket=' + effBucket);
    if (f.dateFrom) tsQs.push('dateFrom=' + f.dateFrom);
    if (f.dateTo) tsQs.push('dateTo=' + f.dateTo);
    apiGet('/api/timeseries?' + tsQs.join('&')).then(function (ts) {
      var series = (ts.series || []).filter(function (s) { return s && (s.points || []).some(function (p) { return p != null; }); });
      chartHost.textContent = '';
      if (series.length > 8) series = series.slice(0, 8);
      var svgChart = Dsvg.lineChart({
        buckets: ts.buckets || [],
        series: series.map(function (s) { return { label: appName(s.app_key), points: s.points, shares: s.shares }; }),
        yLabel: S.tsMode === 'shares' ? 'share' : 'count',
      });
      chartHost.appendChild(svgChart);
      legend.textContent = '';
      series.forEach(function (s, i) {
        legend.appendChild(el('span', {}, [
          el('i', { style: 'background:' + DsvgColor(i) }), appName(s.app_key),
        ]));
      });
    }).catch(function (err) { chartHost.appendChild(errNote(err.message)); });

    // статистика качества из question-stats — только в разрезе по вопросу
    if (mode !== 'question') return;
    var qsQ = f.apps.size ? ('?app_key=' + encodeURIComponent(Array.from(f.apps)[0])) : '';
    apiGet('/api/question-stats' + qsQ).then(function (qst) {
      var q = (qst.questions || []).filter(function (x) { return x.question_id === questionId; })[0];
      qualityLine.textContent = '';
      qualityLine.appendChild(el('span', { class: 'otk-quality-line__label', text: 'Качество разметки' }));
      if (!q) {
        qualityLine.appendChild(el('span', { class: 'otk-cell-muted', text: 'статистики по вопросу пока нет' }));
        return;
      }
      function stat(value, label, tip) {
        return el('span', { class: 'otk-qstat', title: tip || '' }, [el('b', { text: value }), label]);
      }
      qualityLine.appendChild(stat(
        fmtInt(q.annotated), 'размечено',
        'Актуальные аннотации вопроса' + (f.apps.size ? ' · ' + appName(Array.from(f.apps)[0]) : ' · по всем приложениям')));
      qualityLine.appendChild(stat(
        fmtInt(q.needs_human), 'на проверку',
        'Отзывы с конфиденсом ниже минимума вопроса (< ' + (q.min_confidence != null ? q.min_confidence : '—') + ') — их стоит глянуть глазами'));
      qualityLine.appendChild(stat(
        q.gold && q.gold.precision != null ? fmtPct(q.gold.precision) : '—', 'gold-точность',
        q.gold && q.gold.gold_count
          ? 'Совпадений с эталонной разметкой: ' + fmtInt(q.gold.matched) + ' из ' + fmtInt(q.gold.gold_count)
          : 'Эталонной (gold) разметки пока нет — точность неизвестна'));

      // fix2 (3.1): уверенность — одна человеческая метрика по порогу
      // вопроса, а не пять кумулятивных порогов подряд
      var lv = q.confidence_levels || {};
      var base = q.annotated || 0;
      var th = q.min_confidence != null ? q.min_confidence : 0.6;
      var key = Math.round(th * 100) + '+';                     // 0.6 → '60+'
      var confidentN = (lv[key] != null) ? lv[key] : Math.max(0, base - (q.needs_human || 0));
      var confPct = base ? Math.round(100 * confidentN / base) : null;
      var checkPct = (confPct != null) ? (100 - confPct) : null;
      qualityLine.appendChild(el('span', { class: 'otk-quality-line__label', text: 'Уверенность' }));
      if (confPct == null) {
        qualityLine.appendChild(el('span', { class: 'otk-cell-muted', text: 'статистики нет' }));
      } else {
        qualityLine.appendChild(stat(confPct + '%', 'уверенная разметка',
          'Аннотации с уверенностью модели не ниже порога вопроса (' + th + ') из ' + fmtInt(base) + ' размеченных.'));
        qualityLine.appendChild(stat(checkPct + '%', 'на проверку человеку',
          'Ниже порога ' + th + ' — модель сомневается, такие отзывы попадают в «на проверку» (' + fmtInt(q.needs_human || 0) + ' отзывов).'));
      }
    }).catch(function () {
      qualityLine.textContent = '';
      qualityLine.appendChild(el('span', { class: 'otk-quality-line__label', text: 'Качество разметки' }));
      qualityLine.appendChild(el('span', { class: 'otk-cell-muted', text: 'статистика недоступна' }));
    });
  }

  function distBarRow(label, value, max, cls) {
    var w = max ? Math.round(100 * (value || 0) / max) : 0;
    return el('div', { class: 'otk-bar-row' }, [
      el('span', { class: 'otk-bar-label', text: String(label) }),
      el('div', { class: 'otk-bar-track' }, [el('div', {
        class: 'otk-bar-fill' + (cls ? ' ' + cls : ''),
        style: 'width:' + Math.max(w, value ? 2 : 0) + '%',
      })]),
      el('span', { class: 'otk-bar-num', text: fmtInt(value) }),
    ]);
  }

  // ================================================================ ЭКРАН 4: ПОДБОРКА

  function selBuildParams(form) {
    var f = S.filters;
    var params = {
      apps: S.filters.apps.size ? Array.from(S.filters.apps) : (S.state.apps || []).map(function (a) { return a.app_key; }),
      stores: S.filters.stores.size ? Array.from(S.filters.stores) : [],
      dateFrom: form.dateFrom || null,
      dateTo: form.dateTo || null,
      ratings: (form.ratings || []).length ? form.ratings : [],
      keywords: (form.keywords || []).filter(Boolean),
      questions: Array.from(S.selQuestionIds),
      // Режим совпадения вопросов: И — дефолт (решение 29.11.2026),
      // ИЛИ — явный выбор пользователя в конструкторе.
      match: S.selMatch || 'all',
    };
    return params;
  }

  function parseDateInput(v) { return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; }

  // --- дропдаун «Период» с пресетами: общий для конструктора подборки и
  // подвкладки «Разрезы по вопросам». Работает со scope {dateFrom, dateTo};
  // onChange дергается после каждой смены (например, пересчитать разрез).
  function mkPeriodDd(scope, onChange) {
    var periodBtn = el('button', { type: 'button', class: 'otk-dd-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false' });
    var periodMenu = el('div', { class: 'otk-dd-menu', style: 'display:none;min-width:280px' });
    var periodDd = el('div', { class: 'otk-dd' }, [periodBtn, periodMenu]);
    var periodOpen = false;
    var presetsHost = el('div');
    function isoDaysAgo(n) {
      var d = new Date(Date.now() - n * 86400000);
      return d.toISOString().slice(0, 10);
    }
    function monthStart() {
      var d = new Date();
      return d.toISOString().slice(0, 8) + '01';
    }
    function periodText() {
      // fix1: читаемые даты ДД.ММ.ГГГГ вместо сырых ISO в триггере
      if (!scope.dateFrom && !scope.dateTo) return 'все время';
      if (scope.dateFrom && scope.dateTo) return fmtDate(scope.dateFrom) + ' – ' + fmtDate(scope.dateTo);
      return scope.dateFrom ? 'с ' + fmtDate(scope.dateFrom) : 'до ' + fmtDate(scope.dateTo);
    }
    function syncPeriodBtn() {
      periodBtn.classList.toggle('is-active', !!(scope.dateFrom || scope.dateTo));
      periodBtn.textContent = '';
      periodBtn.appendChild(el('span', {}, ['Период']));
      periodBtn.appendChild(el('span', { class: 'otk-dd-count', text: periodText() }));
      periodBtn.appendChild(el('span', { class: 'otk-dd-caret', text: '▾' }));
    }
    function closePeriod() {
      periodOpen = false;
      periodMenu.style.display = 'none';
      periodBtn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onPeriodDocDown, true);
      document.removeEventListener('keydown', onPeriodDocKey, true);
    }
    function onPeriodDocDown(e) { if (!periodDd.contains(e.target)) closePeriod(); }
    function onPeriodDocKey(e) { if (e.key === 'Escape') closePeriod(); }
    function setPeriod(from, to) {
      scope.dateFrom = from; scope.dateTo = to;
      syncPeriodBtn();
      if (onChange) onChange();
    }
    // fix1 §2.9: ручные даты применяются сразу, но меню НЕ должно закрываться —
    // onChange перерисовывает экран и сносит бар; флаг S._reopenPeriodMenu
    // приказывает renderFilterBar заново открыть период-меню после рендера.
    function setPeriodKeepMenuOpen(from, to) {
      S._reopenPeriodMenu = true;
      setPeriod(from, to);
    }
    // пресеты считаются «на сейчас» — их активность проверяем по значениям,
    // а не по запомненному флагу (смена дня меняет «последние 7 дней»)
    function presets() {
      return [
        ['Последние 7 дней', function () { return [isoDaysAgo(7), null]; }],
        ['Последние 30 дней', function () { return [isoDaysAgo(30), null]; }],
        ['Последние 90 дней', function () { return [isoDaysAgo(90), null]; }],
        ['Текущий месяц', function () { return [monthStart(), null]; }],
      ];
    }
    function renderPresets() {
      // fix1: пресеты — радио-строки: активный помечен ✓, клик применяет
      // и закрывает меню сразу (раньше меню висело открытым)
      presetsHost.textContent = '';
      presets().forEach(function (p) {
        var v = p[1](); // [from, to] пресета без применения
        var sel = scope.dateFrom === v[0] && scope.dateTo === v[1];
        presetsHost.appendChild(presetRow(p[0], function () { setPeriod(v[0], v[1]); }, sel));
      });
      // «Всё время (сброс)» — приглушённая строка в конце списка пресетов
      var resetRow = el('button', {
        type: 'button', class: 'otk-dd-item otk-dd-item--reset', text: 'Всё время (сброс)',
        onclick: function (e) { e.stopPropagation(); setPeriod(null, null); closePeriod(); },
      });
      if (!scope.dateFrom && !scope.dateTo) resetRow.classList.add('is-sel');
      presetsHost.appendChild(resetRow);
    }
    function presetRow(label, apply, sel) {
      var row = el('button', {
        type: 'button', role: 'menuitemradio', 'aria-checked': sel ? 'true' : 'false',
        class: 'otk-dd-item' + (sel ? ' is-sel' : ''), text: label,
        onclick: function (e) { e.stopPropagation(); apply(); closePeriod(); },
      });
      row.appendChild(el('span', { class: 'otk-dd-check', text: '✓' }));
      return row;
    }
    periodMenu.appendChild(presetsHost);
    periodBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (periodOpen) { closePeriod(); return; }
      openPeriodMenu();
    });
    function openPeriodMenu() {
      if (periodOpen) return;
      periodOpen = true;
      renderPresets();
      periodMenu.style.display = '';
      periodMenu.style.left = ''; periodMenu.style.right = '';
      var r = periodDd.getBoundingClientRect();
      if (r.right + 280 > window.innerWidth) { periodMenu.style.left = 'auto'; periodMenu.style.right = '0'; }
      periodBtn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', onPeriodDocDown, true);
      document.addEventListener('keydown', onPeriodDocKey, true);
    }
    periodDd._openMenu = openPeriodMenu;
    var fromInput = el('input', { type: 'date', title: 'Показывать отзывы начиная с этой даты' });
    var toInput = el('input', { type: 'date', title: 'Показывать отзывы до этой даты' });
    fromInput.addEventListener('change', function () { setPeriodKeepMenuOpen(parseDateInput(this.value) || null, scope.dateTo); });
    toInput.addEventListener('change', function () { setPeriodKeepMenuOpen(scope.dateFrom, parseDateInput(this.value) || null); });
    periodMenu.appendChild(el('div', { class: 'otk-dd-dates' }, ['от', fromInput, 'до', toInput]));
    syncPeriodBtn();
    return periodDd;
  }

  function renderSelection(node) {
    // --- подвкладки «Аналитики»: Конструктор (ДЕФОЛТ) | Мои подборки. Старые
    // ui_state с 'ask'/'build' маппятся на 'build'.
    var SUBTABS = [
      ['build', 'Конструктор', 'Сборка среза руками: фильтры, превью, сохранение'],
      ['saves', 'Мои подборки', 'Готовые подборки, прогон по шаблону и сравнение прогонов (diff)'],
    ];
    var sub = el('div', { class: 'otk-subtabs', role: 'tablist', 'aria-label': 'Разделы аналитики' });
    SUBTABS.forEach(function (t) {
      sub.appendChild(el('button', {
        role: 'tab', type: 'button',
        'aria-selected': S.selSubtab === t[0] ? 'true' : 'false',
        title: t[2],
        text: t[1],
        onclick: function () { S.selSubtab = t[0]; saveUiState(); renderScreen(); },
      }));
    });
    var subPanel = el('div', {}, [sub]);
    node.appendChild(subPanel);

    if (S.selSubtab === 'saves') { renderSelectionSaves(node); return; }
    renderSelectionBuild(node);
  }

  // дни между датами (для подписи Δ «к предыдущим N дням»)
  function daysBetween(fromIso, toIso) {
    var a = new Date(fromIso), b = new Date(toIso || new Date().toISOString().slice(0, 10));
    if (isNaN(a) || isNaN(b)) return null;
    return Math.max(1, Math.round((b - a) / 86400000));
  }

  /* --- ЕДИНЫЙ РЕНДЕРЕР ВИЗИТКИ (fix4 Э1.3/Э4.1: «везде один и тот же ответ») --
     cfg: {title, area:[чипы], matched, scanned, nodata, denom, denomLabel,
            delta:{value,pct,sub}|{none,sub}, themesPromise, quotes:[{full,rating,meta,url}],
            copyMd, actions:[nodes], dynamics:node|null, nodataCta:node|null,
            extraKpi:[{label, value, sub}] , scopeNote, footer:[nodes]}               */
  function renderAnswerCard(cfg) {
    var card = el('div', { class: 'otk-card otk-answer-card' });
    // шапка: вопрос + область чипами (E1.3)
    var head = el('div', { class: 'otk-flex-between', style: 'gap:10px;flex-wrap:wrap' });
    var headLeft = el('span', {}, [el('b', { text: 'Вопрос: «' + cfg.title + '»' })]);
    var headRight = el('span', { class: 'otk-cell-muted', style: 'font-size:0.75rem' });
    var areaChipsEl = el('span', { class: 'otk-chipbar', style: 'display:inline-flex' });
    (cfg.area || []).forEach(function (a) {
      areaChipsEl.appendChild(el('span', { class: 'otk-chip', style: 'cursor:default', text: a }));
    });
    headRight.appendChild(el('span', { text: 'Область: ' }));
    headRight.appendChild(areaChipsEl);
    head.appendChild(headLeft);
    head.appendChild(headRight);
    card.appendChild(head);

    // KPI-плитки: Найдено / Доля (честный знаменатель) / Δ (E1.3)
    var metrics = el('dl', { class: 'otk-metrics', style: 'margin:14px 0 12px' });
    metrics.appendChild(el('div', {}, [
      el('dt', { text: 'Найдено' }),
      el('dd', { text: fmtInt(cfg.matched) }),
      el('small', { text: 'сработало · просмотрено ' + fmtInt(cfg.scanned) }),
    ]));
    if (cfg.nodata) {
      metrics.appendChild(el('div', {}, [
        el('dt', { text: 'Доля' }),
        el('dd', { class: 'otk-cell-nodata', style: 'padding:2px 8px;border-radius:6px', title: 'Разметка по этому вопросу не запускалась — доля неизвестна, это не «0 из 0»', text: 'нет данных' }),
        el('small', { text: 'разметка не запускалась' }),
      ]));
    } else {
      metrics.appendChild(el('div', {}, [
        el('dt', { text: 'Доля' }),
        el('dd', { text: cfg.denom ? fmtPct(cfg.matched / cfg.denom) : '—', title: 'Сработало ' + fmtInt(cfg.matched) + ' из ' + fmtInt(cfg.denom) + ' ' + cfg.denomLabel }),
        el('small', { text: 'из ' + fmtInt(cfg.denom) + ' ' + cfg.denomLabel }),
      ]));
    }
    var d = cfg.delta || { none: true, sub: '' };
    var deltaCell = el('div', {});
    if (d.none) {
      deltaCell.appendChild(el('dt', { text: 'Δ к прошлому' }));
      deltaCell.appendChild(el('dd', { text: '—' }));
      deltaCell.appendChild(el('small', { text: d.sub || 'нет базы сравнения' }));
    } else {
      var up = (d.value || 0) >= 0;
      var dTxt = (d.pct != null)
        ? (up ? '↑' : '↓') + Math.abs(Math.round(d.pct * 100)) + '%'
        : (up ? '+' : '') + fmtInt(d.value);
      deltaCell.appendChild(el('dt', { text: 'Δ к прошлому' }));
      deltaCell.appendChild(el('dd', { style: 'color:' + (up ? 'var(--green)' : 'var(--red)'), text: dTxt }));
      deltaCell.appendChild(el('small', { text: d.sub }));
    }
    metrics.appendChild(deltaCell);
    (cfg.extraKpi || []).forEach(function (k) { metrics.appendChild(el('div', {}, [el('dt', { text: k.label }), el('dd', { text: k.value }), el('small', { text: k.sub || '' })])); });
    card.appendChild(metrics);
    if (cfg.nodataCta) card.appendChild(cfg.nodataCta);
    if (cfg.scopeNote) card.appendChild(el('div', { class: 'otk-cell-muted', style: 'font-size:0.72rem;margin:-4px 0 10px', text: cfg.scopeNote }));

    // график динамики (опциональный, cfg.dynamics)
    if (cfg.dynamics) card.appendChild(cfg.dynamics);

    // топ-3 темы (E1.3): строки-бары; деградация — честное «—»
    card.appendChild(el('h4', { style: 'margin:12px 0 6px', text: 'Топ-3 темы' }));
    var themesHost = el('div', {});
    themesHost.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:34px' }));
    card.appendChild(themesHost);
    if (cfg.themesPromise) {
      cfg.themesPromise.then(function (t) {
        themesHost.textContent = '';
        var clusters = (t && t.clusters) || [];
        if (!clusters.length) {
          themesHost.appendChild(el('div', { class: 'otk-cell-muted', text: (t && t.total) ? 'Слишком мало отзывов для устойчивых тем' : '—' }));
          return;
        }
        var max = Math.max.apply(null, clusters.map(function (c) { return c.count; }));
        var bars = el('div', { class: 'otk-bars', style: 'max-width:560px' });
        clusters.slice(0, 3).forEach(function (c) {
          bars.appendChild(distBarRow('«' + c.theme + '»', c.count, max));
        });
        themesHost.appendChild(bars);
      }).catch(function () {
        themesHost.textContent = '';
        themesHost.appendChild(el('div', { class: 'otk-cell-muted', text: '—' }));
      });
    }

    // 3 полные цитаты с разворотом (E1.3)
    card.appendChild(el('h4', { style: 'margin:12px 0 6px', text: 'Цитаты' }));
    var qList = el('div', {});
    (cfg.quotes || []).forEach(function (x) {
      var textEl = el('div', { class: 'otk-clamp-2', text: '«' + (x.full || '') + '»', title: 'Клик — развернуть полный текст' });
      textEl.addEventListener('click', function () {
        var open = textEl.classList.toggle('is-open');
        textEl.style.userSelect = open ? 'all' : '';
        textEl.title = open ? 'Полный текст — выделение копирует его целиком' : 'Клик — развернуть полный текст';
      });
      var meta = el('div', { class: 'otk-quote-meta' }, [
        x.rating != null ? el('span', { text: '★ ' + x.rating }) : null,
        el('span', { text: x.meta || '' }),
        x.url ? el('a', { href: x.url, target: '_blank', rel: 'noopener', text: 'оригинал ↗' }) : null,
      ]);
      qList.appendChild(el('div', { class: 'otk-quote' }, [textEl, meta]));
    });
    if (!(cfg.quotes || []).length) {
      qList.appendChild(el('div', { class: 'otk-cell-muted', text: 'Под правило не попало ни одного отзыва — цитат нет.' }));
    }
    card.appendChild(qList);

    // действия: «Скопировать резюме» + контекстные
    var actions = el('div', { class: 'otk-flex-between', style: 'margin-top:10px;gap:10px;flex-wrap:wrap' });
    var leftActs = el('span', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center' });
    var copyBtn = el('button', {
      type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Скопировать резюме',
      title: 'Markdown-резюме визитки в буфер обмена',
    });
    copyBtn.addEventListener('click', function () {
      copyText(cfg.copyMd || '').then(function () { toast('Резюме скопировано'); }).catch(function (e) { toast('Не удалось скопировать: ' + e.message); });
    });
    leftActs.appendChild(copyBtn);
    (cfg.actions || []).forEach(function (a) { if (a) leftActs.appendChild(a); });
    actions.appendChild(leftActs);
    if (cfg.footer) actions.appendChild(el('span', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center' }, cfg.footer.filter(Boolean)));
    card.appendChild(actions);
    return card;
  }

  // clipboard API без зависимостей (fallback — временный textarea)
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy') ? resolve() : reject(new Error('execCommand failed'));
        ta.remove();
      } catch (e) { reject(e); }
    });
  }

  // ====================================== fix4 Э2: «Мои подборки» (таблица) ====

  // компакт-сводка правил («2 прил · все сторы · 6 вопр. · 30д»)
  function paramSummary(p) {
    if (!p) return '—';
    var apps = (p.apps || []).length + ' прил.';
    var stores = (p.stores || []).length ? (p.stores).map(storeName).join(', ') : 'все сторы';
    var days = p.dateFrom ? daysBetween(p.dateFrom, p.dateTo) : null;
    var per = days ? days + 'д' : 'всё время';
    var qs = (p.questions || []).length + ' вопр.';
    var extras = [];
    if ((p.ratings || []).length) extras.push('★' + p.ratings.join(','));
    if ((p.keywords || []).length) extras.push(p.keywords.length + ' ключ.');
    return [apps, stores, qs, per].concat(extras).join(' · ');
  }

  // Э2.4: обратная сборка рецепта из params → конструктор (без потерь полей)
  function editRecipe(sel) {
    var p = sel.params || {};
    S.selSubtab = 'build';
    S.selQuestionIds = new Set((p.questions || []).map(Number));
    S.selQuestionValues = {};
    Object.keys(p.question_values || {}).forEach(function (qid) {
      S.selQuestionValues[Number(qid)] = new Set(p.question_values[qid]);
    });
    S.selQuestionScores = {};
    Object.keys(p.question_scores || {}).forEach(function (qid) {
      S.selQuestionScores[Number(qid)] = Number(p.question_scores[qid]);
    });
    S.buildKeywords = (p.keywords || []).join(', ');
    // legacy-подборки без match = ИЛИ (canonicalParams, selection.js:113)
    S.selMatch = p.match === 'all' ? 'all' : 'any';
    S.filters.apps = new Set(p.apps || []);
    S.filters.stores = new Set(p.stores || []);
    S.filters.dateFrom = p.dateFrom || '';
    S.filters.dateTo = p.dateTo || '';
    saveUiState();
    renderScreen();
  }

  // фабрика «⋯»-меню (паттерн mkRadioDropdown: click-outside, Esc, 140ms)
  function mkActionMenu(items) {
    var btn = el('button', { type: 'button', class: 'otk-dd-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false', title: 'Действия' });
    btn.appendChild(el('span', { text: '⋯' }));
    var menu = el('div', { class: 'otk-dd-menu', role: 'menu', style: 'display:none;min-width:220px;right:0' });
    var dd = el('div', { class: 'otk-dd' }, [btn, menu]);
    var open = false;
    function close() {
      open = false; menu.style.display = 'none';
      btn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey, true);
    }
    function onDocDown(e) { if (!dd.contains(e.target)) close(); }
    function onDocKey(e) { if (e.key === 'Escape') close(); }
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (open) { close(); return; }
      open = true;
      menu.textContent = '';
      items.forEach(function (it) {
        if (it.sep) { menu.appendChild(el('div', { class: 'otk-dd-group', style: 'height:1px;background:var(--line);margin:6px 0' })); return; }
        var row = el('button', {
          type: 'button', role: 'menuitem', class: 'otk-dd-item list-dd-item' + (it.danger ? ' is-danger' : ''),
          text: it.label, title: it.title || '',
        });
        row.addEventListener('click', function (ev) { ev.stopPropagation(); close(); it.onclick(); });
        menu.appendChild(row);
      });
      menu.style.display = '';
      btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onDocKey, true);
    });
    return dd;
  }

  function renderSelectionSaves(node) {
    var tableWrap = el('div', { class: 'otk-card', style: 'padding:0' }, [el('h3', { style: 'padding:12px 16px 0', text: 'Мои подборки' })]);
    var host = el('div', { 'data-role': 'saves-table' });
    tableWrap.appendChild(host);
    node.appendChild(tableWrap);
    drawSavesTable(host);
  }

  // Э2.1–Э2.7: таблица-библиотека, строки 44px, поиск/сортировка клиентские
  function drawSavesTable(host) {
    host.textContent = '';
    var sels = (S.state && S.state.selections) || [];
    var query = String(S.savesQuery || '').trim().toLowerCase();
    if (query) {
      sels = sels.filter(function (s) {
        return ((s.name || '') + ' ' + (s.question_text || '')).toLowerCase().indexOf(query) !== -1;
      });
    }
    var sorted = sels.slice();
    if (S.savesSort === 'name') {
      sorted.sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || ''), 'ru'); });
    } else if (S.savesSort === 'updated') {
      sorted.sort(function (a, b) { return String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')); });
    } else { // run: по последнему выпуску desc, без прогонов — в конец
      sorted.sort(function (a, b) {
        var ra = a.last_run ? a.last_run.id : -1, rb = b.last_run ? b.last_run.id : -1;
        return rb - ra;
      });
    }
    if (!sels.length) {
      host.appendChild(el('div', { class: 'otk-empty', style: 'padding:18px' }, [
        el('div', { text: query ? 'По запросу ничего не нашлось.' : 'Подборок ещё нет. Соберите срез в конструкторе — и сохраните его как подборку.' }),
        !query ? el('button', {
          type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', style: 'margin-top:8px', text: 'Конструктор →',
          onclick: function () { S.selSubtab = 'build'; saveUiState(); renderScreen(); },
        }) : null,
      ].filter(Boolean)));
      return;
    }

    var tbody = el('tbody');
    sorted.forEach(function (sel) {
      var tr = el('tr', { class: 'is-clickable', 'data-sel-id': String(sel.id) });
      // Название
      tr.appendChild(el('td', { class: 'otk-cell-strong' }, [el('span', { text: sel.name })]));
      // Зачем
      tr.appendChild(el('td', {
        class: 'otk-cell-why otk-cell-muted', text: sel.question_text || '—', title: sel.question_text || '',
      }));
      // Правила-сводка
      tr.appendChild(el('td', { class: 'otk-cell-rules otk-cell-muted', text: paramSummary(sel.params), title: paramSummary(sel.params) }));
      // Последний выпуск (E2.2): дата + N + Δ либо честное «—»
      var runTd = el('td', { class: 'otk-cell-run' });
      if (sel.last_run) {
        runTd.appendChild(el('span', {}, [
          el('span', { text: fmtDateShort(sel.last_run.run_date) + ' · ' + fmtInt(sel.last_run.matched_count) }),
          sel.prev_matched_count != null && sel.prev_matched_count !== undefined
            ? deltaArrow(sel.last_run.matched_count - sel.prev_matched_count, sel.prev_matched_count)
            : el('span', { class: 'otk-cell-muted', text: ' · —' }),
        ]));
      } else {
        runTd.appendChild(el('span', { class: 'otk-cell-muted', text: '— ещё не запускался', title: 'Прогонов не было — запустите первый, чтобы увидеть тренд' }));
      }
      tr.appendChild(runTd);
      // Действия: главная кнопка «Повторить прогон» + «⋯» (E2.1/E2.4)
      var runBtnWrap = el('span', { style: 'display:inline-flex;align-items:center;gap:8px' });
      var actTd = el('td', {});
      runBtnWrap.appendChild(savesRunButton(sel, actTd));
      runBtnWrap.appendChild(mkActionMenu([
        { label: 'Превью', title: 'Попали/за бортом с кнопками правки отбора', onclick: function () {
          apiGet('/api/selections/' + sel.id + '/preview').then(function (p) {
            openPreviewModal(p, { forSelection: sel.id, overrides: sel.overrides || { include: [], exclude: [] } });
          }).catch(function (err) { toast(err.message); });
        } },
        { label: 'Темы', title: 'Автокластеризация тем совпавших отзывов', onclick: function () { openThemesModal(sel.id, sel.name); } },
        { label: 'Изменить рецепт', title: 'Открыть правила в конструкторе', onclick: function () { editRecipe(sel); } },
        { sep: true },
        { label: 'Удалить…', danger: true, title: 'Удалить подборку со всеми прогонами (необратимо)', onclick: function () { openDeleteSelectionModal(sel); } },
      ]));
      actTd.appendChild(runBtnWrap);
      tr.appendChild(actTd);

      tr.addEventListener('click', function (e) {
        if (e.target.closest('button,a,input,label')) return;
        openSavesDetail(tbody, sel, tr.classList.contains('is-selected'));
      });
      tbody.appendChild(tr);
    });

    host.appendChild(el('div', { class: 'otk-table-wrap' }, [el('table', { class: 'otk-table otk-table--saves' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'Название' }), el('th', { text: 'Зачем' }), el('th', { text: 'Правила' }),
        el('th', { text: 'Последний выпуск' }), el('th', { text: 'Действия' }),
      ])]),
      tbody,
    ])]));
  }

  function deltaArrow(diff, prev) {
    if (prev > 0 && diff === 0) return el('span', { class: 'otk-cell-muted', text: ' · ±0%' });
    var pct = prev > 0 ? Math.round(100 * diff / prev) + '%' : (diff > 0 ? '+' + diff : String(diff));
    var up = diff > 0, same = diff === 0;
    return el('span', {
      style: 'color:' + (same ? 'var(--muted)' : up ? 'var(--green)' : 'var(--red)'),
      text: ' · ' + (same ? '±0%' : (up ? '↑' : '↓') + (diff < 0 ? pct.replace('-', '') : pct)),
    });
  }

  // Э2.3: раскрытие деталей под строкой (otk-reveal 220ms, паттерн «Отзывов»)
  var runsFocusSel = null; // sel.id, если раскрытие нужно сразу с блоком прогонов
  function openSavesDetail(tbody, sel, needClose, focusRuns) {
    var tr = tbody.querySelector('tr[data-sel-id="' + sel.id + '"]');
    if (!tr) return;
    var existing = tbody.querySelector('tr[data-detail-for="' + sel.id + '"]');
    if (existing || needClose) {
      if (existing) existing.remove();
      tr.classList.remove('is-selected');
      return;
    }
    runsFocusSel = null;
    if (focusRuns) runsFocusSel = sel.id;
    tbody.querySelectorAll('tr[data-detail-row]').forEach(function (x) { x.remove(); });
    tbody.querySelectorAll('tr.is-selected').forEach(function (x) { x.classList.remove('is-selected'); });
    tr.classList.add('is-selected');
    var reveal = el('div', { class: 'otk-reveal' });
    var inner = el('div', {});
    reveal.appendChild(inner);
    inner.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:120px' }));
    var detail = el('tr', { 'data-detail-row': '1', 'data-detail-for': String(sel.id) }, [
      el('td', { colspan: '5', style: 'padding:10px 16px 16px' }, [reveal]),
    ]);
    tr.after(detail);
    requestAnimationFrame(function () {
      reveal.classList.add('is-open');
      inner.textContent = '';
      inner.appendChild(recipeCard(sel));
      detail.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  // Э4.5: карточка рецепта — шапка → прогресс → визитка последнего выпуска →
  // авто-diff («последний vs предыдущий») → лента выпусков → ручной A/B.
  function recipeCard(sel) {
    var card = el('div', { class: 'otk-card', style: 'padding:14px 18px', 'data-role': 'recipe-card' });
    var p = sel.params || {};
    // шапка: имя + зачем + сводка правил + «⋯»
    var chips = el('span', { class: 'otk-chipbar', style: 'margin:6px 0 10px' });
    [['приложения', (p.apps || []).map(appName).join(', ')], ['сторы', (p.stores || []).length ? p.stores.map(storeName).join(', ') : 'все'], ['период', p.dateFrom ? fmtDate(p.dateFrom) + ' – ' + (p.dateTo ? fmtDate(p.dateTo) : '…') : 'всё время']]
      .forEach(function (c) { chips.appendChild(el('span', { class: 'otk-chip', style: 'cursor:default', text: c[0] + ': ' + c[1] })); });
    card.appendChild(el('div', { class: 'otk-flex-between' }, [
      el('div', {}, [
        el('b', { text: sel.name }),
        el('div', { class: 'otk-cell-muted otk-clamp-1', text: sel.question_text || '' }),
      ]),
      mkActionMenu([
        { label: 'Превью', onclick: function () {
          apiGet('/api/selections/' + sel.id + '/preview').then(function (pv) {
            openPreviewModal(pv, { forSelection: sel.id, overrides: sel.overrides || { include: [], exclude: [] } });
          }).catch(function (err) { toast(err.message); });
        } },
        { label: 'Изменить рецепт', onclick: function () { editRecipe(sel); } },
        { label: 'Удалить…', danger: true, onclick: function () { openDeleteSelectionModal(sel); } },
      ]),
    ]));
    card.appendChild(chips);

    // прогресс + результаты прогона (в одну зону: пока идёт — статус-строка)
    var runHost = el('div', { 'data-role': 'recipe-run-host' });
    card.appendChild(runHost);

    // визитка последнего выпуска + авто-diff + лента
    var releaseHost = el('div', {});
    releaseHost.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:150px' }));
    card.appendChild(releaseHost);

    apiGet('/api/selections/' + sel.id + '/runs').then(function (r) {
      var runs = r.runs || [];
      releaseHost.textContent = '';
      if (!runs.length) {
        releaseHost.appendChild(el('div', { class: 'otk-empty', style: 'padding:12px', text: 'Прогонов ещё не было — запустите первый: «Повторить прогон».' }));
        return;
      }
      releaseHost.appendChild(runAnswerCard(runs[0], runs[1] || null, sel));
      releaseHost.appendChild(autoDiffBlock(sel, runs));
      releaseHost.appendChild(runsTape(sel, runs));
    }).catch(function (err) { releaseHost.textContent = ''; releaseHost.appendChild(errNote(err.message)); });

    return card;
  }

  // Э4.2:ETA-прогресс строки + визитка по завершении (общий для строки и карточки)
  function savesRunButton(sel, statusHost) {
    var btn = el('button', { type: 'button', class: 'otk-btn otk-btn-small', text: sel.last_run ? 'Повторить прогон' : 'Запустить прогон' });
    btn.addEventListener('click', function () {
      btn.disabled = true; btn.textContent = 'Ставлю джобу…';
      if (statusHost) statusHost.appendChild(el('div', { class: 'otk-note', role: 'status', 'data-role': 'run-status-' + sel.id }));
      apiSend('POST', '/api/jobs', { type: 'selection_run', payload: { selection_id: sel.id }, origin: 'dashboard' }).then(function (j) {
        markJobLocal(j.job_id); // fix5 Ф1 №7: эталонный прогон-флоу — свой ин-плейс финал, watcher не дублирует
        toast('Прогон запущен (джоба №' + j.job_id + ')');
        btn.textContent = 'Прогон идёт…';
        var host = null;
        var recipe = $('tr[data-detail-for="' + sel.id + '"] [data-role="recipe-run-host"]');
        if (recipe) host = recipe;
        else if (statusHost) host = statusHost.querySelector('[data-role="run-status-' + sel.id + '"]');
        if (host) startRunWatch(sel, j.job_id, host, btn);
      }).catch(function (err) {
        btn.disabled = false; btn.textContent = sel.last_run ? 'Повторить прогон' : 'Запустить прогон';
        toast('Прогон не запущен: ' + err.message);
      });
    });
    return btn;
  }

  function startRunWatch(sel, jobId, host, btn) {
    host.textContent = '';
    var line = el('div', { class: 'otk-note', role: 'status', style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' });
    line.appendChild(el('span', { text: 'Джоба #' + jobId + ': в очереди…' }));
    host.appendChild(line);
    pollJob(jobId, function (job) {
      if (job.status === 'failed') {
        host.textContent = '';
        host.appendChild(el('div', { class: 'otk-note err', role: 'status', text: 'Прогон упал: ' + (job.error || 'ошибка') }));
        if (btn) { btn.disabled = false; btn.textContent = 'Повторить прогон'; }
        return;
      }
      if (job.status === 'cancelled') {
        host.textContent = '';
        host.appendChild(el('div', { class: 'otk-note', role: 'status', text: 'Прогон отменён.' }));
        if (btn) { btn.disabled = false; btn.textContent = 'Повторить прогон'; }
        return;
      }
      // done: визитка свежего выпуска (Э4.1) — тем же рендерером, что «Спросить»
      apiGet('/api/selections/' + sel.id + '/runs').then(function (r) {
        var runs = r.runs || [];
        if (!runs.length) { host.textContent = ''; host.appendChild(el('div', { class: 'otk-note err', text: 'Прогон завершён, но run не найден.' })); return; }
        host.textContent = '';
        host.appendChild(runAnswerCard(runs[0], runs[1] || null, sel));
        host.appendChild(autoDiffBlock(sel, runs));
        toast('Прогон завершён: ' + fmtInt(runs[0].matched_count) + ' найдено');
        refreshSelections().then(function () {
          var tableHost = $('#otk-screen-selection [data-role="saves-table"]');
          if (tableHost) drawSavesTable(tableHost);
        });
      }).catch(function (err) { host.textContent = ''; host.appendChild(errNote(err.message)); });
      if (btn) { btn.disabled = false; btn.textContent = 'Повторить прогон'; }
    }, function (job) {
      var p = job.progress_total ? Math.round(100 * (job.progress_done || 0) / job.progress_total) + '%' : 'работа…';
      line.textContent = '';
      line.appendChild(el('span', { text: 'Джоба #' + jobId + ': ' + job.status + ', ' + (job.progress_total ? fmtInt(job.progress_done || 0) + '/' + fmtInt(job.progress_total) + ' · ' + p : p) }));
      var eta = jobEta(job); // Э4.2: ETA по темпу, одна формула с панелью работ
      if (eta) line.appendChild(el('span', { class: 'otk-pill muted', title: 'Оценка по темпу прогресса', text: '≈ ' + eta }));
      if (job.error) line.appendChild(el('span', { class: 'otk-cell-muted', text: ' — ' + job.error }));
    });
  }

  // Э4.1: визитка прогона — общий рендерер renderAnswerCard, Δ из пары прогонов
  function runAnswerCard(run, prevRun, sel) {
    var quotedPromise = apiGet('/api/runs/' + run.id + '/quotes?limit=3').catch(function () { return { quotes: [] }; });
    var themesPromise = apiGet('/api/selections/' + sel.id + '/themes?run_id=' + run.id + '&limit=3').catch(function () { return { clusters: [] }; });

    return el('div', { 'data-role': 'run-answer' }, [
      el('div', { class: 'otk-cell-muted', style: 'font-size:0.75rem;margin-bottom:6px', text: 'Последний выпуск: прогон #' + run.id + ' · ' + fmtTime(run.run_date) }),
      renderAnswerCardProxy(sel, run, prevRun, themesPromise, quotedPromise),
    ]);
  }

  // config-сборщик: сначала 3 цитаты (link “все N цитат” покажет полный список)
  function renderAnswerCardProxy(sel, run, prevRun, themesPromise, quotesPromise) {
    var holder = el('div', {});
    holder.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:120px' }));
    quotesPromise.then(function (qq) {
      var arr = Array.isArray(qq) ? qq : (qq.quotes || []);
      var quotes = arr.slice(0, 3).map(function (x) {
        return {
          full: x.quote || x.text || '',
          rating: null,
          meta: appName(x.app_key || (x.review && x.review.app_key)) + (x.review_date || (x.review && x.review.review_date) ? ' · ' + fmtDate(x.review_date || (x.review && x.review.review_date)) : ''),
          url: x.review_url || (x.review && x.review.review_url) || null,
        };
      });
      var allQuotesBtn = el('button', {
        type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small',
        text: 'все ' + fmtInt(run.matched_count) + ' цитат →',
        title: 'Полный список цитат прогона',
      });
      var allHost = el('div', {});
      allQuotesBtn.addEventListener('click', function () {
        allHost.textContent = '';
        allHost.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:20px' }));
        apiGet('/api/runs/' + run.id + '/quotes?limit=15').then(function (full) {
          var list = Array.isArray(full) ? full : (full.quotes || []);
          allHost.textContent = '';
          if (!list.length) { allHost.appendChild(el('div', { class: 'otk-empty', text: 'Цитат нет (этап цитат мог быть пропущен).' })); return; }
          list.forEach(function (q) {
            allHost.appendChild(el('div', { class: 'otk-quote' }, [
              el('div', { text: '«' + (q.quote || q.text || '') + '»' }),
              el('div', { class: 'otk-quote-meta' }, [
                el('span', { text: appName(q.app_key || (q.review && q.review.app_key)) || '' }),
                el('span', { text: fmtDate(q.review_date || (q.review && q.review.review_date)) }),
                (q.review_url || (q.review && q.review.review_url)) ? el('a', { href: q.review_url || (q.review && q.review.review_url), target: '_blank', rel: 'noopener', text: 'оригинал ↗' }) : null,
              ]),
            ]));
          });
        }).catch(function (err) { allHost.textContent = ''; allHost.appendChild(errNote(err.message)); });
      });

      var deltaCfg = prevRun && prevRun.matched_count != null
        ? { value: run.matched_count - prevRun.matched_count, pct: prevRun.matched_count > 0 ? (run.matched_count - prevRun.matched_count) / prevRun.matched_count : null, sub: 'к прогону #' + prevRun.id + ' (' + fmtInt(prevRun.matched_count) + ')' }
        : { none: true, sub: 'нет прошлого прогона — запустите повторный, чтобы увидеть тренд' };

      var md = buildRunSummary(sel, run, quotes, deltaCfg);
      holder.textContent = '';
      holder.appendChild(renderAnswerCard({
        title: sel.name,
        area: ['прогон #' + run.id, 'просмотрено ' + fmtInt(run.scanned_count), fmtTime(run.run_date)],
        matched: run.matched_count,
        scanned: run.scanned_count,
        nodata: false,
        denom: run.scanned_count, denomLabel: 'просмотренных областью правил',
        delta: deltaCfg,
        themesPromise: themesPromise,
        quotes: quotes,
        copyMd: md,
        actions: [allQuotesBtn],
        footer: [mkReportButton(run)],
      }));
      holder.appendChild(allHost);
    });
    return holder;
  }

  // E4.5: «Отчёт» остаётся КНОПКОЙ (решение владельца, E4.4)
  function mkReportButton(run) {
    var reportBtn = el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Отчёт' });
    var reportLine = el('span', { class: 'otk-cell-muted', role: 'status' });
    reportBtn.addEventListener('click', function () {
      reportBtn.disabled = true; reportLine.textContent = 'Формирую отчёт…';
      apiSend('POST', '/api/jobs', { type: 'report', payload: { run_id: run.id }, origin: 'dashboard' }).then(function (j) {
        markJobLocal(j.job_id); // fix5 Ф1 №8: финал-тост локально (ин-плейс строка + toast), watcher не дублирует
        toast('Отчёт формируется (джоба №' + j.job_id + ')');
        pollJob(j.job_id, function (job) {
          reportBtn.disabled = false;
          if (job.status === 'failed') { reportLine.textContent = 'Отчёт упал: ' + (job.error || ''); toast('Операция не удалась: ' + humanJobError(job)); return; }
          if (job.status === 'cancelled') { reportLine.textContent = 'Отчёт отменён.'; return; }
          apiGet('/api/runs/' + run.id).then(function (rr) {
            var rp = (rr.run && rr.run.report_path) || 'otklik/reports/';
            reportLine.textContent = '✔ Отчёт сформирован: ' + rp;
            toast('Отчёт сформирован: ' + rp, 4200);
          }).catch(function () { reportLine.textContent = '✔ Отчёт сформирован.'; });
        }, function (job) { reportLine.textContent = 'Отчёт: ' + job.status + '…'; });
      }).catch(function (err) { reportBtn.disabled = false; reportLine.textContent = ' '; toast('Отчёт не запущен: ' + err.message); });
    });
    var wrap = el('span');
    wrap.appendChild(reportBtn);
    wrap.appendChild(reportLine);
    return wrap;
  }

  function buildRunSummary(sel, run, quotes, deltaCfg) {
    var lines = [];
    lines.push('Подборка: «' + sel.name + '» — прогон #' + run.id + ' (' + fmtTime(run.run_date) + ')');
    lines.push('Найдено: ' + fmtInt(run.matched_count) + ' из ' + fmtInt(run.scanned_count) + ' просмотренных' + (run.scanned_count ? ' (' + fmtPct(run.matched_count / run.scanned_count) + ')' : ''));
    if (deltaCfg && !deltaCfg.none) {
      lines.push('Δ: ' + (deltaCfg.pct != null ? (deltaCfg.value >= 0 ? '+' : '') + Math.round(deltaCfg.pct * 100) + '%' : (deltaCfg.value >= 0 ? '+' : '') + fmtInt(deltaCfg.value)) + ' ' + deltaCfg.sub);
    }
    lines.push('Правила: ' + paramSummary(sel.params));
    if ((sel.params && sel.params.question_keys || []).length) lines.push('Вопросы: ' + sel.params.question_keys.join(', '));
    if (quotes.length) {
      lines.push('Цитаты:');
      quotes.forEach(function (x) { lines.push('— «' + x.full + '»' + (x.meta ? ' (' + x.meta + ')' : '')); });
    }
    return lines.join('\n');
  }

  // Э4.3: авто-diff «последний vs предыдущий» со сводкой-предложением и
  // amber-баннером при params_match=false (C4); null-снапшот — честная пометка.
  function autoDiffBlock(sel, runs) {
    var wrap = el('div', { class: 'otk-card otk-diff-auto', style: 'margin-top:12px' });
    if (runs.length < 2) {
      wrap.appendChild(el('div', { class: 'otk-cell-muted', style: 'padding:4px 0', text: 'Один прогон — сравнивать не с чем. Второй прогон даст тренд.' }));
      return wrap;
    }
    wrap.appendChild(el('h4', { style: 'margin:0 0 8px', text: 'Сравнение с предыдущим выпуском (прогон #' + runs[1].id + ' → #' + runs[0].id + ')' }));
    var host = el('div', {});
    host.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:60px' }));
    wrap.appendChild(host);
    apiGet('/api/diff?runA=' + runs[1].id + '&runB=' + runs[0].id).then(function (d) {
      host.textContent = '';
      // снапшоты правил (С4): честный amber / null-пометка
      if (d.params_match === false) {
        var diffLines = paramsDiffLines(d.params_a, d.params_b);
        var banner = el('div', { class: 'otk-note warn', style: 'margin-bottom:10px' }, [
          el('div', { text: '⚠ Правила изменились между прогонами. Δ может отражать смену правил, а не реальность:' }),
        ].concat(diffLines.map(function (l) { return el('div', { style: 'font-size:0.75rem', text: '— ' + l }); })));
        host.appendChild(banner);
      } else if (d.params_match === null) {
        host.appendChild(el('div', { class: 'otk-note', style: 'margin-bottom:10px', text: 'Снапшота правил нет (прогон до обновления) — сравнение без гарантии.' }));
      }
      // сводка-предложение (PM §3-P2): темы new/gone/recurring + отзывы
      var themes = d.themes || [];
      var nNew = themes.filter(function (t) { return t.status === 'new'; }).length;
      var nGone = themes.filter(function (t) { return t.status === 'gone'; }).length;
      var nRec = themes.filter(function (t) { return t.recurring; }).length;
      var asCount = function (v) { return Array.isArray(v) ? v.length : (v || 0); };
      host.appendChild(el('div', { style: 'font-size:0.86rem;margin-bottom:8px' }, [
        el('b', { text: fmtInt(nNew) + ' новых ' + pluralThemes(nNew, 'тема', 'темы', 'тем') }),
        el('span', { text: ', ' + fmtInt(nGone) + ' исчезл' + (nGone === 1 ? 'а' : 'о/и') + ', ' + fmtInt(nRec) + ' повторя' + (nRec === 1 ? 'ется' : 'ются') }),
        el('span', { class: 'otk-cell-muted', text: ' · отзывов: ' + fmtInt(asCount(d.onlyB)) + ' новых, ' + fmtInt(asCount(d.both)) + ' повторяются' }),
      ]));
      // новые темы — крупно сверху; повтор — свёрнутой группой (DES §4.2)
      var newThemes = themes.filter(function (t) { return t.status === 'new'; });
      if (newThemes.length) {
        host.appendChild(el('h4', { style: 'margin:8px 0 4px;font-size:0.8rem', text: 'Новые темы' }));
        var bars = el('div', { class: 'otk-bars', style: 'max-width:560px' });
        var max = Math.max.apply(null, newThemes.map(function (t) { return t.countB; }));
        newThemes.forEach(function (t) {
          bars.appendChild(distBarRow((t.question_key || '') + (t.item_key && t.item_key !== t.question_key ? ' · ' + t.item_key : ''), t.countB, max));
        });
        host.appendChild(bars);
      }
      if (nRec) {
        var recHost = el('div', { class: 'otk-reveal' });
        var recInner = el('div', {});
        recHost.appendChild(recInner);
        var recToggle = el('button', {
          type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', style: 'margin-top:8px',
          text: fmtInt(nRec) + ' повторяющихся тем →',
        });
        recToggle.addEventListener('click', function () {
          var open = recHost.classList.toggle('is-open');
          recToggle.textContent = open ? ('свернуть повторяющиеся ↑') : (fmtInt(nRec) + ' повторяющихся тем →');
          if (open && !recInner.childNodes.length) {
            // расширенные данные: полная diff-таблица статусов (может beyond themes count)
            apiGet('/api/diff?runA=' + runs[1].id + '&runB=' + runs[0].id).then(function (d2) {
              recInner.appendChild(diffCardTable(d2, runs[1].id, runs[0].id));
            }).catch(function (err) { recInner.appendChild(errNote(err.message)); });
          }
        });
        host.appendChild(recToggle);
        host.appendChild(recHost);
      }
    }).catch(function (err) { host.textContent = ''; host.appendChild(errNote(err.message)); });
    return wrap;
  }

  function pluralThemes(n, one, few, many) {
    return (n % 10 === 1 && n % 100 !== 11) ? one : ((n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) ? few : many);
  }

  // построчный diff params двух снапшотов (фильтрация/сравнение — в UI, С4-контракт)
  function paramsDiffLines(a, b) {
    var out = [];
    if (!a || !b) return ['снапшот правил отсутствует у одного из прогонов'];
    var pair = function (label, va, vb) {
      if (JSON.stringify(va) !== JSON.stringify(vb)) out.push(label + ': ' + fmtDiffVal(va) + ' → ' + fmtDiffVal(vb));
    };
    pair('период', a.dateFrom && a.dateTo ? a.dateFrom + '…' + a.dateTo : (a.dateFrom ? 'с ' + a.dateFrom : (a.dateTo ? 'до ' + a.dateTo : 'всё время')),
      b.dateFrom && b.dateTo ? b.dateFrom + '…' + b.dateTo : (b.dateFrom ? 'с ' + b.dateFrom : (b.dateTo ? 'до ' + b.dateTo : 'всё время')));
    pair('приложения', a.apps, b.apps);
    pair('сторы', a.stores, b.stores);
    pair('вопросы', ((a.questions || []).map(function (x) { return a.question_keys && a.question_keys[a.questions.indexOf(x)] || x; })), ((b.questions || []).map(function (x) { return b.question_keys && b.question_keys[b.questions.indexOf(x)] || x; })));
    pair('значения', a.question_values, b.question_values);
    pair('серьёзность', a.question_scores, b.question_scores);
    pair('ключевые слова', a.keywords, b.keywords);
    pair('режим совпадения', a.match, b.match);
    pair('оценки', a.ratings, b.ratings);
    return out.length ? out : ['есть неявные отличия в правилах'];
  }
  function fmtDiffVal(v) {
    if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
    if (v && typeof v === 'object') return JSON.stringify(v);
    return (v == null || v === '') ? '—' : String(v);
  }

  // лента выпусков + ручной A/B в «расширенном» (E4.3/E4.5)
  function runsTape(sel, runs) {
    var wrap = el('div', { style: 'margin-top:10px' });
    var list = runs.slice(0, 5);
    var tape = el('div', { class: 'otk-stack', style: 'gap:2px' });
    list.forEach(function (run, i) {
      var prev = runs[i + 1];
      tape.appendChild(el('div', { class: 'otk-cell-muted', style: 'font-size:0.78rem;display:flex;gap:10px;flex-wrap:wrap' }, [
        el('span', { text: '№' + run.id + ' · ' + fmtTime(run.run_date) + ' · ' + fmtInt(run.matched_count) + ' найдено' }),
        prev ? deltaArrow(run.matched_count - prev.matched_count, prev.matched_count) : null,
        run.report_path ? el('a', { href: '/' + String(run.report_path).replace(/^\/+/, ''), target: '_blank', rel: 'noopener', text: 'отчёт ↗' }) : null,
      ]));
    });
    wrap.appendChild(tape);
    var extBtn = el('button', {
      type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', style: 'margin-top:8px',
      text: 'все прогоны (' + runs.length + ') →', title: 'Расширенный режим: таблица прогонов и ручной выбор A/B для diff',
    });
    var extHost = el('div', { class: 'otk-reveal' });
    var extInner = el('div', {});
    extHost.appendChild(extInner);
    function openExt() {
      extHost.classList.add('is-open');
      extBtn.textContent = 'свернуть прогоны ↑';
      if (!extInner.childNodes.length) extInner.appendChild(drawRunsAB(sel, runs));
    }
    extBtn.addEventListener('click', function () {
      var open = extHost.classList.toggle('is-open');
      extBtn.textContent = open ? 'свернуть прогоны ↑' : 'все прогоны (' + runs.length + ') →';
      if (open && !extInner.childNodes.length) extInner.appendChild(drawRunsAB(sel, runs));
    });
    wrap.appendChild(extBtn);
    wrap.appendChild(extHost);
    if (runsFocusSel === sel.id) { runsFocusSel = null; openExt(); extBtn.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    return wrap;
  }

  // ручной A/B: существующая радио-таблица+DIFF (fix3-код 3020–3070, перенесена)
  function drawRunsAB(sel, runs) {
    var panel = el('div', { class: 'otk-card', style: 'margin-top:8px' });
    panel.appendChild(el('h4', { text: 'Прогоны «' + sel.name + '»' }));
    var tbl = el('table', { class: 'otk-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'A' }), el('th', { text: 'B' }), el('th', { text: 'Прогон' }),
        el('th', { class: 'num', text: 'Найдено' }), el('th', { class: 'num', text: 'Просмотрено' }), el('th', { text: 'Дата' }),
      ])]),
      el('tbody', {}, runs.slice(0, 12).map(function (run) {
        var rbA = el('input', { type: 'radio', name: 'otk-diff-a', value: run.id, 'aria-label': 'Прогон ' + run.id + ' — A' });
        var rbB = el('input', { type: 'radio', name: 'otk-diff-b', value: run.id, 'aria-label': 'Прогон ' + run.id + ' — B' });
        if (runs.length >= 2) {
          if (run.id === runs[0].id) rbB.checked = true;
          if (run.id === runs[1].id) rbA.checked = true;
        }
        var tr = el('tr', {}, [
          el('td', {}, [rbA]), el('td', {}, [rbB]),
          el('td', { class: 'otk-cell-strong', text: '#' + run.id }),
          el('td', { class: 'num', text: fmtInt(run.matched_count) }),
          el('td', { class: 'num', text: fmtInt(run.scanned_count) }),
          el('td', { class: 'otk-cell-muted', text: fmtTime(run.run_date) }),
        ]);
        // клик по строке не должен мешать радио-выбору A/B
        return tr;
      })),
    ]);
    panel.appendChild(el('div', { class: 'otk-table-wrap' }, [tbl]));
    var diffHost = el('div', { class: 'otk-stack', style: 'width:100%' });
    var diffBtn = el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', style: 'margin-top:10px', text: 'DIFF выбранных прогонов' });
    diffBtn.addEventListener('click', function () {
      var a = (panel.querySelector('input[name="otk-diff-a"]:checked') || {}).value;
      var b = (panel.querySelector('input[name="otk-diff-b"]:checked') || {}).value;
      if (!a || !b || a === b) { diffHost.textContent = ''; diffHost.appendChild(el('div', { class: 'otk-note warn', text: 'Выберите два разных прогона.' })); return; }
      diffHost.textContent = '';
      diffHost.appendChild(el('div', { class: 'otk-skeleton' }));
      apiGet('/api/diff?runA=' + a + '&runB=' + b).then(function (d) {
        diffHost.textContent = '';
        diffHost.appendChild(diffCard(d, a, b));
      }).catch(function (err) { diffHost.textContent = ''; diffHost.appendChild(errNote(err.message)); });
    });
    panel.appendChild(diffBtn);
    panel.appendChild(diffHost);
    return panel;
  }

  // diff-таблица тем (повтор внутри авто-сравнения): статусы new/gone/…
  function diffCardTable(d, a, b) {
    var c = el('div', {});
    var themes = d.themes || [];
    if (!themes.length) { c.appendChild(el('div', { class: 'otk-empty', text: 'Темы diff не найдены.' })); return c; }
    var pillMap = { new: 'ok', gone: 'err', grew: 'wait', fell: 'wait', same: 'muted' };
    c.appendChild(el('div', { class: 'otk-table-wrap' }, [el('table', { class: 'otk-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'Тема' }), el('th', { class: 'num', text: 'A' }), el('th', { class: 'num', text: 'B' }),
        el('th', { class: 'num', text: 'Δ' }), el('th', { text: 'Статус' }), el('th', { text: 'Повтор' }),
      ])]),
      el('tbody', {}, themes.map(function (t) {
        var delta = (t.countB != null && t.countA != null) ? (t.countB - t.countA) : t.delta;
        return el('tr', {}, [
          el('td', { class: 'otk-cell-strong', text: (t.question_key || '') + (t.item_key && t.item_key !== t.question_key ? ' · ' + t.item_key : '') }),
          el('td', { class: 'num', text: fmtInt(t.countA) }),
          el('td', { class: 'num', text: fmtInt(t.countB) }),
          el('td', { class: 'num', text: (delta > 0 ? '+' : '') + fmtInt(delta) }),
          el('td', {}, [el('span', { class: 'otk-pill ' + (pillMap[t.status] || 'muted'), text: t.status_ru || t.status || '' })]),
          el('td', { class: 'otk-cell-muted', text: t.recurring ? 'да' : 'нет' }),
        ]);
      })),
    ])]));
    return c;
  }

  // Э2.5: удаление с confirm-модалкой (DELETE /api/selections/:id — С2)
  function openDeleteSelectionModal(sel) {
    if (document.querySelector('.otk-modal-backdrop')) return;
    var backdrop = el('div', { class: 'otk-modal-backdrop' });
    var modal = el('div', { class: 'otk-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Удаление подборки' });
    backdrop.appendChild(modal);
    function close() { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });

    var note = el('div', { class: 'otk-cell-muted', style: 'min-height:20px', role: 'status', text: 'Считаю прогоны…' });
    modal.appendChild(el('h3', { text: 'Удалить подборку?' }));
    modal.appendChild(el('p', { class: 'otk-card-hint', text: '«' + sel.name + '» — ' + paramSummary(sel.params) }));
    var runsLine = el('p', { class: 'otk-card-hint' });
    modal.appendChild(runsLine);
    modal.appendChild(note);
    var delBtn = el('button', { type: 'button', class: 'otk-btn otk-btn-danger', text: 'Удалить', disabled: 'disabled' });
    delBtn.addEventListener('click', function () {
      delBtn.disabled = true; note.textContent = 'Удаляю…';
      apiSend('DELETE', '/api/selections/' + sel.id, {}).then(function () {
        close();
        toast('Подборка «' + sel.name + '» удалена');
        reloadState().then(renderScreen);
      }).catch(function (err) { note.textContent = 'Не удалось удалить: ' + err.message; delBtn.disabled = false; });
    });
    modal.appendChild(el('div', { class: 'otk-flex-between', style: 'margin-top:14px' }, [
      el('button', { type: 'button', class: 'otk-btn otk-btn-secondary', text: 'Отмена', onclick: close }),
      delBtn,
    ]));
    document.body.appendChild(backdrop);
    apiGet('/api/selections/' + sel.id + '/runs').then(function (r) {
      var n = (r.runs || []).length;
      runsLine.textContent = 'Вместе с ней удалятся прогоны (' + n + ') и их цитаты. Действие необратимо.';
      delBtn.disabled = false;
      note.textContent = '';
    }).catch(function () { runsLine.textContent = 'Вместе с ней удалятся прогоны и цитаты. Действие необратимо.'; delBtn.disabled = false; note.textContent = ''; });
  }


  function renderSelectionBuild(node) {
    // никаких дефолтных вопросов: пользователь сам выбирает, что ему интересно.
    // Превью с пустым набором честно попросит выбрать хотя бы один вопрос.

    // --- конструктор: только правила отбора. Название и «что ищем и зачем»
    // пользователь наполняет ТОЛЬКО при записи подборки — в модалке после
    // нажатия «Сохранить подборку». Для разового просмотра (Предпросмотр)
    // они не нужны вовсе.
    var form = { ratings: new Set() };
    S._buildForm = form; // fix1: хук для пер-вкладочной зоны глобального бара («Оценки»)

    // fix3: правила отбора (вопросы, И/ИЛИ, значения, ключевые слова) переехали
    // в пер-вкладочную зону глобального бара. Здесь остаются только hosts и
    // замыкания-рисовальщики — бар строится после экрана и берёт их через
    // S._buildHooks (matchHost/valuesHost — элементы, живущие в баре).
    var matchHost = el('span', { class: 'otk-form-hint', style: 'display:flex;gap:6px;align-items:center;align-self:center' });
    var valuesHost = el('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;align-items:center;min-width:0' });

    var card = el('div', { class: 'otk-card' }, [
      el('h3', { text: 'Конструктор рецепта' }),
      el('p', { class: 'otk-card-hint', text: 'Правила отбора — в баре фильтров выше: вопросы, режим совпадения, значения, ключевые слова.' }),
    ]);
    node.appendChild(card);

    // fix4 Э3.3: мостик на «Вопросы → Разрезы» вместо удалённого разреза
    // (дублей нет: единственное место разреза — вкладка «Вопросы», S.questionId)
    var bridge = el('div', { style: 'margin:2px 0 8px' });
    function syncBridge() {
      bridge.textContent = '';
      var first = Array.from(S.selQuestionIds)[0];
      if (first == null) return;
      var qq = (S.state.questions || []).filter(function (x) { return x.id === first; })[0];
      bridge.appendChild(el('button', {
        type: 'button', class: 'otk-link', style: 'padding:4px 0;min-height:0;font-size:0.84rem',
        text: 'Посмотреть распределение ответов →',
        title: 'Разрез «' + ((qq && qq.title) || 'вопроса') + '» на вкладке «Вопросы»: сентимент, динамика, качество разметки',
        onclick: function () {
          S.tab = 'questions';
          S.questionsSubtab = 'slices';
          S.questionId = first;
          saveUiState();
          renderScreen();
        },
      }));
    }
    syncBridge();
    node.appendChild(bridge);

    // Режим совпадения вопросов: И (дефолт) / ИЛИ. Появляется, когда выбрано
    // 2+ вопроса — раньше семантика была скрытой ИЛИ, агенты её угадывали.
    var drawMatchMode = function () {
      matchHost.textContent = '';
      if (S.selQuestionIds.size < 2) return;
      var isAll = (S.selMatch || 'all') === 'all';
      matchHost.appendChild(el('span', { text: 'Совпадение вопросов: ' }));
      var mk = function (mode, label, on) {
        var b = el('button', {
          type: 'button',
          class: 'otk-btn otk-btn-small ' + (on ? 'otk-btn-primary' : 'otk-btn-secondary'),
          text: label,
        });
        b.onclick = function () { S.selMatch = mode; saveUiState(); drawMatchMode(); scheduleCount(); };
        return b;
      };
      matchHost.appendChild(mk('all', 'все (И)', isAll));
      matchHost.appendChild(mk('any', 'любой (ИЛИ)', !isAll));
      matchHost.appendChild(el('span', {
        class: 'otk-cell-muted', style: 'margin-left:6px',
        text: isAll ? 'отзыв должен сработать по каждому вопросу' : 'достаточно одного вопроса',
      }));
    };

    // Вопросы-выборы (сентимент и т.п.) отбирают по ВАРИАНТУ, score-вопросы
    // (severity) — по ПОРОГУ: «просто сентимент» или «просто серьёзность»
    // ничего не значит. Контролы появляются, когда в «Вопросах» выбран
    // соответствующий вопрос; скрываются — когда выбор снят. Для СВОИХ
    // (user) вопросов варианты — опциональное сужение по тональности темы,
    // вопрос работает и без них (через relevant).
    var VAR_NAMES = { negative: 'негатив', positive: 'позитив', mixed: 'смешанный', neutral: 'нейтральный' };
    function drawQuestionValueControls() {
      apiGet('/api/questions').then(function (data) {
        var selected = (data.questions || []).filter(function (q) { return S.selQuestionIds.has(q.id); });
        valuesHost.textContent = '';
        if (!selected.length) return;
        var hasChoice = function (q) { return (q.items || []).some(function (i) { return i.jev_type === 'choice'; }); };
        var hasScore = function (q) { return (q.items || []).some(function (i) { return i.jev_type === 'score'; }) && q.key !== 'sentiment'; };
        if (!selected.some(hasChoice) && !selected.some(hasScore)) return;
        valuesHost.appendChild(el('span', { class: 'otk-form-hint', text: 'Правила попадания:' }));
        selected.forEach(function (q) {
          // варианты choice-item'ов
          var variants = {};
          (q.items || []).forEach(function (i) {
            if (i.jev_type !== 'choice' || !i.criteria_json) return;
            var crit = i.criteria_json;
            try { crit = typeof crit === 'string' ? JSON.parse(crit) : crit; } catch (e) { return; }
            if (crit && typeof crit === 'object') variants = Object.assign(variants, crit);
          });
          var keys = Object.keys(variants);
          if (keys.length) {
            if (!S.selQuestionValues[q.id]) S.selQuestionValues[q.id] = new Set();
            valuesHost.appendChild(mkCheckDropdown(
              (q.layer === 'user' ? 'тон темы: ' : '') + q.title + ' — варианты', keys.map(function (k) {
                return { key: k, label: VAR_NAMES[k] || k, desc: variants[k] || '' };
              }),
              function (k) { return S.selQuestionValues[q.id].has(k); },
              function (k, on) { if (on) S.selQuestionValues[q.id].add(k); else S.selQuestionValues[q.id].delete(k); },
              function () { S.selQuestionValues[q.id].clear(); },
              function () { scheduleCount(); saveUiState(); }, { wide: true, showDesc: true })); // fix4 Э3.1: пересчёт счётчика
            if (q.layer === 'user') {
              valuesHost.appendChild(el('span', { class: 'otk-form-hint', text: '(пусто — без сужения по теме)' }));
            }
          }
          // порог score-item'ов (severity) — одиночный выбор, не чекбоксы.
          // fix1: нативный select → радио-дропдаун общего паттерна
          var scoreItems = (q.items || []).filter(function (i) { return i.jev_type === 'score'; });
          if (scoreItems.length) {
            var qid = q.id;
            var itemsFn = function () {
              return [
                { key: '__none__', label: q.title + ' — серьёзность: без правила', short: 'без правила' },
                { key: 1, label: '≥ minor — неудобство и хуже', short: '≥ minor' },
                { key: 2, label: '≥ major — важная функция недоступна', short: '≥ major' },
                { key: 3, label: '≥ blocker — пользоваться невозможно', short: '≥ blocker' },
              ];
            };
            valuesHost.appendChild(mkRadioDropdown('Серьёзность', itemsFn,
              function () {
                var v = S.selQuestionScores[qid];
                return v === undefined || v === null ? '__none__' : Number(v);
              },
              function (v) {
                if (v === '__none__') delete S.selQuestionScores[qid];
                else S.selQuestionScores[qid] = Number(v);
              },
              { noneText: 'без правила', offValue: '__none__', onChange: function () { scheduleCount(); saveUiState(); } }));
          }
        });
      }).catch(function () { /* контролы не критичны — молча */ });
    }
    S._buildHooks = { // fix3/fix4: связь бара с замыканиями экрана (бар строится после renderScreen)
      matchHost: matchHost, valuesHost: valuesHost,
      drawMatchMode: drawMatchMode,
      drawQuestionValueControls: drawQuestionValueControls,
      scheduleCount: function () { scheduleCount(); },
      syncBridge: syncBridge,
    };

    // --- действия конструктора ---
    var actions = el('div', { class: 'otk-flex-between', style: 'margin:14px 0 20px' });
    var previewBtn = el('button', { type: 'button', class: 'otk-btn otk-btn-secondary', text: 'Предпросмотр' });
    var saveBtn = el('button', { type: 'button', class: 'otk-btn', text: 'Сохранить подборку' });
    actions.appendChild(el('div', { style: 'display:flex;gap:10px;flex-wrap:wrap' }, [previewBtn, saveBtn]));
    var statusLine = el('span', { class: 'otk-cell-muted', role: 'status', text: '' });
    actions.appendChild(statusLine);
    node.appendChild(actions);

    // fix4 Э3.1: живой счётчик «Найдено: ~N» — preview без карточек
    // (POST /api/selection/preview {inLimit:0, outLimit:0} — правка С3),
    // debounce 600ms на любое изменение правил; невалидные правила — скрыт.
    var countEl = el('div', {
      class: 'otk-buildcount', role: 'status',
      style: 'font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;margin:-10px 0 16px;transition:opacity 180ms ease',
      'aria-live': 'polite',
    });
    node.appendChild(countEl);
    var countTimer = null;
    var countSeq = 0;
    function scheduleCount() {
      if (countTimer) clearTimeout(countTimer);
      countTimer = setTimeout(doCount, 600);
    }
    function doCount() {
      if (!S.selQuestionIds.size) { countEl.textContent = ''; countEl.classList.remove('is-stale'); return; }
      var c = currentParams();
      countEl.classList.add('is-stale');
      var seq = ++countSeq;
      apiSend('POST', '/api/selection/preview', { params: c.params, inLimit: 0, outLimit: 0 }).then(function (p) {
        if (seq !== countSeq) return; // пришёл более свежий пересчёт
        countEl.classList.remove('is-stale');
        countEl.textContent = 'Найдено: ~' + fmtInt(p.matched) + ' из ' + fmtInt(p.scanned) + ' просмотренных';
      }).catch(function () {
        if (seq !== countSeq) return;
        countEl.classList.remove('is-stale');
        countEl.textContent = '';
      });
    }
    scheduleCount();

    function currentParams() {
      // fix3: ключевые слова живут в S.buildKeywords (бар), а не в DOM-инпуте карточки
      form.ratingsArr = Array.from(form.ratings);
      // варианты choice-вопросов — только непустые наборы; у БАЗОВЫХ
      // choice/score-вопросов пустой набор = вопрос без правила попадания
      // (ядро честно вернёт 0), у СВОИХ — вопрос работает через relevant,
      // а наборы лишь сужают по тональности темы
      var qv = {};
      S.selQuestionIds.forEach(function (id) {
        var set = S.selQuestionValues[id];
        if (set && set.size) qv[id] = Array.from(set);
      });
      return {
        params: {
          apps: S.filters.apps.size ? Array.from(S.filters.apps) : (S.state.apps || []).map(function (a) { return a.app_key; }),
          stores: S.filters.stores.size ? Array.from(S.filters.stores) : [],
          dateFrom: S.filters.dateFrom || null, dateTo: S.filters.dateTo || null,
          ratings: form.ratingsArr,
          keywords: (S.buildKeywords || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
          questions: Array.from(S.selQuestionIds),
          question_values: qv,
          question_scores: Object.assign({}, S.selQuestionScores),
          // fix3-verify: без ключа сервер трактует превью как ИЛИ (core/query/selection.js:113),
          // а сохранение — как И (дефолт 'all'), т.е. тумблер И/ИЛИ в баре не действовал.
          match: S.selMatch || 'all',
        },
      };
    }

    // предупреждение: базовый choice/score-вопрос без правила не попадает;
    // у своих вопросов варианты/порог — опциональное сужение, не блокер
    function baseQuestionsWithoutRule() {
      return apiGet('/api/questions').then(function (data) {
        return (data.questions || []).filter(function (q) {
          if (!S.selQuestionIds.has(q.id) || q.layer !== 'base') return false;
          var hasChoice = (q.items || []).some(function (i) { return i.jev_type === 'choice'; });
          var hasScore = (q.items || []).some(function (i) { return i.jev_type === 'score'; });
          if (!hasChoice && !hasScore) return false;
          var hasValues = S.selQuestionValues[q.id] && S.selQuestionValues[q.id].size;
          var hasThreshold = S.selQuestionScores[q.id] !== undefined && S.selQuestionScores[q.id] !== null;
          return !hasValues && !hasThreshold;
        });
      });
    }

    previewBtn.addEventListener('click', function () {
      var c = currentParams();
      if (!c.params.questions.length) { statusLine.textContent = 'Выберите хотя бы один вопрос.'; return; }
      statusLine.textContent = 'Считаю превью…';
      baseQuestionsWithoutRule().then(function (novals) {
        if (novals.length) {
          statusLine.textContent = 'Внимание: у «' + novals.map(function (q) { return q.title; }).join('», «')
            + '» не задано правило попадания (варианты/порог) — отзывы по этим вопросам не попадают в подборку. Задайте правило в баре фильтров выше.';
        }
        return apiSend('POST', '/api/selection/preview', { params: c.params }).then(function (p) {
          if (!novals.length) statusLine.textContent = '';
          openPreviewModal(p);
        });
      }).catch(function (err) { statusLine.textContent = ''; node.insertBefore(errNote(err.message), node.firstChild); });
    });

    saveBtn.addEventListener('click', function () {
      var c = currentParams();
      if (!c.params.questions.length) { statusLine.textContent = 'Выберите хотя бы один вопрос.'; return; }
      openSaveSelectionModal(c.params, {
        onSaved: function () {
          statusLine.textContent = 'Подборка сохранена — она на подвкладке «Мои подборки».';
        },
        onError: function (err) {
          statusLine.textContent = '';
          node.insertBefore(errNote(err.message), node.firstChild);
        },
      });
    });

    // превью — в модалке (openPreviewModal); список сохранённых — на
    // подвкладке «Мои подборки».
    // fix4 Э3.2: блок «Разрез по вопросу» УДАЛЁН целиком — единственное место
    // разреза теперь «Вопросы → Разрезы» (мостик Э3.3 выше, без дублей).
  }

  // --- модалка «записать подборку»: паспорт после того, как правила готовы ---
  // fix4 Э1.3: handlers.autoName — предзаполненное автоназвание (выделено,
  // печать сразу заменяет) + «зачем» становится опциональным: пустое «зачем»
  // подставляет автоназвание в question_text (контракт сервера: поле обязательное).
  function openSaveSelectionModal(params, handlers) {
    if (document.querySelector('.otk-modal-backdrop')) return;
    handlers = handlers || {};
    var autoName = handlers.autoName || '';
    var backdrop = el('div', { class: 'otk-modal-backdrop' });
    var modal = el('div', { class: 'otk-modal otk-qmodal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Сохранение подборки' });
    backdrop.appendChild(modal);

    var note = el('div', { class: 'otk-cell-muted', style: 'min-height:20px', role: 'status' });
    var backdropClose = function () { backdrop.remove(); document.removeEventListener('keydown', onKey); };
    function onKey(e) { if (e.key === 'Escape') backdropClose(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) backdropClose(); });

    var nameInput = el('input', { type: 'text', maxlength: '120', placeholder: 'Например: «Проблемы входа, ноябрь»' });
    if (autoName) nameInput.value = autoName; // fix4 Э1.3: автоназвание, выделено — печать заменяет
    nameInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') doSave(); });
    var descInput = el('textarea', { rows: '3', maxlength: '500', placeholder: 'Например: смотрим, не растут ли жалобы на невозможность войти после релиза 2.4 — для отчёта команде авторизации' });

    // краткая сводка правил — видно, что именно записываем
    var qTitles = (S.state.questions || []).filter(function (q) {
      return params.questions.indexOf(q.id) !== -1;
    }).map(function (q) { return q.title; });
    var summary = el('div', { style: 'display:grid;gap:3px;font-size:0.75rem;color:var(--muted);margin-bottom:12px' }, [
      el('span', { text: 'вопросы: ' + (qTitles.join(', ') || '—') }),
      el('span', { text: 'приложения: ' + ((params.apps || []).map(appName).join(', ') || 'все видимые') }),
      el('span', { text: 'период: ' + (params.dateFrom ? fmtDate(params.dateFrom) : '—') + '…' + (params.dateTo ? fmtDate(params.dateTo) : '—') +
        ' · оценки: ' + ((params.ratings || []).join(',') || 'все') }),
      el('span', { text: 'ключевые слова: ' + ((params.keywords || []).join(', ') || '—') }),
    ]);
    // варианты choice-вопросов — показываем, если заданы, чтобы «паспорт»
    // подборки отражал и их (воспроизводимость)
    var qv = params.question_values || {};
    Object.keys(qv).forEach(function (qid) {
      var qq = (S.state.questions || []).filter(function (x) { return x.id === Number(qid); })[0];
      summary.appendChild(el('span', { text: (qq ? qq.title : 'вопрос #' + qid) + ' — варианты: ' + qv[qid].join(', ') }));
    });
    var qsc = params.question_scores || {};
    Object.keys(qsc).forEach(function (qid) {
      var qq = (S.state.questions || []).filter(function (x) { return x.id === Number(qid); })[0];
      summary.appendChild(el('span', { text: (qq ? qq.title : 'вопрос #' + qid) + ' — серьёзность: ≥ ' + qsc[qid] }));
    });

    var grid = el('div', { class: 'otk-form-grid' });
    grid.appendChild(el('label', { class: 'full' }, ['Название', nameInput,
      el('span', { class: 'otk-form-hint', text: autoName ? 'Автоназвание из вопроса и периода — поле выделено, печать сразу его заменит.' : 'Под ним подборка будет в списке «Мои подборки». Обязательное поле.' })]));
    grid.appendChild(el('label', { class: 'full' }, ['Что ищем и зачем' + (autoName ? ' (необязательно)' : ''), descInput,
      el('span', { class: 'otk-form-hint', text: autoName
        ? 'Пояснение замысла для людей и агента: что отбираем и для чего. Пустым оставлять можно — тогда подпишем автоназванием.'
        : 'Пояснение замысла для людей и агента: что отбираем и для чего. Сохраняется вместе с правилами — так повторные прогоны остаются самодокументируемыми. Обязательное поле.' })]));

    var cancelBtn = el('button', { type: 'button', class: 'otk-btn otk-btn-secondary', text: 'Не сохранять', onclick: backdropClose });
    var doSaveBtn = el('button', { type: 'button', class: 'otk-btn', text: 'Сохранить подборку' });
    modal.appendChild(el('h3', { text: 'Записать подборку' }));
    modal.appendChild(grid);
    modal.appendChild(summary);
    modal.appendChild(note);
    modal.appendChild(el('div', { class: 'otk-flex-between', style: 'margin-top:14px' }, [
      el('div', {}, [cancelBtn]), el('div', { style: 'display:flex;gap:8px' }, [doSaveBtn]),
    ]));
    document.body.appendChild(backdrop);
    nameInput.focus();
    if (autoName) nameInput.select(); // выделено — первый ввод заменяет (DES §1.2-№6)

    var busy = false;
    function doSave() {
      if (busy) return;
      var name = nameInput.value.trim();
      var desc = descInput.value.trim();
      if (!name) { note.textContent = 'Укажите название.'; nameInput.focus(); return; }
      if (!desc && !autoName) { note.textContent = 'Заполните «Что ищем и зачем» — иначе подборка потеряет смысл при повторном прогоне.'; descInput.focus(); return; }
      busy = true;
      doSaveBtn.disabled = true;
      // пустое «зачем» при автоназвании → question_text = автоназвание (контракт сервера)
      apiSend('POST', '/api/selections', { params: params, name: name, question_text: desc || autoName }).then(function () {
        busy = false;
        doSaveBtn.disabled = false;
        backdropClose();
        handlers.onSaved();
        return refreshSelections();
      }).catch(function (err) {
        busy = false;
        doSaveBtn.disabled = false;
        note.textContent = '';
        handlers.onError(err);
        backdropClose();
      });
    }
    doSaveBtn.addEventListener('click', doSave);
  }

  function questionCheckboxList(getSet) {
    var host = el('div', { class: 'otk-stack', style: 'gap:8px' });
    questionGroups().forEach(function (g) {
      if (!g[1].length) return;
      var groupEl = el('div', {}, [el('div', { class: 'otk-qgroup-title', text: g[0] })]);
      var bar = el('div', { class: 'otk-chipbar' });
      g[1].forEach(function (q) {
        var set = getSet();
        bar.appendChild(chip(q.title, set.has(q.id), function () {
          var s = getSet();
          if (s.has(q.id)) s.delete(q.id); else s.add(q.id);
          this.setAttribute('aria-pressed', s.has(q.id) ? 'true' : 'false');
        }, { title: q.description || '' }));
      });
      groupEl.appendChild(bar);
      host.appendChild(groupEl);
    });
    return host;
  }

  function refreshSelections() {
    return apiGet('/api/selections').then(function (r) {
      if (S.state) S.state.selections = r.selections || [];
    }).catch(function () { /* оставляем прежний список из /state */ });
  }

  // --- предпросмотр в модалке: две колонки «попали/за бортом» ---------------
  // opts.forSelection — ID сохранённой подборки: тогда в карточках появляются
  // кнопки правки отбора (P1.5): «исключить» у попавших, «добавить» у за бортом.
  function openPreviewModal(p, opts) {
    opts = opts || {};
    var selId = opts.forSelection || null;
    var selOverrides = (opts.overrides || { include: [], exclude: [] });
    if (document.querySelector('.otk-modal-backdrop') && !selId) return;
    document.querySelectorAll('.otk-modal-backdrop').forEach(function (b) { b.remove(); });
    var backdrop = el('div', { class: 'otk-modal-backdrop' });
    var modal = el('div', { class: 'otk-modal otk-pvmodal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Предпросмотр подборки' });
    backdrop.appendChild(modal);

    function close() { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });

    var matched = fmtInt(p.matched || 0), scanned = fmtInt(p.scanned || 0);
    modal.appendChild(el('div', { class: 'otk-flex-between' }, [
      el('h3', { text: (selId ? 'Подборка #' + selId + ' — ' : 'Предпросмотр: ') + 'попало ' + matched + ' из ' + scanned }),
      el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Закрыть', onclick: close }),
    ]));
    if (p.match_label) {
      modal.appendChild(el('div', { class: 'otk-note', style: 'margin-bottom:10px', text: 'Совпадение вопросов: ' + p.match_label }));
    }
    function applyOverride(reviewId, mode) {
      // mode: 'exclude' | 'include' | 'revert'
      var inc = (selOverrides.include || []).slice();
      var exc = (selOverrides.exclude || []).slice();
      if (mode === 'exclude') { exc.push(reviewId); inc = inc.filter(function (x) { return x !== reviewId; }); }
      if (mode === 'include') { inc.push(reviewId); exc = exc.filter(function (x) { return x !== reviewId; }); }
      if (mode === 'revert') {
        inc = inc.filter(function (x) { return x !== reviewId; });
        exc = exc.filter(function (x) { return x !== reviewId; });
      }
      return apiSend('PUT', '/api/selections/' + selId, { overrides: { include: inc, exclude: exc } })
        .then(function () { return apiGet('/api/selections/' + selId + '/preview'); })
        .then(function (np) {
          var selRow = ((S.state && S.state.selections) || []).filter(function (s) { return s.id === selId; })[0];
          openPreviewModal(np, { forSelection: selId, overrides: (selRow && selRow.overrides) || { include: inc, exclude: exc } });
          return refreshSelections();
        });
    }
    var cols = el('div', { class: 'otk-pvcols' });
    var inCard = el('div', { class: 'otk-card' }, [el('h4', { text: 'Попали — первые примеры' })]);
    (p.in || []).slice(0, 10).forEach(function (x) { inCard.appendChild(previewCard(x, true, selId ? { type: 'override', fn: applyOverride, overridden: (selOverrides.include || []).indexOf(x.review_id) !== -1 || (selOverrides.exclude || []).indexOf(x.review_id) !== -1 } : null)); });
    if (!(p.in || []).length) inCard.appendChild(el('p', { class: 'otk-card-hint', text: 'Ни один отзыв не подошёл под правила.' }));
    var outCard = el('div', { class: 'otk-card' }, [el('h4', { text: 'За бортом — почему' })]);
    (p.out || []).slice(0, 10).forEach(function (x) { outCard.appendChild(previewCard(x, false, selId ? { type: 'override', fn: applyOverride, overridden: (selOverrides.include || []).indexOf(x.review_id) !== -1 } : null)); });
    if (!(p.out || []).length) outCard.appendChild(el('p', { class: 'otk-card-hint', text: 'За бортом никого — либо данных мало, либо правила слишком широкие.' }));
    cols.appendChild(inCard);
    cols.appendChild(outCard);
    modal.appendChild(cols);
    document.body.appendChild(backdrop);
  }

  function previewCard(x, isIn, override) {
    var cardEl = el('div', { class: 'otk-preview-card ' + (isIn ? 'in' : 'out') });
    var head = el('div', { class: 'otk-preview-head' });
    head.appendChild(el('span', { class: 'otk-pill ' + (isIn ? 'ok' : 'muted'), text: isIn ? 'в подборке' : 'за бортом' }));
    if (override && override.overridden) {
      head.appendChild(el('span', { class: 'otk-pill warn', title: 'Отзыв в списке include/exclude — правило вопроса к нему не применяется', text: 'правка отбора' }));
    }
    head.appendChild(el('span', { text: '★ ' + (x.rating != null ? x.rating : '—') }));
    head.appendChild(el('span', { text: appName(x.app_key) + ' · ' + storeName(x.store) + ' · ' + fmtDate(x.review_date) }));
    cardEl.appendChild(head);
    cardEl.appendChild(el('div', { text: ((x.title ? x.title + ' — ' : '') + (x.body || '')).slice(0, 260) }));
    var why = el('div', { class: 'otk-why' });
    (x.why || []).forEach(function (w) { why.appendChild(el('div', {}, [el('b', { text: 'почему: ' }), w])); });
    cardEl.appendChild(why);
    // fix1: ссылку «отзыв в сторе ↗» убрали — стор по клику показывает все
    // отзывы приложения, а не конкретный отзыв
    // P1.5: правка отбора прямо из превью сохранённой подборки
    if (override && override.type === 'override') {
      var btn = el('button', {
        type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', style: 'margin-top:8px',
        text: override.overridden ? 'вернуть под правило' : (isIn ? 'исключить из подборки' : 'добавить в подборку'),
        title: override.overridden
          ? 'Убрать отзыв из списков include/exclude'
          : (isIn
            ? 'Добавить отзыв в exclude: он больше не попадёт в прогоны этой подборки'
            : 'Добавить отзыв в include: он попадёт в подборку, даже если правило вопроса не сработало'),
      });
      btn.addEventListener('click', function () {
        btn.disabled = true; btn.textContent = 'сохраняю…';
        override.fn(x.review_id, override.overridden ? 'revert' : (isIn ? 'exclude' : 'include'))
          .catch(function (err) { btn.disabled = false; btn.textContent = 'ошибка: ' + err.message; });
      });
      cardEl.appendChild(btn);
    }
    return el('div', { style: 'margin-bottom:10px' }, [cardEl]);
  }

  // P1.8: модалка автокластеризации тем — топ лексических биграмм совпавших
  // отзывов (детерминированно, без LLM; ядро selectionThemes).
  function openThemesModal(selId, name) {
    if (document.querySelector('.otk-modal-backdrop')) return;
    var backdrop = el('div', { class: 'otk-modal-backdrop' });
    var modal = el('div', { class: 'otk-modal otk-pvmodal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Темы подборки' });
    backdrop.appendChild(modal);
    function close() { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });

    modal.appendChild(el('div', { class: 'otk-flex-between' }, [
      el('h3', { text: 'Темы: «' + name + '»' }),
      el('button', { type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Закрыть', onclick: close }),
    ]));
    var body = el('div', { class: 'otk-stack', style: 'margin-top:10px' });
    body.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:120px' }));
    modal.appendChild(body);
    document.body.appendChild(backdrop);

    apiGet('/api/selections/' + selId + '/themes?limit=10').then(function (t) {
      body.textContent = '';
      body.appendChild(el('p', { class: 'otk-card-hint', text: 'Совпавших отзывов: ' + fmtInt(t.total || 0) }));
      if (!(t.clusters || []).length) {
        body.appendChild(el('div', { class: 'otk-empty', text: t.total ? 'Слишком мало отзывов для устойчивых тем' : 'Под правило не попало ни одного отзыва' }));
        return;
      }
      (t.clusters || []).forEach(function (c) {
        var card = el('div', { class: 'otk-card' });
        card.appendChild(el('div', { class: 'otk-flex-between' }, [
          el('span', { class: 'otk-cell-strong', text: '«' + c.theme + '»' }),
          el('span', { class: 'otk-cell-muted', text: fmtInt(c.count) + ' отзывов · ' + Math.round((c.share || 0) * 100) + '%' }),
        ]));
        (c.examples || []).forEach(function (e) {
          card.appendChild(el('div', { class: 'otk-cell-muted', style: 'font-size:0.78rem;margin-top:6px' }, [
            el('span', { text: '#' + e.review_id + ': ' }),
            el('i', { text: '«' + e.quote + '»' }),
          ]));
        });
        body.appendChild(card);
      });
    }).catch(function (err) {
      body.textContent = '';
      body.appendChild(errNote(err.message));
    });
  }

  function diffCard(d, a, b) {
    var c = el('div', { class: 'otk-card' }, [el('h3', { text: 'Diff: прогон #' + a + ' → #' + b })]);
    // С4-контракт: amber-баннер при смене правил между прогонами (как в авто-diff)
    if (d.params_match === false) {
      c.appendChild(el('div', { class: 'otk-note warn', style: 'margin-bottom:10px' }, [
        el('div', { text: '⚠ Правила изменились между прогонами. Δ может отражать смену правил, а не реальность:' }),
      ].concat(paramsDiffLines(d.params_a, d.params_b).map(function (l) { return el('div', { style: 'font-size:0.75rem', text: '— ' + l }); }))));
    } else if (d.params_match === null) {
      c.appendChild(el('div', { class: 'otk-note', style: 'margin-bottom:10px', text: 'Снапшота правил нет (прогон до обновления) — сравнение без гарантии.' }));
    }
    var asCount = function (v) { return Array.isArray(v) ? v.length : v; };
    var m = el('dl', { class: 'otk-metrics', style: 'margin-bottom:12px' });
    m.appendChild(el('div', {}, [el('dt', { text: 'В обоих' }), el('dd', { text: fmtInt(asCount(d.both)) }), el('small', { text: 'повторяющиеся' })]));
    m.appendChild(el('div', {}, [el('dt', { text: 'Только в A' }), el('dd', { text: fmtInt(asCount(d.onlyA)) }), el('small', { text: 'прошлый срез' })]));
    m.appendChild(el('div', {}, [el('dt', { text: 'Только в B' }), el('dd', { text: fmtInt(asCount(d.onlyB)) }), el('small', { text: 'новое' })]));
    c.appendChild(m);
    var themes = d.themes || [];
    if (!themes.length) { c.appendChild(el('div', { class: 'otk-empty', text: 'Темы diff не найдены.' })); return c; }
    var pillMap = { new: 'ok', gone: 'err', grew: 'wait', fell: 'wait', same: 'muted' };
    var tbl = el('table', { class: 'otk-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'Тема' }), el('th', { class: 'num', text: 'A' }), el('th', { class: 'num', text: 'B' }),
        el('th', { class: 'num', text: 'Δ' }), el('th', { text: 'Статус' }), el('th', { text: 'Повтор' }),
      ])]),
      el('tbody', {}, themes.map(function (t) {
        var delta = (t.countB != null && t.countA != null) ? (t.countB - t.countA) : t.delta;
        return el('tr', {}, [
          el('td', { class: 'otk-cell-strong', text: (t.question_key || '') + (t.item_key && t.item_key !== t.question_key ? ' · ' + t.item_key : '') }),
          el('td', { class: 'num', text: fmtInt(t.countA) }),
          el('td', { class: 'num', text: fmtInt(t.countB) }),
          el('td', { class: 'num', text: (delta > 0 ? '+' : '') + fmtInt(delta) }),
          el('td', {}, [el('span', { class: 'otk-pill ' + (pillMap[t.status] || 'muted'), text: t.status_ru || t.status || '' })]),
          el('td', { class: 'otk-cell-muted', text: t.recurring ? 'да' : 'нет' }),
        ]);
      })),
    ]);
    c.appendChild(el('div', { class: 'otk-table-wrap' }, [tbl]));
    return c;
  }

  // ================================================================ ЭКРАН 5: СРАВНЕНИЕ

  function renderCompare(node) {
    if (!S.compareQuestionIds.size) {
      // дефолт: интенты
      (S.state.questions || []).forEach(function (q) {
        if (String(q.key || '').indexOf('intent-') === 0) S.compareQuestionIds.add(q.id);
      });
    }

    // fix1: область сравнения = глобальные фильтры (приложения = ось
    // сравнения, магазины/период из общего бара); вопросы и тональность —
    // пер-вкладочная зона глобального бара
    var allApps = (S.state.apps || []).map(function (a) { return a.app_key; });
    var apps = Array.from(S.filters.apps);
    var notes = [];
    if (apps.length > 10) { apps = apps.slice(0, 10); notes.push('Сравниваем первые 10 выбранных приложений.'); }
    if (apps.length === 1) notes.push('Выберите хотя бы 2 приложения — сравнивать не с чем.');
    if (apps.length === 0) apps = allApps.slice(0, 4);
    if (apps.length < 2) {
      node.appendChild(el('div', { class: 'otk-empty', style: 'margin:16px', text: 'Отметьте в «Приложениях» от 2 до 10 приложений.' }));
      notes.forEach(function (t) { node.appendChild(el('div', { class: 'otk-note warn', text: t })); });
      return;
    }

    var host = el('div', { class: 'otk-stack' });
    node.appendChild(host);
    notes.forEach(function (t) { host.appendChild(el('div', { class: 'otk-note warn', text: t })); });

    var qs = ['app_keys=' + encodeURIComponent(apps.join(','))];
    if (S.compareQuestionIds.size) qs.push('question_ids=' + encodeURIComponent(Array.from(S.compareQuestionIds).join(',')));
    if (S.filters.stores.size) qs.push('stores=' + encodeURIComponent(paramList(S.filters.stores)));
    if (S.filters.dateFrom) qs.push('dateFrom=' + S.filters.dateFrom);
    if (S.filters.dateTo) qs.push('dateTo=' + S.filters.dateTo);
    if (S.compareFilters.sentiment) qs.push('sentiment=' + S.compareFilters.sentiment);

    var tableCard = el('div', { class: 'otk-card' }, [el('h3', { text: 'Приложения × вопросы' })]);
    var examplesCard = el('div', { class: 'otk-card' }, [el('h3', { text: 'Примеры' })]);
    tableCard.appendChild(el('div', { class: 'otk-skeleton', style: 'min-height:160px' }));
    host.appendChild(tableCard);
    host.appendChild(examplesCard);
    examplesCard.style.display = 'none';

    apiGet('/api/compare?' + qs.join('&')).then(function (cmp) {
      var byId = {};
      (S.compareQuestionIds.size ? (cmp.questions || []) : (cmp.questions || []))
        .forEach(function (q) { byId[q.question_id] = q; });
      // колонки — выбранные вопросы в порядке словаря
      var cols = [];
      questionGroups().forEach(function (g) {
        g[1].forEach(function (q) {
          if (S.compareQuestionIds.size && !S.compareQuestionIds.has(q.id)) return;
          if (byId[q.id]) cols.push(byId[q.id]);
        });
      });
      var orderApps = apps.filter(function (ak) { return (cmp.apps || []).indexOf(ak) !== -1; });
      if (!orderApps.length) orderApps = apps;

      tableCard.textContent = '';
      var headFlex = el('div', { class: 'otk-flex-between' }, [el('h3', { text: 'Приложения × вопросы' })]);
      tableCard.appendChild(headFlex);
      // P0.3: период сравнения — виден явно. Без него сравниваются
      // неравные отрезки жизни приложений (находка marketer-исследования).
      var periodCmp = cmp.period || {};
      var periodText = periodCmp.dateFrom || periodCmp.dateTo
        ? 'период: ' + (periodCmp.dateFrom ? periodCmp.dateFrom.slice(0, 10) : '…') + ' — ' + (periodCmp.dateTo ? periodCmp.dateTo.slice(0, 10) : '…')
        : 'период: не задан — вся история (приложения могут сравниваться за разные отрезки жизни; задайте период в фильтрах)';
      var periodNote = el('div', { class: 'otk-note ' + (periodCmp.dateFrom || periodCmp.dateTo ? '' : 'warn'), text: periodText });
      tableCard.appendChild(periodNote);
      // легенда тональности (цвета полоски в ячейках)
      var sNames = { negative: 'негатив', positive: 'позитив', mixed: 'смешанный', neutral: 'нейтральный', unknown: 'не размечен' };
      // fix-compare: симметричный ритм карточки — шаг 12px между блоками
      // (как у легенд/примечаний в остальных карточках), было 0 сверху.
      var legend = el('div', { class: 'otk-legend', style: 'margin:12px 0' });
      Object.keys(sNames).forEach(function (k) {
        legend.appendChild(el('span', {}, [
          el('i', { class: 'otk-sent-stack__' + k, style: 'width:10px;height:10px;border-radius:3px' }), sNames[k],
        ]));
      });
      tableCard.appendChild(legend);

      var thead = el('tr', {}, [el('th', { text: 'Приложение', style: 'min-width:160px' })]);
      cols.forEach(function (q) {
        thead.appendChild(el('th', { text: q.title || q.question_key, title: q.question_key }));
      });
      var tbody = el('tbody', {});
      orderApps.forEach(function (ak) {
        var tr = el('tr', { class: 'is-clickable', tabindex: '0', 'aria-label': 'Примеры по ' + appName(ak) });
        tr.appendChild(el('td', { class: 'otk-cell-strong' }, [
          el('span', { text: appName(ak) }),
          el('span', { class: 'otk-cell-muted', style: 'float:right;font-size:0.72rem', text: 'примеры →' }),
        ]));
        cols.forEach(function (q) {
          var m = (q.apps || []).filter(function (x) { return x.app_key === ak; })[0];
          var county = m ? m.count : 0;
          var ann = m ? m.annotated : 0;
          // P0.2: нет разметки → «нет данных», а не пустой ноль:
          // «—» без пояснения агенты читали как «вопрос не сработал».
          // P3.11: + штриховка ячейки — «данных нет» видно без чтения.
          if (!ann) {
            tr.appendChild(el('td', { class: 'num otk-cell-nodata', style: 'min-width:90px', title: 'Вопрос ещё не размечен по этому приложению — данных нет' }, [
              el('div', { class: 'otk-cell-muted', text: 'нет данных' }),
            ]));
            return;
          }
          var cell = el('td', { class: 'num', style: 'min-width:90px', title: 'Сработало: ' + fmtInt(county) + ' из ' + fmtInt(ann) + ' размеченных' }, [
            el('div', { class: 'otk-cell-strong', style: 'font-variant-numeric:tabular-nums', text: county ? fmtInt(county) : '—' }),
            // P0.3: знаменатель виден всегда — доля без «из скольких»
            // агенты принимали за «долю всех отзывов»
            el('div', {
              class: 'otk-cell-muted', style: 'font-size:0.72rem',
              text: (m && m.share != null ? fmtPct(m.share) : '') + (ann ? ' из ' + fmtInt(ann) : ''),
            }),
            sentStack(m ? m.sentiment : null),
            // P3.11 (1.3.2): бар доли — сравнение 10 колонок глазами, не цифрами
            m && m.share != null
              ? el('div', { class: 'otk-share-bar', title: 'Доля сработавших среди размеченных' }, [
                  el('i', { style: 'width:' + Math.round(Math.max(0, Math.min(1, m.share)) * 100) + '%' }),
                ])
              : null,
          ]);
          tr.appendChild(cell);
        });
        function onRow(e) {
          if (e.target.closest('a,button')) return;
          // подсветка выбранной строки + прокрутка панели примеров в поле
          // зрения: без этого панель внизу легко не заметить (находка PM-теста)
          tbody.querySelectorAll('tr.is-selected').forEach(function (x) { x.classList.remove('is-selected'); });
          tr.classList.add('is-selected');
          drawExamples(ak);
        }
        tr.addEventListener('click', onRow);
        tr.addEventListener('keydown', function (e) { if (e.key === 'Enter') onRow(e); });
        tbody.appendChild(tr);
      });
      // P3.11 (1.3.4): липкие заголовок и первая колонка — при 10 вопросах
      // матрица уходит в скролл, подписи не должны уезжать
      tableCard.appendChild(el('div', { class: 'otk-table-wrap' }, [el('table', { class: 'otk-table otk-table--matrix' }, [el('thead', {}, [thead]), tbody])]));
      // P3.12 (2.7.1): средняя оценка по области — рядом с матрицей, руками
      // её считали обе аналитические команды; (2.7.4) экспорт CSV для отчёта
      if (cmp.avg_rating && orderApps.some(function (ak) { return cmp.avg_rating[ak]; })) {
        var avgNote = el('div', { class: 'otk-cell-muted', style: 'margin-top:12px' });
        orderApps.forEach(function (ak) {
          var a = cmp.avg_rating[ak];
          if (!a) return;
          avgNote.appendChild(el('span', {
            style: 'margin-right:14px',
            title: 'Средняя оценка ' + fmtInt(a.n) + ' отзывов в области сравнения',
            text: appName(ak) + ': ★ ' + a.avg.toFixed(2),
          }));
        });
        tableCard.appendChild(avgNote);
      }
      tableCard.appendChild(el('button', {
        type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', style: 'margin-top:12px',
        text: 'Экспорт CSV',
        title: 'Матрица целиком — CSV для вставки в отчёт',
        onclick: function () {
          var esc = function (s) { return '"' + String(s).replace(/"/g, '""') + '"'; };
          var lines = [[esc('Приложение')].concat(cols.map(function (q) { return esc(q.question_key); })).join(';')];
          orderApps.forEach(function (ak) {
            var row = [esc(appName(ak))];
            cols.forEach(function (q) {
              var m = (q.apps || []).filter(function (x) { return x.app_key === ak; })[0];
              row.push(m && m.annotated ? m.count + ' (' + (m.share != null ? Math.round(m.share * 1000) / 10 + '% из ' + m.annotated : 'нет доли') + ')' : 'нет данных');
            });
            lines.push(row.join(';'));
          });
          var blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
          var aEl = document.createElement('a');
          aEl.href = URL.createObjectURL(blob);
          aEl.download = 'compare-matrix.csv';
          aEl.click();
          URL.revokeObjectURL(aEl.href);
          toast('Матрица выгружена: compare-matrix.csv');
        },
      }));
    }).catch(function (err) {
      tableCard.textContent = '';
      tableCard.appendChild(errNote(err.message));
    });

    // --- панель «Примеры»: сработавшие отзывы приложения, сгруппированные
    // по вопросам области сравнения (те же фильтры, что и в таблице).
    function drawExamples(ak) {
      examplesCard.style.display = '';
      examplesCard.textContent = '';
      examplesCard.appendChild(el('div', { class: 'otk-flex-between' }, [el('h3', { text: 'Примеры · ' + appName(ak) })]));
      var exQs = ['app_key=' + encodeURIComponent(ak)];
      if (S.compareQuestionIds.size) exQs.push('question_ids=' + encodeURIComponent(Array.from(S.compareQuestionIds).join(',')));
      if (S.filters.stores.size) exQs.push('stores=' + encodeURIComponent(paramList(S.filters.stores)));
      if (S.filters.dateFrom) exQs.push('dateFrom=' + S.filters.dateFrom);
      if (S.filters.dateTo) exQs.push('dateTo=' + S.filters.dateTo);
      if (S.compareFilters.sentiment) exQs.push('sentiment=' + S.compareFilters.sentiment);
      var sk = el('div', { class: 'otk-skeleton', style: 'min-height:80px' });
      examplesCard.appendChild(sk);
      apiGet('/api/question-examples?' + exQs.join('&')).then(function (ex) {
        sk.remove();
        var groups = (ex.groups || []).filter(function (g) { return g.rows.length; });
        if (!groups.length) {
          examplesCard.appendChild(el('div', { class: 'otk-empty', text: 'По выбранным вопросам в этой области ничего не сработало.' }));
          return;
        }
        groups.forEach(function (g) {
          var gCard = el('div', { style: 'margin-top:14px' }, [
            el('h4', { style: 'margin:0 0 8px', text: g.title + ' · ' + fmtInt(g.total) + ' сработавших' }),
          ]);
          g.rows.forEach(function (r) {
            gCard.appendChild(exampleReviewRow(r));
          });
          examplesCard.appendChild(gCard);
        });
        examplesCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }).catch(function (err) { sk.remove(); examplesCard.appendChild(errNote(err.message)); });
    }
  }

  // (fix1: старая отдельная фабрика тональности заменена на mkRadioDropdown)

  // цветная полоска тональности сработавших (сумма сегментов = 100%):
  // негатив/позитив/смешанный/нейтральный/не размечен
  function sentStack(sent) {
    var wrap = el('div', { class: 'otk-sent-stack', 'aria-hidden': 'true' });
    if (!sent) { wrap.appendChild(el('i', { class: 'otk-sent-stack__unknown', style: 'width:100%' })); return wrap; }
    var total = ['negative', 'positive', 'mixed', 'neutral', 'unknown']
      .reduce(function (s, k) { return s + (Number(sent[k]) || 0); }, 0);
    if (!total) { wrap.appendChild(el('i', { class: 'otk-sent-stack__unknown', style: 'width:100%' })); return wrap; }
    ['negative', 'positive', 'mixed', 'neutral', 'unknown'].forEach(function (k) {
      var n = Number(sent[k]) || 0;
      if (!n) return;
      wrap.appendChild(el('i', { class: 'otk-sent-stack__' + k, style: 'width:' + (100 * n / total) + '%' }));
    });
    return wrap;
  }

  // компактная строка примера: дата · стор · звезда · маркер тональности · текст
  function exampleReviewRow(r) {
    var sentColor = { negative: 'var(--red)', positive: 'var(--green)', mixed: 'var(--amber)', neutral: 'var(--muted)' }[r.sentiment] || 'var(--muted)';
    var row = el('div', { style: 'display:flex;gap:10px;align-items:baseline;padding:8px 0;border-bottom:1px solid var(--line)' });
    // fix1: название стора — обычным текстом, без ссылки на стор
    row.appendChild(el('span', { class: 'otk-cell-muted', style: 'flex:none;font-size:0.76rem', text: storeName(r.store) }));
    row.appendChild(el('span', { class: 'otk-cell-muted', style: 'flex:none;font-size:0.76rem;white-space:nowrap', text: fmtDate(r.review_date) }));
    row.appendChild(el('span', { style: 'flex:none;color:' + (r.rating <= 2 ? 'var(--red)' : r.rating === 3 ? 'var(--amber)' : 'var(--green)'), text: r.rating != null ? '★' + r.rating : '—' }));
    var sentDot = el('span', { title: 'Тональность отзыва', style: 'flex:none', text: r.sentiment ? '●' : '○' });
    sentDot.style.color = sentColor;
    row.appendChild(sentDot);
    row.appendChild(el('span', { class: 'otk-clamp-1', style: 'font-size:0.84rem', text: ((r.title ? r.title + ' — ' : '') + (r.body || '')) || '(без текста)' }));
    return row;
  }

  // ================================================================ ЭКРАН 6: НАСТРОЙКИ

  function renderSettings(node) {
    var st = S.state || {};

    // о системе
    var sysCard = el('div', { class: 'otk-card' }, [el('h3', { text: 'О системе' })]);
    var sysList = el('dl', { style: 'display:grid;gap:8px;margin:0;font-size:0.84rem' });
    [
      ['API version', st.api_version || '—'],
      ['Приложений', fmtInt((st.apps || []).length)],
      ['Вопросов (базовый слой)', fmtInt((st.questions || []).length)],
      ['Подборок', fmtInt((st.selections || []).length)],
      ['Документация', 'core/docs/query-api.md · PLAN.md §10–12'],
      ['Дашборд', 'только чтение; изменения — через подборки и джобы'],
    ].forEach(function (pair) {
      sysList.appendChild(el('div', { style: 'display:flex;justify-content:space-between;gap:12px;border-bottom:1px solid var(--line);padding-bottom:6px' }, [
        el('dt', { class: 'otk-cell-muted', text: pair[0] }), el('dd', { style: 'margin:0;text-align:right', text: pair[1] }),
      ]));
    });
    sysCard.appendChild(sysList);
    node.appendChild(sysCard);

    // ui_state снапшот
    var uiCard = el('div', { class: 'otk-card' }, [el('h3', { text: 'Последний снапшот ui_state' })]);
    var snap = st.ui_state;
    if (snap) {
      uiCard.appendChild(el('p', { class: 'otk-card-hint', text: 'view: ' + (snap.view || '—') + ' · ' + fmtTime(snap.created_at) }));
      var pre = el('pre', {
        style: 'background:var(--surface-subtle);border-radius:10px;padding:12px;overflow:auto;font-size:0.76rem;font-family:var(--font-mono);max-height:240px',
      });
      try { pre.textContent = JSON.stringify(snap.state, null, 2); } catch (e) { pre.textContent = '(битый снапшот)'; }
      uiCard.appendChild(pre);
    } else {
      uiCard.appendChild(el('p', { class: 'otk-card-hint', text: 'Снапшотов ещё нет: они пишутся при смене фильтров/вкладок.' }));
    }
    node.appendChild(uiCard);

    // здоровье источников — полная таблица
    // Здоровье источников — тот же формат, что на «Обзоре»: человеческие
    // названия каналов, статусы по-русски, ошибка видна только у сломанных.
    var hCard = el('div', { class: 'otk-card' }, [el('h3', { text: 'Здоровье источников' })]);
    if ((st.health || []).length) {
      hCard.appendChild(el('div', { class: 'otk-table-wrap' }, [el('table', { class: 'otk-table' }, [
        el('thead', {}, [el('tr', {}, [
          el('th', { text: 'Канал' }), el('th', { text: 'Статус' }), el('th', { text: 'Последний успех' }), el('th', { text: 'Ошибка' }), el('th', { class: 'num', text: 'Ошибок подряд' }),
        ])]),
        el('tbody', {}, st.health.map(function (h) {
          var broken = h.status && h.status !== 'ok';
          return el('tr', {}, [
            el('td', { class: 'otk-cell-strong', text: sourceLabel(h.source), title: h.source }),
            el('td', {}, [
              el('span', { class: 'otk-pill ' + (broken ? 'err' : 'ok'), text: broken ? 'ошибка' : 'работает' }),
            ]),
            el('td', { class: 'otk-cell-muted', text: h.last_ok_at ? 'успех: ' + fmtTime(h.last_ok_at) : '—' }),
            el('td', { class: 'otk-cell-muted', title: broken ? (h.last_error || '') : '', text: broken ? (h.last_error || '—').slice(0, 120) : '—' }),
            el('td', { class: 'num', text: broken ? fmtInt(h.consecutive_errors) : '—' }),
          ]);
        })),
      ])]));
    } else hCard.appendChild(el('div', { class: 'otk-empty', text: 'Нет данных.' }));
    node.appendChild(hCard);

    // fix5 Ф2 (3.8): тумблер + интервал авто-обновления отзывов.
    // Подпись — одна строка ≤80 симв. (fix1 §6), состояния — из GET /api/settings.
    var autoCard = el('div', { class: 'otk-card' }, [
      el('h3', { text: 'Авто-обновление отзывов' }),
      el('label', { style: 'display:flex;gap:8px;align-items:center;font-size:0.84rem', text: 'Проверять новые отзывы автоматически' }, [
        el('input', { type: 'checkbox', 'aria-label': 'Авто-обновление отзывов', disabled: 'disabled' }),
      ]),
    ]);
    var autoToggle = autoCard.querySelector('input[type="checkbox"]');
    var autoSelect = el('select', {
      class: 'otk-btn otk-btn-secondary otk-btn-small',
      'aria-label': 'Интервал авто-обновления',
      title: 'Через сервер сам проходит по водяным знакам: 1–2 страницы на пару «приложение × стор»',
      style: 'display:none;padding:4px 8px',
    });
    var autoNote = el('span', { class: 'otk-cell-muted', style: 'font-size:0.75rem', text: '' });
    var autoSaving = false;
    function autoSave() {
      if (autoSaving || autoToggle.disabled) return;
      autoSaving = true;
      apiSend('PUT', '/api/settings', {
        auto_sync_enabled: autoToggle.checked,
        auto_sync_interval_min: Number(autoSelect.value),
      }).then(function (r) {
        autoToggle.checked = !!r.auto_sync_enabled;
        autoNote.textContent = r.auto_sync_enabled
          ? 'включено · интервал ' + r.auto_sync_interval_min + ' мин'
          : 'выключено';
        toast('Настройки авто-обновления сохранены');
      }).catch(function (err) {
        autoNote.textContent = 'не сохранено: ' + err.message;
      }).then(function () { autoSaving = false; });
    }
    autoToggle.addEventListener('change', autoSave);
    autoSelect.addEventListener('change', autoSave);
    var autoRow = el('div', { style: 'display:flex;gap:10px;align-items:center;margin-top:8px' }, [
      el('label', { class: 'otk-cell-muted', style: 'font-size:0.84rem', text: 'Интервал' }),
      autoSelect, autoNote,
    ]);
    autoCard.appendChild(autoRow);
    node.appendChild(autoCard);
    apiGet('/api/settings').then(function (st) {
      autoToggle.disabled = null;
      autoToggle.checked = !!st.auto_sync_enabled;
      (st.auto_sync_interval_min_choices || []).forEach(function (m) {
        autoSelect.appendChild(el('option', {
          value: String(m), text: m + ' мин',
          selected: m === st.auto_sync_interval_min ? 'selected' : null,
        }));
      });
      autoSelect.style.display = st.auto_sync_enabled ? '' : 'none';
      autoNote.textContent = st.auto_sync_enabled
        ? 'включено · интервал ' + st.auto_sync_interval_min + ' мин'
        : 'выключено';
      autoToggle.addEventListener('change', function () { autoSelect.style.display = autoToggle.checked ? '' : 'none'; });
    }).catch(function () { autoNote.textContent = 'настройки недоступны'; });

    // джобы — полная таблица
    var jCard = el('div', { class: 'otk-card' }, [
      el('div', { class: 'otk-flex-between' }, [
        el('h3', { text: 'Джобы (последние 50, только чтение)' }),
        el('button', {
          type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Обновить',
          onclick: function () { reloadState().then(renderScreen); },
        }),
      ]),
    ]);
    var jobsHost = el('div', { class: 'otk-stack', style: 'margin-top:10px' });
    jCard.appendChild(jobsHost);
    node.appendChild(jCard);
    renderJobsList(jobsHost, st.jobs, false);
  }

  // ================================================================ shell-статус (standalone)

  function updateShellStatus() {
    var host = document.getElementById('otk-shell-status');
    if (!host || S.standalone !== true) return;
    var st = S.state || {};
    var reviews = 0; (st.apps || []).forEach(function (a) { reviews += Number(a.reviews_total) || 0; });
    var broken = (st.health || []).filter(function (h) { return h.status !== 'ok'; }).length;
    var dot = host.querySelector('.otk-dot');
    var txt = host.querySelector('.otk-status-text');
    dot.className = 'otk-dot ' + (broken ? 'warn' : 'ok');
    txt.textContent = 'сервер: ок · приложений: ' + (st.apps || []).length + ' · отзывов: ' + fmtInt(reviews) +
      (broken ? ' · источников с ошибками: ' + broken : '');
    if (st.api_version) txt.title = 'api_version ' + st.api_version;
  }

  // ================================================================ mount / loadDashboard

  function buildSkeleton(root) {
    root.textContent = '';
    root.hidden = false;
    // Заголовок «Дашборд» и кнопка «Обновить» убраны: вкладки сами тянут
    // данные при открытии, панель работ опрашивает /api/jobs. Пустой полосы
    // нет — отдельной строки heading больше не существует.
    // P3.12: слот панель фоновых работ (sticky на всех вкладках; пуст — незаметен)
    root.appendChild(el('div', { id: 'otk-workpanel-wrap' }));
    root.appendChild(el('div', { class: 'otk-screens' }));
  }

  function reloadState() {
    return apiGet('/api/state').then(function (st) {
      S.state = st || {};
      updateShellStatus();
      updateWorkPanel();
      return st;
    }).catch(function (err) {
      var root = document.getElementById('dashboard');
      if (root && !$('.otk-tabs', root)) {
        root.insertBefore(errNote('не удалось получить /api/state — ' + err.message), root.firstChild);
      }
      throw err;
    });
  }

  // ====================================================== P3.12: панель фоновых работ
  // Sticky-полоса на всех вкладках, пока очередь не пуста: что делает, на ком,
  // X из Y, позиция в очереди, ETA (SUP-#1 «17 минут нулей», MAR-#1 «ждал
  // вслепую», DEV-#3 «простояли за чужими джобами»). Скрыта, когда всё тихо.
  var WORK_POLL_ID = null;
  function updateWorkPanel() {
    var wrap = document.getElementById('otk-workpanel-wrap');
    if (!wrap) return;
    var active = ((S.state && S.state.jobs) || []).filter(function (j) {
      return j.status === 'running' || j.status === 'queued' || j.status === 'cancel_requested';
    });
    // P3.12: панель должна ПОЯВЛЯТЬСЯ сама, когда очередь ожила — поэтому
    // следим за ней лёгким /api/jobs (не полным /api/state) с постоянным
    // интервалом; полный state тянем только при ручном refresh.
    if (!WORK_POLL_ID) {
      WORK_POLL_ID = setInterval(function () {
        apiGet('/api/jobs?limit=50').then(function (res) {
          S.state.jobs = (res && res.jobs) || [];
          // fix5 Ф1: дифф среза — терминальные события → toast/уведомления
          watchJobsDiff(S.state.jobs);
          updateWorkPanel();
          // счётчики активного экрана сами не поедут — но панель всегда честна
        }).catch(function () {});
      }, 5000);
    }
    wrap.textContent = '';
    if (!active.length) return; // очередь пуста — панель невидима (поллинг живёт)
    var run = active.filter(function (j) { return j.status === 'running' || j.status === 'cancel_requested'; })[0] || null;
    var meta = JOB_META[(run && run.type) || ''] || { what: run ? run.type : '', why: '' };
    // fix5 Ф1 §1.3-Г: sync не знает total заранее — вместо «0 из 0» и выдуманной
    // ETA честный счётчик сделанного (анти-«демоническая ETA»)
    var syncNoTotal = run && run.type === 'sync' && meta.noTotal && !run.progress_total;
    var started = run && run.started_at ? new Date(run.started_at).getTime() : null;
    var eta = run && run.progress_total && run.progress_done > 0 && started
      ? Math.max(1, Math.round(((run.progress_total - run.progress_done) * ((Date.now() - started) / 1000)) / run.progress_done))
      : null;
    var panel = el('div', { class: 'otk-workpanel', role: 'status', 'aria-live': 'polite' }, [
      el('div', { style: 'min-width:0' }, [
        el('div', { class: 'otk-cell-strong', text:
          (run ? (run.status === 'cancel_requested' ? 'Отменяем: ' + meta.what : meta.what) : 'Очередь: ' + active.length + ' джоб(а) ждут') }),
        el('div', { class: 'otk-cell-muted', style: 'font-size:0.75rem', text: run
          ? (syncNoTotal
              ? 'получено ' + fmtInt(run.progress_done || 0) + ' отзывов · обход продолжается'
              : fmtInt(run.progress_done || 0) + ' из ' + fmtInt(run.progress_total || 0))
            + (active.length > 1 ? ' · в очереди ещё: ' + (active.length - 1) : '')
            + (run.status === 'cancel_requested' ? ' · останавливается' : '') +
            (syncNoTotal ? ' · общее число заранее неизвестно' : '')
          : 'исполнение начнётся автоматически; sync идёт первым (приоритет очереди)' }),
      ]),
      syncNoTotal ? null : (run ? jobProgressEl(run) : null),
      eta && run.status === 'running'
        ? el('span', { class: 'otk-pill muted', title: 'Оценка по темпу прогресса', text: '≈ ' + (eta >= 60 ? Math.round(eta / 60) + ' мин' : eta + ' с') })
        : null,
      el('button', {
        type: 'button', class: 'otk-btn otk-btn-secondary otk-btn-small', text: 'Очередь',
        title: 'Все джобы и отмена — вкладка «Настройки»',
        onclick: function () { setTab('settings'); },
      }),
    ].filter(Boolean));
    wrap.appendChild(panel);
    // fix5 Ф1 (§1.3-Д): второй 5с-поллинг /api/state был недостижим (WORK_POLL_ID
    // уже занят первым интервалом) — удалён; панель обновляется тем же срезом.
  }

  // ================================================================ карта экранов

  var SCREENS = {
    overview: renderOverview,
    reviews: renderReviews,
    questions: renderQuestions,
    selection: renderSelection,
    compare: renderCompare,
    settings: renderSettings,
  };

  function mount(rootEl) {
    if (S.mounted) { renderScreen(); return; }
    S.mounted = true;
    buildSkeleton(rootEl);
    reloadState().then(function () {
      restoreUiState();
      renderTabbar(rootEl);
      TABS.forEach(function (t) {
        var node = el('section', { id: 'otk-screen-' + t[0], class: 'otk-screen', hidden: t[0] !== S.tab });
        $('.otk-screens', rootEl).appendChild(node);
      });
      renderScreen();
      startFix5Watchers(); // fix5: unread-скан при загрузке + поллинг gaps (Ф2)
    }).catch(function () {
      renderTabbar(rootEl);
      // экран-заглушка с retry
      var scr = el('section', { class: 'otk-screen' });
      scr.appendChild(errNote('Сервер «Отклика» недоступен. Запустите: node dashboard/server.js'));
      scr.appendChild(el('button', {
        type: 'button', class: 'otk-btn', text: 'Повторить подключение',
        onclick: function () { S.mounted = false; mount(rootEl); },
      }));
      $('.otk-screens', rootEl).appendChild(scr);
    });
  }

  global.loadDashboard = function () {
    var root = document.getElementById('dashboard');
    if (!root) {
      // встроенный в Платон случай: секция может быть ещё не создана
      root = document.createElement('section');
      root.id = 'dashboard';
      root.className = 'workspace-section app-panel';
      var col = document.querySelector('.content-column') || document.body;
      col.appendChild(root);
    }
    S.standalone = !window.PLATON_EMBEDDED && !!document.getElementById('otk-shell-status');
    mount(root);
  };
  global.OtklikDashboard = { mount: mount, setTab: setTab };
  // fix5: отладочный/leen-проверочный доступ к watcher-функциям (CDP-верификация
  // без постановки реальных джоб); продуктивный код через этот объект не ходит.
  global.OtklikFix5 = {
    watchJobsDiff: watchJobsDiff,
    scanUnseenJobs: scanUnseenJobs,
    pollGaps: pollGaps,
    jobResultLine: jobResultLine,
    humanJobError: humanJobError,
    apiGet: apiGet,
  };
})(window);
