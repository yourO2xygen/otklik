#!/usr/bin/env node
'use strict';
// build-zip.js — общий zip-упаковщик и проверщик для сборок «Отклика».
// Используется build-dist.sh (штатная сборка) и ручной full-сборкой с live-БД,
// чтобы код упаковки не дублировался. Только Node stdlib, никаких внешних
// архиваторов; формат читается стандартными распаковщиками (unzip, python
// -m zipfile).
//
// Формат: local file header (0x04034b50) + данные, central directory
// (0x02014b50), EOCD (0x06054b50). Каталогов-записей нет (только файлы),
// имена UTF-8 (флаг 0x0800), внешние атрибуты 0o644.
//
// Метод сжатия: deflate (zlib.deflateRawSync, уровень 6), CRC32 — всегда от
// ИСХОДНЫХ данных. Если данные не сжимаются (deflate не меньше raw) — запись
// пишется методом store (0), как делают штатные zip-архиваторы.
//
// Проверка (verify): central + local заголовки, распаковка каждой записи
// (store/deflate), сверка размеров и CRC32, один корень, обязательные файлы,
// отсутствия .env, валидность manifest.json.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const DEFLATE_LEVEL = 6;

// --- CRC32 (IEEE, полином 0xedb88320) ---------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const dosDateTime = (d) => ({
  time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f),
  date: (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f),
});

// --- упаковка ----------------------------------------------------------------------

const walk = (dir, base = dir, out = []) => {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (fs.statSync(full).isDirectory()) walk(full, base, out);
    else out.push({ rel, full });
  }
  return out;
};

// Упаковка каталога sourceDir в zip-файл zipPath; содержимое оказывается
// под корнем rootName (по умолчанию — имя каталога). Возвращает статистику.
function packZip(zipPath, sourceDir, rootName = path.basename(path.resolve(sourceDir))) {
  const files = walk(sourceDir);
  const chunks = [];
  const central = [];
  let offset = 0;
  let stored = 0;
  let deflated = 0;
  let rawBytes = 0;
  let packedBytes = 0;
  for (const f of files) {
    const data = fs.readFileSync(f.full);
    let method = METHOD_DEFLATE;
    let payload = zlib.deflateRawSync(data, { level: DEFLATE_LEVEL });
    if (payload.length >= data.length) {
      // не сжалось — пишем как есть (store), как штатные zip-архиваторы
      method = METHOD_STORE;
      payload = data;
    }
    if (method === METHOD_STORE) stored += 1;
    else deflated += 1;
    rawBytes += data.length;
    packedBytes += payload.length;

    const name = Buffer.from(`${rootName}/${f.rel}`, 'utf8');
    const crc = crc32(data); // CRC32 всегда от ИСХОДНЫХ данных
    const { time, date } = dosDateTime(fs.statSync(f.full).mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);        // сигнатура local file header
    local.writeUInt16LE(20, 4);                // version needed (deflate — PKZIP 2.0)
    local.writeUInt16LE(0x0800, 6);            // флаг: UTF-8 имена
    local.writeUInt16LE(method, 8);            // метод 0=store / 8=deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);   // compressed size
    local.writeUInt32LE(data.length, 22);      // uncompressed size
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);                // extra
    chunks.push(local, name, payload);

    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);            // сигнатура central directory
    c.writeUInt16LE(20, 4);                    // version made by
    c.writeUInt16LE(20, 6);                    // version needed
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt16LE(time, 12);
    c.writeUInt16LE(date, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(payload.length, 20);       // compressed size
    c.writeUInt32LE(data.length, 24);          // uncompressed size
    c.writeUInt16LE(name.length, 28);
    c.writeUInt16LE(0, 30);                    // extra
    c.writeUInt16LE(0, 32);                    // comment
    c.writeUInt16LE(0, 34);                    // disk
    c.writeUInt16LE(0, 36);                    // internal attrs
    c.writeUInt32LE(0o644 << 16, 38);          // external attrs
    c.writeUInt32LE(offset, 42);               // смещение local-заголовка
    central.push(c, name);

    offset += local.length + name.length + payload.length;
  }
  const cdSize = central.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);           // end of central directory
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);                   // comment
  fs.writeFileSync(zipPath, Buffer.concat([...chunks, ...central, eocd]));
  return { files: files.length, stored, deflated, rawBytes, packedBytes };
}

// --- чтение и проверка --------------------------------------------------------------

// EOCD + central directory → список записей.
function readCentral(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: EOCD не найден');
  const count = buf.readUInt16LE(eocd + 10);
  const entries = [];
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`zip: битый central #${i}`);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      localOffset: buf.readUInt32LE(p + 42),
      method: buf.readUInt16LE(p + 10),
      crc: buf.readUInt32LE(p + 16),
      compSize: buf.readUInt32LE(p + 20),
      uncompSize: buf.readUInt32LE(p + 24),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// Распаковка одной записи: сверяет local-заголовок с central, распаковывает
// (store — как есть, deflate — inflateRawSync), проверяет размеры и CRC32.
function readEntryData(buf, entry) {
  const lo = entry.localOffset;
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error(`zip: битый local ${entry.name}`);
  const method = buf.readUInt16LE(lo + 8);
  const crc = buf.readUInt32LE(lo + 14);
  const compSize = buf.readUInt32LE(lo + 18);
  const uncompSize = buf.readUInt32LE(lo + 22);
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  if (method !== entry.method) throw new Error(`zip: метод local (${method}) != central (${entry.method}) для ${entry.name}`);
  if (crc !== entry.crc || compSize !== entry.compSize || uncompSize !== entry.uncompSize) {
    throw new Error(`zip: local-заголовок расходится с central для ${entry.name}`);
  }
  const start = lo + 30 + nameLen + extraLen;
  const payload = buf.subarray(start, start + compSize);
  let data;
  if (method === METHOD_STORE) data = payload;
  else if (method === METHOD_DEFLATE) data = zlib.inflateRawSync(payload);
  else throw new Error(`zip: неизвестный метод ${method} (${entry.name})`);
  if (data.length !== uncompSize) throw new Error(`zip: размер после распаковки ${entry.name}: ${data.length} != ${uncompSize}`);
  if (crc32(data) !== crc) throw new Error(`zip: CRC32 не сошёлся для ${entry.name}`);
  return data;
}

// Полная проверка архива: round-trip всех записей + контракт пакета
// (один корень, обязательные файлы, без .env, manifest валиден).
function verifyZip(zipPath, rootName = 'otklik') {
  const buf = fs.readFileSync(zipPath);
  const entries = readCentral(buf);
  const names = entries.map((e) => e.name);
  const top = new Set(names.filter((n) => n.includes('/')).map((n) => n.split('/', 1)[0]));
  if (!(top.size === 1 && top.has(rootName))) throw new Error(`корневых каталогов: ${[...top]}`);
  for (const must of [`${rootName}/manifest.json`, `${rootName}/SKILL.md`, `${rootName}/reviews.db`]) {
    if (!names.includes(must)) throw new Error(`нет ${must}`);
  }
  if (names.includes(`${rootName}/.env`)) throw new Error('в архиве .env!');
  let store = 0;
  let deflate = 0;
  for (const e of entries) {
    readEntryData(buf, e);
    if (e.method === METHOD_STORE) store += 1;
    else if (e.method === METHOD_DEFLATE) deflate += 1;
    else throw new Error(`zip: неожиданный метод ${e.method} (${e.name})`);
  }
  JSON.parse(readEntryData(buf, entries.find((e) => e.name === `${rootName}/manifest.json`)).toString('utf8'));
  return { files: entries.length, store, deflate };
}

// --- CLI ----------------------------------------------------------------------------

module.exports = { packZip, verifyZip, crc32, METHOD_STORE, METHOD_DEFLATE };

if (require.main === module) {
  const usage = () => {
    console.error('использование: node build-zip.js pack <zip> <каталог> [<корень>] | verify <zip> [<корень>]');
    process.exit(2);
  };
  const [cmd, zipPath, arg, rootName] = process.argv.slice(2);
  if (!cmd || !zipPath) usage();
  if (cmd === 'pack') {
    if (!arg) usage();
    const s = packZip(zipPath, arg, rootName);
    console.log(
      `zip: ${s.files} файлов, метод: deflate ${s.deflated} / store ${s.stored}; данные ${s.rawBytes} → ${s.packedBytes} байт`
    );
  } else if (cmd === 'verify') {
    const r = verifyZip(zipPath, arg || 'otklik');
    console.log(
      `архив ок: файлов ${r.files}, один корень, round-trip и CRC ок (store ${r.store}, deflate ${r.deflate}), manifest валиден`
    );
  } else {
    usage();
  }
}
