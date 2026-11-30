#!/usr/bin/env bash
# build-dist.sh — сборка дистрибутива скилла «Отклик» (zip для передачи/установки).
#
# ТРЕБОВАНИЯ К СБОРКЕ — закреплены здесь и выполняются при каждом запуске.
# Менять состав пакета руками (cp/zip) НЕЛЬЗЯ: слишком легко утащить в архив
# секрет (.env) или 161М тестовую БД.
#
#   1. Состав пакета — ТОЛЬКО: SKILL.md, README.md, manifest.json, cli.js,
#      config.json, package.json, .env.example, .gitignore, core/, dashboard/
#      (библиотека агентских скриптов — core/agent — входит в core/).
#   2. Никогда не включать: .env (токен-секрет!), тестовую reviews.db и её
#      -wal/-shm, .server.log/.server.pid, research/, reports/, screenshots/,
#      PLAN.md, core/annotate/test-annotate.js (хардкод dev-путей).
#   3. БД в пакете: СВЕЖАЯ ПУСТАЯ reviews.db — схема + seedBaseQuestions
#      (ровно 22 базовых вопроса, 0 приложений, 0 отзывов, без WAL-остатков),
#      чтобы CLI-пользователь без запуска сервера имел вопросы для подборок.
#   4. manifest.json: валидный JSON; name=otklik; version == package.json;
#      name == имени в YAML-frontmatter SKILL.md (это сверяет установщик).
#   5. Секретов в пакете НЕТ: паттерн y[013]_<10+символов> (как у валидатора
#      Платона) по всем текстовым файлам — ноль совпадений. Фейстуры тестов —
#      конкатенацией ('y1'+'__…'), чтобы не спотыкать сканер.
#   6. Хардкодов путей разработчика НЕТ: строки /home/gitgut в пакете нет.
#   7. Смоук из собранного пакета: node cli.js doctor --skip-net — «Готов…»,
#      код возврата 0.
#   8. Если рядом есть ../platon — архив прогоняется через НАСТОЯЩИЙ валидатор
#      установщика Платона (skill_contract.validate_published_artifact): ok=true.
#   9. Zip: единственный корневой каталог otklik/, имя otklik-<version>.zip,
#      в выводе sha256 и размер.
#  10. --sync-platon: пересинхронизировать пакет в
#      ../platon/workspace/.opencode/skills/otklik (после установки в Платоне
#      нужен перезапуск OpenCode — restart_required у установщика).
#
# Запуск: ./build-dist.sh [--sync-platon]

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
STAGE="/tmp/opencode/otklik-dist"
PLATON_DEST="/home/gitgut/Проекты/platon/workspace/.opencode/skills/otklik"
SYNC_PLATON=0
[ "${1:-}" = "--sync-platon" ] && SYNC_PLATON=1

step() { printf '\n=== %s\n' "$1"; }
die() { printf 'ОШИБКА СБОРКИ: %s\n' "$1" >&2; exit 1; }

# --- версия и согласованность метаданных ---------------------------------------
step "метаданные"
VERSION="$(node -e "console.log(JSON.parse(require('fs').readFileSync('manifest.json','utf8')).version)")"
PKG_VERSION="$(node -e "console.log(JSON.parse(require('fs').readFileSync('package.json','utf8')).version)")"
[ "$VERSION" = "$PKG_VERSION" ] || die "version в manifest.json ($VERSION) != package.json ($PKG_VERSION)"
grep -q "^name: otklik$" SKILL.md || die "в frontmatter SKILL.md нет 'name: otklik'"
node -e "
const m=JSON.parse(require('fs').readFileSync('manifest.json','utf8'));
if (m.name!=='otklik') throw new Error('manifest.name != otklik');
if (m.status==='draft' || !m.status) throw new Error('status должен быть не-draft (иначе установщик запустит глубокую draft-валидацию)');
console.log('manifest ok:', m.name, m.version, '| status:', m.status);
" || die "manifest.json не прошёл проверки"
echo "версия: $VERSION"

# --- staging: копия строго по списку --------------------------------------------
step "пакет (ст staging: $STAGE)"
rm -rf "$STAGE" && mkdir -p "$STAGE/otklik"
cp SKILL.md README.md manifest.json cli.js config.json package.json .env.example .gitignore "$STAGE/otklik/"
cp -r core dashboard "$STAGE/otklik/"
# требование 2: dev-артефакт с хардкодом путей — не для распространения
rm -f "$STAGE/otklik/core/annotate/test-annotate.js"

# --- свежая пустая БД ------------------------------------------------------------
step "пустая БД (схема + 22 вопроса)"
node -e "
const {openDb}=require('$ROOT/core/db');
const {seedBaseQuestions}=require('$ROOT/core/annotate/base-questions');
const db=openDb('$STAGE/otklik/reviews.db');
const r=seedBaseQuestions(db);
const q=db.prepare('SELECT count(*) c FROM questions').get().c;
const a=db.prepare('SELECT count(*) c FROM apps').get().c;
const v=db.prepare('SELECT count(*) c FROM reviews').get().c;
db.close();
if (q!==22) throw new Error('вопросов '+q+', нужно 22');
if (a!==0||v!==0) throw new Error('БД не пуста: apps='+a+', reviews='+v);
console.log('БД: вопросов', q, '| приложений', a, '| отзывов', v);
" || die "не удалось создать/проверить пустую БД"
[ ! -e "$STAGE/otklik/reviews.db-wal" ] && [ ! -e "$STAGE/otklik/reviews.db-shm" ] || die "остались WAL-файлы БД"

# --- сканы пакета ----------------------------------------------------------------
step "скан секретов и dev-путей"
if grep -rInE "y[013]_[A-Za-z0-9_-]{10,}" "$STAGE/otklik" --exclude='*.db' >/dev/null 2>&1; then
  grep -rInE "y[013]_[A-Za-z0-9_-]{10,}" "$STAGE/otklik" --exclude='*.db'
  die "в пакете найден токен-паттерн y[013]_"
fi
if grep -rIl "/home/gitgut" "$STAGE/otklik" >/dev/null 2>&1; then
  die "в пакете найден хардкод пути разработчика /home/gitgut"
fi
[ ! -e "$STAGE/otklik/.env" ] || die "в пакет попал .env с секретом!"
echo "чисто: секретов нет, dev-путей нет, .env не включён"

# --- смоук из пакета --------------------------------------------------------------
step "смоук: doctor из staging"
(cd "$STAGE/otklik" && node cli.js doctor --skip-net | tail -3) || die "doctor из пакета упал"
(cd "$STAGE/otklik" && node cli.js doctor --skip-net | grep -q "Готов") || die "doctor не сказал «Готов»"

# --- смоук библиотеки агентских скриптов -----------------------------------------
step "смоук: core/agent из staging"
(cd "$STAGE/otklik" && node -e "
const otk = require('./core/agent');
if (otk.API_VERSION !== '1') throw new Error('API_VERSION ' + otk.API_VERSION);
if (!otk.ROOT.endsWith('otklik')) throw new Error('root ' + otk.ROOT);
const p = require('path').basename(otk.db_path());
if (p !== 'reviews.db') throw new Error('db ' + p);
const tpl = otk.templates();
if (!Array.isArray(tpl)) throw new Error('templates');
console.log('agent ok: root', otk.ROOT);
") || die "core/agent не загружается из staging"

# --- архив -------------------------------------------------------------------------
step "zip: otklik-$VERSION.zip"
# zip (метод store) собираем на чистом node: CRC32 + центральный каталог.
# Никаких внешних архиваторов; формат читается стандартными распаковщиками.
ZIP="$ROOT/otklik-$VERSION.zip"
rm -f "$ZIP"
( cd "$STAGE" && node - "$ZIP" otklik <<'ZIP_EOF'
'use strict';
const fs = require('node:fs');
const path = require('node:path');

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

const [zipPath, rootName] = process.argv.slice(2);
const walk = (dir, base = dir, out = []) => {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (fs.statSync(full).isDirectory()) walk(full, base, out);
    else out.push({ rel, full });
  }
  return out;
};

const files = walk(rootName);
const chunks = [];
const central = [];
let offset = 0;
for (const f of files) {
  const data = fs.readFileSync(f.full);
  const name = Buffer.from(`${rootName}/${f.rel}`, 'utf8');
  const crc = crc32(data);
  const { time, date } = dosDateTime(fs.statSync(f.full).mtime);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);   // сигнатура local file header
  local.writeUInt16LE(20, 4);           // version needed
  local.writeUInt16LE(0x0800, 6);       // флаг: UTF-8 имена
  local.writeUInt16LE(0, 8);            // метод 0 = store
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18); // compressed size
  local.writeUInt32LE(data.length, 22); // uncompressed size
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);           // extra
  chunks.push(local, name, data);

  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);       // сигнатура central directory
  c.writeUInt16LE(20, 4);               // version made by
  c.writeUInt16LE(20, 6);               // version needed
  c.writeUInt16LE(0x0800, 8);
  c.writeUInt16LE(0, 10);
  c.writeUInt16LE(time, 12);
  c.writeUInt16LE(date, 14);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(data.length, 20);
  c.writeUInt32LE(data.length, 24);
  c.writeUInt16LE(name.length, 28);
  c.writeUInt16LE(0, 30);               // extra
  c.writeUInt16LE(0, 32);               // comment
  c.writeUInt16LE(0, 34);               // disk
  c.writeUInt16LE(0, 36);               // internal attrs
  c.writeUInt32LE(0o644 << 16, 38);     // external attrs
  c.writeUInt32LE(offset, 42);          // смещение local-заголовка
  central.push(c, name);

  offset += local.length + name.length + data.length;
}
const cdSize = central.reduce((s, b) => s + b.length, 0);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);      // end of central directory
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(cdSize, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);              // comment
fs.writeFileSync(zipPath, Buffer.concat([...chunks, ...central, eocd]));
console.log(`zip: ${files.length} файлов, метод store`);
ZIP_EOF
) || die "не удалось собрать zip"

# проверка архива на чистом node: центральный каталог — один корень otklik/,
# обязательные файлы на месте, .env нет, manifest.json валиден
node - "$ZIP" <<'CHECK_EOF'
'use strict';
const fs = require('node:fs');

const zipPath = process.argv[2];
const buf = fs.readFileSync(zipPath);
let eocd = -1;
for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
  if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
}
if (eocd < 0) throw new Error('zip: EOCD не найден');
const count = buf.readUInt16LE(eocd + 10);
const cdOffset = buf.readUInt32LE(eocd + 16);
const entries = [];
let p = cdOffset;
for (let i = 0; i < count; i += 1) {
  if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`zip: битый central #${i}`);
  const nameLen = buf.readUInt16LE(p + 28);
  const extraLen = buf.readUInt16LE(p + 30);
  const commentLen = buf.readUInt16LE(p + 32);
  entries.push({
    name: buf.toString('utf8', p + 46, p + 46 + nameLen),
    localOffset: buf.readUInt32LE(p + 42),
    method: buf.readUInt16LE(p + 10),
  });
  p += 46 + nameLen + extraLen + commentLen;
}
const names = entries.map((e) => e.name);
const top = new Set(names.filter((n) => n.includes('/')).map((n) => n.split('/', 1)[0]));
if (!(top.size === 1 && top.has('otklik'))) throw new Error(`корневых каталогов: ${[...top]}`);
for (const must of ['otklik/manifest.json', 'otklik/SKILL.md', 'otklik/reviews.db']) {
  if (!names.includes(must)) throw new Error(`нет ${must}`);
}
if (names.includes('otklik/.env')) throw new Error('в архиве .env!');

const readEntry = (name) => {
  const e = entries.find((x) => x.name === name);
  if (!e) throw new Error(`zip: нет записи ${name}`);
  const lo = e.localOffset;
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error(`zip: битый local ${name}`);
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const size = buf.readUInt32LE(lo + 22);
  const start = lo + 30 + nameLen + extraLen;
  return buf.subarray(start, start + size);
};
JSON.parse(readEntry('otklik/manifest.json').toString('utf8'));
console.log(`архив ок: файлов ${names.length}, один корень otklik/, manifest валиден`);
CHECK_EOF

# --- валидатор Платона (если репозиторий рядом) -----------------------------------
step "валидатор установщика Платона"
# ВАЖНО: это внешний python-инструмент репозитория platon (skill_contract) —
# стек валидатора установщика Платона, а НЕ зависимость скилла. Сам скилл и
# вся его сборка (zip, проверки, смоуки) python не используют.
if [ -d "/home/gitgut/Проекты/platon/docker/launcher/mcp" ]; then
  PLATON_MCP="/home/gitgut/Проекты/platon/docker/launcher/mcp" python3 - "$ZIP" <<'EOF'
import json, os, sys
from pathlib import Path
sys.path.insert(0, str(Path(os.environ['PLATON_MCP'])))
from skill_contract import validate_published_artifact
r = validate_published_artifact(Path(sys.argv[1]))
print(json.dumps(r, ensure_ascii=False))
assert r['ok'], f'валидатор Платона не пропустил архив: {r["errors"]}'
EOF
else
  echo "репозиторий platon не найден — пропуск (валидатор запускается при его наличии)"
fi

# --- опция: пересинхронить пакет в Платон ----------------------------------------
if [ "$SYNC_PLATON" = "1" ]; then
  step "sync в Платон: $PLATON_DEST"
  rm -rf "$PLATON_DEST"
  mkdir -p "$PLATON_DEST"
  cp -r "$STAGE/otklik/." "$PLATON_DEST/"
  echo "скопировано; после установки перезапустить OpenCode (restart_required)"
fi

# --- итог ----------------------------------------------------------------------------
step "итог"
ls -la "$ZIP"
sha256sum "$ZIP"
echo "Готово: $ZIP"
