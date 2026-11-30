# -*- coding: utf-8 -*-
"""«Готовый результат»: сборка всех материалов ответа одной функцией.

analysis_pack(run_id) возвращает единый dict с:
- что искали (подборка: вопрос, приложения, период, вопросы-правила);
- покрытие (сколько нашлось / просмотрено / тоталы сторов);
- по каждому приложению: сколько нашлось, доля, топ-темы;
- распределение по вопросам-правилам + сентимент;
- дословные цитаты с ссылками на оригиналы;
- темы автокластеризации (текст CLI);
- путь к md-отчёту и CSV (если строились).

Этого пакета хватает агенту для ответа пользователю: числа из SQL,
цитаты дословные и проверенные, интерпретирует текст модель в чате.
"""
from __future__ import annotations

import sqlite3
from typing import Optional

from . import db as _db, query, selections


def analysis_pack(run_id: int, quotes_limit: int = 30, themes_limit: int = 8,
                  themes_text: bool = False, per_app_examples: int = 0,
                  con: Optional[sqlite3.Connection] = None) -> dict:
    """Материалы ответа по прогону подборки. Все числа — из БД (SQL);
    цитаты — валидированные дословные подстроки; themes_text=True добавит
    текстовый блок автокластеризации (CLI)."""
    with _db.conn(con) as c:
        run = selections.get_run(run_id, c)
        if not run:
            raise ValueError(f"прогон #{run_id} не найден (selections.get_run)")
        sel = run["selection"] or {}
        params = sel.get("params", {}) or {}
        apps = params.get("apps") or []
        q_ids = params.get("questions") or []

        # покрытие области правила за её период
        cov = query.get_coverage(apps=apps, date_from=params.get("dateFrom"),
                                 date_to=params.get("dateTo"), con=c)["rows"]
        cov_by_app: dict = {}
        for r in cov:
            agg = cov_by_app.setdefault(r["app_key"], {"scanned": 0, "store_totals": {}})
            agg["scanned"] += r["scanned"]
            if r["store_total"] is not None:
                agg["store_totals"][r["store"]] = r["store_total"]

        matched_by_app = {
            r["app_key"]: r["n"]
            for r in _db.q(
                c,
                """
                SELECT rv.app_key AS app_key, COUNT(*) AS n
                FROM selection_matches m JOIN reviews rv ON rv.id = m.review_id
                WHERE m.run_id = ? GROUP BY rv.app_key
                """,
                run["id"],
            )
        }

        apps_out = []
        for app_key in apps:
            a = _db.one(c, "SELECT app_key, name FROM apps WHERE app_key = ?", app_key)
            agg = cov_by_app.get(app_key, {"scanned": 0, "store_totals": {}})
            m = matched_by_app.get(app_key, 0)
            apps_out.append({
                "app_key": app_key,
                "name": a["name"] if a else app_key,
                "matched": m,
                "scanned": agg["scanned"],
                "share": (round(m / agg["scanned"], 4) if agg["scanned"] else None),
                "store_totals": agg["store_totals"],
                "examples": _per_app_examples(c, run["id"], app_key, per_app_examples),
            })

        matched_total = run["matched_count"] or 0

        # распределение по вопросам-правилам на совпавших отзывах
        topics = _matched_topic_stats(c, run["id"], q_ids)

        # цитаты: валидированные сверху, с атрибутами отзыва
        quotes_raw = query.get_quotes_for_run(run["id"], limit=max(quotes_limit * 3, 60), con=c)
        quotes = []
        for q in quotes_raw:
            if len(quotes) >= int(quotes_limit):
                break
            quotes.append({
                "quote": q["quote"],
                "validated": bool(q["validated"]),
                "app_key": q["app_key"],
                "app_name": q["app_name"],
                "review_id": q["review_id"],
                "rating": q["rating"],
                "review_date": q["review_date"],
                "review_url": q["review_url"],
                "question_id": q["question_id"],
            })

        pack = {
            "run_id": run["id"],
            "run_date": run["run_date"],
            "selection": {
                "id": sel.get("id"),
                "name": sel.get("name"),
                "question_text": sel.get("question_text"),
                "params": params,
            },
            "coverage": {
                "matched": matched_total,
                "scanned": run["scanned_count"],
                "share": (round(matched_total / run["scanned_count"], 4)
                          if run["scanned_count"] else None),
                "store_totals": {r["store"]: r["store_total"] for r in cov
                                 if r["store_total"] is not None},
            },
            "apps": apps_out,
            "topics": topics,
            "quotes": quotes,
            "report_path": run.get("report_path"),
        }
        if themes_text:
            try:
                pack["themes"] = selections.themes(run_id=run["id"], limit=themes_limit)
            except Exception as e:  # themes — необязательный блок
                pack["themes"] = f"(автокластеризация недоступна: {e})"
        return pack


def _per_app_examples(c, run_id: int, app_key: str, limit: int) -> list:
    """Примеры отзывов приложения из прогона (компактные карточки)."""
    if not limit:
        return []
    rows = _db.q(
        c,
        """
        SELECT r.id, r.rating, r.title, r.body, r.review_date, r.review_url
        FROM selection_matches m JOIN reviews r ON r.id = m.review_id
        WHERE m.run_id = ? AND r.app_key = ?
        ORDER BY LENGTH(r.body) DESC LIMIT ?
        """,
        run_id, app_key, int(limit),
    )
    for r in rows:
        if r.get("body") and len(r["body"]) > 400:
            r["body"] = r["body"][:400].rstrip() + "…"
    return rows


def _matched_topic_stats(c, run_id: int, question_ids: list) -> list:
    """Тема-статистика именно по совпавшим отзывам прогона (не по всей области):
    count/share/distribution/сентимент на каждый question×item правила."""
    ids = [r["review_id"] for r in _db.q(
        c, "SELECT review_id FROM selection_matches WHERE run_id = ?", run_id)]
    if not ids:
        return []
    questions = query.resolve_questions(c, question_ids) if question_ids else []
    if not questions:
        return []
    annos = query.actual_annotations(c, ids, [q["id"] for q in questions])
    sentiment_map = {}
    sq = query.get_question("sentiment")
    if sq:
        for a in query.actual_annotations(c, ids, [sq["id"]]):
            if a.get("jev_type") == "choice" and a.get("choice") is not None:
                sentiment_map[a["review_id"]] = str(a["choice"])
    by_key: dict = {}
    for a in annos:
        by_key.setdefault((a["question_id"], a["item_key"]), []).append(a)
    out = []
    for q in questions:
        for item in q.get("items", []):
            rows = by_key.get((q["id"], item["item_key"]), [])
            annotated = {a["review_id"] for a in rows}
            triggered = {a["review_id"] for a in rows if query.is_triggered(a)}
            out.append({
                "question_id": q["id"],
                "question_key": q["key"],
                "title": q["title"],
                "item_key": item["item_key"],
                "jev_type": item["jev_type"],
                "of_matched": len(ids),
                **query.topic_stats_of(rows, annotated, triggered, item["jev_type"], sentiment_map),
            })
    return out


# алиас
build_analysis_pack = analysis_pack
