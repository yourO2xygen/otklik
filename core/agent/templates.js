'use strict';
// core/agent/templates.js — шаблоны отчётов/сравнений (templates/*.md в корне
// скилла); зеркало python/otklik/templates.py.
//
// Шаблон — md-файл: шапка (front matter между двумя '---': name, kind,
// summary, apps, questions, period) + тело — структура результата, которую
// агент воспроизводит по явному выбору пользователя. Каталог шапок собирается
// за один проход; тела шаблонов здесь не читаются — их агент открывает
// только при применении шаблона.

const fs = require('node:fs');
const path = require('node:path');

const { findRoot } = require('./env');

const LIST_FIELDS = ['apps', 'questions'];

// Шапка '---\nключ: значение...\n---' -> объект; шапки нет — null.
// apps/questions — списки (через запятую), остальные поля — строки.
function parseHead(text) {
  const m = /^---\s*\n([\s\S]*?)\n\s*---\s*(\n|$)/.exec(text);
  if (!m) return null;
  const head = {};
  for (let line of m[1].split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#') || !line.includes(':')) continue;
    const i = line.indexOf(':');
    const key = line.slice(0, i).trim().toLowerCase();
    let val = line.slice(i + 1).trim();
    if (LIST_FIELDS.includes(key)) {
      val = val.split(',').map((x) => x.trim()).filter(Boolean);
    }
    head[key] = val;
  }
  return head;
}

// Каталог шаблонов: шапки templates/*.md, тела не читает.
// Возвращает [{file, path, name, kind, summary, apps, questions, period}];
// файл без шапки или нечитаемый — {file, path, error}. Папки нет или пуста — [].
// opts: {root} — корень скилла (по умолчанию корень библиотеки).
function templates(opts = {}) {
  const base = opts.root ? path.resolve(String(opts.root)) : findRoot();
  const dir = path.join(base, 'templates');
  let files = [];
  try {
    files = fs.readdirSync(dir).sort().filter((f) => f.endsWith('.md'));
  } catch (_) {
    return []; // папки нет — пусто, не ошибка
  }
  const out = [];
  for (const file of files) {
    if (file === 'README.md') continue; // документация папки, не шаблон
    const filePath = path.join(dir, file);
    const entry = { file, path: filePath };
    try {
      const head = parseHead(fs.readFileSync(filePath, 'utf8'));
      if (!head) {
        entry.error = "нет шапки '--- ... ---' в первых строках";
      } else {
        Object.assign(entry, head);
        if (entry.kind === undefined) entry.kind = 'report';
      }
    } catch (e) {
      entry.error = `не читается: ${e && e.message ? e.message : String(e)}`;
    }
    out.push(entry);
  }
  return out;
}

module.exports = { templates, parseHead };
