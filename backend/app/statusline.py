"""The live lines under some settings, in a form the page can translate.

Each line is one or more sentences. A sentence is an English template with its
values beside it, so the page looks the template up in its own language and
fills it there; `text` is the same line in English. Every template is listed in
frontend/src/locales/dynamic.ts (tests/test_statusline.py checks that).
"""

from __future__ import annotations

import time
from typing import Any


def part(template: str, **values: Any) -> dict[str, Any]:
    return {"text": template, "vars": values}


def at(when: float | None) -> dict[str, float | None]:
    """A moment, shown as how long ago it was."""
    return {"at": when}


def _shown(value: Any) -> str:
    if isinstance(value, dict):
        return _ago(value["at"])
    return f"{value:,}" if isinstance(value, int) else str(value)


def _ago(then: float | None) -> str:
    if then is None:
        return "never"
    secs = int(time.time() - then)
    if secs < 60:
        return "just now"
    if secs < 3600:
        return f"{secs // 60}m ago"
    if secs < 86400:
        return f"{secs // 3600}h ago"
    return f"{secs // 86400}d ago"


def line(*parts: dict[str, Any], sep: str = " ") -> dict[str, Any]:
    def fill(p: dict[str, Any]) -> str:
        out = p["text"]
        for name, value in p["vars"].items():
            out = out.replace("{" + name + "}", _shown(value))
        return out

    return {"text": sep.join(fill(p) for p in parts), "parts": list(parts), "sep": sep}
