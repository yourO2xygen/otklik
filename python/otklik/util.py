# -*- coding: utf-8 -*-
"""Мелкие помощники otklik — точные зеркала логики node-ядра.

Зеркала:
- as_list/norm_date/fts_expr  <- core/query/index.js (arr, normDate, ftsQuery, combineFts)
- normalize_text              <- core/db/normalize.js (normalizeText)
- answer_to_string            <- core/db/gold.js (answerToString)
Только stdlib. Числа считает SQL; здесь только подготовка условий.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Any, Iterable, Iterator, Optional, Sequence

# --- списки -------------------------------------------------------------------


def as_list(v: Any) -> list:
    """Любое значение -> список без пустых. Строку «a,b,c» режет по запятой
    (как CLI-флаги). None/пустая строка -> []. Зеркало arr() из query/index.js."""
    if v is None:
        return []
    if isinstance(v, (list, tuple, set)):
        return [x for x in v if x is not None and str(x).strip() != ""]
    if isinstance(v, str):
        parts = [p.strip() for p in v.split(",")]
        return [p for p in parts if p]
    return [v]


def dedup(seq: Iterable[Any]) -> list:
    """Дедуп с сохранением порядка."""
    out: list = []
    seen: set = set()
    for x in seq:
        k = str(x)
        if k not in seen:
            seen.add(k)
            out.append(x)
    return out


def chunked(seq: Sequence[Any], n: int) -> Iterator[Sequence[Any]]:
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


# --- даты / FTS (зеркала query/index.js) --------------------------------------

_DATE_ONLY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def norm_date(v: Any, is_end: bool = False) -> Optional[str]:
    """Дата-граница области. «YYYY-MM-DD» разворачивается в начало/конец суток,
    иначе строка как есть. None/'' -> None. Зеркало normDate()."""
    if v is None or v == "":
        return None
    s = str(v)
    if _DATE_ONLY.match(s):
        return f"{s}T23:59:59.999Z" if is_end else f"{s}T00:00:00.000Z"
    return s


def fts_expr(q: Any = None, keywords: Any = None) -> Optional[str]:
    """Совмещённое FTS5-условие: готовое выражение q И ключевые слова (через OR).
    Кавычки из слов вырезаются (ломают MATCH). Зеркало combineFts()/ftsQuery()."""
    qq = str(q).strip() if q is not None and str(q).strip() else None
    kws = [str(k).replace('"', "").strip() for k in as_list(keywords)]
    kws = [k for k in kws if k]
    kw = " OR ".join(f'"{k}"' for k in kws) if kws else None
    if not qq and not kw:
        return None
    parts = [f"({qq})" if qq else None, f"({kw})" if kw else None]
    return " AND ".join(p for p in parts if p)


# --- нормализация (зеркало core/db/normalize.js) -------------------------------


def normalize_text(text: Any) -> str:
    """Unicode NFC -> lower -> ё->е -> схлопывание пробелов -> trim.
    На ней завязаны text_hash и сверка gold-меток."""
    if text is None:
        return ""
    s = unicodedata.normalize("NFC", str(text)).lower()
    s = s.replace("ё", "е")
    s = re.sub(r"\s+", " ", s)
    return s.strip()


def answer_to_string(value_json: Any) -> Optional[str]:
    """value_json аннотации -> строка для сверки с gold. Зеркало answerToString():
    choice -> класс; noul -> true/false (>=0.5); score -> округлённое целое."""
    import json

    if value_json is None:
        return None
    if isinstance(value_json, str):
        try:
            v = json.loads(value_json)
        except ValueError:
            return None
    else:
        v = value_json
    if not isinstance(v, dict):
        return None
    if v.get("choice") is not None:
        return str(v["choice"])
    if v.get("noul") is not None:
        return "true" if float(v["noul"]) >= 0.5 else "false"
    if v.get("score") is not None:
        return str(round(float(v["score"])))
    return None


# --- прочее --------------------------------------------------------------------


def trunc(s: Any, n: int) -> Optional[str]:
    """Обрезать строку до n символов с многоточием (для компактных выборок)."""
    if s is None:
        return None
    s = str(s)
    return s if len(s) <= n else s[:n].rstrip() + "…"


def row_to_dict(row) -> dict:
    """sqlite3.Row -> dict (значения как из БД: str/int/float/None)."""
    return {k: row[k] for k in row.keys()}


def parse_json_maybe(s: Any, default: Any = None) -> Any:
    """JSON-строку -> объект; None/пустая -> default; невалидная -> default."""
    import json

    if s is None or s == "":
        return default
    if not isinstance(s, str):
        return s
    try:
        return json.loads(s)
    except ValueError:
        return default


def pct(part: int, total: int) -> Optional[float]:
    """Доля в процентах, 2 знака; total == 0 -> None."""
    if not total:
        return None
    return round(part * 100.0 / total, 2)
