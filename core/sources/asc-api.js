'use strict';
// TBD-заглушка: App Store Connect API (отзывы только СВОИХ приложений,
// JWT по приватному ключу из ASC). Контракт не разведан (ключа нет).

const { SourceError } = require('./http');

const ID = 'tbd:asc-api';

async function fetchNew() {
  throw new SourceError('schema_changed', 'TBD: источник спроектирован, контракт не разведан');
}

module.exports = {
  id: ID,
  store: 'app_store',
  version: 'tbd',
  status: 'TBD',
  label: 'App Store Connect API (свои приложения, JWT)',
  tbd: true,
  note: 'TBD: источник спроектирован, контракт не разведан',
  fetchNew,
};
