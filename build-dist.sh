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
# zip собираем общим упаковщиком build-zip.js (local header + central directory
# + EOCD): метод deflate (zlib.deflateRawSync, уровень 6), несжимаемые данные —
# store, CRC32 от исходных данных. Тот же модуль — для full-сборки с live-БД,
# код упаковки не дублируется. Никаких внешних архиваторов; формат читается
# стандартными распаковщиками (unzip, python -m zipfile).
ZIP="$ROOT/otklik-$VERSION.zip"
rm -f "$ZIP"
node "$ROOT/build-zip.js" pack "$ZIP" "$STAGE/otklik" otklik \
  || die "не удалось собрать zip"

# проверка архива тем же инструментом: центральный каталог и локальные
# заголовки, распаковка КАЖДОЙ записи (store и deflate), сверка размеров и
# CRC32 (round-trip), один корень otklik/, обязательные файлы на месте,
# .env нет, manifest.json валиден.
node "$ROOT/build-zip.js" verify "$ZIP" otklik || die "проверка zip не прошла"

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
