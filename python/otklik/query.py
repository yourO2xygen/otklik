# -*- coding: utf-8 -*-
"""QueryApi «Отклика» на Python — зеркало core/query/index.js (api_version: '1').

ЕДИНСТВЕННОЕ место, где библиотека считает аналитические числа: LLM проценты
не считает и не видит. Все функции читают reviews.db (SQLite) и возвращают
JSON-совместимые dict/list. Семантика совпадает с node-ядром:

- «актуальная» аннотация = text_hash совпадает с текущим текстом отзыва,
  из конфликтов берётся primary > fallback, затем свежая (ROW_NUMBER);
- «тема сработала» (isTriggered): noul >= 0.5; choice — класс проставлен;
  score >= 1;
- поле author из всех ответов вырезано (гигиена, решение №12).

Контракт node-версии: core/docs/query-api.md.
"""
from __future__ import annotations

import sqlite3
from datetime import date, timedelta
from typing import Any, Optional

from . import db as _db
from .util import (
    as_list,
    dedup,
    fts_expr,
    norm_date,
    parse_json_maybe,
    pct,
    trunc,
)

API_VERSION = "1"

# отзывов на один запрос IN (...) (лимит параметров SQLite ~32k)
ANN_CHUNK = 800

# --- строительные блоки области (зеркало reviewConds/loadScopeReviews) --------


def review_conds(app_keys=None, stores=None, date_from=None, date_to=None, ratings=None):
    """WHERE-условия области: приложения/сторы/период/оценки. Пустые списки =
    ограничение не действует. Возвращает (conds, params)."""
    conds, params = [], []
    apps = dedup([str(a) for a in as_list(app_keys)])
    if apps:
        conds.append(f"r.app_key IN ({', '.join('?' * len(apps))})")
        params.extend(apps)
    sts = dedup([str(s) for s in as_list(stores)])
    if sts:
        conds.append(f"r.store IN ({', '.join('?' * len(sts))})")
        params.extend(sts)
    d_from = norm_date(date_from, False)
    d_to = norm_date(date_to, True)
    if d_from:
        conds.append("r.review_date >= ?")
        params.append(d_from)
    if d_to:
        conds.append("r.review_date <= ?")
        params.append(d_to)
    rts = [int(x) for x in as_list(ratings) if isinstance(x, (int, float, str)) and str(x).strip().isdigit()
           and 1 <= int(x) <= 5]
    rts = sorted(set(rts))
    if rts:
        conds.append(f"r.rating IN ({', '.join('?' * len(rts))})")
        params.extend(rts)
    return conds, params


def load_scope_reviews(con: sqlite3.Connection, app_keys=None, stores=None, date_from=None,
                       date_to=None, ratings=None, keywords=None, q=None):
    """Отзывы в области (свежие сверху), с FTS по q/keywords. Зеркало
    loadScopeReviews(). Колонки r.* (включая author — функция внутренняя!)."""
    conds, params = review_conds(app_keys, stores, date_from, date_to, ratings)
    match = fts_expr(q, keywords)
    if match:
        src = "reviews_fts JOIN reviews r ON r.id = reviews_fts.rowid"
        conds.append("reviews_fts MATCH ?")
        params.append(match)
    else:
        src = "reviews r"
    where = f"WHERE {' AND '.join(conds)}" if conds else ""
    return _db.q(
        con,
        f"SELECT r.* FROM {src} {where} ORDER BY r.review_date DESC, r.id DESC",
        *params,
    )


# --- «актуальные» аннотации (зеркало loadActualAnnotationsForReviews) ----------


def actual_annotations(con: sqlite3.Connection, review_ids=None, question_ids=None) -> list:
    """Плоские актуальные аннотации перечисленных отзывов (все отзывы — если
    review_ids None). Значения распакованы: noul/choice/score; + вопрос и item.
    Дедуп: (review, question, item) -> primary > fallback, затем свежее."""
    if review_ids is None:
        # полный проход одним запросом (без IN-чанков)
        return _annotations_sql(con, "", [], question_ids)
    ids = dedup(int(i) for i in as_list(review_ids) if str(i).strip().lstrip("-").isdigit())
    ids = [i for i in ids if i > 0]
    out: list = []
    for chunk in _chunk(ids, ANN_CHUNK):
        ph = ", ".join("?" * len(chunk))
        out.extend(_annotations_sql(con, f"AND a.review_id IN ({ph})", list(chunk), question_ids))
    return out


def _annotations_sql(con: sqlite3.Connection, extra_and: str, params: list, question_ids=None) -> list:
    qids = [int(x) for x in as_list(question_ids) if str(x).strip().isdigit()]
    q_filter = ""
    if qids:
        q_filter = f"AND a.question_id IN ({', '.join('?' * len(qids))})"
    sql = f"""
      WITH ranked AS (
        SELECT a.*, ROW_NUMBER() OVER (
          PARTITION BY a.review_id, a.question_id, a.item_key
          ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                   a.created_at DESC, a.id DESC
        ) AS rn
        FROM annotations a
        JOIN reviews rr ON rr.id = a.review_id
        WHERE a.text_hash = rr.text_hash {extra_and} {q_filter}
      )
      SELECT a.review_id, a.question_id, a.item_key, a.item_version,
             a.confidence, a.model, a.model_role, a.created_at, a.value_json,
             q.key AS question_key, q.title AS question_title, q.layer,
             q.min_confidence, q.active, q.version AS question_version,
             i.jev_type,
             json_extract(a.value_json, '$.noul')   AS noul,
             json_extract(a.value_json, '$.choice') AS choice,
             json_extract(a.value_json, '$.score')  AS score
      FROM ranked a
      JOIN questions q ON q.id = a.question_id
      JOIN question_items i ON i.question_id = a.question_id AND i.item_key = a.item_key
      WHERE a.rn = 1
      ORDER BY a.review_id, a.question_id, a.item_key
    """
    return _db.q(con, sql, *params, *qids)


def _chunk(seq: list, n: int):
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


def group_annos_by_review(annos: list) -> dict:
    out: dict = {}
    for a in annos:
        out.setdefault(a["review_id"], []).append(a)
    return out


# --- «тема сработала» и распределения (зеркало isTriggered/distributionOf) -----


def is_triggered(a: dict) -> bool:
    t = a.get("jev_type")
    if t == "noul":
        return a.get("noul") is not None and float(a["noul"]) >= 0.5
    if t == "choice":
        return a.get("choice") is not None
    if t == "score":
        return a.get("score") is not None and float(a["score"]) >= 1
    return False


def distribution(jev_type: str, rows: list) -> dict:
    if jev_type == "noul":
        yes = no = 0
        for a in rows:
            if a.get("noul") is None:
                continue
            if float(a["noul"]) >= 0.5:
                yes += 1
            else:
                no += 1
        return {"yes": yes, "no": no}
    if jev_type == "choice":
        dist: dict = {}
        for a in rows:
            c = a.get("choice")
            if c is None:
                continue
            c = str(c)
            dist[c] = dist.get(c, 0) + 1
        return dist
    hist: dict = {}
    total = 0.0
    n = 0
    for a in rows:
        s = a.get("score")
        if s is None:
            continue
        v = round(float(s))
        hist[v] = hist.get(v, 0) + 1
        total += float(s)
        n += 1
    return {"mean": round(total / n, 2) if n else None, "histogram": hist}


_EMPTY_SENTIMENT = {"negative": 0, "positive": 0, "mixed": 0, "neutral": 0, "unknown": 0}


def empty_dist(jev_type: str) -> dict:
    if jev_type == "noul":
        return {"yes": 0, "no": 0}
    if jev_type == "choice":
        return {}
    return {"mean": None, "histogram": {}}


def sentiment_breakdown(triggered_ids, sentiment_map: dict) -> dict:
    out = dict(_EMPTY_SENTIMENT)
    for rid in triggered_ids:
        s = sentiment_map.get(rid)
        if s in out:
            out[s] += 1
        else:
            out["unknown"] += 1
    return out


def topic_stats_of(rows: list, annotated_ids: set, triggered_ids: set, jev_type: str,
                   sentiment_map: dict) -> dict:
    annotated = len(annotated_ids)
    count = len(triggered_ids)
    return {
        "annotated": annotated,
        "count": count,
        "share": round(count / annotated, 4) if annotated else None,
        "distribution": distribution(jev_type, rows),
        "sentiment": sentiment_breakdown(triggered_ids, sentiment_map),
    }


# --- вопросы -------------------------------------------------------------------


def list_questions(layer=None, active=None, with_items: bool = True,
                   con: sqlite3.Connection = None) -> list:
    """Вопросы (ORDER BY layer, key — как node). items — если with_items."""
    with _db.conn(con) as c:
        conds, params = [], []
        if layer:
            conds.append("layer = ?")
            params.append(layer)
        if active is not None:
            conds.append("active = ?")
            params.append(1 if active else 0)
        where = f"WHERE {' AND '.join(conds)}" if conds else ""
        rows = _db.q(c, f"SELECT * FROM questions {where} ORDER BY layer, key", *params)
        if with_items:
            for r in rows:
                r["items"] = _db.q(
                    c,
                    "SELECT * FROM question_items WHERE question_id = ? ORDER BY id",
                    r["id"],
                )
        return rows


def get_question(id_or_key, con: sqlite3.Connection = None) -> Optional[dict]:
    """Вопрос со всеми items (по id или key). Зеркало getQuestionWithItems()."""
    with _db.conn(con) as c:
        s = str(id_or_key)
        if s.isdigit():
            q = _db.one(c, "SELECT * FROM questions WHERE id = ?", int(s))
        else:
            q = _db.one(c, "SELECT * FROM questions WHERE key = ?", s)
        if not q:
            return None
        q["items"] = _db.q(c, "SELECT * FROM question_items WHERE question_id = ? ORDER BY id", q["id"])
        return q


def resolve_questions(con: sqlite3.Connection, question_ids=None) -> list:
    """Явные ids/ключи или все активные (с items). Зеркало resolveQuestions()."""
    lst = as_list(question_ids)
    if not lst:
        return [get_question(q["id"], con=con) for q in list_questions(active=True, con=con)]
    out = [get_question(x, con=con) for x in lst]
    return [x for x in out if x]


def question_criteria(q: dict) -> dict:
    """Справка по критериям вопроса — чем отбирать подборкой:
    {'values': {item: [классы...]}, 'scores': {item: 'уровни через |'}}."""
    out = {"values": {}, "scores": {}}
    for it in q.get("items", []):
        crit = parse_json_maybe(it.get("criteria_json"))
        if it["jev_type"] == "choice" and isinstance(crit, dict):
            out["values"][it["item_key"]] = list(crit.keys())
        elif it["jev_type"] == "score" and isinstance(crit, list):
            out["scores"][it["item_key"]] = crit
    return out


# --- приложения ----------------------------------------------------------------


def list_apps(con: sqlite3.Connection = None) -> list:
    """Карточки приложений с привязками сторов (app_store_ids, ORDER BY store)."""
    with _db.conn(con) as c:
        apps = _db.q(c, "SELECT * FROM apps ORDER BY app_key")
        for a in apps:
            a["stores"] = _db.q(
                c, "SELECT * FROM app_store_ids WHERE app_key = ? ORDER BY store", a["app_key"]
            )
        return apps


def get_review(review_id: int, truncate: Optional[int] = None,
               con: sqlite3.Connection = None) -> Optional[dict]:
    """Один отзыв (без author)."""
    with _db.conn(con) as c:
        r = _db.one(c, "SELECT * FROM reviews WHERE id = ?", int(review_id))
        if r is None:
            return None
        r.pop("author", None)
        if truncate:
            r["title"] = trunc(r.get("title"), truncate)
            r["body"] = trunc(r.get("body"), truncate)
        return r


# --- getReviews ----------------------------------------------------------------


def get_reviews(apps=None, stores=None, date_from=None, date_to=None, ratings=None,
                q=None, keywords=None, limit: int = 50, offset: int = 0,
                truncate: Optional[int] = None, con: sqlite3.Connection = None) -> dict:
    """Отзывы по фильтрам + total по тем же условиям. Сортировка свежие сверху.
    truncate=N — обрезать title/body до N символов (компактные примеры).
    author отсутствует. Зеркало getReviews()."""
    with _db.conn(con) as c:
        conds, params = review_conds(apps, stores, date_from, date_to, ratings)
        match = fts_expr(q, keywords)
        if match:
            src = "reviews_fts JOIN reviews r ON r.id = reviews_fts.rowid"
            conds.append("reviews_fts MATCH ?")
            params.append(match)
        else:
            src = "reviews r"
        where = f"WHERE {' AND '.join(conds)}" if conds else ""
        total = _db.scalar(c, f"SELECT COUNT(*) FROM {src} {where}", *params)
        rows = _db.q(
            c,
            f"SELECT r.* FROM {src} {where} ORDER BY r.review_date DESC, r.id DESC LIMIT ? OFFSET ?",
            *params, int(limit), int(offset),
        )
        for r in rows:
            r.pop("author", None)
            if truncate:
                r["title"] = trunc(r.get("title"), truncate)
                r["body"] = trunc(r.get("body"), truncate)
        return {
            "api_version": API_VERSION,
            "total": total,
            "limit": int(limit),
            "offset": int(offset),
            "rows": rows,
        }


# --- getCoverage ---------------------------------------------------------------


def get_coverage(apps=None, date_from=None, date_to=None, con: sqlite3.Connection = None) -> dict:
    """Покрытие по (приложение × стор): scanned (в базе за период),
    annotated (актуально размечено), store_total (всего в сторе по sync_state —
    null, если источник тотал не отдаёт). Зеркало getCoverage()."""
    with _db.conn(con) as c:
        app_list = dedup(str(a) for a in as_list(apps))
        all_apps = _db.q(c, "SELECT app_key, name FROM apps ORDER BY app_key")
        keys = app_list or [a["app_key"] for a in all_apps]
        names = {a["app_key"]: a["name"] for a in all_apps}

        conds, params = review_conds(keys, None, date_from, date_to, None)
        where = f"WHERE {' AND '.join(conds)}" if conds else ""
        db_rows = _db.q(
            c,
            f"""
            SELECT r.app_key, r.store, COUNT(*) AS scanned,
                   SUM(EXISTS(
                     SELECT 1 FROM annotations a
                     WHERE a.review_id = r.id AND a.text_hash = r.text_hash
                   )) AS annotated
            FROM reviews r {where}
            GROUP BY r.app_key, r.store
            ORDER BY r.app_key, r.store
            """,
            *params,
        )
        by_key = {f"{row['app_key']}|{row['store']}": row for row in db_rows}

        rows: list = []
        for app_key in keys:
            for b in _db.q(c, "SELECT store FROM app_store_ids WHERE app_key = ? ORDER BY store", app_key):
                found = by_key.get(f"{app_key}|{b['store']}")
                rows.append({
                    "app_key": app_key,
                    "store": b["store"],
                    "scanned": found["scanned"] if found else 0,
                    "annotated": (found["annotated"] or 0) if found else 0,
                })
        for row in db_rows:  # пары из данных, которых нет в app_store_ids
            if not any(x["app_key"] == row["app_key"] and x["store"] == row["store"] for x in rows):
                rows.append({"app_key": row["app_key"], "store": row["store"],
                             "scanned": row["scanned"], "annotated": row["annotated"] or 0})

        out = []
        for row in sorted(rows, key=lambda x: f"{x['app_key']}|{x['store']}"):
            st = _db.one(
                c, "SELECT * FROM sync_state WHERE app_key = ? AND store = ? AND country = 'RU'",
                row["app_key"], row["store"],
            )
            out.append({
                "app_key": row["app_key"],
                "app_name": names.get(row["app_key"], row["app_key"]),
                "store": row["store"],
                "scanned": row["scanned"],
                "annotated": row["annotated"],
                "store_total": st["last_total"] if st and st["last_total"] is not None else None,
                "last_sync_at": st["last_run_at"] if st else None,
                "last_sync_status": st["last_status"] if st else None,
            })
        return {
            "api_version": API_VERSION,
            "period": {"date_from": date_from, "date_to": date_to},
            "rows": out,
        }


# --- общая загрузка тем (зеркало loadTopicData/computeTopics) ------------------


def _load_topic_data(c, apps=None, stores=None, question_ids=None, date_from=None,
                     date_to=None, ratings=None, keywords=None, q=None, sentiment=None):
    questions = resolve_questions(c, question_ids)
    scope = load_scope_reviews(c, apps, stores, date_from, date_to, ratings, keywords, q)
    ids = [r["id"] for r in scope]
    sentiment_map = _sentiment_map(c, ids)
    if sentiment:
        allowed = {rid for rid, v in sentiment_map.items() if v == sentiment}
        ids = [rid for rid in ids if rid in allowed]
    annos = actual_annotations(c, ids, [x["id"] for x in questions])
    review_app = {r["id"]: r["app_key"] for r in scope}
    return {
        "questions": questions,
        "scope": scope,
        "ids": ids,
        "annos": annos,
        "sentiment_map": sentiment_map,
        "review_app": review_app,
        "sentiment_filter": sentiment,
    }


def _sentiment_map(c, review_ids) -> dict:
    """review_id -> класс базового вопроса 'sentiment' (актуальная разметка)."""
    q = get_question("sentiment", con=c)
    if not q:
        return {}
    rows = actual_annotations(c, review_ids, [q["id"]])
    return {r["review_id"]: str(r["choice"]) for r in rows
            if r.get("jev_type") == "choice" and r.get("choice") is not None}


def _compute_topics(questions, annos, review_app):
    by_key: dict = {}
    for a in annos:
        by_key.setdefault((a["question_id"], a["item_key"]), []).append(a)
    topics = []
    for q in questions:
        for item in q.get("items", []):
            rows = by_key.get((q["id"], item["item_key"]), [])
            per_app: dict = {}
            for a in rows:
                app = review_app.get(a["review_id"])
                s = per_app.setdefault(app, {"rows": [], "annotated": set(), "triggered": set()})
                s["rows"].append(a)
                s["annotated"].add(a["review_id"])
                if is_triggered(a):
                    s["triggered"].add(a["review_id"])
            topics.append({
                "question": q,
                "item": item,
                "rows": rows,
                "per_app": per_app,
            })
    return topics


def _topic_row(t: dict, sentiment_map: dict) -> dict:
    annotated: set = set()
    triggered: set = set()
    for s in t["per_app"].values():
        annotated |= s["annotated"]
        triggered |= s["triggered"]
    row = {
        "question_id": t["question"]["id"],
        "question_key": t["question"]["key"],
        "title": t["question"]["title"],
        "layer": t["question"]["layer"],
        "item_key": t["item"]["item_key"],
        "jev_type": t["item"]["jev_type"],
    }
    row.update(topic_stats_of(t["rows"], annotated, triggered, t["item"]["jev_type"], sentiment_map))
    return row


# --- getTopicStats / compareApps ------------------------------------------------


def get_topic_stats(apps=None, stores=None, question_ids=None, date_from=None, date_to=None,
                    ratings=None, keywords=None, q=None, sentiment=None,
                    con: sqlite3.Connection = None) -> dict:
    """Тема-статистика по вопросам: по каждому question×item — count («тема
    сработала»), share (доля от размеченных), distribution, сентимент
    triggered-отзывов. Зеркало getTopicStats()."""
    with _db.conn(con) as c:
        data = _load_topic_data(c, apps, stores, question_ids, date_from, date_to,
                                ratings, keywords, q, sentiment)
        topics = _compute_topics(data["questions"], data["annos"], data["review_app"])
        questions = [_topic_row(t, data["sentiment_map"]) for t in topics]
        app_list = dedup(str(a) for a in as_list(apps))
        return {
            "api_version": API_VERSION,
            "period": {"date_from": date_from, "date_to": date_to},
            "apps": app_list or sorted({v for v in data["review_app"].values() if v}),
            "sentiment_filter": data["sentiment_filter"],
            "total": len(data["ids"]),
            "questions": questions,
        }


def compare_apps(app_keys=None, question_ids=None, stores=None, date_from=None, date_to=None,
                 ratings=None, keywords=None, q=None, sentiment=None,
                 con: sqlite3.Connection = None) -> dict:
    """Те же темы со срезом по приложениям рядом (сгруппированные бары).
    Зеркало compareApps()."""
    with _db.conn(con) as c:
        data = _load_topic_data(c, app_keys, stores, question_ids, date_from, date_to,
                                ratings, keywords, q, sentiment)
        topics = _compute_topics(data["questions"], data["annos"], data["review_app"])
        requested = dedup(str(a) for a in as_list(app_keys))
        found = sorted({v for v in data["review_app"].values() if v})
        app_order = dedup(requested + found)

        questions = []
        for t in topics:
            jt = t["item"]["jev_type"]
            apps_out = []
            for app in app_order:
                s = t["per_app"].get(app)
                if not s:
                    apps_out.append({
                        "app_key": app, "annotated": 0, "count": 0, "share": None,
                        "distribution": empty_dist(jt), "sentiment": dict(_EMPTY_SENTIMENT),
                    })
                else:
                    row = {"app_key": app}
                    row.update(topic_stats_of(s["rows"], s["annotated"], s["triggered"],
                                              jt, data["sentiment_map"]))
                    apps_out.append(row)
            questions.append({
                "question_id": t["question"]["id"],
                "question_key": t["question"]["key"],
                "title": t["question"]["title"],
                "layer": t["question"]["layer"],
                "item_key": t["item"]["item_key"],
                "jev_type": jt,
                "apps": apps_out,
            })
        return {
            "api_version": API_VERSION,
            "period": {"date_from": date_from, "date_to": date_to},
            "apps": app_order,
            "sentiment_filter": data["sentiment_filter"],
            "questions": questions,
        }


# --- динамика (зеркало getTimeseries/getRatingTimeseries) -----------------------

_DAY = ("day", "week", "month", "quarter")


def _day_of(iso) -> Optional[str]:
    return str(iso)[:10] if iso else None


def _bucket_of(day_str: str, bucket: str) -> str:
    if bucket == "day":
        return day_str
    if bucket == "month":
        return day_str[:7]
    if bucket == "quarter":
        y, m = int(day_str[:4]), int(day_str[5:7])
        return f"{y}-Q{(m - 1) // 3 + 1}"
    # week — понедельник недели (UTC)
    d = date.fromisoformat(day_str)
    monday = d - timedelta(days=(d.weekday()))
    return monday.isoformat()


def _next_bucket(label: str, bucket: str) -> str:
    if bucket == "month":
        y, m = int(label[:4]), int(label[5:7])
        return f"{y + (1 if m == 12 else 0):04d}-{(m % 12) + 1:02d}"
    if bucket == "quarter":
        y, qn = (int(x) for x in label.split("-Q"))
        return f"{y + 1 if qn == 4 else y}-Q{qn % 4 + 1}"
    d = date.fromisoformat(label) + timedelta(days=7 if bucket == "week" else 1)
    return d.isoformat()


def _bucket_range(first_day, last_day, bucket: str, who: str) -> list:
    if not first_day or not last_day:
        return []
    cur = _bucket_of(first_day, bucket)
    end = _bucket_of(last_day, bucket)
    out = [cur]
    while cur < end:
        cur = _next_bucket(cur, bucket)
        out.append(cur)
        if len(out) > 2000:
            raise ValueError(f"{who}: слишком много бакетов ({len(out)}+), возьмите bucket крупнее")
    return out


def get_timeseries(app_keys=None, question_id=None, bucket: str = "month", date_from=None,
                   date_to=None, value=None, min_score: float = 1,
                   con: sqlite3.Connection = None) -> dict:
    """Динамика темы во времени: buckets + series по приложениям
    (points — «сработало», shares — доля от annotated, annotated — размечено).
    value — класс choice-вопроса; min_score — порог score-вопроса.
    Зеркало getTimeseries()."""
    if bucket not in _DAY:
        raise ValueError(f'get_timeseries: bucket должен быть {"|".join(_DAY)}, получено "{bucket}"')
    with _db.conn(con) as c:
        q = get_question(question_id, con=c)
        if not q:
            raise ValueError(f"get_timeseries: вопрос не найден ({question_id})")
        items = q.get("items") or []
        if not items:
            raise ValueError(f"get_timeseries: у вопроса {q['key']} нет items")
        item = items[0]

        scope = load_scope_reviews(c, app_keys, None, date_from, date_to, None, None, None)
        review_by_id = {r["id"]: r for r in scope}
        annos = [a for a in actual_annotations(c, [r["id"] for r in scope], [q["id"]])
                 if a["item_key"] == item["item_key"]]

        def trig(a: dict) -> bool:
            t = item["jev_type"]
            if t == "noul":
                return a.get("noul") is not None and float(a["noul"]) >= 0.5
            if t == "choice":
                return (a.get("choice") == value) if value else a.get("choice") is not None
            return a.get("score") is not None and float(a["score"]) >= float(min_score)

        ann_stats: dict = {}  # app -> {день: [annotated, triggered]}
        for a in annos:
            r = review_by_id.get(a["review_id"])
            if not r:
                continue
            d = _day_of(r["review_date"])
            if not d:
                continue
            m = ann_stats.setdefault(r["app_key"], {})
            cur = m.setdefault(d, [0, 0])
            cur[0] += 1
            if trig(a):
                cur[1] += 1

        days = sorted(x for x in (_day_of(r["review_date"]) for r in scope) if x)
        from_day = str(date_from)[:10] if norm_date(date_from, False) else (days[0] if days else None)
        to_day = str(date_to)[:10] if norm_date(date_to, True) else (days[-1] if days else None)
        buckets = _bucket_range(from_day, to_day, bucket, "get_timeseries")
        idx = {b: i for i, b in enumerate(buckets)}

        requested = dedup(str(a) for a in as_list(app_keys))
        apps_list = requested or sorted(ann_stats.keys())
        series = []
        for app in apps_list:
            points = [0] * len(buckets)
            annotated = [0] * len(buckets)
            for d, (ann, tr) in (ann_stats.get(app) or {}).items():
                i = idx.get(_bucket_of(d, bucket))
                if i is None:
                    continue
                annotated[i] += ann
                points[i] += tr
            shares = [round(p / a, 4) if a else None for p, a in zip(points, annotated)]
            series.append({"app_key": app, "points": points, "shares": shares, "annotated": annotated})

        return {
            "api_version": API_VERSION,
            "question_id": q["id"],
            "question_key": q["key"],
            "item_key": item["item_key"],
            "jev_type": item["jev_type"],
            "value": value,
            "bucket": bucket,
            "period": {"date_from": date_from, "date_to": date_to},
            "buckets": buckets,
            "series": series,
        }


def get_rating_timeseries(app_keys=None, stores=None, bucket: str = "day", date_from=None,
                          date_to=None, con: sqlite3.Connection = None) -> dict:
    """Динамика средней оценки: {buckets, series: [avg_rating, count]}.
    Зеркало getRatingTimeseries()."""
    if bucket not in ("day", "week", "month"):
        raise ValueError(f'get_rating_timeseries: bucket day|week|month, получено "{bucket}"')
    with _db.conn(con) as c:
        scope = load_scope_reviews(c, app_keys, stores, date_from, date_to, None, None, None)
        day_stats: dict = {}
        for r in scope:
            d = _day_of(r["review_date"])
            if not d:
                continue
            cur = day_stats.setdefault(d, [0, 0, 0])  # [count, rated, sum]
            cur[0] += 1
            if r.get("rating") is not None:
                cur[1] += 1
                cur[2] += int(r["rating"])

        days = sorted(x for x in (_day_of(r["review_date"]) for r in scope) if x)
        from_day = str(date_from)[:10] if norm_date(date_from, False) else (days[0] if days else None)
        to_day = str(date_to)[:10] if norm_date(date_to, True) else (days[-1] if days else None)
        buckets = _bucket_range(from_day, to_day, bucket, "get_rating_timeseries")
        idx = {b: i for i, b in enumerate(buckets)}

        count = [0] * len(buckets)
        rated = [0] * len(buckets)
        total = [0] * len(buckets)
        for d, s in day_stats.items():
            i = idx.get(_bucket_of(d, bucket))
            if i is None:
                continue
            count[i] += s[0]
            rated[i] += s[1]
            total[i] += s[2]

        avg = [round(total[i] / rated[i], 2) if rated[i] else None for i in range(len(buckets))]
        return {
            "api_version": API_VERSION,
            "bucket": bucket,
            "period": {"date_from": date_from, "date_to": date_to},
            "buckets": buckets,
            "series": [
                {"key": "avg_rating", "title": "Средняя оценка", "points": avg},
                {"key": "count", "title": "Отзывов", "points": count},
            ],
        }


# --- getQuestionStats (+ gold precision) ----------------------------------------

_CONF_BUCKETS = ["null", "<0.5", "0.5-0.7", "0.7-0.85", "0.85-0.95", ">=0.95"]


def _bucket_of_conf(c):
    if c is None:
        return "null"
    if c < 0.5:
        return "<0.5"
    if c < 0.7:
        return "0.5-0.7"
    if c < 0.85:
        return "0.7-0.85"
    if c < 0.95:
        return "0.85-0.95"
    return ">=0.95"


def gold_precision_per_question(con: sqlite3.Connection) -> list:
    """Per-question precision по gold-меткам. Зеркало gold.precisionPerQuestion()
    (normalize_text/answer_to_string — те же правила, что в node)."""
    from .util import answer_to_string, normalize_text

    gold = _db.q(con, "SELECT review_id, question_id, value FROM gold_labels")
    if not gold:
        return []
    by_q: dict = {}
    for g in gold:
        agg = by_q.setdefault(g["question_id"], {"gold_count": 0, "matched": 0})
        agg["gold_count"] += 1
        actual = actual_annotations(con, [g["review_id"]], [g["question_id"]])
        hit = any(
            (ans := answer_to_string(a.get("value_json"))) is not None
            and normalize_text(ans) == normalize_text(g["value"])
            for a in actual
        )
        if hit:
            agg["matched"] += 1
    out = []
    for qrow in _db.q(con, "SELECT id, key, title FROM questions"):
        agg = by_q.get(qrow["id"])
        if not agg:
            continue
        out.append({
            "question_id": qrow["id"], "key": qrow["key"], "title": qrow["title"],
            "gold_count": agg["gold_count"], "matched": agg["matched"],
            "precision": round(agg["matched"] / agg["gold_count"], 4) if agg["gold_count"] else None,
        })
    return out


def get_question_stats(app_key=None, con: sqlite3.Connection = None) -> dict:
    """По вопросам: annotated (отзывов с актуальной разметкой), needs_human
    (confidence < min_confidence или NULL), гистограмма confidence, gold
    precision. Зеркало getQuestionStats()."""
    with _db.conn(con) as c:
        cond, params = ("AND r.app_key = ?", [app_key]) if app_key else ("", [])
        rows = _db.q(
            c,
            f"""
            WITH ranked AS (
              SELECT a.*, ROW_NUMBER() OVER (
                PARTITION BY a.review_id, a.question_id, a.item_key
                ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                         a.created_at DESC, a.id DESC
              ) AS rn
              FROM annotations a
              JOIN reviews r ON r.id = a.review_id
              WHERE a.text_hash = r.text_hash {cond}
            )
            SELECT a.question_id, a.review_id, a.item_key, a.confidence,
                   q.key AS question_key, q.title, q.layer, q.min_confidence, q.active, q.version
            FROM ranked a
            JOIN questions q ON q.id = a.question_id
            WHERE a.rn = 1
            """,
            *params,
        )
        fold: dict = {}
        for row in rows:
            f = fold.setdefault(row["question_id"], {
                "reviews": set(), "needs_human": set(),
                "confidence": {b: 0 for b in _CONF_BUCKETS},
                "levels": {k: 0 for k in ("95+", "80+", "60+", "40-", "20-")},
            })
            f["reviews"].add(row["review_id"])
            cf = row["confidence"]
            f["confidence"][_bucket_of_conf(cf)] += 1
            if cf is not None:
                if cf >= 0.95:
                    f["levels"]["95+"] += 1
                if cf >= 0.8:
                    f["levels"]["80+"] += 1
                if cf >= 0.6:
                    f["levels"]["60+"] += 1
                if cf < 0.4:
                    f["levels"]["40-"] += 1
                if cf < 0.2:
                    f["levels"]["20-"] += 1
            if cf is None or cf < row["min_confidence"]:
                f["needs_human"].add(row["review_id"])

        gold_by_q = {g["question_id"]: g for g in gold_precision_per_question(c)}
        questions = []
        for qrow in list_questions(with_items=False, con=c):
            f = fold.get(qrow["id"])
            g = gold_by_q.get(qrow["id"])
            questions.append({
                "question_id": qrow["id"],
                "question_key": qrow["key"],
                "title": qrow["title"],
                "layer": qrow["layer"],
                "active": bool(qrow["active"]),
                "version": qrow["version"],
                "min_confidence": qrow["min_confidence"],
                "annotated": len(f["reviews"]) if f else 0,
                "needs_human": len(f["needs_human"]) if f else 0,
                "confidence": f["confidence"] if f else {b: 0 for b in _CONF_BUCKETS},
                "confidence_levels": f["levels"] if f else {k: 0 for k in ("95+", "80+", "60+", "40-", "20-")},
                "gold": ({"gold_count": g["gold_count"], "matched": g["matched"],
                          "precision": g["precision"]} if g else None),
            })
        questions.sort(key=lambda x: f"{x['layer']}{x['question_key']}")
        return {"api_version": API_VERSION, "app_key": app_key, "questions": questions}


# --- примеры срабатываний --------------------------------------------------------


def get_question_examples(apps=None, question_ids=None, stores=None, date_from=None,
                          date_to=None, sentiment=None, per_question: int = 6,
                          truncate: Optional[int] = None,
                          con: sqlite3.Connection = None) -> dict:
    """Примеры сработавших вопросов: топ-отзывы по confidence. Зеркало
    getQuestionExamples()."""
    with _db.conn(con) as c:
        data = _load_topic_data(c, apps, stores, question_ids, date_from, date_to,
                                None, None, None, sentiment)
        review_by_id = {r["id"]: r for r in data["scope"]}
        groups = []
        for q in data["questions"]:
            conf: dict = {}
            for a in data["annos"]:
                if a["question_id"] != q["id"] or not is_triggered(a):
                    continue
                cv = a["confidence"] if a["confidence"] is not None else -1
                if a["review_id"] not in conf or cv > conf[a["review_id"]]:
                    conf[a["review_id"]] = cv
            ids = sorted(conf.keys(), key=lambda rid: conf[rid], reverse=True)
            rows = []
            for rid in ids[: int(per_question)]:
                r = review_by_id.get(rid)
                if not r:
                    continue
                r = dict(r)
                r.pop("author", None)
                r["sentiment"] = data["sentiment_map"].get(rid)
                if truncate:
                    r["title"] = trunc(r.get("title"), truncate)
                    r["body"] = trunc(r.get("body"), truncate)
                rows.append(r)
            groups.append({
                "question_id": q["id"], "question_key": q["key"],
                "title": q["title"], "total": len(ids), "rows": rows,
            })
        return {
            "api_version": API_VERSION,
            "sentiment_filter": data["sentiment_filter"],
            "period": {"date_from": date_from, "date_to": date_to},
            "groups": groups,
        }


# --- цитаты ----------------------------------------------------------------------

_QUOTE_SELECT = """
  SELECT q.id, q.review_id, q.question_id, q.run_id, q.quote, q.validated, q.model,
         q.request_id, q.created_at,
         r.app_key, apps.name AS app_name, r.store, r.review_date, r.rating,
         r.title, r.body, r.review_url
  FROM quotes q
  JOIN reviews r ON r.id = q.review_id
  JOIN apps ON apps.app_key = r.app_key
"""


def get_quotes_for_run(run_id: int, limit: int = 200, con: sqlite3.Connection = None) -> list:
    """Цитаты прогона (джойн отзывов/приложений; author не отдаётся)."""
    with _db.conn(con) as c:
        return _db.q(c, f"{_QUOTE_SELECT} WHERE q.run_id = ? ORDER BY q.review_id, q.question_id LIMIT ?",
                     int(run_id), int(limit))


def get_quotes_for_reviews(review_ids, question_id=None, limit: int = 200,
                           con: sqlite3.Connection = None) -> list:
    """Цитаты перечисленных отзывов (опционально — один вопрос)."""
    ids = dedup(int(x) for x in as_list(review_ids) if str(x).strip().isdigit())
    ids = [i for i in ids if i > 0]
    if not ids:
        return []
    with _db.conn(con) as c:
        ph = ", ".join("?" * len(ids))
        cond, params = "", []
        if question_id is not None:
            cond = "AND q.question_id = ?"
            params = [int(question_id)]
        return _db.q(
            c,
            f"{_QUOTE_SELECT} WHERE q.review_id IN ({ph}) {cond} "
            "ORDER BY q.review_id, q.question_id LIMIT ?",
            *ids, *params, int(limit),
        )


# --- аннотации одного отзыва ------------------------------------------------------


def get_annotations(review_id: int, con: sqlite3.Connection = None) -> list:
    """Актуальные аннотации одного отзыва («почему попал/не попал в подборку»)."""
    with _db.conn(con) as c:
        return actual_annotations(c, [int(review_id)])


# --- покрытие вопроса по приложениям --------------------------------------------


def question_coverage(question, apps=None, stores=None, date_from=None, date_to=None,
                      ratings=None, con: sqlite3.Connection = None) -> dict:
    """Покрытие разметки ОДНОГО вопроса по приложениям (чего не хватает профилю):
    rows: [{app_key, app_name, of (отзывов в области), annotated (актуальная
    разметка), missing, pct}]. Актуальность — text_hash + primary>fallback.
    Быстрый CTE-проход (не коррелированный EXISTS)."""
    with _db.conn(con) as c:
        q = get_question(question, con=c)
        if not q:
            raise ValueError(f"question_coverage: вопрос не найден ({question})")
        names = {a["app_key"]: a["name"] for a in list_apps(con=c)}
        conds, params = review_conds(apps, stores, date_from, date_to, ratings)
        cond_sql = (" AND " + " AND ".join(conds)) if conds else ""
        scope_where = f"WHERE {' AND '.join(conds)}" if conds else ""
        of_rows = _db.q(
            c, f"SELECT r.app_key AS app_key, COUNT(*) AS n FROM reviews r {scope_where} GROUP BY r.app_key",
            *params,
        )
        ann_rows = _db.q(
            c,
            f"""
            WITH ranked AS (
              SELECT a.review_id, r.app_key AS app_key,
                     ROW_NUMBER() OVER (
                       PARTITION BY a.review_id, a.item_key
                       ORDER BY CASE a.model_role WHEN 'primary' THEN 0 ELSE 1 END,
                                a.created_at DESC, a.id DESC
                     ) AS rn
              FROM annotations a
              JOIN reviews r ON r.id = a.review_id
              WHERE a.question_id = ? AND a.text_hash = r.text_hash {cond_sql}
            )
            SELECT app_key, COUNT(*) AS n FROM ranked WHERE rn = 1 GROUP BY app_key
            """,
            q["id"], *params,
        )
        of = {r["app_key"]: r["n"] for r in of_rows}
        ann = {r["app_key"]: r["n"] for r in ann_rows}
        keys = sorted(set(of) | set(ann))
        rows = []
        for app_key in keys:
            o, a = of.get(app_key, 0), ann.get(app_key, 0)
            rows.append({
                "app_key": app_key,
                "app_name": names.get(app_key, app_key),
                "of": o,
                "annotated": a,
                "missing": max(o - a, 0),
                "pct": pct(a, o),
            })
        return {
            "api_version": API_VERSION,
            "question": {"id": q["id"], "key": q["key"], "title": q["title"],
                         "layer": q["layer"], "version": q["version"]},
            "total_missing": sum(r["missing"] for r in rows),
            "rows": rows,
        }


# --- сводка по одному вопросу в области (удобство поверх get_topic_stats) --------


def question_overview(question: Any, apps=None, date_from=None, date_to=None,
                      con: sqlite3.Connection = None) -> Optional[dict]:
    """Компактная сводка одного вопроса (по ключу/id) в области: count/share/
    distribution/сентимент + примеры. Собирается из get_topic_stats + examples."""
    st = get_topic_stats(apps=apps, question_ids=[question], date_from=date_from,
                         date_to=date_to, con=con)
    if not st["questions"]:
        return None
    row = st["questions"][0]
    ex = get_question_examples(apps=apps, question_ids=[question], date_from=date_from,
                               date_to=date_to, per_question=5, truncate=280, con=con)
    row["examples"] = ex["groups"][0]["rows"] if ex["groups"] else []
    row["total_in_scope"] = st["total"]
    return row


# совместимость имён с node-QueryApi (camelCase алиасы)
getReviews = get_reviews
getCoverage = get_coverage
getTopicStats = get_topic_stats
getTimeseries = get_timeseries
getRatingTimeseries = get_rating_timeseries
compareApps = compare_apps
getQuestionStats = get_question_stats
getQuestionExamples = get_question_examples
getQuotesForRun = get_quotes_for_run
getQuotesForReviews = get_quotes_for_reviews
