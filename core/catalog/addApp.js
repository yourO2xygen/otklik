'use strict';
// Добавление приложения из результатов каталога в базу «Отклика»:
// карточка в apps + привязки ID в сторах (app_store_ids) через core/db.
// Требование UI (PLAN §7.5): никаких авто-склеек — пользователь сам выбрал
// кандидатов в форме каталога, здесь только фиксация его выбора.

const { addApp, addStoreId, listApps, listStoreIds } = require('../db/apps');

// Нормализация имени для сопоставления (как в core/catalog/resolve):
// нижний регистр, всё не-буквенно-цифровое → пробел, пробелы схлопываются.
function normName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Бренд-совпадение: «Gmail – почта от Google» это тот же «Gmail».
// Совпадает, если имена равны ИЛИ одно начинается с другого и «хвост» —
// минимум 2 слова (подзаголовок-описание). Хвост из 1 слова — другой продукт
// («Gmail Go», «Gmail Lite») — не склеиваем.
function brandMatch(a, b) {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short_, long_] = x.length <= y.length ? [x, y] : [y, x];
  if (!long_.startsWith(short_ + ' ')) return false;
  const tail = long_.slice(short_.length).trim();
  return tail.split(' ').length >= 2;
}

// Канонические ссылки на приложение в сторе (для app_store_ids.store_url)
const STORE_URL_BUILDERS = {
  google_play: (id) => `https://play.google.com/store/apps/details?id=${id}`,
  app_store: (id) => `https://apps.apple.com/ru/app/id${id}`,
  rustore: (id) => `https://www.rustore.ru/catalog/app/${id}`,
};

// Транслитерация кириллицы для человекочитаемого app_key («Яндекс Музыка» → yandeks-muzyka)
const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya',
};

// app_key = slug(name): нижний регистр, кириллица транслитерируется,
// всё не-буквенно-цифровое → дефис, дефисы по краям срезаются.
function slugify(name) {
  const translit = String(name)
    .toLowerCase()
    .split('')
    .map((ch) => (CYR_MAP[ch] !== undefined ? CYR_MAP[ch] : ch))
    .join('');
  const slug = translit
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'app';
}

// Создать/обновить приложение с привязками к сторам.
// Аргументы: {name, ids: {google_play?, app_store?, rustore?}, icon_url?, developer?}.
// ids: значение — store_app_id стора (GP/RuStore: packageName; AS: numeric id).
// Возвращает {app: <строка apps>, ids: {<store>: <строка app_store_ids>}}.
// Повторный вызов с тем же name обновляет карточку и привязки (UPSERT в core/db).
function addAppFromCatalog(db, { name, ids = {}, icon_url = null, developer = null }) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('addAppFromCatalog: обязательное поле name');
  }

  // валидируем и нормализуем ids
  const validIds = {};
  for (const [store, id] of Object.entries(ids || {})) {
    if (id == null || id === '') continue; // стор не выбран — пропускаем
    if (!(store in STORE_URL_BUILDERS)) {
      throw new Error(`addAppFromCatalog: неизвестный стор «${store}»`);
    }
    validIds[store] = String(id).trim();
  }
  if (Object.keys(validIds).length === 0) {
    throw new Error('addAppFromCatalog: нужен хотя бы один store_app_id (ids)');
  }

  // Дедупликация «одно приложение, разные имена в разных сторах»
  // (AS: «Gmail – почта от Google», GP: «Gmail»). Ищем существующую карточку:
  // 1) тот же app_key (slug имени) — обычный повторный вызов;
  // 2) бренд-совпадение имени (длинное имя с подзаголовком = короткое);
  // 3) у приложения уже привязан тот же store_app_id в одном из выбираемых
  //    сторов (точное доказательство, что карточка об этом же приложении).
  // Найдена — привязываем новые сторы к ней (и возвращаем из скрытых),
  // нет — создаём новую. «Gmail Go» бренд-матчем не зацепится (хвост 1 слово).
  const all = listApps(db, { withHidden: true });
  let target = all.find((a) => a.app_key === slugify(name));
  if (!target) target = all.find((a) => brandMatch(a.name, name));
  if (!target) {
    for (const a of all) {
      const binds = listStoreIds(db, a.app_key);
      if (binds.some((b) => validIds[b.store] === b.store_app_id)) { target = a; break; }
    }
  }

  const app_key = target ? target.app_key : slugify(name);
  // при склейке в существующую карточку сохраняем её изначальное имя
  // («Gmail»), чтобы app_key и название оставались стабильными
  const app = addApp(db, { app_key, name: target ? target.name : name.trim(), icon_url, developer });

  // каждая привязка — короткая транзакция (вложенность запрещена, PLAN §6)
  const bindings = {};
  for (const [store, id] of Object.entries(validIds)) {
    bindings[store] = addStoreId(db, app_key, store, id, STORE_URL_BUILDERS[store](id));
  }
  return { app, ids: bindings };
}

module.exports = { addAppFromCatalog, slugify, STORE_URL_BUILDERS };
