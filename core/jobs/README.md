# core/jobs

Исполнитель джоб: `runPendingJobs(db, handlers, {once})` — в цикле атомарно
забирает queued-джобы из `jobs` и вызывает `handlers[type](payload, jobCtx)`.

- `jobCtx.setProgress(done, total)` — прогресс в БД (агент опрашивает);
- `jobCtx.finish(ok, error)` — явная финализация (иначе успех по возврату);
- `once=true` — разобрать очередь и выйти (режим CLI); `once=false` —
  непрерывный режим сервера (возвращает `{stats, stop(), done}`).

Обработчики (sync, profile, quotes, selection_run, report, catalog_preview)
регистрируют сервер дашборда или CLI на последующих этапах.
