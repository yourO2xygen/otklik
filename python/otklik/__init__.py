# -*- coding: utf-8 -*-
"""otklik — Python-библиотека скилла «Отклик» (анализ отзывов приложений).

Агент пишет один Python-скрипт в нужном порядке и получает готовый результат:
читать и считать — прямо через sqlite3 (числа всегда из SQL), мутации
(сбор из сторов, LLM-разметка, цитаты, отчёты) — синхронным вызовом
node cli.js, факты после мутаций — снова из БД.

Быстрый старт::

    import sys; sys.path.insert(0, "<путь/к/otklik>/python")
    import otklik as otk

    s = otk.snapshot()          # 1. полная картина данных (старт скилла)
    print(otk.brief(s))

    # 2. (если нужно) свежие данные и разметка — отдельный скрипт, они долгие:
    otk.sync(all_apps=True, pages=4)
    otk.profile()               # нужен токен LLM: s['token']

    # 3. анализ: подборка -> превью -> прогон -> готовый пакет
    sel = otk.create_selection(
        name="Вход после смены телефона",
        question="На что жалуются при входе после смены телефона?",
        apps=["yandex-music", "yandex-mail"],
        questions=["domain-auth", "intent-bug"],   # ключи из s['questions']
        date_from="2026-11-01", date_to="2026-11-28",
        match="all",
    )
    print(otk.preview_selection(sel["id"]))
    run = otk.run_selection(sel["id"])           # цитаты — deepseek (нужен токен)
    pack = otk.analysis_pack(run["run_id"], themes_text=True)
    otk.pp(pack)                                 # готовые числа + цитаты + ссылки

Главные группы функций:
- состояние: snapshot(), brief(), server_status(), token_status(), jobs()
- чтение (QueryApi-зеркало, api_version '1'): get_reviews, get_coverage,
  get_topic_stats, get_timeseries, get_rating_timeseries, compare_apps,
  get_question_stats, get_question_examples, get_quotes_for_run,
  get_annotations, list_questions, list_apps, question_overview
- подборки: create_selection, preview_selection, run_selection, get_selection,
  get_run, run_reviews, diff_counts, diff_text, themes, edit_selection
- операции: sync, profile, search_app, add_app, import_reviews, build_report,
  export_csv, export_reviews_csv, gold_*, dashboard_up/down, token_set
- шаблоны: templates() — каталог шапок templates/*.md (тела не читает)
- утилиты: pp() — печать JSON без ascii-экранирования.

Требования: Python >= 3.8 (только stdlib), Node >= 22.5 рядом (для мутаций).
Переменные окружения: OTKLIK_ROOT (корень скилла), OTKLIK_DB (путь к БД),
OTKLIK_NODE (бинарник node).
"""
from __future__ import annotations

import json
from typing import Any

__version__ = "0.1.0"

from .errors import OtklikCliError, OtklikError          # noqa: E402
from .db import find_root, set_root, get_root, db_path, connect, q, one, scalar  # noqa: E402,F401
from . import bridge                                      # noqa: E402,F401
from .state import snapshot, brief, server_status, token_status  # noqa: E401,F401
from .query import (                                      # noqa: F401
    API_VERSION,
    actual_annotations,
    compare_apps,
    get_annotations,
    get_coverage,
    get_question,
    get_question_examples,
    get_question_stats,
    get_quotes_for_reviews,
    get_quotes_for_run,
    get_rating_timeseries,
    get_reviews,
    get_review,
    get_timeseries,
    get_topic_stats,
    is_triggered,
    list_apps,
    list_questions,
    question_coverage,
    question_criteria,
    question_overview,
)
from .selections import (                                 # noqa: F401
    create_selection,
    diff_counts,
    diff_text,
    edit_selection,
    get_run,
    get_selection,
    list_selections,
    preview_selection,
    run_reviews,
    run_selection,
    themes,
)
from .ops import (                                        # noqa: F401
    add_app,
    build_report,
    dashboard_down,
    dashboard_up,
    export_csv,
    export_reviews_csv,
    gold_import,
    gold_sample,
    gold_status,
    import_reviews,
    jobs,
    profile,
    search_app,
    sync,
    token_set,
)
from .pack import analysis_pack                           # noqa: E402,F401
from .templates import templates                          # noqa: E402,F401


def pp(obj: Any, indent: int = 2, max_length: int = None) -> None:
    """Печать объекта как JSON (ensure_ascii=False) — для чтения агентом."""
    print(json.dumps(obj, ensure_ascii=False, indent=indent, default=str))


def to_json(obj: Any) -> str:
    """Компактная JSON-строка (ensure_ascii=False)."""
    return json.dumps(obj, ensure_ascii=False, default=str)


__all__ = [
    "__version__", "API_VERSION",
    "OtklikError", "OtklikCliError",
    "find_root", "set_root", "get_root", "db_path", "connect", "q", "one", "scalar",
    "snapshot", "brief", "server_status", "token_status", "jobs",
    "get_reviews", "get_review", "get_coverage", "get_topic_stats",
    "get_timeseries", "get_rating_timeseries", "compare_apps",
    "get_question_stats", "get_question_examples", "get_quotes_for_run",
    "get_quotes_for_reviews", "get_annotations", "list_questions", "list_apps",
    "get_question", "question_criteria", "question_overview", "question_coverage",
    "actual_annotations", "is_triggered",
    "create_selection", "edit_selection", "preview_selection", "run_selection",
    "get_selection", "get_run", "list_selections", "run_reviews",
    "diff_counts", "diff_text", "themes",
    "sync", "profile", "search_app", "add_app", "import_reviews",
    "build_report", "export_csv", "export_reviews_csv",
    "gold_status", "gold_sample", "gold_import",
    "dashboard_up", "dashboard_down", "token_set",
    "analysis_pack", "pp", "to_json",
    "templates",
]
