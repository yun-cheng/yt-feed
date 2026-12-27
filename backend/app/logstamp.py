"""The time at the start of each line of the Mac app's log.

The app writes with `print` and uvicorn with a logger of its own, neither of
which says when. Under Docker the log driver adds the time; the Mac app's log is
a plain file, and a night of failed syncs in it couldn't be dated.
"""

from __future__ import annotations

import logging
import sys
import threading
from datetime import datetime
from typing import TextIO


class Stamped:
    """A text stream that starts every line with the local time."""

    def __init__(self, out: TextIO):
        self._out = out
        self._lock = threading.Lock()
        self._fresh = True  # at the start of a line

    def write(self, text: str) -> int:
        if not text:
            return 0
        now = f"{datetime.now():%Y-%m-%d %H:%M:%S} "
        with self._lock:
            parts = text.splitlines(keepends=True)
            self._out.write("".join(
                (now if (i or self._fresh) and p.strip() else "") + p for i, p in enumerate(parts)))
            self._fresh = parts[-1].endswith("\n")
        return len(text)

    def __getattr__(self, name: str):
        return getattr(self._out, name)


def install() -> None:
    if isinstance(sys.stdout, Stamped):
        return
    old = {id(sys.stdout): Stamped(sys.stdout), id(sys.stderr): Stamped(sys.stderr)}
    sys.stdout, sys.stderr = old[id(sys.stdout)], old[id(sys.stderr)]
    # uvicorn made its handlers before the app was imported.
    for name in ("", "uvicorn", "uvicorn.error", "uvicorn.access"):
        for h in logging.getLogger(name).handlers:
            if isinstance(h, logging.StreamHandler) and id(h.stream) in old:
                h.setStream(old[id(h.stream)])
