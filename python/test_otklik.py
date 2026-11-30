#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Тесты Python-библиотеки otklik.

База создаётся node-ядром скилла (та же схема + 22 базовых вопроса), в неё
кладётся синтетический корпус — проверяется соответствие семантики node-ядру:
актуальные аннотации, «тема сработала», области, бакеты, вопросы, примеры.

Запуск:
    python3 python/test_otklik.py          # быстрые тесты (хелперы, семантика)
    python3 python/test_otklik.py --full   # += полный прогон на временной БД
    python3 python/test_otklik.py --real   # += чтение реальной reviews.db
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

import otklik as otk  # noqa: E402
from otklik import db as odb  # noqa: E402
from otklik import query  # noqa: E402
from otklik.util import (  # noqa: E402
    answer_to_string,
    fts_expr,
    norm_date,
    normalize_text,
    trunc,
)

PASS, FAIL = 0, 0


def check(name: str, cond: bool, detail: str = ""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok  {name}")
    else:
        FAIL += 1
        print(f" FAIL {name} {detail}")


# --- фикстура -------------------------------------------------------------------


def make_db() -> tuple[sqlite3.Connection, Path]:
    """БД, созданная node-ядром (та же схема, что у скилла) во временном каталоге."""
    tmp = Path(tempfile.mkdtemp(prefix="otklik-test-"))
    path = tmp / "reviews.db"
    script = (
        "const {openDb} = require(" + json.dumps(str(ROOT / "core" / "db")) + ");\n"
        "const {seedBaseQuestions} = require(" + json.dumps(str(ROOT / "core" / "annotate" / "base-questions")) + ");\n"
        "const db = openDb(" + json.dumps(str(path)) + ");\n"
        "seedBaseQuestions(db);\n"
        "db.close();\n"
        "console.log('ok');\n"
    )
    subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
    con = sqlite3.connect(str(path))
    con.row_factory = sqlite3.Row
    return con, tmp


def text_hash(text: str) -> str:
    """sha256 нормализованного текста — по правилам core/db/normalize.js."""
    s = normalize_text(text)
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def seed_fixture(con: sqlite3.Connection):
    """Синтетический корпус: 2 приложения, 2 стора, аннотации по правилам ядра."""
    cur = con.cursor()
    now = "2026-11-29T00:00:00.000Z"
    for key, name in [("test-a", "Приложение А"), ("test-b", "Приложение Б")]:
        cur.execute(
            "INSERT INTO apps (app_key, name, source_mode, is_default, added_at) VALUES (?,?,?,?,?)",
            (key, name, "auto", 0, now),
        )
    for key, store, sid in [("test-a", "google_play", "a.gp"), ("test-a", "app_store", "111"),
                            ("test-b", "google_play", "b.gp")]:
        cur.execute(
            "INSERT INTO app_store_ids (app_key, store, store_app_id) VALUES (?,?,?)",
            (key, store, sid),
        )

    reviews = [
        (1, "test-a", "google_play", 1, "Не приходит код при входе после смены телефона", "2026-11-20T10:00:00Z"),
        (2, "test-a", "google_play", 2, "Приложение жрёт батарею, телефон греется", "2026-11-21T10:00:00Z"),
        (3, "test-a", "app_store", 5, "Лучшее приложение, всё работает", "2026-11-22T10:00:00Z"),
        (4, "test-b", "google_play", 3, "Платёж не проходит второй раз за месяц", "2026-11-23T10:00:00Z"),
        (5, "test-b", "google_play", 4, "Обновление хорошее, но добавьте тему", "2026-11-24T10:00:00Z"),
    ]
    for rid, app, store, rating, body, date in reviews:
        cur.execute(
            """
            INSERT INTO reviews (id, store, app_key, store_review_id, source, rating, body,
                                 review_date, is_edited, is_rating_only, text_hash,
                                 first_seen_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (rid, store, app, f"r{rid}", "test", rating, body, date, 0, 0,
             text_hash(body), now, now),
        )

    qid = cur.execute("SELECT id FROM questions WHERE key = 'domain-auth'").fetchone()[0]
    sent_q = cur.execute("SELECT id FROM questions WHERE key = 'sentiment'").fetchone()[0]
    sev_q = cur.execute("SELECT id FROM questions WHERE key = 'severity'").fetchone()[0]
    ver = cur.execute("SELECT version FROM questions WHERE id = ?", (qid,)).fetchone()[0]

    def hash_of(rid: int) -> str:
        return cur.execute("SELECT text_hash FROM reviews WHERE id = ?", (rid,)).fetchone()[0]

    def anno(rid, q, item_key, value, conf=0.9):
        cur.execute(
            """
            INSERT INTO annotations (review_id, question_id, item_key, item_version, text_hash,
                                     model, model_role, value_json, confidence, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)
            """,
            (rid, q, item_key, ver, hash_of(rid), "diffusiongemma-jev", "primary",
             json.dumps(value), conf, now),
        )

    # item_key базового вопроса = его key (у user-вопросов бывают relevant/…)
    auth_item = cur.execute(
        "SELECT item_key FROM question_items WHERE question_id = ?", (qid,)
    ).fetchone()[0]
    sent_item = cur.execute(
        "SELECT item_key FROM question_items WHERE question_id = ?", (sent_q,)
    ).fetchone()[0]
    sev_item = cur.execute(
        "SELECT item_key FROM question_items WHERE question_id = ?", (sev_q,)
    ).fetchone()[0]

    anno(1, qid, auth_item, {"noul": 0.98}, 0.98)
    anno(4, qid, auth_item, {"noul": 0.1}, 0.8)
    anno(1, sent_q, sent_item, {"choice": "negative"}, 0.95)
    anno(2, sent_q, sent_item, {"choice": "negative"}, 0.9)
    anno(3, sent_q, sent_item, {"choice": "positive"}, 0.97)
    anno(4, sent_q, sent_item, {"choice": "mixed"}, 0.85)
    anno(5, sent_q, sent_item, {"choice": "neutral"}, 0.8)
    anno(2, sev_q, sev_item, {"score": 2.0}, 0.9)

    # дедуп «актуальной» аннотации: fallback свежее primary — должна победить primary;
    # и аннотация с чужим text_hash (текст изменился) не считается актуальной.
    cur.execute(
        """
        INSERT INTO annotations (review_id, question_id, item_key, item_version, text_hash,
                                 model, model_role, value_json, confidence, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        """,
        (1, qid, auth_item, ver, "dead-hash", "deepseek-v4-flash", "fallback",
         json.dumps({"noul": 0.02}), 0.5, "2026-11-29T12:00:00.000Z"),  # свежее primary
    )
    stale_q = cur.execute("SELECT id FROM questions WHERE key = 'domain-battery'").fetchone()[0]
    stale_item = cur.execute(
        "SELECT item_key FROM question_items WHERE question_id = ?", (stale_q,)
    ).fetchone()[0]
    cur.execute(
        """
        INSERT INTO annotations (review_id, question_id, item_key, item_version, text_hash,
                                 model, model_role, value_json, confidence, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        """,
        (3, stale_q, stale_item, 1, "dead-hash", "diffusiongemma-jev", "primary",
         json.dumps({"noul": 0.9}), 0.9, now),  # text_hash не совпал
    )
    con.commit()


# --- тесты ----------------------------------------------------------------------


def test_helpers():
    print("== helpers")
    check("fts keywords", fts_expr(keywords=["код", "не приходит"]) == '("код" OR "не приходит")')
    check("fts combined", fts_expr(q="a OR b", keywords=["код"]) == '(a OR b) AND ("код")')
    check("fts quotes stripped", fts_expr(keywords=['код"']) == '("код")')
    check("norm_date start", norm_date("2026-11-01") == "2026-11-01T00:00:00.000Z")
    check("norm_date end", norm_date("2026-11-01", True) == "2026-11-01T23:59:59.999Z")
    check("normalize ё/case/space", normalize_text("Ёлки ПрИЕхали\n  ёж") == "елки приехали еж")
    check("answer noul", answer_to_string('{"noul":0.9}') == "true")
    check("answer noul false", answer_to_string('{"noul":0.2}') == "false")
    check("answer score", answer_to_string('{"score":2.4}') == "2")
    check("answer choice", answer_to_string('{"choice":"negative"}') == "negative")
    check("trunc", trunc("abcdef", 3) == "abc…")
    check("trunc short", trunc("ab", 3) == "ab")


def test_trigger_semantics():
    print("== is_triggered (зеркало questionHit-семантики)")
    check("noul >= 0.5", query.is_triggered({"jev_type": "noul", "noul": 0.5}) is True)
    check("noul < 0.5", query.is_triggered({"jev_type": "noul", "noul": 0.49}) is False)
    check("choice set", query.is_triggered({"jev_type": "choice", "choice": "negative"}) is True)
    check("choice none", query.is_triggered({"jev_type": "choice", "choice": None}) is False)
    check("score >= 1", query.is_triggered({"jev_type": "score", "score": 1.0}) is True)
    check("score < 1", query.is_triggered({"jev_type": "score", "score": 0.9}) is False)


def test_state(con):
    print("== state.snapshot")
    s = otk.snapshot(db=con, token_check=False)
    t = s["totals"]
    check("apps=2", t["apps"] == 2)
    check("reviews=5", t["reviews"] == 5)
    check("annotated_reviews=5", t["annotated_reviews"] == 5,
          f"получено {t['annotated_reviews']}")
    check("questions=22", t["questions"] == 22)
    check("by_store", t["reviews_by_store"] == {"app_store": 1, "google_play": 4})
    qs = {q["key"]: q for q in s["questions"]}
    check("domain-auth annotated=2", qs["domain-auth"]["annotated"] == 2)
    check("domain-battery annotated=0 (text_hash не совпал)",
          qs["domain-battery"]["annotated"] == 0)
    check("sentiment annotated=5", qs["sentiment"]["annotated"] == 5)
    check("sentiment готово", qs["sentiment"]["status"] == "готово")
    check("sentiment values", set(qs["sentiment"]["items"][0]["values"] or []) ==
          {"negative", "positive", "mixed", "neutral"})
    check("severity score_levels", isinstance(qs["severity"]["items"][0]["score_levels"], list))
    check("server not running", s["server"]["running"] is False)
    check("brief line", "Отклик — состояние базы" in otk.brief(s))


def test_query(con):
    print("== query зеркала")
    rv = otk.get_reviews(apps=["test-a"], limit=10, con=con)
    check("get_reviews total=3", rv["total"] == 3)
    check("get_reviews no author", all("author" not in r for r in rv["rows"]))
    check("get_reviews order desc", rv["rows"][0]["id"] == 3)

    rv2 = otk.get_reviews(q='"код"', con=con)
    check("fts q", rv2["total"] == 1 and rv2["rows"][0]["id"] == 1)
    rv2b = otk.get_reviews(keywords=["не приходит"], con=con)
    check("fts keywords", rv2b["total"] == 1)
    rv3 = otk.get_reviews(ratings=[1, 2], con=con)
    check("ratings filter", rv3["total"] == 2)
    rv4 = otk.get_reviews(date_from="2026-11-23", date_to="2026-11-24", con=con)
    check("date filter", rv4["total"] == 2)
    rv5 = otk.get_reviews(stores=["app_store"], con=con)
    check("stores filter", rv5["total"] == 1 and rv5["rows"][0]["id"] == 3)
    rv6 = otk.get_reviews(limit=2, offset=1, con=con)
    check("limit/offset", len(rv6["rows"]) == 2 and rv6["offset"] == 1)
    rv7 = otk.get_reviews(truncate=10, con=con)
    check("truncate", all(len(r["body"]) <= 12 for r in rv7["rows"]))

    cov = otk.get_coverage(apps=["test-a"], con=con)
    rows = {r["store"]: r for r in cov["rows"]}
    check("coverage gp scanned", rows["google_play"]["scanned"] == 2)
    check("coverage as scanned", rows["app_store"]["scanned"] == 1)
    check("coverage annotated", rows["google_play"]["annotated"] == 2)
    check("store_total None", rows["google_play"]["store_total"] is None)

    ts = otk.get_topic_stats(question_ids=["sentiment"], con=con)
    sent = [q for q in ts["questions"] if q["question_key"] == "sentiment"][0]
    check("topic count=5", sent["count"] == 5)
    check("topic share=1.0", sent["share"] == 1.0)
    check("topic distribution", sent["distribution"] ==
          {"negative": 2, "positive": 1, "mixed": 1, "neutral": 1})
    check("topic sentiment breakdown", sent["sentiment"]["negative"] == 2)
    ts_neg = otk.get_topic_stats(question_ids=["sentiment"], sentiment="negative", con=con)
    check("sentiment filter total=2", ts_neg["total"] == 2)

    comp = otk.compare_apps(app_keys=["test-a", "test-b"], question_ids=["sentiment"], con=con)
    app_row = {x["app_key"]: x for x in comp["questions"][0]["apps"]}
    check("compare apps order", comp["apps"] == ["test-a", "test-b"])
    check("compare counts", app_row["test-a"]["count"] == 3 and app_row["test-b"]["count"] == 2)

    tser = otk.get_timeseries(app_keys=["test-a", "test-b"], question_id="sentiment",
                              bucket="day", date_from="2026-11-20", date_to="2026-11-24", con=con)
    check("timeseries buckets", tser["buckets"] ==
          ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24"])
    check("timeseries points=5", sum(sum(s["points"]) for s in tser["series"]) == 5)
    tser_m = otk.get_timeseries(question_id="sentiment", bucket="month", con=con)
    check("month bucket", tser_m["buckets"] == ["2026-11"])
    tser_w = otk.get_timeseries(question_id="sentiment", bucket="week",
                                date_from="2026-11-16", date_to="2026-11-24", con=con)
    check("week bucket monday", tser_w["buckets"][0] == "2026-11-16")
    tser_q = otk.get_timeseries(question_id="sentiment", bucket="quarter", con=con)
    check("quarter bucket", tser_q["buckets"] == ["2026-Q4"])

    rt = otk.get_rating_timeseries(bucket="day", date_from="2026-11-20", date_to="2026-11-24", con=con)
    check("rating ts count=5", sum(rt["series"][1]["points"]) == 5)
    check("rating ts avg", rt["series"][0]["points"][0] == 1.0)

    qst = otk.get_question_stats(con=con)
    qs = {q["question_key"]: q for q in qst["questions"]}
    check("qstats domain-auth", qs["domain-auth"]["annotated"] == 2)
    check("qstats sentiment", qs["sentiment"]["annotated"] == 5)
    check("qstats needs_human=0", qs["domain-auth"]["needs_human"] == 0)

    ex = otk.get_question_examples(question_ids=["sentiment"], per_question=2, con=con)
    check("examples", ex["groups"][0]["total"] == 5 and len(ex["groups"][0]["rows"]) == 2)
    check("examples sentiment attr", ex["groups"][0]["rows"][0]["sentiment"] in
          {"negative", "positive", "mixed", "neutral"})

    ann = otk.get_annotations(1, con=con)
    auth = [a for a in ann if a["question_key"] == "domain-auth"]
    check("annotations of review", len(auth) == 1)
    check("primary beats newer fallback", auth[0]["model_role"] == "primary"
          and auth[0]["noul"] == 0.98, f"получено {auth[0]['model_role']}, noul={auth[0]['noul']}")
    check("get_review", otk.get_review(1, con=con)["body"].startswith("Не приходит код"))
    check("get_review no author", "author" not in otk.get_review(1, con=con))
    check("question_criteria", "values" in otk.question_criteria(
        otk.get_question("sentiment", con=con)))


def test_selection_facts(con):
    print("== selection читатели на пустых данных")
    check("diff_counts empty", otk.diff_counts(99, 100, con=con)["both"]["count"] == 0)
    check("list_selections empty", otk.list_selections(con=con) == [])
    check("get_run missing", otk.get_run(999, con=con) is None)


def test_question_coverage(con):
    print("== question_coverage (per-app покрытие вопроса)")
    cov = otk.question_coverage("domain-auth", con=con)
    rows = {r["app_key"]: r for r in cov["rows"]}
    check("coverage test-a annotated=1", rows["test-a"]["annotated"] == 1,
          str(rows.get("test-a")))
    check("coverage test-a of=3", rows["test-a"]["of"] == 3)
    check("coverage test-a missing=2", rows["test-a"]["missing"] == 2)
    check("coverage test-b annotated=1", rows["test-b"]["annotated"] == 1)
    check("total_missing=3", cov["total_missing"] == 3)
    check("question meta", cov["question"]["key"] == "domain-auth")
    # сужение области: только test-a
    cov2 = otk.question_coverage("domain-auth", apps=["test-a"], con=con)
    check("scope apps filter", len(cov2["rows"]) == 1 and cov2["rows"][0]["app_key"] == "test-a")


def test_real_db():
    print("== чтение реальной reviews.db")
    try:
        path = odb.db_path()
        if not path.exists():
            print("  пропущено (БД не найдена)")
            return
        con = sqlite3.connect(str(path))
        con.row_factory = sqlite3.Row
    except Exception as e:
        print(f"  пропущено ({e})")
        return
    try:
        s = otk.snapshot(db=con, token_check=False)
        check("snapshot totals", isinstance(s["totals"]["reviews"], int))
        rv = otk.get_reviews(limit=3, con=con)
        check("real get_reviews", len(rv["rows"]) <= 3)
        qst = otk.get_question_stats(con=con)
        check("real qstats", len(qst["questions"]) > 0)
        cov = otk.get_coverage(con=con)
        check("real coverage", isinstance(cov["rows"], list))
        sels = otk.list_selections(con=con, limit=5)
        check("real selections", isinstance(sels, list))
        # «плоский» вызов без con — библиотека сама открывает соединение.
        # Ключ — фактический из БД: после калибровок активные вопросы могут
        # носить суффиксы (-v2/-v3), базовые имена не гарантированы.
        act = otk.list_questions(active=True, con=con)
        k = act[0]["key"] if act else "sentiment"
        q_flat = otk.get_question(k)
        check("flat get_question", bool(q_flat and q_flat["items"]))
        # ручной SQL с хелперами библиотеки (агентский путь «сырых» запросов)
        n = otk.scalar(otk.connect(), "SELECT COUNT(*) FROM reviews")
        check("scalar helper", isinstance(n, int) and n > 0)
        qc = otk.question_coverage(k)
        check("flat question_coverage", "rows" in qc and len(qc["rows"]) > 0)
        sel_run = next((x for x in otk.list_selections(limit=200, con=con) if x.get("runs")), None)
        if sel_run:
            pack = otk.analysis_pack(sel_run["runs"][0]["id"], con=con)
            check("real analysis_pack", "coverage" in pack and "topics" in pack)
    finally:
        con.close()


def test_templates():
    print("== templates (шаблоны отчётов/сравнений)")
    with tempfile.TemporaryDirectory() as tmp:
        tdir = os.path.join(tmp, "templates")
        os.makedirs(tdir)
        # папки нет — пусто, не ошибка
        check("missing dir -> []", otk.templates(root=tmp) == [])
        good = os.path.join(tdir, "payments-report.md")
        with open(good, "w", encoding="utf-8") as f:
            f.write(
                "---\nname: Жалобы на платежи\nkind: report\n"
                "summary: Срез жалоб на платежи\n"
                "apps: kinopoisk, spotify\nquestions: domain-payments-v2\n"
                "period: last-month\n---\n\n# Тело шаблона\nРазделы отчёта...\n"
            )
        bad = os.path.join(tdir, "broken.md")
        with open(bad, "w", encoding="utf-8") as f:
            f.write("# просто заметка без шапки\n")
        tpls = otk.templates(root=tmp)
        check("two files listed", len(tpls) == 2)
        g = next(x for x in tpls if x["file"] == "payments-report.md")
        check("name parsed", g.get("name") == "Жалобы на платежи")
        check("kind default/parsed", g.get("kind") == "report")
        check("apps list", g.get("apps") == ["kinopoisk", "spotify"])
        check("questions list", g.get("questions") == ["domain-payments-v2"])
        check("period parsed", g.get("period") == "last-month")
        check("body not read", "Тело шаблона" not in otk.to_json(tpls))
        b = next(x for x in tpls if x["file"] == "broken.md")
        check("broken flagged", bool(b.get("error")))
        check("paths absolute", all(os.path.isabs(x["path"]) for x in tpls))


def main():
    args = sys.argv[1:]
    do_full = "--full" in args or not args
    do_real = "--real" in args or not args

    print(f"otklik {otk.__version__} (api {otk.API_VERSION}), root: {otk.get_root()}")
    test_helpers()
    test_trigger_semantics()
    test_templates()

    if do_full:
        con, tmp = make_db()
        try:
            seed_fixture(con)
            test_state(con)
            test_query(con)
            test_question_coverage(con)
            test_selection_facts(con)
        finally:
            con.close()
            shutil.rmtree(tmp, ignore_errors=True)

    if do_real:
        test_real_db()

    print(f"\nитог: ok={PASS}, fail={FAIL}")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
