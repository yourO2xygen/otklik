'use strict';
// Один тик авто-синка (fix5 Ф2 / S2). Сервер дашборда дергает его по таймеру
// (интервал из app_settings, дефолт 30 мин), CLI/тесты — напрямую.
//
// Правила тика:
//   - только УЖЕ добавленные видимые приложения × их привязки сторов;
//   - инкрементально: pages/ignoreWatermark НЕ передаются → sync идёт по
//     watermark с допуском WATERMARK_SKEW_MS (1–2 страницы на пару, паузы
//     pauseMs уже в config) — торги не душим;
//   - дедуп: enqueueSyncJob (P2.9) не ставит вторую джобу на ту же пару;
//     результат null → тихо считаем дублем, ручная постановка не страдает;
//   - broken-источники (source_health.status='broken') пропускаем, после
//     recordSourceOk восстановятся сами;
//   - origin:'auto' в payload — фронт не показывает эти джобы как
//     «пользовательские», но читает их итоги (result_json.added) для
//     уведомлений «новые отзывы»;
//   - НИКАКОЙ разметки: авто — только сбор; разметка всегда через confirm.

const appsDb = require('../db/apps');
const adapterCore = require('./adapter');
const { enqueueSyncJob } = require('./sync');

function autoSyncTick(db) {
  const stats = { pairs: 0, enqueued: 0, dup: 0, skipped_broken: 0 };
  const broken = new Set(
    db
      .prepare("SELECT source FROM source_health WHERE status = 'broken'")
      .all()
      .map((r) => r.source)
  );
  for (const app of appsDb.listApps(db)) {
    for (const bind of appsDb.listStoreIds(db, app.app_key)) {
      stats.pairs += 1;
      const adapter = adapterCore.getPrimaryAdapter(bind.store);
      if (!adapter || adapter.status === 'TBD' || broken.has(adapter.id)) {
        stats.skipped_broken += 1;
        continue;
      }
      const id = enqueueSyncJob(db, {
        app_key: app.app_key,
        store: bind.store,
        origin: 'auto',
      });
      if (id) stats.enqueued += 1;
      else stats.dup += 1;
    }
  }
  return stats;
}

module.exports = { autoSyncTick };
