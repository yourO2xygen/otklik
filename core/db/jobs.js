'use strict';
// Джобы (таблица jobs): постановка, атомарный захват, прогресс, финализация.
// Статусы: queued | running | paused | done | failed | cancelled.
// Исполнитель — сервер дашборда (или CLI через core/jobs/runner.js).

const { nowIso, withTransaction, val } = require('./util');

// Колоночная миграция (fix5 S1, паттерн P0.4 как apps.hidden): колонка
// jobs.result_json появляется на живых базах лениво и идемпотентно — итог
// обработчика (sync: added/…, profile: annotated/total, report: path) больше
// не выбрасывается, фронт строит из него финальные уведомления.
let resultColChecked = null;
function ensureJobsSchema(db) {
  if (resultColChecked === db) return; // уже мигрировали эту БД
  try {
    db.exec('ALTER TABLE jobs ADD COLUMN result_json TEXT');
  } catch (e) {
    // колонка уже есть — нормальный путь повторных запусков («duplicate column
    // name») и свежих БД, где колонка уже в schema.sql
  }
  resultColChecked = db;
}

// Максимальный размер фиксируемого итога — страховка от разросшихся списков
// (например, failures у profile на большом корпусе).
const RESULT_JSON_MAX = 100000;

// Поставить джобу в очередь. payload — объект (сериализуется) или готовая JSON-строка.
// opts.priority: больше — раньше исполнится (P2.9: sync > profile/прогоны > прочее).
// Возвращает id. Дедуп джоб (тип, app_key, store) — забота постановщика (§7.3).
const JOB_PRIORITY = { sync: 10, profile: 5, selection_run: 5 };
function enqueueJob(db, type, payload, opts = {}) {
  ensureJobsSchema(db);
  if (!type) throw new Error('enqueueJob: type обязателен');
  const payloadJSON =
    typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  const priority = Number.isFinite(Number(opts.priority))
    ? Number(opts.priority)
    : JOB_PRIORITY[type] ?? 0;
  const r = db
    .prepare('INSERT INTO jobs (type, payload_json, status, created_at, priority) VALUES (?, ?, ?, ?, ?)')
    .run(type, payloadJSON, 'queued', nowIso(), val(priority));
  return Number(r.lastInsertRowid);
}

// Атомарно захватить следующую queued-джобу (одним оператором UPDATE+RETURNING,
// поэтому безопасно и при нескольких процессах): статус → running, started_at.
// Порядок: сперва БОЛЕЕ приоритетные (priority DESC), среди равных — кто раньше
// встал (id ASC). Возвращает строку джобы или null, если очередь пуста.
function claimNextJob(db) {
  return (
    db
      .prepare(
        `UPDATE jobs SET status = 'running', started_at = ?
         WHERE id = (SELECT id FROM jobs WHERE status = 'queued' ORDER BY priority DESC, id LIMIT 1)
         RETURNING id, type, payload_json, status, progress_done, progress_total,
                   error, result_json, created_at, started_at, finished_at`
      )
      .get(nowIso()) || null
  );
}

// Частичное обновление джобы: {progress_done, progress_total, status, error}.
// Не трогает неуказанные поля.
function updateJob(db, id, { progress_done, progress_total, status, error } = {}) {
  const sets = [];
  const params = [];
  if (progress_done !== undefined) { sets.push('progress_done = ?'); params.push(val(progress_done)); }
  if (progress_total !== undefined) { sets.push('progress_total = ?'); params.push(val(progress_total)); }
  if (status !== undefined) { sets.push('status = ?'); params.push(status); }
  if (error !== undefined) { sets.push('error = ?'); params.push(val(error)); }
  if (!sets.length) return;
  params.push(id);
  db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

// Зафиксировать итог обработчика (fix5 S1). Пишется один раз: уже
// зафиксированный результат не перетирается (result_json IS NULL updateTime).
// undefined/нечитайный объект → тихо пропускаем: итог — удобство, не контракт.
function setJobResult(db, id, result) {
  ensureJobsSchema(db);
  if (result === undefined || result === null) return;
  let json;
  try {
    json = JSON.stringify(result);
  } catch (e) {
    json = JSON.stringify({ error: 'итог не сериализуется' });
  }
  if (typeof json !== 'string' || json.length > RESULT_JSON_MAX) return;
  db.prepare('UPDATE jobs SET result_json = ? WHERE id = ? AND result_json IS NULL')
    .run(json, id);
}

// Финализация: ok=true → done, иначе failed (+ текст ошибки). Идемпотентна:
// повторный вызов по завершённой джобе ничего не меняет.
function finishJob(db, id, ok, error = null) {
  db.prepare(
    `UPDATE jobs SET status = CASE WHEN ? THEN 'done' ELSE 'failed' END,
                     error = ?, finished_at = ?
     WHERE id = ? AND status IN ('running', 'cancel_requested')`
  ).run(val(ok), ok ? null : val(error), nowIso(), id);
}

// P2.9: отмена джобы. queued → отмена сразу; running → сотрудничающая
// отмена: статус 'cancel_requested', раннер увидит это на ближайшем
// setProgress и остановит обработчик (джоба завершится как cancelled).
// Заметка: обработчик, который не зовёт setProgress, доиграет до конца.
function cancelJob(db, id) {
  const cur = db.prepare('SELECT status FROM jobs WHERE id = ?').get(id);
  if (!cur) return null;
  if (cur.status === 'queued') {
    db.prepare(`UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'`).run(nowIso(), id);
    return 'cancelled';
  }
  if (cur.status === 'running') {
    db.prepare(`UPDATE jobs SET status = 'cancel_requested' WHERE id = ? AND status = 'running'`).run(id);
    return 'cancel_requested';
  }
  return cur.status; // уже завершена — ничего не меняем
}

// Статус джобы одним запросом (раннеру для отслеживания отмены).
function getJobStatus(db, id) {
  return db.prepare('SELECT status FROM jobs WHERE id = ?').get(id)?.status ?? null;
}

// Список джоб (новые сверху). {status?, limit=20}.
function listJobs(db, { status, limit = 20 } = {}) {
  const sql = status
    ? 'SELECT * FROM jobs WHERE status = ? ORDER BY id DESC LIMIT ?'
    : 'SELECT * FROM jobs ORDER BY id DESC LIMIT ?';
  return status
    ? db.prepare(sql).all(status, limit)
    : db.prepare(sql).all(limit);
}

module.exports = { enqueueJob, claimNextJob, updateJob, finishJob, listJobs, cancelJob, getJobStatus, setJobResult, ensureJobsSchema, JOB_PRIORITY };
