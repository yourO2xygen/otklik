'use strict';
// resolveByName(query) — удобная обёртка для агента: поиск по трём сторам
// (searchAllStores) + попытка сгруппировать кандидатов в «похоже одно и то же
// приложение» по нормализованному имени.
//
// ВАЖНО (PLAN §7.5): это НЕ авто-склейка. Группа — только догадка (guess):
// в UI пользователь видит три секции и сопоставляет их глазами (иконка+имя+
// разработчик). Сопоставление имён — эвристика, возможны и пропуски, и лишние
// склейки; она лишь расставляет кандидатов по полкам.
//
// Формат: [{name_guess, candidates: {app_store: [...], google_play: [...], rustore: [...]}}].
// Если стор упал, его секция в каждой группе — {error: '...'} (как в searchAllStores).

const { searchAllStores } = require('./search');

const STORE_ORDER = ['google_play', 'app_store', 'rustore']; // GP первым: имена точнее

// Нормализация имени: нижний регистр, всё не-буквенно-цифровое → пробел,
// пробелы схлопываются. «Кинопоиск－фильмы，сериалы» → «кинопоиск фильмы сериалы».
function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function tokensOf(norm) {
  return norm.split(' ').filter((t) => t.length > 1);
}

// Похоже ли одно нормализованное имя на другое.
// Эвристика (осознанно мягкая — всё равно guess):
//  • точное совпадение или взаимное вхождение подстрокой (бренд-подзаголовки: «Яндекс Музыка» ⊂ «Яндекс Музыка, Книги, Подкасты»);
//  • жаккард по токенам ≥ 0.7 (почти одинаковый набор слов);
//  • одинаковый первый токен (бренд) + жаккард ≥ 0.3 — у одного приложения
//    в разных сторах бывают разные подзаголовки («Кинопоиск: кино и сериалы» vs «Кинопоиск－фильмы，сериалы，спорт»).
function namesSimilar(normA, normB) {
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.includes(normB) || normB.includes(normA)) return true;
  const ta = tokensOf(normA);
  const tb = tokensOf(normB);
  if (ta.length === 0 || tb.length === 0) return false;
  let inter = 0;
  for (const t of ta) if (tb.includes(t)) inter++;
  const union = ta.length + tb.length - inter;
  const jaccard = inter / union;
  if (jaccard >= 0.7) return true;
  if (ta[0] === tb[0] && jaccard >= 0.3) return true;
  return false;
}

// Поиск + группировка. Возвращает массив групп (см. шапку модуля).
async function resolveByName(query) {
  const sections = await searchAllStores(query);

  // упавшие сторы: ошибку повторяем в каждой группе (соглашение searchAllStores)
  const errors = {};
  const lists = {};
  for (const store of ['app_store', 'google_play', 'rustore']) {
    const sec = sections[store];
    if (Array.isArray(sec)) lists[store] = sec;
    else errors[store] = sec && sec.error ? sec.error : 'неизвестная ошибка стора';
  }
  if (Object.keys(lists).length === 0) {
    // все три стора упали — это не «пустой результат», это авария
    throw new Error(
      'resolveByName: все сторы вернули ошибку: ' +
        Object.entries(errors).map(([s, e]) => `${s}: ${e}`).join('; '),
    );
  }

  // группы: идём по сторам в порядке STORE_ORDER, кандидатов каждого стора —
  // в их порядке релевантности; первый кандидат нераспознанного имени открывает
  // новую группу, остальные притягиваются к похожим
  const groups = [];
  const pushToGroup = (store, candidate) => {
    const norm = normalizeName(candidate.name);
    for (const g of groups) {
      if (namesSimilar(norm, g._norm)) {
        g.candidates[store].push(candidate);
        return;
      }
    }
    groups.push({
      name_guess: candidate.name,
      _norm: norm,
      candidates: {
        app_store: [],
        google_play: [],
        rustore: [],
      },
    });
    groups[groups.length - 1].candidates[store].push(candidate);
  };

  for (const store of STORE_ORDER) {
    if (!lists[store]) continue;
    for (const candidate of lists[store]) {
      pushToGroup(store, candidate);
    }
  }

  // сортировка: группы, где сошлось больше сторов, — выше; затем по порядку появления
  const storeCount = (g) => STORE_ORDER.filter((s) => g.candidates[s].length > 0).length;
  groups.sort((a, b) => storeCount(b) - storeCount(a));

  // помечаем догадку и убираем служебное поле нормализации
  for (const g of groups) {
    for (const store of Object.keys(errors)) {
      if (g.candidates[store].length === 0) g.candidates[store] = { error: errors[store] };
    }
    g.guess = true; // признак «это предположение, не склейка»
    delete g._norm;
  }

  // группы создаются только реальными кандидатами, пустых не бывает;
  // ошибка стора не превращает группу в пустую
  return groups;
}

module.exports = { resolveByName, normalizeName, namesSimilar };
