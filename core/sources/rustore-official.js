'use strict';
// TBD-заглушка: официальный API RuStore (public-api-m.rustore.ru, Public-Token).
// Разведка закрыла гипотезу «работает без ключа» (404 на feedback-эндпоинтах
// без Public-Token — rustore-research.md). Достоинство офиц. API: даёт
// app_version и device, которых нет в web-api. Контракт не разведан.

const { SourceError } = require('./http');

const ID = 'tbd:rustore-official';

async function fetchNew() {
  throw new SourceError('schema_changed', 'TBD: источник спроектирован, контракт не разведан');
}

module.exports = {
  id: ID,
  store: 'rustore',
  version: 'tbd',
  status: 'TBD',
  label: 'RuStore официальный API (Public-Token: app_version/device)',
  tbd: true,
  note: 'TBD: источник спроектирован, контракт не разведан',
  fetchNew,
};
