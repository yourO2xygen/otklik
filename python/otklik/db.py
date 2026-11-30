# -*- coding: utf-8 -*-
"""Поиск корня скилла и подключение к reviews.db (SQLite, WAL).

Корень скилла — каталог, где лежат cli.js + SKILL.md + reviews.db. Определяется:
1) env OTKLIK_ROOT;
2) по положению самого пакета (<корень>/python/otklik/);
3) подъёмом от текущего каталога (до 8 уровней).

БД: env OTKLIK_DB, иначе <корень>/reviews.db.

Подключение — обычное (read-write): БД в WAL, читатели не мешают писателю,
а при «подвисшем» -wal файле read-only подключение не смогло бы его
восстановить. Все чистые читатели работают в autocommit и ничего не пишут.
"""
from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional, Union

from .errors import OtklikError
from .util import row_to_dict

_PATH_LIKE = Union[str, os.PathLike, None]

# маркеры корня скилла
_MARKERS = ("cli.js", "SKILL.md")


def find_root(explicit: _PATH_LIKE = None) -> Path:
    """Каталог скилла «Отклик». OtklikError, если не найден."""
    cand = explicit or os.environ.get("OTKLIK_ROOT")
    if cand:
        p = Path(cand).expanduser().resolve()
        if (p / "cli.js").exists():
            return p
        raise OtklikError(f"OTKLIK_ROOT={cand}: cli.js не найден в этом каталоге")

    # по положению пакета: <root>/python/otklik/db.py
    here = Path(__file__).resolve()
    p = here.parents[1].parent
    if (p / "cli.js").exists():
        return p

    # подъём от cwd
    p = Path.cwd().resolve()
    for _ in range(8):
        if (p / "cli.js").exists():
            return p
        if p.parent == p:
            break
        p = p.parent

    raise OtklikError(
        "Не найден корень скилла «Отклик» (каталог с cli.js). "
        "Задайте env OTKLIK_ROOT=/путь/к/otklik или распакуйте/запустите скрипт рядом со скиллом."
    )


ROOT: Optional[Path] = None  # фиксация корня (менять через set_root())


def set_root(path: _PATH_LIKE) -> Path:
    """Явно зафиксировать корень скилла (удобно, если скилл не в одном дереве со скриптом)."""
    global ROOT
    ROOT = find_root(path)
    return ROOT


def get_root() -> Path:
    return ROOT or find_root()


def db_path(explicit: _PATH_LIKE = None, root: _PATH_LIKE = None) -> Path:
    """Путь к reviews.db: явный аргумент > env OTKLIK_DB > <корень>/reviews.db."""
    if explicit:
        return Path(explicit).expanduser().resolve()
    env = os.environ.get("OTKLIK_DB")
    if env:
        return Path(env).expanduser().resolve()
    base = get_root() if root is None else find_root(root)
    return base / "reviews.db"


def connect(path: _PATH_LIKE = None) -> sqlite3.Connection:
    """Подключение к БД с настройками ядра (busy_timeout 5000, foreign_keys)."""
    p = db_path(path)
    if not p.exists():
        raise OtklikError(
            f"БД не найдена: {p}\n"
            "Похоже, скилл ещё ни разу не запускался. Выполните в каталоге скилла "
            "`node cli.js status` (создаст схему), либо проверьте OTKLIK_DB/OTKLIK_ROOT."
        )
    con = sqlite3.connect(str(p), timeout=5.0)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout = 5000")
    con.execute("PRAGMA foreign_keys = ON")
    return con


@contextmanager
def conn(db: Optional[sqlite3.Connection] = None, path: _PATH_LIKE = None) -> Iterator[sqlite3.Connection]:
    """Единая точка доступа: передано готовое соединение — используем его,
    иначе открываем (и закрываем после). Все читатели библиотеки так живут."""
    if db is not None:
        yield db
        return
    con = connect(path)
    try:
        yield con
    finally:
        con.close()


def q(db: sqlite3.Connection, sql: str, *params) -> list:
    """SELECT -> список dict."""
    return [row_to_dict(r) for r in db.execute(sql, params).fetchall()]


def one(db: sqlite3.Connection, sql: str, *params) -> Optional[dict]:
    """SELECT одной строки -> dict | None."""
    r = db.execute(sql, params).fetchone()
    return row_to_dict(r) if r is not None else None


def scalar(db: sqlite3.Connection, sql: str, *params):
    """SELECT одного значения (первая колонка первой строки)."""
    r = db.execute(sql, params).fetchone()
    return None if r is None else r[0]
