# -*- coding: utf-8 -*-
"""Подборки: чтение фактов из БД (Python) + мутации через node cli.js.

Правило отбора — канонический params_json с api_version; исполняет его
node-ядро (createSelection/runSelection). Библиотека:
- читает подборки/прогоны/совпадения/диффы структурированно (SQL);
- создаёт/правит/запускает подборки вызовом CLI (одна реализация правила);
- возвращает готовые факты (run_id, matched/scanned, цитаты) из БД.
"""
from __future__ import annotations

import sqlite3
from typing import Optional

from . import bridge, db as _db, query
from .util import as_list, parse_json_maybe

QUOTE_TOP_FOR_RUN = 30  # столько топ-отзывов обкладывается цитатами в node-ядре


def list_selections(con: sqlite3.Connection = None, limit: int = 50) -> list:
    """Подборки: правила + счётчики прогонов + последний прогон."""
    with _db.conn(con) as c:
        rows = _db.q(
            c,
            """
            SELECT s.*, (SELECT COUNT(*) FROM selection_runs r WHERE r.selection_id = s.id) AS runs_count
            FROM selections s ORDER BY s.id DESC LIMIT ?
            """,
            int(limit),
        )
        for s in rows:
            s["params"] = parse_json_maybe(s.pop("params_json"), {})
            s["overrides"] = parse_json_maybe(s.pop("overrides_json"), None)
            s["runs"] = _db.q(
                c,
                "SELECT id, run_date, matched_count, scanned_count, report_path "
                "FROM selection_runs WHERE selection_id = ? ORDER BY id DESC",
                s["id"],
            )
        return rows


def get_selection(selection_id: int, con: sqlite3.Connection = None) -> Optional[dict]:
    """Одна подборка с params/overrides (распарсены) и списком прогонов."""
    with _db.conn(con) as c:
        s = _db.one(c, "SELECT * FROM selections WHERE id = ?", int(selection_id))
        if not s:
            return None
        s["params"] = parse_json_maybe(s.pop("params_json"), {})
        s["overrides"] = parse_json_maybe(s.pop("overrides_json"), None)
        s["runs"] = _db.q(
            c,
            "SELECT id, run_date, matched_count, scanned_count, report_path, params_snapshot_json "
            "FROM selection_runs WHERE selection_id = ? ORDER BY id DESC",
            s["id"],
        )
        for r in s["runs"]:
            r["params_snapshot"] = parse_json_maybe(r.pop("params_snapshot_json"), None)
        return s


def get_run(run_id: int, con: sqlite3.Connection = None) -> Optional[dict]:
    """Прогон: счётчики matched/scanned, ссылка на подборку, цитаты, отчёт."""
    with _db.conn(con) as c:
        r = _db.one(c, "SELECT * FROM selection_runs WHERE id = ?", int(run_id))
        if not r:
            return None
        sel = _db.one(c, "SELECT id, name, question_text, params_json, api_version FROM selections WHERE id = ?",
                      r["selection_id"])
        r["selection"] = {
            "id": sel["id"], "name": sel["name"], "question_text": sel["question_text"],
            "params": parse_json_maybe(sel["params_json"], {}),
            "api_version": sel["api_version"],
        } if sel else None
        r["quotes_count"] = _db.scalar(c, "SELECT COUNT(*) FROM quotes WHERE run_id = ?", r["id"]) or 0
        return r


def run_reviews(run_id: int, limit: int = 50, offset: int = 0, truncate: Optional[int] = None,
                con: sqlite3.Connection = None) -> dict:
    """Отзывы прогона (matched) с total. author вырезан."""
    with _db.conn(con) as c:
        total = _db.scalar(
            c,
            "SELECT COUNT(*) FROM selection_matches WHERE run_id = ?",
            int(run_id),
        ) or 0
        rows = _db.q(
            c,
            """
            SELECT r.id, r.app_key, a.name AS app_name, r.store, r.rating, r.title, r.body,
                   r.review_date, r.app_version, r.review_url
            FROM selection_matches m
            JOIN reviews r ON r.id = m.review_id
            JOIN apps a ON a.app_key = r.app_key
            WHERE m.run_id = ?
            ORDER BY r.id LIMIT ? OFFSET ?
            """,
            int(run_id), int(limit), int(offset),
        )
        if truncate:
            from .util import trunc as _t
            for r in rows:
                r["title"] = _t(r.get("title"), truncate)
                r["body"] = _t(r.get("body"), truncate)
        return {"total": total, "limit": int(limit), "offset": int(offset), "rows": rows}


def diff_counts(run_a: int, run_b: int, sample_limit: int = 20,
                con: sqlite3.Connection = None) -> dict:
    """Структурный дифф двух прогонов: both/onlyA/onlyB (counts + примеры id).
    Темы (new/grew/fell) — themes-таблицей CLI: selection_diff_text()."""
    with _db.conn(con) as c:
        a = {r["review_id"] for r in _db.q(c, "SELECT review_id FROM selection_matches WHERE run_id = ?", int(run_a))}
        b = {r["review_id"] for r in _db.q(c, "SELECT review_id FROM selection_matches WHERE run_id = ?", int(run_b))}
        both = sorted(a & b)
        only_a = sorted(a - b)
        only_b = sorted(b - a)
        return {
            "run_a": {"id": run_a, "matched": len(a)},
            "run_b": {"id": run_b, "matched": len(b)},
            "both": {"count": len(both), "sample": both[:sample_limit]},
            "only_a": {"count": len(only_a), "sample": only_a[:sample_limit]},
            "only_b": {"count": len(only_b), "sample": only_b[:sample_limit]},
        }


# --- мутации (node cli.js) ------------------------------------------------------


def _keyed_arg(flag: str, mapping: Optional[dict], argv: list) -> None:
    """dict {вопрос: знач(ения)} -> CLI-флаги «ключ=значение[+значение]»."""
    if not mapping:
        return
    parts = []
    for k, v in mapping.items():
        vals = v if isinstance(v, (list, tuple)) else [v]
        parts.append(f"{k}=" + "+".join(str(x) for x in vals))
    if parts:
        argv.extend([flag, ",".join(parts)])


def create_selection(name: str, question: str, apps, questions=None, date_from=None,
                     date_to=None, stores=None, ratings=None, q: Optional[str] = None,
                     scores: Optional[dict] = None, values: Optional[dict] = None,
                     match: str = "all", include=None, exclude=None,
                     timeout: Optional[int] = None, root=None) -> dict:
    """Создать подборку (правило отбора). Возвращает полную карточку из БД.

    - apps: app_key или список (обязателен);
    - questions: ключи/ids jev-вопросов (см. state()['questions']);
    - date_from/date_to: «YYYY-MM-DD»; ratings: [1..5]; q: FTS5-выражение
      или ключевые слова через запятую (объединяются OR);
    - scores: {вопрос: порог 0..3 или 'info'|'minor'|'major'|'blocker'};
    - values: {вопрос: [классы choice]}; match: 'all' (И, по умолчанию) | 'any' (ИЛИ);
    - include/exclude: review_id для правки отбора поверх правила.
    """
    argv = ["selection", "create", "--name", name, "--question", question,
            "--app", ",".join(as_list(apps)), "--match", match]
    if questions is not None and as_list(questions):
        argv.extend(["--questions", ",".join(str(x) for x in as_list(questions))])
    if date_from:
        argv.extend(["--from", str(date_from)])
    if date_to:
        argv.extend(["--to", str(date_to)])
    if stores and as_list(stores):
        argv.extend(["--store", ",".join(as_list(stores))])
    if ratings and as_list(ratings):
        argv.extend(["--ratings", ",".join(str(int(r)) for r in as_list(ratings))])
    if q:
        argv.extend(["--q", str(q)])
    _keyed_arg("--scores", scores, argv)
    _keyed_arg("--values", values, argv)
    if include and as_list(include):
        argv.extend(["--include", ",".join(str(int(x)) for x in as_list(include))])
    if exclude and as_list(exclude):
        argv.extend(["--exclude", ",".join(str(int(x)) for x in as_list(exclude))])
    bridge.ok(*argv, timeout=timeout, root=root)
    with _db.conn() as c:
        sel_id = _db.scalar(c, "SELECT MAX(id) FROM selections")
        return get_selection(sel_id, c)


def edit_selection(selection_id: int, include=None, exclude=None, set_name: Optional[str] = None,
                   ts_code: Optional[str] = None, clear_ts_code: bool = False,
                   timeout: Optional[int] = None, root=None) -> dict:
    """Правка отбора поверх правила: overrides include/exclude, имя, ts_code."""
    argv = ["selection", "edit", str(int(selection_id))]
    if include and as_list(include):
        argv.extend(["--include", ",".join(str(int(x)) for x in as_list(include))])
    if exclude and as_list(exclude):
        argv.extend(["--exclude", ",".join(str(int(x)) for x in as_list(exclude))])
    if set_name:
        argv.extend(["--set-name", set_name])
    if ts_code:
        argv.extend(["--ts-code", ts_code])
    if clear_ts_code:
        argv.append("--clear-ts-code")
    bridge.ok(*argv, timeout=timeout or 120, root=root)
    with _db.conn() as c:
        return get_selection(int(selection_id), c)


def preview_selection(selection_id: int, in_limit: int = 5, out_limit: int = 5,
                      timeout: Optional[int] = None, root=None) -> str:
    """Превью «попал / за бортом» с объяснением — ДО прогона (текст CLI)."""
    return bridge.text("selection", "preview", str(int(selection_id)),
                       timeout=timeout or 300, root=root)


def run_selection(selection_id: int, skip_quotes: bool = False, timeout: Optional[int] = 3600,
                  root=None) -> dict:
    """Прогон подборки (правило + цитаты deepseek для топ-30). Синхронно;
    возвращает факты прогона из БД (run_id, matched, scanned, цитаты)."""
    argv = ["selection", "run", str(int(selection_id))]
    if skip_quotes:
        argv.append("--skip-quotes")
    res = bridge.ok(*argv, timeout=timeout, root=root)
    with _db.conn() as c:
        run_row = _db.one(
            c,
            "SELECT * FROM selection_runs WHERE selection_id = ? ORDER BY id DESC LIMIT 1",
            int(selection_id),
        )
    if not run_row:
        raise RuntimeError("прогон не создан — смотрите вывод CLI:\n" + res.stdout[-2000:])
    quotes = query.get_quotes_for_run(run_row["id"], limit=QUOTE_TOP_FOR_RUN)
    return {
        "run_id": run_row["id"],
        "selection_id": int(selection_id),
        "matched": run_row["matched_count"],
        "scanned": run_row["scanned_count"],
        "share": (round(run_row["matched_count"] / run_row["scanned_count"], 4)
                  if run_row["scanned_count"] else None),
        "quotes": quotes,
        "quotes_count": len(quotes),
        "cli_output": res.stdout,
    }


def themes(run_id: Optional[int] = None, selection_id: Optional[int] = None,
           limit: int = 10, timeout: Optional[int] = None, root=None) -> str:
    """Топ-темы: автокластеризация словосочетаний (детерминированно, без LLM).
    Либо по прогону (run_id), либо по подборке live-матчингом (selection_id)."""
    if run_id:
        return bridge.text("selection", "themes", str(int(run_id)), "--limit", str(limit),
                           timeout=timeout or 300, root=root)
    if selection_id:
        return bridge.text("selection", "themes", str(int(selection_id)), "--limit", str(limit),
                           timeout=timeout or 300, root=root)
    raise ValueError("themes: укажите run_id или selection_id")


def diff_text(run_a: int, run_b: int, timeout: Optional[int] = None, root=None) -> str:
    """Текстовый дифф прогонов CLI: both/onlyA/onlyB + темы (новые/выросли/упали).
    Структура (counts) — diff_counts()."""
    return bridge.text("selection", "diff", str(int(run_a)), str(int(run_b)),
                       timeout=timeout or 300, root=root)


# алиасы в стиле node-CLI
selection_preview = preview_selection
selection_run = run_selection
selection_themes = themes
selection_diff = diff_text
