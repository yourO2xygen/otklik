'use strict';
// TBD-заглушка: Google Play Publishing API (reviews/replies по сервисному
// аккаунту разработчика; официальные лимиты за последние 7 дней). Контракт
// не разведан (сервисного аккаунта нет).

const { SourceError } = require('./http');

const ID = 'tbd:gp-publisher';

async function fetchNew() {
  throw new SourceError('schema_changed', 'TBD: источник спроектирован, контракт не разведан');
}

module.exports = {
  id: ID,
  store: 'google_play',
  version: 'tbd',
  status: 'TBD',
  label: 'Google Play Publishing API (сервисный аккаунт)',
  tbd: true,
  note: 'TBD: источник спроектирован, контракт не разведан',
  fetchNew,
};
