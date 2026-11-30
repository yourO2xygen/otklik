#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Состояние «Отклика» одним запуском — первый шаг агента при старте скилла.

Отвечает: какие приложения подключены и по каким сторам, сколько отзывов
скачано и за какой период, какие вопросы есть и как размечены (покрытие,
needs_human, gold-точность), подборки/прогоны/джобы/источники, токен, сервер.

    python3 python/state.py             # краткая сводка + полный JSON
    python3 python/state.py --brief     # только краткая сводка
    python3 python/state.py --json      # только полный JSON

(Эквивалент: import otklik; otk.snapshot(); print(otk.brief()).)
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import otklik as otk  # noqa: E402

argv = sys.argv[1:]
snap = otk.snapshot()

if "--json" not in argv:
    print(otk.brief(snap))
    print()
if "--brief" not in argv:
    print(otk.to_json(snap))
