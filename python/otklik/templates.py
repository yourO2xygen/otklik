# -*- coding: utf-8 -*-
"""Шаблоны отчётов/сравнений (templates/*.md в корне скилла).

Шаблон — md-файл: шапка (front matter между двумя '---': name, kind,
summary, apps, questions, period) + тело — структура результата, которую
агент воспроизводит по явному выбору пользователя. Каталог шапок собирается
за один проход (templates()); тела шаблонов здесь не читаются — их агент
открывает только при применении шаблона.
"""
from __future__ import annotations

import glob
import os
import re
from typing import Any, List, Optional

from .db import find_root

_LIST_FIELDS = ("apps", "questions")
_HEAD_RE = re.compile(r"^---\s*\n(.*?)\n\s*---\s*(\n|$)", re.S)


def _parse_head(text: str) -> Optional[dict]:
    """Шапка '---\\nключ: значение...\\n---' -> dict; шапки нет — None."""
    m = _HEAD_RE.match(text)
    if not m:
        return None
    head: dict = {}
    for line in m.group(1).splitlines():
        line = line.strip()
        if not line or line.startswith("#") or ":" not in line:
            continue
        key, _, val = line.partition(":")
        key = key.strip().lower()
        val = val.strip()
        if key in _LIST_FIELDS:
            val = [x.strip() for x in val.split(",") if x.strip()]
        head[key] = val
    return head


def templates(root: str = None) -> List[dict]:
    """Каталог шаблонов: шапки templates/*.md, тела не читает.

    Возвращает [{file, path, name, kind, summary, apps, questions, period}];
    файл без шапки или нечитаемый — {file, path, error}. Папки нет или
    пуста — []. Параметр root — корень скилла (по умолчанию find_root()).
    """
    base = root or find_root()
    if not base:
        return []
    out: List[dict] = []
    for path in sorted(glob.glob(os.path.join(base, "templates", "*.md"))):
        if os.path.basename(path) == "README.md":
            continue  # документация папки, не шаблон
        entry: Any = {"file": os.path.basename(path), "path": path}
        try:
            with open(path, encoding="utf-8") as f:
                head = _parse_head(f.read())
        except OSError as e:
            entry["error"] = f"не читается: {e}"
        else:
            if not head:
                entry["error"] = "нет шапки '--- ... ---' в первых строках"
            else:
                entry.update(head)
                entry.setdefault("kind", "report")
        out.append(entry)
    return out
