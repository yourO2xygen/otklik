# -*- coding: utf-8 -*-
"""Операции скилла: сбор отзывов, LLM-разметка, каталог, отчёты, экспорт.

Все мутации исполняет node cli.js (скраперы, jev/deepseek-пул, отчёты —
одна реализация). Библиотека запускает их синхронно, после чего читает
факты из БД (sync_state, coverage, reports) и возвращает структурированный
результат + вывод CLI (текст можно показать пользователю как лог).
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from . import bridge, db as _db
from .util import as_list


def sync(app: Optional[str] = None, all_apps: bool = False, pages: Optional[int] = None,
         store: Optional[str] = None, adapter: Optional[str] = None, deep: bool = False,
         dry_run: bool = False, timeout: Optional[int] = None, root=None) -> dict:
    """Сбор отзывов из сторов (инкрементально по watermark). Для одного
    приложения: app='ключ'. Для всей базы: all_apps=True (явная явность —
    как в CLI). deep=True — backfill без watermark. dry_run — только план.

    ВНИМАНИЕ: без pages синк идёт до упора (watermark/конец списка) —
    для НОВОГО приложения это вся доступная история (тысячи отзывов и
    минуты времени). Для быстрого свежего среза нового приложения
    указывай pages=2..4."""
    argv = ["sync"]
    if app:
        argv.extend(["--app", app])
    elif all_apps:
        argv.append("--all")
    if pages:
        argv.extend(["--pages", str(int(pages))])
    if store:
        argv.extend(["--store", store])
    if adapter:
        argv.extend(["--adapter", adapter])
    if deep:
        argv.append("--deep")
    if dry_run:
        argv.append("--dry-run")
    res = bridge.ok(*argv, timeout=timeout, root=root)
    out = {"ok": True, "dry_run": dry_run, "output": res.stdout}
    if not dry_run and app:
        with _db.conn() as c:
            out["sync_state"] = _db.q(
                c, "SELECT * FROM sync_state WHERE app_key = ? ORDER BY store", app)
    elif not dry_run:
        with _db.conn() as c:
            out["sync_state"] = _db.q(c, "SELECT * FROM sync_state ORDER BY app_key, store")
    return out


def profile(app: Optional[str] = None, questions=None, limit: Optional[int] = None,
            dry_run: bool = False, timeout: Optional[int] = None, root=None) -> dict:
    """LLM-профилирование (jev, фоллбэк deepseek) отзывов без актуальных
    аннотаций — «закрыть дыры». questions — ключи/ids для точечной разметки.
    dry_run — оценка объёма без API. Нужен токен (state()['token'])."""
    argv = ["profile"]
    if app:
        argv.extend(["--app", app])
    if questions and as_list(questions):
        argv.extend(["--questions", ",".join(str(x) for x in as_list(questions))])
    if limit:
        argv.extend(["--limit", str(int(limit))])
    if dry_run:
        argv.append("--dry-run")
    res = bridge.ok(*argv, timeout=timeout, root=root)
    out = {"ok": True, "dry_run": dry_run, "output": res.stdout}
    if not dry_run:
        with _db.conn() as c:
            total = _db.scalar(c, "SELECT COUNT(*) FROM reviews") or 0
            annotated = _db.scalar(
                c,
                """
                SELECT COUNT(DISTINCT r.id) FROM reviews r
                WHERE EXISTS (SELECT 1 FROM annotations a
                              WHERE a.review_id = r.id AND a.text_hash = r.text_hash)
                """,
            ) or 0
            out["coverage"] = {"reviews": total, "annotated_reviews": annotated,
                               "gaps": max(total - annotated, 0)}
    return out


def search_app(query_text: str, timeout: Optional[int] = None, root=None) -> str:
    """Поиск приложения по трём сторам (кандидаты для add-app). Текст-таблица:
    стор / id / имя / разработчик."""
    return bridge.text("search", query_text, timeout=timeout or 300, root=root)


def add_app(name: str, gp: Optional[str] = None, as_id: Optional[str] = None,
            rustore: Optional[str] = None, icon: Optional[str] = None,
            dev: Optional[str] = None, timeout: Optional[int] = None, root=None) -> dict:
    """Добавить приложение с привязками сторов. Возвращает карточку из БД
    (app_key, stores). Далее — sync(app=...)."""
    argv = ["add-app", "--name", name]
    if gp:
        argv.extend(["--gp", gp])
    if as_id:
        argv.extend(["--as", str(as_id)])
    if rustore:
        argv.extend(["--rustore", rustore])
    if icon:
        argv.extend(["--icon", icon])
    if dev:
        argv.extend(["--dev", dev])
    res = bridge.ok(*argv, timeout=timeout or 300, root=root)
    with _db.conn() as c:
        row = _db.one(c, "SELECT * FROM apps WHERE name = ? ORDER BY added_at DESC LIMIT 1", name)
        if row:
            row["stores"] = _db.q(
                c, "SELECT * FROM app_store_ids WHERE app_key = ? ORDER BY store", row["app_key"])
        return {"ok": True, "output": res.stdout, "app": row}


def import_reviews(staging_file, app: str, store: str, timeout: Optional[int] = None,
                   root=None) -> dict:
    """Ручной импорт staging-файла (фоллбэк при поломке скрапа; provenance
    manual:playwright). Формат — core/docs/manual-import.md."""
    res = bridge.ok("import-reviews", str(staging_file), "--app", app, "--store", store,
                    timeout=timeout or 600, root=root)
    return {"ok": True, "output": res.stdout}


def build_report(run_id, with_llm: bool = False, compare: Optional[int] = None,
                 out: Optional[str] = None, timeout: Optional[int] = None, root=None) -> dict:
    """Markdown-отчёт по прогону (числа — SQL; с with_llm=True — «Выводы»
    пишет deepseek по готовым агрегатам). compare — run_id старого прогона
    (секция «повторяющиеся vs новые»). Возвращает путь к файлу."""
    run_id = "LAST" if str(run_id).upper() == "LAST" else str(int(run_id))
    argv = ["report", run_id]
    if with_llm:
        argv.append("--with-llm")
    if compare:
        argv.extend(["--compare", str(int(compare))])
    if out:
        argv.extend(["--out", str(out)])
    res = bridge.ok(*argv, timeout=timeout, root=root)
    path = None
    with _db.conn() as c:
        row = _db.one(
            c,
            "SELECT id, run_id, kind, path, created_at FROM reports ORDER BY id DESC LIMIT 1",
        )
        if row:
            path = row["path"]
    return {"ok": True, "output": res.stdout, "report": row, "path": path}


def export_csv(run_id, out: Optional[str] = None, timeout: Optional[int] = None, root=None) -> dict:
    """CSV отзывов прогона (author вырезан)."""
    run_id = "LAST" if str(run_id).upper() == "LAST" else str(int(run_id))
    argv = ["export", run_id]
    if out:
        argv.extend(["--out", str(out)])
    res = bridge.ok(*argv, timeout=timeout or 600, root=root)
    return {"ok": True, "output": res.stdout}


def export_reviews_csv(out: str, apps=None, stores=None, date_from=None, date_to=None,
                       ratings=None, q: Optional[str] = None,
                       timeout: Optional[int] = None, root=None) -> dict:
    """CSV отзывов по фильтрам (без прогона)."""
    argv = ["export-reviews", "--out", str(out)]
    if apps and as_list(apps):
        argv.extend(["--app", ",".join(as_list(apps))])
    if stores and as_list(stores):
        argv.extend(["--store", ",".join(as_list(stores))])
    if date_from:
        argv.extend(["--from", str(date_from)])
    if date_to:
        argv.extend(["--to", str(date_to)])
    if ratings and as_list(ratings):
        argv.extend(["--ratings", ",".join(str(int(r)) for r in as_list(ratings))])
    if q:
        argv.extend(["--q", q])
    res = bridge.ok(*argv, timeout=timeout or 600, root=root)
    return {"ok": True, "output": res.stdout, "path": str(Path(out))}


# --- gold-эталон ------------------------------------------------------------------


def gold_status(timeout: Optional[int] = None, root=None) -> str:
    """Текущая gold-точность (текст; структурно — query.get_question_stats)."""
    return bridge.text("gold", "status", timeout=timeout or 300, root=root)


def gold_sample(questions, per: int = 50, app: Optional[str] = None, out: Optional[str] = None,
                timeout: Optional[int] = None, root=None) -> dict:
    """Выборка отзывов для ручной разметки (TSV). Возвращает out-путь."""
    argv = ["gold", "sample", "--questions", ",".join(as_list(questions)), "--per", str(int(per))]
    if app:
        argv.extend(["--app", app])
    if out:
        argv.extend(["--out", str(out)])
    res = bridge.ok(*argv, timeout=timeout or 300, root=root)
    return {"ok": True, "output": res.stdout}


def gold_import(file, timeout: Optional[int] = None, root=None) -> dict:
    """Импорт размеченного TSV -> gold_labels + сводка совпадений."""
    res = bridge.ok("gold", "import", "--file", str(file), timeout=timeout or 300, root=root)
    return {"ok": True, "output": res.stdout}


# --- дашборд / джобы / токен -------------------------------------------------------


def dashboard_up(port: Optional[int] = None, timeout: Optional[int] = None, root=None) -> dict:
    """Поднять сервер дашборда (фон). URL — в .server.log и в state()['server']."""
    argv = ["up"]
    if port:
        argv.extend(["--port", str(int(port))])
    res = bridge.ok(*argv, timeout=timeout or 120, root=root)
    from .state import server_status
    return {"ok": True, "output": res.stdout, "server": server_status(root)}


def dashboard_down(timeout: Optional[int] = None, root=None) -> dict:
    """Мягко остановить сервер дашборда."""
    res = bridge.ok("down", timeout=timeout or 120, root=root)
    return {"ok": True, "output": res.stdout}


def jobs(status: Optional[str] = None, limit: int = 20, con: sqlite3.Connection = None) -> list:
    """Джобы (очередь/история) структурированно."""
    with _db.conn(con) as c:
        sql = "SELECT * FROM jobs"
        params: list = []
        if status:
            sql += " WHERE status = ?"
            params.append(status)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(int(limit))
        return _db.q(c, sql, *params)


def token_set(token: str, timeout: Optional[int] = None, root=None) -> dict:
    """Сохранить токен LLM в .env скилла (права 600). env приоритетнее."""
    res = bridge.ok("token", "--set", token, timeout=timeout or 60, root=root)
    return {"ok": True, "output": res.stdout}
