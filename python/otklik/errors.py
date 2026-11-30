# -*- coding: utf-8 -*-
"""Ошибки библиотеки otklik."""
from __future__ import annotations

from typing import Optional


class OtklikError(Exception):
    """Базовая ошибка библиотеки (не найден корень скилла, БД и т.п.)."""


class OtklikCliError(OtklikError):
    """node cli.js завершился с ненулевым кодом.

    Атрибуты: cmd (список), code, stdout, stderr — чтобы агент увидел текст
    ошибки CLI и смог сам решить, что делать (например, сохранить токен).
    """

    def __init__(self, message: str, cmd: Optional[list] = None, code: Optional[int] = None,
                 stdout: str = "", stderr: str = ""):
        super().__init__(message)
        self.cmd = cmd or []
        self.code = code
        self.stdout = stdout
        self.stderr = stderr

    def tail(self, n: int = 30) -> str:
        lines = (self.stdout or "").strip().splitlines()
        return "\n".join(lines[-n:])
