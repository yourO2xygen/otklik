# -*- coding: utf-8 -*-
"""Состояние «Отклика» одним вызовом — то, с чего агент начинает скилл.

snapshot() отвечает на вопросы «что уже есть в базе»:
- какие приложения подключены и по каким сторам, сколько отзывов скачано,
  период, свежесть синка (watermark), тоталы сторов;
- какие вопросы есть (базовый слой + пользовательские), их версии, критерии
  (какие варианты choice и уровни score допустимы в подборках);
- покрытие разметки по каждому вопросу (сколько отзывов размечено, needs_human,
  gold-точность);
- что с подборками/прогонами/джобами/источниками, запущен ли дашборд,
  найден ли токен LLM.
"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Optional

from . import bridge, db as _db, query
from .util import pct, trunc

SERVER_LOG_LINES = 5


def server_status(root=None) -> dict:
    """Жив ли сервер дашборда (pid-файл) + последние строки .server.log (там URL)."""
    root_dir = Path(root) if root else _db.get_root()
    pid_file = root_dir / ".server.pid"
    log_file = root_dir / ".server.log"
    pid, alive, url = None, False, None
    try:
        pid = int(pid_file.read_text(encoding="utf-8").strip())
        os.kill(pid, 0)
        alive = True
    except (OSError, ValueError):
        alive = False
    if log_file.exists():
        try:
            lines = log_file.read_text(encoding="utf-8", errors="replace").strip().splitlines()
            tail = lines[-SERVER_LOG_LINES:]
            for line in reversed(tail):
                if "http://127.0.0.1" in line:
                    url = line.strip()
                    break
            log_tail = "\n".join(tail)
        except OSError:
            log_tail = None
    else:
        log_tail = None
    return {"running": alive, "pid": pid if alive else None, "url": url, "log_tail": log_tail}


def token_status(timeout: int = 60, root=None) -> dict:
    """Статус токена LLM (каскад env -> ELIZA_TOKEN -> .env -> opencode.json).
    Секрет не раскрывается — CLI печатает маску."""
    try:
        out = bridge.run("token", timeout=timeout, root=root, check=True).stdout
    except Exception as e:  # node не найден и т.п. — не роняем снапшот
        return {"found": None, "text": f"(не удалось проверить токен: {e})"}
    found = "✓" in out
    return {"found": found, "text": out.strip()}


def _app_rows(con: sqlite3.Connection) -> list:
    """Приложения с агрегатами отзывов и синков (одним проходом SQL)."""
    apps = query.list_apps(con)
    totals = {
        r["app_key"]: r
        for r in _db.q(
            con,
            """
            SELECT app_key, COUNT(*) AS reviews, MIN(review_date) AS date_min,
                   MAX(review_date) AS date_max, COALESCE(SUM(is_edited), 0) AS edited,
                   COALESCE(SUM(is_rating_only), 0) AS rating_only
            FROM reviews GROUP BY app_key
            """,
        )
    }
    annotated = {
        r["app_key"]: r["n"]
        for r in _db.q(
            con,
            """
            SELECT r.app_key AS app_key, COUNT(DISTINCT r.id) AS n
            FROM reviews r
            WHERE EXISTS (SELECT 1 FROM annotations a
                          WHERE a.review_id = r.id AND a.text_hash = r.text_hash)
            GROUP BY r.app_key
            """,
        )
    }
    out = []
    for a in apps:
        t = totals.get(a["app_key"], {})
        ann = annotated.get(a["app_key"], 0)
        reviews_total = t.get("reviews", 0)
        for b in a["stores"]:
            st = _db.one(
                con, "SELECT * FROM sync_state WHERE app_key = ? AND store = ? AND country = 'RU'",
                a["app_key"], b["store"],
            )
            b["store_reviews"] = _db.scalar(
                con, "SELECT COUNT(*) FROM reviews WHERE app_key = ? AND store = ?",
                a["app_key"], b["store"],
            )
            b["watermark"] = st["watermark"] if st else None
            b["last_run_at"] = st["last_run_at"] if st else None
            b["last_status"] = st["last_status"] if st else None
            b["store_total"] = st["last_total"] if st else None  # всего оценок в сторе
        out.append({
            "app_key": a["app_key"],
            "name": a["name"],
            "developer": a.get("developer"),
            "is_default": bool(a.get("is_default")),
            "added_at": a.get("added_at"),
            "stores": a["stores"],
            "reviews": reviews_total,
            "annotated": ann,
            "annotated_pct": pct(ann, reviews_total),
            "date_min": t.get("date_min"),
            "date_max": t.get("date_max"),
            "edited": t.get("edited", 0),
            "rating_only": t.get("rating_only", 0),
        })
    return out


def _question_rows(con: sqlite3.Connection, reviews_total: int) -> list:
    """Вопросы: определение + критерии + покрытие разметки + gold + needs_human."""
    stats = {q["question_id"]: q for q in query.get_question_stats(con=con)["questions"]}
    out = []
    for q in query.list_questions(con=con):
        st = stats.get(q["id"], {})
        crit = query.question_criteria(q)
        annotated = st.get("annotated", 0)
        out.append({
            "id": q["id"],
            "key": q["key"],
            "layer": q["layer"],
            "title": q["title"],
            "description": q.get("description"),
            "version": q["version"],
            "active": bool(q["active"]),
            "min_confidence": q.get("min_confidence"),
            "items": [
                {
                    "item_key": it["item_key"],
                    "jev_type": it["jev_type"],
                    "instructions": it.get("instructions"),
                    "values": crit["values"].get(it["item_key"]),
                    "score_levels": crit["scores"].get(it["item_key"]),
                }
                for it in q["items"]
            ],
            "has_examples": bool(q.get("examples_json")),
            "annotated": annotated,
            "of": reviews_total,
            "pct": pct(annotated, reviews_total),
            "status": ("нет данных" if not annotated else
                       ("готово" if reviews_total and annotated >= reviews_total else "в процессе")),
            "needs_human": st.get("needs_human", 0),
            "gold": st.get("gold"),
        })
    return out


def _selection_rows(con: sqlite3.Connection, limit: int = 20) -> list:
    sels = _db.q(
        con,
        """
        SELECT s.*, (SELECT COUNT(*) FROM selection_runs r WHERE r.selection_id = s.id) AS runs_count,
               (SELECT MAX(id) FROM selection_runs r WHERE r.selection_id = s.id) AS last_run_id
        FROM selections s ORDER BY s.id DESC LIMIT ?
        """,
        int(limit),
    )
    out = []
    for s in sels:
        last = None
        if s["last_run_id"]:
            r = _db.one(con, "SELECT * FROM selection_runs WHERE id = ?", s["last_run_id"])
            if r:
                last = {
                    "run_id": r["id"], "run_date": r["run_date"],
                    "matched": r["matched_count"], "scanned": r["scanned_count"],
                }
        out.append({
            "id": s["id"], "name": s["name"], "question_text": s["question_text"],
            "runs_count": s["runs_count"], "last_run": last,
            "created_at": s["created_at"],
        })
    return out


def snapshot(db: Optional[sqlite3.Connection] = None, include_ui_state: bool = True,
             token_check: bool = True) -> dict:
    """Полное состояние базы для старта работы. Один вызов = вся картина:
    приложения/отзывы/вопросы/разметка/подборки/джобы/источники/сервер/токен."""
    with _db.conn(db) as c:
        root = _db.get_root()
        db_file = _db.db_path()
        reviews_total = _db.scalar(c, "SELECT COUNT(*) FROM reviews") or 0

        annotated_reviews = _db.scalar(
            c,
            """
            SELECT COUNT(DISTINCT r.id) FROM reviews r
            WHERE EXISTS (SELECT 1 FROM annotations a
                          WHERE a.review_id = r.id AND a.text_hash = r.text_hash)
            """,
        ) or 0
        by_store = {r["store"]: r["n"] for r in _db.q(
            c, "SELECT store, COUNT(*) AS n FROM reviews GROUP BY store ORDER BY store")}
        period = _db.one(
            c, "SELECT MIN(review_date) AS date_min, MAX(review_date) AS date_max FROM reviews")

        gaps = _db.q(
            c,
            """
            SELECT q.key AS question_key, q.layer, COUNT(DISTINCT r.id) AS missing
            FROM reviews r
            JOIN questions q ON q.active = 1
            WHERE NOT EXISTS (
              SELECT 1 FROM annotations a
              WHERE a.review_id = r.id AND a.question_id = q.id AND a.text_hash = r.text_hash
            )
            GROUP BY q.id ORDER BY q.layer, q.key
            """,
        )

        jobs = _db.q(
            c,
            """
            SELECT id, type, status, progress_done, progress_total, error, created_at,
                   started_at, finished_at
            FROM jobs ORDER BY id DESC LIMIT 10
            """,
        )
        health = _db.q(c, "SELECT * FROM source_health ORDER BY source")
        caps_rows = _db.q(c, "SELECT source, field, availability, note FROM source_capabilities ORDER BY source, field")
        caps: dict = {}
        for r in caps_rows:
            caps.setdefault(r["source"], {})[r["field"]] = r["availability"]
        quotes_n = _db.scalar(c, "SELECT COUNT(*) FROM quotes") or 0
        reports = _db.q(c, "SELECT id, run_id, kind, path, created_at FROM reports ORDER BY id DESC LIMIT 5")

        snap = {
            "api_version": query.API_VERSION,
            "root": str(root),
            "db_path": str(db_file),
            "db_size_bytes": db_file.stat().st_size if db_file.exists() else None,
            "server": server_status(root),
            "token": token_status() if token_check else None,
            "totals": {
                "apps": _db.scalar(c, "SELECT COUNT(*) FROM apps") or 0,
                "reviews": reviews_total,
                "reviews_by_store": by_store,
                "reviews_period": {"from": period["date_min"], "to": period["date_max"]},
                "annotated_reviews": annotated_reviews,
                "annotation_gaps": max(reviews_total - annotated_reviews, 0),
                "annotations_rows": _db.scalar(c, "SELECT COUNT(*) FROM annotations") or 0,
                "questions": _db.scalar(c, "SELECT COUNT(*) FROM questions WHERE active = 1") or 0,
                "questions_gaps": {g["question_key"]: g["missing"] for g in gaps},
                "quotes": quotes_n,
                "selections": _db.scalar(c, "SELECT COUNT(*) FROM selections") or 0,
                "runs": _db.scalar(c, "SELECT COUNT(*) FROM selection_runs") or 0,
                "gold_labels": _db.scalar(c, "SELECT COUNT(*) FROM gold_labels") or 0,
            },
            "apps": _app_rows(c),
            "questions": _question_rows(c, reviews_total),
            "selections": _selection_rows(c),
            "jobs_recent": jobs,
            "source_health": health,
            # source -> {field: available|never|partial}: что срезу доступно из источника
            "capabilities": caps,
            "reports_recent": reports,
        }
        if include_ui_state:
            last = _db.one(c, "SELECT view, state_json, created_at FROM ui_state ORDER BY id DESC LIMIT 1")
            snap["ui_state_last"] = (
                {"view": last["view"], "created_at": last["created_at"],
                 "state": trunc(last["state_json"], 500)}
                if last else None
            )
        return snap


def brief(snap: Optional[dict] = None, db: Optional[sqlite3.Connection] = None) -> str:
    """Компактная текстовая сводка состояния (для печати в чат без JSON)."""
    s = snap or snapshot(db=db)
    t = s["totals"]
    gap_note = ""
    if t["reviews"] and t["annotation_gaps"]:
        gap_note = f" (дыры: {t['annotation_gaps']})"
    elif t["reviews"]:
        gap_note = " (полная)"
    lines = [
        "Отклик — состояние базы",
        f"  приложений: {t['apps']} | отзывов: {t['reviews']} ({', '.join(f'{k}: {v}' for k, v in t['reviews_by_store'].items()) or '—'})",
        f"  период: {(t['reviews_period']['from'] or '?')[:10]} … {(t['reviews_period']['to'] or '?')[:10]}",
        f"  разметка (по отзывам): покрыто {t['annotated_reviews']} из {t['reviews']}{gap_note}"
        + (f" | вопросов без полной разметки: {sum(1 for q in s['questions'] if q['active'] and q['annotated'] < t['reviews'])}" if t["reviews"] else ""),
        f"  вопросы: {t['questions']} активных | подборки: {t['selections']} | прогоны: {t['runs']} | цитаты: {t['quotes']}",
        f"  сервер дашборда: {'запущен ' + (s['server'].get('url') or '') if s['server']['running'] else 'не запущен'}",
        f"  токен LLM: {'найден' if s['token'] and s['token']['found'] else 'НЕ найден (разметка/цитаты недоступны)' if s['token'] else 'не проверялся'}",
    ]
    if s["questions"]:
        lines.append("  покрытие вопросов:")
        for q in s["questions"]:
            if not q["active"]:
                continue
            gold = f", gold: {q['gold']['matched']}/{q['gold']['gold_count']} ({round(q['gold']['precision'] * 100)}%)" if q["gold"] else ""
            pct_str = f"{q['pct']}%" if q["pct"] is not None else "—"
            lines.append(f"    [{q['layer']}] {q['key']}: {q['annotated']}/{q['of']} ({pct_str}) {q['status']}{gold}")
    if not t["reviews"]:
        lines.append("  база пуста: начни со сценария 0 из SKILL.md (search_app/add_app → sync → profile)")
    return "\n".join(lines)
