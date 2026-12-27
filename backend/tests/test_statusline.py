"""What Settings shows in the reader's language has to be in the page's list."""
import ast
import time
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from app import app_settings
from app.ranking import saved_score
from app.statusline import at, line, part

ROOT = Path(__file__).resolve().parents[2]
DYNAMIC = (ROOT / "frontend/src/locales/dynamic.ts").read_text().replace("\\'", "'")


def _listed(message: str) -> bool:
    return f"'{message}'," in DYNAMIC or f'"{message}",' in DYNAMIC


def test_every_status_sentence_is_listed_for_translation():
    templates = [
        node.args[0].value
        for f in (ROOT / "backend/app").rglob("*.py")
        for node in ast.walk(ast.parse(f.read_text()))
        if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "part"
        and node.args and isinstance(node.args[0], ast.Constant)
    ]
    assert len(templates) > 20
    assert [m for m in templates if not _listed(m)] == []


def test_every_setting_is_listed_for_translation():
    # A language is named in its own language, so its options need no entry.
    said = [m for s in app_settings.SPEC for m in (s.label, s.description, s.group)]
    assert [m for m in said if m and not _listed(m)] == []


def test_a_line_fills_its_sentences_in_english():
    got = line(part("{n} videos left", n=12345), part("checked {ago}", ago=at(time.time() - 130)), sep=" · ")
    assert got["text"] == "12,345 videos left · checked 2m ago"
    assert got["parts"][0] == {"text": "{n} videos left", "vars": {"n": 12345}}


@pytest.mark.parametrize("published", [
    datetime.utcnow() - timedelta(hours=100), (datetime.utcnow() - timedelta(hours=100)).isoformat() + "Z"])
def test_a_saved_video_without_a_score_gets_one(published):
    assert saved_score(7.5, 1000, published) == 7.5
    assert 5 < saved_score(0, 1000, published) < 10.1


@pytest.mark.parametrize("views, published", [(0, "2026-01-01"), (10, ""), (10, None), (10, "soon"), (None, None)])
def test_nothing_to_work_a_score_out_from(views, published):
    assert saved_score(None, views, published) == 0.0
