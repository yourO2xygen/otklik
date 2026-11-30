#!/usr/bin/env bash
# build-dist.sh — сборка дистрибутива скилла «Отклик» (zip для передачи/установки).
#
# ТРЕБОВАНИЯ К СБОРКЕ — закреплены здесь и выполняются при каждом запуске.
# Менять состав пакета руками (cp/zip) НЕЛЬЗЯ: слишком легко утащить в архив
# секрет (.env) или 161М тестовую БД.
#
#   1. Состав пакета — ТОЛЬКО: SKILL.md, README.md, manifest.json, cli.js,
#      config.json, package.json, .env.example, .gitignore, core/, dashboard/,
#      python/ (библиотека скилла для агентских скриптов).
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
cp -r core dashboard python "$STAGE/otklik/"
# python-кэш в пакет не нужен
find "$STAGE/otklik/python" -type d -name '__pycache__' -prune -exec rm -rf {} + 2>/dev/null || true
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

# --- смоук python-библиотеки --------------------------------------------------------
step "смоук: python-библиотека из staging"
(cd "$STAGE/otklik" && PYTHONDONTWRITEBYTECODE=1 python3 -B -c "
import sys; sys.path.insert(0, 'python')
import otklik as otk
assert otk.API_VERSION == '1', otk.API_VERSION
assert str(otk.get_root()).endswith('otklik'), otk.get_root()
assert otk.db_path().name == 'reviews.db', otk.db_path()
print('python ok:', otk.__version__, '| root:', otk.get_root())
") || die "python-библиотека не импортируется из staging"

# --- архив -------------------------------------------------------------------------
step "zip: otklik-$VERSION.zip"
# __pycache__ не в пакет (смоки могли оставить байткод)
find "$STAGE/otklik" -type d -name '__pycache__' -exec rm -rf {} + 2>/dev/null || true
ZIP="$ROOT/otklik-$VERSION.zip"
rm -f "$ZIP"
(cd "$STAGE" && python3 -m zipfile -c "$ZIP" otklik)
python3 - "$ZIP" <<'EOF'
import json, sys, zipfile
from pathlib import Path
z = Path(sys.argv[1])
with zipfile.ZipFile(z) as zf:
    names = [n for n in zf.namelist() if n and not n.endswith('/')]
    top = {n.split('/', 1)[0] for n in names if '/' in n}
    assert len(top) == 1 and top == {'otklik'}, f'корневых каталогов: {top}'
    assert 'otklik/manifest.json' in names, 'нет manifest.json'
    assert 'otklik/SKILL.md' in names, 'нет SKILL.md'
    assert 'otklik/reviews.db' in names, 'нет reviews.db'
    assert 'otklik/.env' not in names, 'в архиве .env!'
    json.loads(zf.read('otklik/manifest.json').decode('utf-8'))
print(f'архив ок: файлов {len(names)}, один корень otklik/, manifest валиден')
EOF

# --- валидатор Платона (если репозиторий рядом) -----------------------------------
step "валидатор установщика Платона"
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
