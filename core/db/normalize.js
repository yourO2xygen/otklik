'use strict';
// Нормализация текста и хэш отзыва.
// На них завязаны: кэш разметки (text_hash в reviews/annotations) и
// валидация цитат (нормализованная подстрока body).

const crypto = require('node:crypto');

// Unicode NFC → нижний регистр → «ё»→«е» → схлопывание пробелов → обрезка.
function normalizeText(text) {
  if (text === null || text === undefined) return '';
  let s = String(text);
  s = s.normalize('NFC');
  s = s.toLowerCase();
  s = s.replace(/ё/g, 'е');
  s = s.replace(/\s+/g, ' ');
  return s.trim();
}

// sha256 (hex) нормализованного текста — ключ кэша аннотаций.
function textHash(text) {
  return crypto.createHash('sha256').update(normalizeText(text), 'utf8').digest('hex');
}

module.exports = { normalizeText, textHash };
