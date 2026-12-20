"""The AI translation's store: what it keeps, and how a line finds its sentence.

A translation is kept against the sentence it translates, not the sentence's
position, and only when the model actually returned it. Both used to go wrong
the same way you'd see it: a Chinese line showing under the English sentence
before or after its own.
"""

import json

import pytest

from app.models import CaptionTranslation
from app.routers import feed


def cue(start, text):
    return {"start": start, "dur": 2.0, "text": text,
            "words": [{"t": start, "text": text}]}


CUES = [cue(0.0, "One."), cue(2.0, "Two."), cue(4.0, "Three.")]


@pytest.fixture
def captions(monkeypatch):
    async def _cached(video_id, lang):
        return {"cues": CUES, "lang": "en"}
    monkeypatch.setattr(feed, "_captions_cached", _cached)
    monkeypatch.setattr(feed, "_caption_tracks", _no_tracks)


async def _no_tracks(video_id):
    return None


def track(lang, *, translated=False):
    url = f"https://yt/api/timedtext?lang={lang}" + ("&tlang=zh-Hant" if translated else "")
    return [{"ext": "json3", "url": url}]


@pytest.mark.parametrize("subs, auto, spoken, source", [
    # A Korean video with only English subtitles: from what's said in Korean.
    ({"en": track("en")}, {"ko-orig": track("ko"), "en": track("en", translated=True)}, "ko", "ko"),
    # Subtitles in the spoken language are the source, as they are on screen.
    ({"ko": track("ko"), "en": track("en")}, {"ko": track("ko")}, "ko", ""),
    # No subtitles: the display already picks the spoken language's captions.
    ({}, {"ko": track("ko")}, "ko", ""),
    # Nothing known to be spoken, or nothing captioned in it but YouTube's own
    # translations: the subtitles there are.
    ({"en": track("en")}, {"ko": track("ko")}, None, ""),
    ({"en": track("en")}, {"ko": track("ko", translated=True)}, "ko", ""),
])
async def test_the_translation_starts_from_the_language_spoken(client, monkeypatch, subs, auto, spoken, source):
    asked = []

    async def _cached(video_id, lang):
        asked.append(lang)
        return {"cues": CUES, "lang": lang or "en"}

    async def _tracks(video_id):
        return subs, auto, spoken

    monkeypatch.setattr(feed, "_captions_cached", _cached)
    monkeypatch.setattr(feed, "_caption_tracks", _tracks)
    translator(monkeypatch, lambda lines: [f"zh {t}" for t in lines])
    await client.get("/api/feed/captions-translate/vid12345678?at=0&count=3")
    assert asked == [source]


async def test_a_track_asked_for_is_the_source(client, monkeypatch):
    asked = []

    async def _cached(video_id, lang):
        asked.append(lang)
        return {"cues": CUES, "lang": lang}

    async def _tracks(video_id):
        raise AssertionError("no need to look")

    monkeypatch.setattr(feed, "_captions_cached", _cached)
    monkeypatch.setattr(feed, "_caption_tracks", _tracks)
    translator(monkeypatch, lambda lines: [f"zh {t}" for t in lines])
    await client.get("/api/feed/captions-translate/vid12345678?lang=en&at=0&count=3")
    assert asked == ["en"]


def translator(monkeypatch, reply):
    """Install a fake `_translate_lines`; `reply` maps the lines to their answer."""
    calls = []

    async def _run(lines, title="", channel=""):
        calls.append(list(lines))
        return reply(lines)

    monkeypatch.setattr(feed, "_translate_lines", _run)
    return calls


async def translate(client):
    r = await client.get("/api/feed/captions-translate/vid12345678?at=0&count=3")
    return [(s["start"], s["text"]) for s in r.json()["sentences"]]


async def stored(db):
    db.expire_all()
    return await db.get(CaptionTranslation, ("vid12345678", "en", "zh-Hant"))


async def test_a_translation_is_kept_against_its_sentence(client, db, captions, monkeypatch):
    translator(monkeypatch, lambda lines: [f"zh {t}" for t in lines])
    assert await translate(client) == [(0.0, "zh One."), (2.0, "zh Two."), (4.0, "zh Three.")]
    row = await stored(db)
    assert json.loads(row.by_source) == {"One.": "zh One.", "Two.": "zh Two.", "Three.": "zh Three."}


async def test_a_line_the_model_didnt_return_is_shown_but_not_kept(client, db, captions, monkeypatch):
    """Kept, the source stood in for the translation for good — and the next
    request had no reason to ask again."""
    calls = translator(monkeypatch, lambda lines: [None if t == "Two." else f"zh {t}" for t in lines])
    assert await translate(client) == [(0.0, "zh One."), (2.0, "Two."), (4.0, "zh Three.")]
    assert "Two." not in json.loads((await stored(db)).by_source)

    await translate(client)
    assert calls[-1] == ["Two."]


async def test_a_row_keyed_by_position_is_read_by_its_sentences(client, db, captions, monkeypatch):
    db.add(CaptionTranslation(
        video_id="vid12345678", src_lang="en", target_lang="zh-Hant",
        lines=json.dumps({"0": "zh One.", "1": "zh Two.", "2": "zh Three."}),
    ))
    await db.commit()
    calls = translator(monkeypatch, lambda lines: pytest.fail("translated again"))
    assert await translate(client) == [(0.0, "zh One."), (2.0, "zh Two."), (4.0, "zh Three.")]
    assert calls == []


async def test_a_row_keyed_by_position_with_a_source_line_is_dropped(client, db, captions, monkeypatch):
    """A source line in an old row is a reply that came back short, most often
    one where every line after a join is a sentence late."""
    db.add(CaptionTranslation(
        video_id="vid12345678", src_lang="en", target_lang="zh-Hant",
        lines=json.dumps({"0": "zh One.", "1": "zh Three.", "2": "Three."}),
    ))
    await db.commit()
    calls = translator(monkeypatch, lambda lines: [f"zh {t}" for t in lines])
    assert await translate(client) == [(0.0, "zh One."), (2.0, "zh Two."), (4.0, "zh Three.")]
    assert calls == [["One.", "Two.", "Three."]]


@pytest.fixture
def models(monkeypatch):
    monkeypatch.setattr(feed.settings, "llm_translate_model", "main/model")
    monkeypatch.setattr(feed.settings, "llm_translate_fallback_model", "spare/model")


def _llm(monkeypatch, replies):
    """Stand in for llm.chat: each model answers from its own list of replies
    in turn, and an Exception in the list is raised. Returns the calls made."""
    from app import llm
    calls = []

    def chat(system, user, *, model=None, **kw):
        calls.append(model)
        reply = replies[model].pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(llm, "chat", chat)
    return calls


def test_a_failing_model_hands_the_batch_to_the_fallback(monkeypatch, models):
    from app.llm import LLMError
    calls = _llm(monkeypatch, {
        "main/model": [LLMError("OpenRouter 404: no longer available")],
        "spare/model": ["1. 一。\n2. 二。"],
    })
    assert feed._translate_batch(["One.", "Two."], "") == {1: "一。", 2: "二。"}
    # An error isn't retried on the model that raised it.
    assert calls == ["main/model", "spare/model"]


def test_a_mangled_reply_is_retried_on_the_same_model(monkeypatch, models):
    calls = _llm(monkeypatch, {
        "main/model": ["1. 一。", "1. 一。\n2. 二。"],
        "spare/model": [],
    })
    assert feed._translate_batch(["One.", "Two."], "") == {1: "一。", 2: "二。"}
    assert calls == ["main/model", "main/model"]


def test_no_fallback_when_it_is_turned_off(monkeypatch, models):
    from app.llm import LLMError
    monkeypatch.setattr(feed.settings, "llm_translate_fallback_model", "")
    calls = _llm(monkeypatch, {"main/model": [LLMError("down")]})
    assert feed._translate_batch(["One."], "") is None
    assert calls == ["main/model"]


async def test_a_comment_falls_back_too(monkeypatch, models, db):
    from app.llm import LLMError
    calls = _llm(monkeypatch, {
        "main/model": [LLMError("OpenRouter 404")],
        "spare/model": ["你好"],
    })
    body = feed.CommentTranslateBody(text="Hello", target="zh-Hant")
    assert await feed.translate_comment(body, db) == {"text": "你好"}
    assert calls == ["main/model", "spare/model"]


async def test_caption_translation_surfaces_error_when_all_models_fail(client, captions, monkeypatch, models):
    from app.llm import LLMError
    _llm(monkeypatch, {
        "main/model": [LLMError("no OpenRouter key — add one under Settings → Services")],
        "spare/model": [LLMError("no OpenRouter key — add one under Settings → Services")],
    })
    r = await client.get("/api/feed/captions-translate/vid12345678?at=0&count=3")
    assert r.status_code == 200
    body = r.json()
    assert body["sentences"] == []
    assert "no OpenRouter key" in body["error"]
