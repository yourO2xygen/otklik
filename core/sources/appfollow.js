'use strict';
// TBD-заглушка: AppFollow (агрегатор отзывов из сторов по ключу).
// Источник спроектирован (PLAN.md §2.6: ключевые источники primary, скрап —
// фоллбэк), но контракт НЕ разведан: нет ключа API и живого формата.
// Модуль существует, чтобы конфиг/настройки видели источник и показывали
// подпись «частично реализовано/продумано» (§7.6).

const { SourceError } = require('./http');

const ID = 'tbd:appfollow';

async function fetchNew() {
  throw new SourceError('schema_changed', 'TBD: источник спроектирован, контракт не разведан');
}

module.exports = {
  id: ID,
  store: null, // агрегатор: любые сторы
  version: 'tbd',
  status: 'TBD',
  label: 'AppFollow (агрегатор, нужен API-ключ)',
  tbd: true,
  note: 'TBD: источник спроектирован, контракт не разведан',
  fetchNew,
};
