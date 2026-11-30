# -*- coding: utf-8 -*-
"""Мост Python -> node cli.js.

Мутирующие операции (сбор из сторов, LLM-разметка, цитаты, отчёты) исполняет
node-ядро скилла: скраперы трёх сторов, jev-пул с ретраями и валидацией —
одна реализация, без дублей на Python. Библиотека запускает CLI синхронно
(`node cli.js ...`, cwd = корень скилла) и после исполнения читает факты
из БД (sync_state, selection_runs, reports, ...) — не парся «человеческие»
таблицы stdout, кроме случаев, где stdout и есть результат (preview, themes).
"""
from __future__ import annotations

import os
import subprocess
from typing import Optional

from .db import get_root
from .errors import OtklikCliError

DEFAULT_TIMEOUT = 1800  # 30 минут: sync по всем приложениям может идти долго


def _node() -> str:
    return os.environ.get("OTKLIK_NODE") or "node"


class CliResult:
    """Результат запуска cli.js: ok/code/stdout/stderr + сама команда."""

    __slots__ = ("cmd", "code", "stdout", "stderr")

    def __init__(self, cmd: list, code: int, stdout: str, stderr: str):
        self.cmd = cmd
        self.code = code
        self.stdout = stdout
        self.stderr = stderr

    @property
    def ok(self) -> bool:
        return self.code == 0

    def __repr__(self) -> str:  # pragma: no cover
        return f"CliResult(code={self.code}, cmd={' '.join(self.cmd[:3])}…)"


def run(*args: str, timeout: Optional[int] = None, root=None, check: bool = False) -> CliResult:
    """`node cli.js <args>` синхронно. check=True -> OtklikCliError при коде != 0."""
    root_dir = root or get_root()
    cmd = [_node(), str(root_dir / "cli.js")] + [str(a) for a in args]
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(root_dir),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=DEFAULT_TIMEOUT if timeout is None else timeout,
        )
    except subprocess.TimeoutExpired as e:
        raise OtklikCliError(
            f"cli.js не завершился за {timeout if timeout is not None else DEFAULT_TIMEOUT} c: {' '.join(cmd[1:])}\n"
            "Долгие операции (sync/profile/run) запускайте отдельным скриптом с timeout больше.",
            cmd=cmd, code=None, stdout=str(e.stdout or ""), stderr=str(e.stderr or ""),
        ) from e
    res = CliResult(cmd, proc.returncode, proc.stdout or "", proc.stderr or "")
    if check and not res.ok:
        tail = (res.stdout.strip().splitlines() or [""])[-1]
        msg = res.stderr.strip() or tail or f"код возврата {res.code}"
        raise OtklikCliError(f"cli.js упал ({' '.join(cmd[1:])}): {msg}", cmd=cmd, code=res.code,
                             stdout=res.stdout, stderr=res.stderr)
    return res


def text(*args: str, timeout: Optional[int] = None, root=None) -> str:
    """stdout успешной команды как текст (для preview/themes/diff/gold/search)."""
    return run(*args, timeout=timeout, root=root, check=True).stdout


def ok(*args, **kw) -> CliResult:
    """Как run(), но с check=True — бросает ошибку при падении CLI."""
    kw.setdefault("check", True)
    return run(*args, **kw)
