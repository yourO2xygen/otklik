'use strict';
// Библиотечный раннер джоб. Обработчики передаются снаружи — их зарегистрирует
// сервер дашборда (постоянный процесс, §2.2) или CLI (исполняет сам).
// Раннер в цикле атомарно забирает queued-джобы и вызывает
// handlers[type](payload, jobCtx), где jobCtx = { setProgress(done, total),
// finish(ok, error) }. Статусы: queued → running → done | failed.
// Никакой сети: вся работа — в БД и в переданных обработчиках.

const dbJobs = require('../db/jobs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Исполнить одну захваченную джобу. Возвращает 'done' | 'failed'.
async function processJob(db, handlers, job) {
  const startedAt = Date.now();
  let finished = false;
  let outcome = null;

  const jobCtx = {
    // Прогресс джобы (счётчики видны агенту через jobs-таблицу).
    // P2.9: сотрудничающая отмена — на каждом обновлении проверяем статус:
    // 'cancel_requested' → джоба завершается как cancelled.
    setProgress(done, total) {
      if (finished) return;
      const status = dbJobs.getJobStatus(db, job.id);
      if (status === 'cancel_requested') {
        dbJobs.updateJob(db, job.id, { status: 'cancelled', error: 'отменена пользователем' });
        db.prepare('UPDATE jobs SET finished_at = ? WHERE id = ?').run(new Date().toISOString(), job.id);
        finished = true;
        outcome = 'cancelled';
        const err = new Error('джоба отменена пользователем');
        err.jobCancelled = true;
        throw err;
      }
      dbJobs.updateJob(db, job.id, {
        progress_done: done,
        ...(total !== undefined ? { progress_total: total } : {}),
      });
    },
    // Явная финализация из обработчика; без неё успех по возврату handler'а
    finish(ok, error = null) {
      if (finished) return;
      finished = true;
      outcome = ok ? 'done' : 'failed';
      dbJobs.finishJob(db, job.id, ok, error);
    },
  };

  // Некорректный payload — сразу failed, без вызова обработчика
  let payload;
  try {
    payload = JSON.parse(job.payload_json);
  } catch (err) {
    outcome = 'failed';
    jobCtx.finish(false, `payload не парсится: ${err.message}`);
    return outcome;
  }

  const handler = handlers ? handlers[job.type] : undefined;
  if (typeof handler !== 'function') {
    outcome = 'failed';
    jobCtx.finish(false, `нет обработчика для типа "${job.type}"`);
    return outcome;
  }

  console.log(`[jobs] #${job.id} ${job.type}: running`);
  let result; // fix5 S1: возврат обработчика — итог джобы (result_json)
  try {
    result = await handler(payload, jobCtx);
    if (!finished) jobCtx.finish(true); // обработчик молча отработал — успех
  } catch (err) {
    if (!err || !err.jobCancelled) jobCtx.finish(false, err && err.message ? err.message : String(err));
  }
  // Фиксируем итог (не перетирая уже записанный): sync — added/changed/…,
  // profile — annotated/total/cost, selection_run — прогон, report — путь.
  // Отменённые и бросившие исключение — без результата (error достаточно).
  if (outcome !== 'cancelled') dbJobs.setJobResult(db, job.id, result);
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (outcome === 'failed') {
    console.log(`[jobs] #${job.id} ${job.type}: failed (${secs} c)`);
  } else if (outcome === 'cancelled') {
    console.log(`[jobs] #${job.id} ${job.type}: cancelled (${secs} c)`);
  } else {
    console.log(`[jobs] #${job.id} ${job.type}: done (${secs} c)`);
  }
  if (!outcome) outcome = 'done';
  return outcome;
}

// Главный вход.
//   once=true (по умолчанию): разобрать текущую очередь до пустоты и вернуть
//     {stats} — режим CLI «исполнить накопленное и выйти».
//   once=false: непрерывный режим сервера — возвращает {stats, stop(), done}:
//     stop() просит остановиться (текущая джоба доиграет до конца), done —
//     промис, который резолвится после остановки.
// Опции: pollIntervalMs (пауза при пустой очереди в непрерывном режиме, 2000 мс).
async function runPendingJobs(db, handlers, opts = {}) {
  const once = opts.once !== false;
  const stats = { done: 0, failed: 0, cancelled: 0 };

  if (once) {
    for (;;) {
      const job = dbJobs.claimNextJob(db);
      if (!job) break;
      stats[await processJob(db, handlers, job)] += 1;
    }
    return { stats };
  }

  // Непрерывный режим
  const state = { stopRequested: false };
  const loop = (async () => {
    while (!state.stopRequested) {
      const job = dbJobs.claimNextJob(db);
      if (!job) {
        await sleep(opts.pollIntervalMs ?? 2000);
        continue;
      }
      stats[await processJob(db, handlers, job)] += 1;
    }
  })();
  return {
    stats,
    stop() {
      state.stopRequested = true;
    },
    done: loop,
  };
}

module.exports = { runPendingJobs };
