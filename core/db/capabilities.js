'use strict';
// Возможности источников (source_capabilities): какое поле какой источник
// реально отдаёт — provenance вместо догадок (§7.2 плана).
// Сид заполняется по факту разведки; при доработке адаптера — править здесь.

const { withTransaction } = require('./util');

const AVAIL = 'available';
const NEVER = 'never';
const PARTIAL = 'partial';

// Ключи полей — канонические для всей системы (UI предупреждает при попытке
// среза по never/partial полю из конкретного источника).
const FIELDS = {
  rating: 'оценка',
  text: 'текст отзыва',
  date: 'дата отзыва',
  review_id: 'идентификатор отзыва в сторе',
  title: 'заголовок отзыва',
  app_version: 'версия приложения',
  device: 'устройство',
  reply_text: 'ответ разработчика',
  is_edited: 'признак правки отзыва',
  thumbs: 'голоса (лайки/дизлайки)',
  total_reviews: 'всего отзывов (покрытие)',
};

// Сид по таблице §7.2 (split as:rss / as:amp; TBD-источники — partial с подписью).
const SEED = {
  'gp:scrape': {
    rating: [AVAIL, null], text: [AVAIL, null], date: [AVAIL, null], review_id: [AVAIL, null],
    title: [NEVER, 'GP batchexecute заголовок не отдаёт'],
    app_version: [AVAIL, 'reviewCreatedVersion'],
    device: [NEVER, null],
    reply_text: [AVAIL, 'ответ разработчика из batchexecute (r[7]) + дата ответа r[7][2]'],
    is_edited: [NEVER, 'правки отзывов GP не отдаёт'],
    thumbs: [AVAIL, 'только thumbs_up, дизлайки раздельно не отдаёт'],
    total_reviews: [NEVER, null],
  },
  'as:rss': {
    rating: [AVAIL, null], text: [AVAIL, null], date: [AVAIL, null], review_id: [AVAIL, null],
    title: [AVAIL, null],
    app_version: [AVAIL, null],
    device: [NEVER, null],
    reply_text: [NEVER, 'RSS не отдаёт ответы разработчика'],
    is_edited: [PARTIAL, 'эвристика: updated ≠ created'],
    thumbs: [AVAIL, 'voteSum — сумма голосов без разбивки на ±'],
    total_reviews: [NEVER, 'общее число — из AMP summary, не из RSS'],
  },
  'as:amp': {
    rating: [AVAIL, null], text: [AVAIL, null], date: [AVAIL, null], review_id: [AVAIL, null],
    title: [AVAIL, null],
    app_version: [NEVER, 'веб-прокси AMP user-reviews version не отдаёт (только RSS im:version)'],
    device: [NEVER, null],
    reply_text: [AVAIL, 'developerResponse.body + modified (дата ответа)'],
    is_edited: [AVAIL, 'явный флаг isEdited в user-reviews'],
    thumbs: [NEVER, 'AMP user-reviews voteSum не отдаёт (только в RSS)'],
    total_reviews: [AVAIL, 'SSR productRatings: totalNumberOfRatings (все оценки, вкл. без текста) + ratingCounts по звёздам'],
  },
  'rustore:web': {
    rating: [AVAIL, null], text: [AVAIL, null], date: [AVAIL, null], review_id: [AVAIL, null],
    title: [NEVER, 'RuStore web-api заголовок не отдаёт'],
    app_version: [NEVER, 'только офиц. API (tbd:rustore-official)'],
    device: [NEVER, null],
    reply_text: [AVAIL, 'ответ разработчика + repliedAt'],
    is_edited: [AVAIL, 'editedAt'],
    thumbs: [AVAIL, 'лайки и дизлайки раздельно'],
    total_reviews: [AVAIL, 'elementsCount'],
  },
  'manual:playwright': {
    rating: [AVAIL, 'по данным staging-файла'], text: [AVAIL, 'по данным staging-файла'],
    date: [AVAIL, 'по данным staging-файла'], review_id: [AVAIL, 'по данным staging-файла'],
    title: [PARTIAL, 'по данным staging-файла'],
    app_version: [PARTIAL, 'по данным staging-файла'],
    device: [PARTIAL, 'по данным staging-файла'],
    reply_text: [PARTIAL, 'по данным staging-файла'],
    is_edited: [PARTIAL, 'по данным staging-файла'],
    thumbs: [PARTIAL, 'по данным staging-файла'],
    total_reviews: [NEVER, 'объём выгрузки ручной, покрытие неизвестно'],
  },
  'tbd:appfollow': {
    // TBD — реалистичная заглушка, контракт не разведан
    ...Object.fromEntries(Object.keys(FIELDS).map((f) => [f, [PARTIAL, 'TBD — реалистичная заглушка, контракт не разведан']])),
  },
  'tbd:rustore-official': {
    rating: [PARTIAL, 'TBD — контракт не разведан'], text: [PARTIAL, 'TBD — контракт не разведан'],
    date: [PARTIAL, 'TBD — контракт не разведан'], review_id: [PARTIAL, 'TBD — контракт не разведан'],
    title: [NEVER, 'RuStore title не отдаёт'],
    app_version: [AVAIL, 'Public-Token даёт app_version; контракт TBD'],
    device: [AVAIL, 'Public-Token даёт device; контракт TBD'],
    reply_text: [PARTIAL, 'TBD — контракт не разведан'],
    is_edited: [PARTIAL, 'TBD — контракт не разведан'],
    thumbs: [PARTIAL, 'TBD — контракт не разведан'],
    total_reviews: [PARTIAL, 'TBD — контракт не разведан'],
  },
  'tbd:asc-api': {
    ...Object.fromEntries(Object.keys(FIELDS).map((f) => [f, [PARTIAL, 'TBD — App Store Connect API (свои приложения), контракт не разведан']])),
  },
  'tbd:gp-publisher': {
    ...Object.fromEntries(Object.keys(FIELDS).map((f) => [f, [PARTIAL, 'TBD — Publishing API по сервисному аккаунту, контракт не разведан']])),
  },
};

// Засеять/обновить возможности всех источников. Идемпотентен: повторный вызов
// обновляет availability/note, не трогая чужие строки (добавленные адаптерами).
function seedSourceCapabilities(db) {
  withTransaction(db, () => {
    const upsert = db.prepare(
      `INSERT INTO source_capabilities (source, field, availability, note)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (source, field) DO UPDATE SET
         availability = excluded.availability,
         note = excluded.note`
    );
    for (const [source, fields] of Object.entries(SEED)) {
      for (const [field, [availability, note]] of Object.entries(fields)) {
        upsert.run(source, field, availability, note);
      }
    }
  });
}

// Возможности одного источника (массив строк) или всех, если source не задан.
function getCapabilities(db, source = null) {
  return source
    ? db.prepare('SELECT * FROM source_capabilities WHERE source = ? ORDER BY field').all(source)
    : db.prepare('SELECT * FROM source_capabilities ORDER BY source, field').all();
}

module.exports = { seedSourceCapabilities, getCapabilities, FIELDS };
