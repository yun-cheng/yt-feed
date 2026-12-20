"""
Feed endpoints — ranked videos grouped by category.
"""

import asyncio
import hashlib
import json
import os
import re
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from typing import Awaitable, Callable, Optional, TypeVar
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
import httpx
from pydantic import BaseModel
from sqlalchemy import and_, delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import asr, auth, live_chat, users, ytdl
from app.languages import CAPTION_LANG_OPTIONS
from app.config import settings
from app.database import async_session
from app.models import (
    CaptionLangs, CaptionTranslation, Channel, Download, GeneratedCaptions,
    ImportedVideo, TextTranslation, User, Video, WatchHistory,
)
from app.ranking import format_range, range_cutoffs, rank_videos, resolve_range, score_video
from app.categorizer import get_categories, get_channel_groups

router = APIRouter(prefix="/feed")

# Dedicated, BOUNDED pool for the blocking yt-dlp preview fetches (storyboard,
# captions). Separate from the default executor so a burst of hovers can't starve
# other blocking work (e.g. downloads), and bounded so a hover storm naturally
# throttles instead of opening dozens of concurrent yt-dlp connections to YouTube.
_preview_pool = ThreadPoolExecutor(max_workers=6, thread_name_prefix="preview")

# Caption translation gets its OWN pool: a long video is dozens of batches, and
# running them on `_preview_pool` would let one translation hog every worker and
# starve hover previews/storyboards. The worker count doubles as the per-request
# concurrency limit — batches queue here rather than all hitting the API at once.
_translate_pool = ThreadPoolExecutor(max_workers=6, thread_name_prefix="translate")

# And comments get their own for the same reason, one size smaller. A comment
# walk is seconds long where a storyboard is a fraction of one, so a couple of
# open watch pages on `_preview_pool` would leave hovers waiting on work nobody
# is looking at. Three workers is also a deliberate ceiling on how hard this can
# hit YouTube: comments are the one thing here that pages, and paging from one
# address is what earns a bot check.
_comment_pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="comments")

# In-memory storyboard cache: video_id -> (timestamp, data-or-None)
_sb_cache: dict[str, tuple[float, Optional[dict]]] = {}
_SB_TTL = 3600  # 1 hour

# In-memory caption cache: "video_id::lang" -> (timestamp, {cues, lang}-or-None).
# Keyed by language too, so switching tracks doesn't collide. Captions never
# change; the TTL only bounds memory growth over a long-running process.
_cc_cache: dict[str, tuple[float, Optional[dict]]] = {}
_CC_TTL = 86400  # 24 hours

# The available caption TRACKS (subtitles + automatic_captions) per video, cached
# so the language list and every per-language fetch share ONE yt-dlp extraction.
_ct_cache: dict[str, tuple[float, Optional[tuple]]] = {}

# In-memory description cache: video_id -> (timestamp, {description, chapters}-or-None).
# Descriptions are only ever fetched on demand for the watch page and deliberately
# NOT stored in the DB — they're multi-KB blobs nothing else in the app reads. The
# chapters ride along because they come out of the same extraction.
_desc_cache: dict[str, tuple[float, Optional[dict]]] = {}
_DESC_TTL = 3600  # 1 hour

# In-memory comment cache: "video_id::sort::depth" -> (timestamp, payload-or-None).
# Keyed by sort AND depth, because "top" and "newest" are different walks, and
# the walk that carries replies must never be served the one that doesn't.
# The TTL is far shorter than the caption one: captions never change, a comment
# section does. Nothing here is stored — comments belong to YouTube, and a stale
# copy in our database would be worse than no copy at all.
_cm_cache: dict[str, tuple[float, Optional[dict]]] = {}
_CM_TTL = 1800  # 30 min

# Empty/failed results are cached too (so a caption-less video isn't re-fetched on
# every hover) but with a short TTL, so a transient network failure retries soon.
_NEG_TTL = 300  # 5 min

# In-flight fetches, so concurrent requests for the same video (multiple cards, or
# a quick re-hover) share ONE yt-dlp call instead of each launching their own.
_sb_inflight: dict[str, "asyncio.Future[Optional[dict]]"] = {}
_cc_inflight: dict[str, "asyncio.Future[Optional[dict]]"] = {}
_ct_inflight: dict[str, "asyncio.Future[Optional[tuple]]"] = {}
_desc_inflight: dict[str, "asyncio.Future[Optional[dict]]"] = {}
_cm_inflight: dict[str, "asyncio.Future[Optional[dict]]"] = {}


_T = TypeVar("_T")


async def _cached_fetch(
    key: str,
    cache: dict[str, tuple[float, Optional[_T]]],
    inflight: dict[str, "asyncio.Future[Optional[_T]]"],
    fetch: Callable[[], Awaitable[Optional[_T]]],
    pos_ttl: float,
) -> Optional[_T]:
    """Serve `key` from cache, coalescing concurrent misses into one `fetch()`.

    Positive results live for `pos_ttl`; empty/None results for `_NEG_TTL`.
    """
    now = time.time()
    hit = cache.get(key)
    if hit:
        ts, val = hit
        if now - ts < (pos_ttl if val else _NEG_TTL):
            return val

    task = inflight.get(key)
    if task is None:
        async def _go() -> Optional[_T]:
            try:
                val = await fetch()
                cache[key] = (time.time(), val)
                return val
            finally:
                inflight.pop(key, None)
        task = asyncio.ensure_future(_go())
        inflight[key] = task
    return await task


def _storyboard_from_info(info: dict) -> dict | None:
    """Pick the best storyboard format out of a yt-dlp info dict."""
    # Find highest-quality storyboard format (sb0 is highest, then sb1, sb2, sb3)
    sb_fmts = [f for f in info.get("formats", []) if f.get("format_id", "").startswith("sb")]
    if not sb_fmts:
        return None
    # Pick the best (lowest sb number = highest quality)
    sb_fmts.sort(key=lambda f: f.get("format_id", "sb9"))
    best = sb_fmts[0]
    fragments = best.get("fragments", [])
    if not fragments:
        return None
    return {
        "rows": best.get("rows", 10),
        "cols": best.get("columns", 10),
        "frame_width": best.get("width", 160),
        "frame_height": best.get("height", 90),
        "fragment_urls": [fr["url"] for fr in fragments],
        "fragment_duration": fragments[0].get("duration", 0) if fragments else 0,
    }


def _chapters_from_info(info: dict) -> list[dict]:
    """The video's chapters as [{start, end, title}], in seconds.

    yt-dlp has already done the work: it reads the timestamp list in the
    description by YouTube's own rules (first at 0:00, at least three, each 10s
    or longer) and fills in the ends. What's left is dropping anything malformed,
    so the bar never has to.
    """
    out = []
    for c in info.get("chapters") or []:
        try:
            start, end = float(c["start_time"]), float(c["end_time"])
        except (KeyError, TypeError, ValueError):
            continue
        if end > start:
            out.append({"start": start, "end": end, "title": str(c.get("title") or "")})
    return out


def _watch_info(info: dict) -> dict:
    """What the watch page reads from an extraction: description, chapters, and
    whether it was a stream with a chat replay to offer (see routers/chat.py)."""
    return {
        "description": info.get("description") or "",
        "chapters": _chapters_from_info(info),
        "chat": live_chat.has_replay(info),
    }


def _extract_info(video_id: str) -> dict:
    """Blocking full yt-dlp extraction for one video. Runs in `_preview_pool`."""
    import yt_dlp
    ydl_opts = ytdl.opts(skip_download=True, extract_flat=False)
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        return ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)


async def _fetch_storyboard(video_id: str) -> dict | None:
    """Run yt-dlp in a thread to get storyboard fragment URLs.

    The same extraction also carries the description and chapters, so stash them
    on the way past: hovering a card is what triggers this, and hovering is almost
    always how you reach the watch page — so they're usually already warm by then.
    """
    def _run():
        info = _extract_info(video_id)
        return _storyboard_from_info(info), _watch_info(info)

    try:
        sb, watch = await asyncio.get_event_loop().run_in_executor(_preview_pool, _run)
    except Exception:
        return None
    _desc_cache[video_id] = (time.time(), watch)
    return sb


async def _fetch_description(video_id: str) -> dict | None:
    """Fetch a video's description and chapters via yt-dlp. Only used when no
    hover warmed them."""
    try:
        info = await asyncio.get_event_loop().run_in_executor(_preview_pool, _extract_info, video_id)
    except Exception:
        return None
    return _watch_info(info)


# How much of a comment section one fetch brings back, and why replies are a
# second trip rather than part of the first.
#
# A thread's replies are their own request — YouTube hands them over one thread
# at a time — so asking for them multiplies the wait by the number of THREADS,
# not by the number of comments. Measured on a busy video: 40 threads alone take
# 2.2s, the same 40 with their replies take ~15s.
#
# So the watch page runs both, in that order: the comments are on screen and
# readable in about two seconds, and the replies fold themselves in when the
# slower walk lands. Nobody waits on the second to read the first.
#
# The per-thread number is a whole conversation's budget, not a count of direct
# answers: replies genuinely chain (A answers B answers C), and the deepest run
# in a sample of 40 threads was four levels. Three would have spent the budget
# on one such chain and cut every other reply in the thread, so it's ten —
# measured at 14.5s against 11.5s for three, for triple the replies.
COMMENT_PARENTS = 40
COMMENT_REPLIES_PER_THREAD = 10

# What YouTube's own "Top comments" / "Newest first" switch maps to.
COMMENT_SORTS = {"top", "new"}


def _extract_comments(video_id: str, sort: str, replies: bool) -> dict:
    """Blocking yt-dlp comment extraction for one video. Runs in `_comment_pool`.

    `getcomments` makes the extractor walk the same innertube pages the YouTube
    watch page walks — no Data API, no key, and so nothing charged against the
    quota ledger. Worth stating plainly because the alternative looks tempting:
    `commentThreads.list` costs a single unit, but it needs the `force-ssl`
    scope, and the app's token is `youtube.readonly`.
    """
    import yt_dlp

    per_thread = COMMENT_REPLIES_PER_THREAD if replies else 0
    total = COMMENT_PARENTS * (1 + per_thread)
    opts = ytdl.opts(
        skip_download=True,
        noplaylist=True,
        getcomments=True,
        extractor_args={"youtube": {
            "comment_sort": [sort],
            # total, top-level, replies, replies-per-thread
            "max_comments": [str(total), str(COMMENT_PARENTS),
                             str(total), str(per_thread)],
        }},
    )
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(
            f"https://www.youtube.com/watch?v={video_id}", download=False
        )


def _thread_comments(info: dict) -> dict:
    """Turn yt-dlp's flat comment list into threads, in the order it gave them.

    yt-dlp returns every comment at one level with a `parent` of either "root"
    or the id of the comment it answers, so nesting is a single pass — and the
    order within each level is already the sort we asked for, which is why this
    appends rather than sorts.

    Two things about `comment_count` that the name actively misleads about, both
    read off yt-dlp's `extract_comments` rather than guessed at:

    - A section with comments turned off comes back as `comments: None` and
      `comment_count: None`, where a video nobody has commented on yet comes
      back as `[]` and `0`. So the two really are distinguishable, and they
      deserve different words on screen.
    - After a successful walk it is overwritten with the number of comments
      extracted — which is our own cap, not the video's total. Nothing here may
      call it a total, hence `fetched`.
    """
    raw = info.get("comments") or []
    count = info.get("comment_count")

    threads: list[dict] = []
    by_id: dict[str, dict] = {}
    for c in raw:
        node = {
            "id": c.get("id") or "",
            "text": c.get("text") or "",
            "author": c.get("author") or "",
            "author_id": c.get("author_id") or "",
            "author_thumbnail": c.get("author_thumbnail") or "",
            "author_is_uploader": bool(c.get("author_is_uploader")),
            "author_is_verified": bool(c.get("author_is_verified")),
            "is_pinned": bool(c.get("is_pinned")),
            # yt-dlp's name for the creator's heart.
            "hearted": bool(c.get("is_favorited")),
            "like_count": c.get("like_count") or 0,
            "timestamp": c.get("timestamp"),
            "time_text": c.get("_time_text") or "",
            "replies": [],
        }
        parent = c.get("parent") or "root"
        by_id[node["id"]] = node
        if parent == "root":
            threads.append(node)
        elif parent in by_id:
            by_id[parent]["replies"].append(node)
        else:
            # A reply whose parent fell outside the fetch. Dropping it would be
            # quieter, but a reply reads fine on its own and losing it silently
            # would make the counts on screen disagree with the list.
            threads.append(node)

    return {
        "disabled": not raw and count is None,
        "fetched": len(raw),
        # We stopped at our own cap, so the panel can say "40+" rather than
        # letting a truncated list read as a quiet comment section.
        "capped": len(threads) >= COMMENT_PARENTS,
        # Whether this payload is the deep walk — which is the only way to know.
        # The shallow one isn't told how many replies a thread has; YouTube
        # reveals that by handing them over and in no other way. It's what stops
        # the frontend walking a second time for replies it already has.
        "has_replies": any(t["replies"] for t in threads),
        "threads": threads,
    }


async def _fetch_comments(video_id: str, sort: str, replies: bool) -> dict | None:
    """Comment threads for one video, or None if the extraction failed."""
    try:
        info = await asyncio.get_event_loop().run_in_executor(
            _comment_pool, _extract_comments, video_id, sort, replies,
        )
    except Exception as exc:
        print(f"[feed] could not fetch comments for {video_id}: {exc}")
        return None
    return _thread_comments(info)


def _extract_caption_tracks(video_id: str) -> tuple[dict, dict, str | None]:
    """Blocking yt-dlp extraction of a video's caption tracks. Runs in the pool.

    Returns (subtitles, automatic_captions, source_language) — the two maps of
    {lang_code: [track, …]} yt-dlp reports plus the video's own spoken language,
    which is what both the language list and every per-language fetch derive from.
    """
    import yt_dlp

    ydl_opts = ytdl.opts(
        skip_download=True,
        writesubtitles=True,
        writeautomaticsub=True,
    )
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(
            f"https://www.youtube.com/watch?v={video_id}", download=False
        )
    return info.get("subtitles") or {}, info.get("automatic_captions") or {}, info.get("language")


async def _fetch_caption_tracks(video_id: str) -> tuple | None:
    try:
        return await asyncio.get_event_loop().run_in_executor(
            _preview_pool, _extract_caption_tracks, video_id
        )
    except Exception:
        return None


def _caption_tracks(video_id: str) -> "Awaitable[Optional[tuple]]":
    """The cached (subs, auto, source_lang) tuple for a video — one extraction
    shared by the language list and every per-language caption fetch."""
    return _cached_fetch(
        video_id, _ct_cache, _ct_inflight,
        lambda: _fetch_caption_tracks(video_id), _CC_TTL,
    )


def _json3(tracks: list | None) -> dict | None:
    return next((t for t in (tracks or []) if t.get("ext") == "json3"), None)


def _pick_track(subs: dict, auto: dict, source_lang: str | None, lang: str):
    """Choose the json3 caption track to render, returning (track, resolved_code).

    With an explicit `lang` the user's choice wins: a human subtitle in that
    language, else the original ASR track, else an auto-TRANSLATED track (YouTube
    can translate any captioned video). With no `lang` we serve the video's native
    captions — uploaded subs first, then the original ASR track — matching the
    long-standing default.
    """
    if lang:
        base = lang.split("-")[0].lower()

        def in_lang(source: dict, *, original_only: bool = False) -> tuple[dict, str] | None:
            for key, tracks in source.items():
                if key.split("-")[0].lower() != base:
                    continue
                t = _json3(tracks)
                if t and (not original_only or "tlang=" not in t.get("url", "")):
                    return t, key
            return None

        hit = (in_lang(subs) or in_lang(auto, original_only=True) or in_lang(auto))
        if hit:
            return hit
        # Requested language unavailable → fall through to the native default.

    def pick_lang(source: dict, prefs: list[str]) -> tuple[list, str] | None:
        for p in prefs:
            if p in source:
                return source[p], p
        for p in prefs:  # regional variant, e.g. zh-TW for zh, en-US for en
            b = p.split("-")[0]
            for key, tracks in source.items():
                if key.split("-")[0] == b:
                    return tracks, key
        return None

    # 1. Human-uploaded subtitles are cleanest — prefer the video's own language,
    #    else the FIRST track the creator uploaded, which on a video whose
    #    language YouTube doesn't report is the closest thing to an intent. Not
    #    English by default: a Chinese video that also carries English subtitles
    #    would open in English on the strength of having translated itself.
    if subs:
        picked = pick_lang(subs, [source_lang] if source_lang else [])
        if picked:
            t = _json3(picked[0])
            if t:
                return t, picked[1]
        for key, tracks in subs.items():
            t = _json3(tracks)
            if t:
                return t, key
    # 2. Otherwise auto-captions: the video's own language (or English, the one
    #    guess worth making where ASR is all there is), else the ORIGINAL ASR
    #    track (no `tlang=`) rather than a machine translation. Originals are
    #    tried first even in the video's own language: on a video YouTube has
    #    dubbed, the plain `en` key can be another dub's ASR translated INTO
    #    English (`lang=ar&tlang=en`) while the real transcript sits under
    #    `en-orig` — and YouTube answers those translations with a 429, which
    #    left the default track, and the Chinese translation built on it, empty.
    if auto:
        prefs = [p for p in (source_lang, "en") if p]
        originals = {
            k: v for k, v in auto.items()
            if (t := _json3(v)) and "tlang=" not in t.get("url", "")
        }
        picked = pick_lang(originals, prefs) or pick_lang(auto, prefs)
        if picked:
            t = _json3(picked[0])
            if t:
                return t, picked[1]
        for key, tracks in auto.items():
            t = _json3(tracks)
            if t and "tlang=" not in t.get("url", ""):
                return t, key
        key = next(iter(auto))
        t = _json3(auto[key])
        if t:
            return t, key
    return None


def _parse_json3(url: str) -> list[dict] | None:
    """Download a json3 caption track and parse it into timed cues."""
    import json
    import urllib.request

    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read())

    cues: list[dict] = []
    for ev in data.get("events", []):
        segs = ev.get("segs")
        if not segs:
            continue
        text = "".join(s.get("utf8", "") for s in segs).replace("\n", " ").strip()
        if not text:
            continue
        start_ms = ev.get("tStartMs", 0)
        # Per-word timing: auto-caption segments carry a tOffsetMs from the event
        # start, which lets the client reveal words one at a time (the rolling
        # effect the YouTube player shows). Manual subs have no offset, so every
        # word lands at the cue start = whole line at once.
        words = [
            {
                "t": round((start_ms + (s.get("tOffsetMs") or 0)) / 1000, 3),
                "text": s.get("utf8", "").replace("\n", " "),
            }
            for s in segs
            if s.get("utf8", "").strip()
        ]
        cues.append({
            "start": round(start_ms / 1000, 3),
            "dur": round(ev.get("dDurationMs", 0) / 1000, 3),
            "text": text,
            "words": words,
        })
    return cues or None


# Pauses before each retry of a track download.
_JSON3_RETRY_DELAYS = (1.0, 3.0)


def _parse_json3_retrying(url: str) -> list[dict] | None:
    """`_parse_json3`, retried on failure.

    The track's own download fails now and then (a 429, or a short body) where
    the same URL works a second later. One failure used to be final for five
    minutes, the negative cache's TTL: no captions, and no Chinese, since the
    translation is built from them.
    """
    for delay in _JSON3_RETRY_DELAYS:
        try:
            return _parse_json3(url)
        except Exception:
            time.sleep(delay)
    return _parse_json3(url)


async def _generated_captions(video_id: str, lang: str = "") -> dict | None:
    """A track we transcribed ourselves, if there is a finished one.

    `done` only. A job still running is served through /captions-generate, which
    reports how far it reaches; handing a half-transcript to Ask or a summary
    would let them answer confidently about a video they have only heard the
    first four minutes of.

    A language ASKED for is honoured only if it happens to be the one that was
    spoken — we have one track, not a menu, and returning Mandarin to a request
    for English would be worse than returning nothing.
    """
    async with async_session() as db:
        row = await db.get(GeneratedCaptions, (video_id, settings.asr_model))
    if not row or row.status != "done":
        return None
    if lang and lang != (row.lang or ""):
        return None
    try:
        cues = json.loads(row.cues or "[]")
    except ValueError:
        return None
    return {"cues": cues, "lang": row.lang or None, "generated": True} if cues else None


async def _fetch_captions(video_id: str, lang: str = "") -> dict | None:
    """Timed caption cues for a video, as {cues, lang}, or None if none.

    `lang` picks the track language (one of CAPTION_LANG_OPTIONS' codes); empty
    means the video's native captions. `lang` in the result is the resolved base
    code (e.g. "zh"), so the client can highlight the active choice.
    """
    tracks = await _caption_tracks(video_id)
    subs, auto, source_lang = tracks or ({}, {}, None)
    picked = _pick_track(subs, auto, source_lang, lang) if tracks else None
    if not picked or not picked[0].get("url"):
        # Nothing from YouTube — but we may have made one ourselves. This single
        # fallback is what lights up the transcript panel, Ask and the summaries
        # on a video with no track: they all read captions through here, and none
        # of them needs to learn that a track can be generated.
        return await _generated_captions(video_id, lang)
    try:
        cues = await asyncio.get_event_loop().run_in_executor(
            _preview_pool, _parse_json3_retrying, picked[0]["url"]
        )
    except Exception as exc:
        print(f"[feed] could not download captions for {video_id}: {exc!r}")
        return None
    if not cues:
        return None
    resolved = picked[1].split("-")[0].lower() if picked[1] else None
    return {"cues": cues, "lang": resolved}


async def _available_caption_langs(video_id: str) -> list[dict]:
    """The subset of CAPTION_LANG_OPTIONS this video genuinely PROVIDES, in menu
    order — for the watch-page language switcher.

    Only real tracks count: human-uploaded subtitles and the original ASR track.
    YouTube can auto-*translate* into ~100 languages (those carry `tlang=` in the
    URL), but those aren't offered by the video — including them would show all
    four on nearly every video — so they're excluded.
    """
    tracks = await _caption_tracks(video_id)
    if not tracks:
        return await _generated_lang_only(video_id)
    subs, auto, _ = tracks
    prefixes = {k.split("-")[0].lower() for k in subs}
    for key, tk in auto.items():
        t = _json3(tk)
        if t and "tlang=" not in t.get("url", ""):  # original ASR, not a translation
            prefixes.add(key.split("-")[0].lower())
    offered = [{"code": code, "label": label}
               for code, label in CAPTION_LANG_OPTIONS if code in prefixes]
    # An extraction that SUCCEEDS and finds nothing is the ordinary case here —
    # `_extract_caption_tracks` returns ({}, {}, None), which is a perfectly
    # truthy tuple. So the fallback hangs off the derived list being empty, not
    # off the extraction having failed.
    return offered or await _generated_lang_only(video_id)


async def _generated_lang_only(video_id: str) -> list[dict]:
    """The one language of a track we made, as a menu entry — or nothing.

    A generated track is the only one some videos will ever have, and the menu
    is where you find out it exists.
    """
    made = await _generated_captions(video_id)
    if not made or not made.get("lang"):
        return []
    code = made["lang"]
    return [{"code": code, "label": dict(CAPTION_LANG_OPTIONS).get(code, code),
             "generated": True}]


async def _native_caption_lang(video_id: str) -> str:
    """The base code of the track served when no language is asked for.

    Read off the track list rather than the served captions, so the caption menu
    can learn it without waiting for a track to download and parse.
    """
    tracks = await _caption_tracks(video_id)
    subs, auto, source_lang = tracks or ({}, {}, None)
    picked = _pick_track(subs, auto, source_lang, "") if tracks else None
    if picked:
        return picked[1].split("-")[0].lower()
    # On a video with no tracks, the track we generated IS the one served with
    # no language asked for — so it is the native one as far as the menu's tick
    # mark is concerned.
    made = await _generated_captions(video_id)
    return (made or {}).get("lang") or ""


def _captions_cached(video_id: str, lang: str) -> "Awaitable[Optional[dict]]":
    """The cached {cues, lang} for one video+language (what /captions serves)."""
    return _cached_fetch(
        f"{video_id}::{lang}", _cc_cache, _cc_inflight,
        lambda: _fetch_captions(video_id, lang), _CC_TTL,
    )


# A token ending a sentence (Latin or CJK terminals, optional closing quote).
_SENTENCE_END = re.compile(r"[.!?。！？][\"')\]”’」』]?\s*$")
# A stop that belongs to a title or an abbreviation, not a sentence: "…channels
# like Mr. / Beast and Fireship…" split there, and the model, given two halves of
# one sentence as two lines, joined them and renumbered every line after it.
_ABBREVIATION = re.compile(r"(?:^|\s)(?:Mrs?|Ms|Dr|Prof|St|Jr|Sr|vs|e\.g|i\.e)\.\s*$")
_CJK = re.compile(r"[　-鿿＀-￯]")
# A hand-made line that opens a new one whatever came before it: a speaker or
# sound tag, a dialogue dash, a change of speaker.
_LINE_OPENS = re.compile(r"^\s*(?:[\[(♪]|-|>>)")
# A line starting with a capital ("I" aside, which is mid-sentence as often as not).
_CAPITAL = re.compile(r"^\s*(?!I[\s'’])[A-Z]")
# Past this a sentence ends at the next cue whatever its punctuation, so a track
# that seldom marks a stop can't glue minutes of talk into one line.
_MAX_SENTENCE = 400
_MAX_CJK_SENTENCE = 160


def _line_breaks(cues: list[dict]) -> list[bool]:
    """Which cues of a hand-made track begin a sentence of their own, whatever
    the cue before them ended on.

    A hand-made track is one line per cue, and most mark their stops, so a line
    without one runs on into the next: "create time and space / for her own
    exploration." Some write dialogue with no stops at all ("Gnar" / "[Ruler]
    NT, it's over" / "Comp felt kinda rough too"), and grouping those on
    punctuation glued two and a half minutes of chat into one "sentence", whose
    translation then stood on screen through all of it. Such a track's lines
    start with a capital where a sentence starts, and the track gives itself
    away by how seldom those capitals follow a stop: about one in six on that
    one, against nearly all on a track that marks them, where a capital after
    an unfinished line is a name ("between the / Whoop and the other two").
    """
    if any(len(c.get("words") or []) > 1 for c in cues):
        return [False] * len(cues)  # word-timed: cue edges fall anywhere
    texts = [c.get("text") or "" for c in cues]
    after = [_SENTENCE_END.search(a) is not None
             for a, b in zip(texts, texts[1:]) if _CAPITAL.match(b)]
    unmarked = bool(after) and sum(after) / len(after) < 0.5
    return [
        i > 0 and bool(_LINE_OPENS.match(t) or (unmarked and _CAPITAL.match(t)))
        for i, t in enumerate(texts)
    ]


def _to_sentences(cues: list[dict], *, legacy: bool = False) -> list[dict]:
    """Group caption cues into whole SENTENCES: [{start, end, until, text}].

    `end` is where the next sentence starts, so the sentences cover the track
    end to end; `until` is where this one's own lines leave the screen, which
    is sooner when a silence follows it.

    Cues are split at arbitrary phrase boundaries, and those split points do not
    survive translation — English trails its modifiers where Chinese leads them,
    so "…create time and space / for her own exploration" has to come out as
    "為她自己的探索/創造時間和空間", i.e. the halves swap. Asking a model to keep a
    1:1 mapping over fragments therefore forces it to choose between natural
    output and the line count, and it will drop lines. Translating whole
    sentences removes the conflict.

    Mirrors the frontend's `toSentences()` (used there for "Whole line" mode),
    plus the breaks punctuation can't see (`_line_breaks`, `_MAX_SENTENCE`):
    a sentence here is one translation, timed across its whole span, while
    the frontend's only decides how a line is laid out.

    `legacy` splits as it did before titles like "Mr." stopped ending a
    sentence: the split translations stored by position were numbered against,
    which reading one of those rows has to reproduce (`_stored_translations`).
    """
    if not cues:
        return []
    # Tracks with no sentence punctuation (common in Chinese ASR) have nothing to
    # group on — each cue is already a standalone phrase.
    punctuated = sum(
        1 for c in cues if re.search(r"[.!?。！？]", c.get("text", ""))
    ) / len(cues) >= 0.05
    if not punctuated:
        out = []
        for i, c in enumerate(cues):
            text = (c.get("text") or "").strip()
            if text:
                nxt = cues[i + 1]["start"] if i + 1 < len(cues) else c["start"] + c["dur"]
                out.append({"start": c["start"], "end": nxt, "text": text})
        return out

    # Segment on the WORD stream: sentence ends fall mid-cue in rolling captions.
    # Each token knows whether it opens a cue, and whether that cue opens a
    # sentence of its own (_line_breaks), since a sentence may also end there.
    breaks = [False] * len(cues) if legacy else _line_breaks(cues)
    toks: list[dict] = []
    for c, opens in zip(cues, breaks):
        words = c.get("words") or [{"t": c["start"], "text": c.get("text", "")}]
        toks.extend(
            {"t": w["t"], "text": w.get("text", ""), "cue": j == 0, "opens": opens and j == 0,
             "until": c["start"] + c["dur"]}
            for j, w in enumerate(words)
        )

    sents: list[dict] = []
    buf: list[dict] = []

    def flush():
        if not buf:
            return
        s = ""
        for w in buf:
            t = w["text"]
            if not t:
                continue
            if not s:
                s = t
                continue
            # Auto-word tokens carry their own leading space; add one only when
            # neither side has whitespace and it isn't a CJK boundary.
            gap = (not s[-1].isspace() and not t[0].isspace()
                   and not (_CJK.search(s[-1]) and _CJK.search(t[0])))
            s += (" " + t) if gap else t
        s = s.strip()
        if s:
            sents.append({"start": buf[0]["t"], "until": buf[-1]["until"], "text": s})
        buf.clear()

    held = 0  # characters in `buf`, near enough
    for w in toks:
        if buf and w["cue"] and not legacy:
            cap = _MAX_CJK_SENTENCE if any(_CJK.search(b["text"]) for b in buf) else _MAX_SENTENCE
            if w["opens"] or held >= cap:
                flush()
                held = 0
        buf.append(w)
        held += len(w["text"])
        if _SENTENCE_END.search(w["text"]) and (legacy or not _ABBREVIATION.search(w["text"])):
            flush()
            held = 0
    flush()

    last_end = cues[-1]["start"] + cues[-1]["dur"]
    out = []
    for i, s in enumerate(sents):
        end = sents[i + 1]["start"] if i + 1 < len(sents) else last_end
        until = s["until"] if s["start"] < s["until"] < end else end
        out.append({"start": s["start"], "end": end, "until": until, "text": s["text"]})
    return out


# Numbered lines, not JSON: the model reliably drops a quote or a comma somewhere
# in a 40-element JSON array, which kills the whole batch. A numbered list is
# addressable per line, so a mangled or missing line costs only that line.
_TRANSLATE_SYSTEM = (
    "You translate video subtitles into Traditional Chinese (繁體中文, Taiwan usage).\n"
    "\n"
    "The user message gives optional `Channel:` / `Title:` context, then a numbered\n"
    "list of subtitle lines. Reply with the SAME numbering, one line each:\n"
    "1. <translation>\n"
    "2. <translation>\n"
    "\n"
    "Rules:\n"
    "- Channel/Title say what the video is about: use them to pick the right sense\n"
    "  of ambiguous words and the right domain terminology (a term in a programming\n"
    "  video is not the same term in a cooking one). They are context only — never\n"
    "  translate them or emit them as a numbered line.\n"
    "- Output every number from the input, exactly once, in order. Never merge,\n"
    "  split, reorder or drop lines.\n"
    "- Each numbered line is a COMPLETE sentence. Translate it as a whole, in\n"
    "  natural Traditional Chinese word order — you are not preserving the\n"
    "  source's phrasing or clause order, only its meaning.\n"
    "- Consecutive lines are consecutive sentences from one video; keep terms and\n"
    "  tone consistent across them.\n"
    "- Traditional characters only, never Simplified.\n"
    "- Keep proper nouns, product names, code and numbers when there is no\n"
    "  established Chinese form.\n"
    "- No JSON, no code fences, no commentary — just the numbered lines."
)

# Lines per LLM call. Small enough that a batch's reply fits comfortably in
# max_tokens (Chinese is token-dense) and a single bad batch costs little.
_TRANSLATE_BATCH = 40

# The one target language we translate into today; also the stored target_lang.
_TRANSLATE_TARGET = "zh-Hant"


def _translate_models() -> list[str]:
    """The models a translation tries, in order: the chosen one, then the
    fallback, which is what keeps subtitles coming when the first is retired."""
    models = [settings.llm_translate_model, settings.llm_translate_fallback_model]
    return [m for i, m in enumerate(models) if m and m not in models[:i]]


def _translate_batch(
    batch: list[str], header: str, errors: list[str] | None = None,
) -> dict[int, str] | None:
    """Translate ONE batch, returning {line number: text}. Blocking.

    Runs in `_translate_pool`. None means every model failed it.
    """
    from app import llm

    user = header + "\nLines:\n" + "\n".join(f"{n}. {t}" for n, t in enumerate(batch, 1))
    for model in _translate_models():
        # Two retries: replies are occasionally mangled or a line short (see
        # `_parse_numbered`), and losing a batch leaves a stretch untranslated.
        # An error is not retried on the same model: a retired model, a
        # spent key or an outage fails the same way again, so the next one
        # gets the batch, and the log says why.
        for _ in range(3):
            try:
                raw = llm.chat(
                    _TRANSLATE_SYSTEM, user,
                    model=model,
                    max_tokens=4000,
                    timeout=120,
                    reasoning=False,
                    provider_sort="latency",
                    feature="captions",
                )
            except Exception as exc:
                msg = str(exc)[:300]
                print(f"[translate] {model} failed: {msg}")
                if errors is not None and msg:
                    errors.append(msg)
                break
            got = _parse_numbered(raw, len(batch))
            if got:
                return got
    return None


async def _translate_lines(
    lines: list[str], title: str = "", channel: str = "",
) -> list[str | None] | None:
    """Translate subtitle lines to Traditional Chinese, preserving line count.

    `title`/`channel` ride along with every batch as context so the model can pick
    domain-appropriate terminology instead of guessing from a few stray lines.

    Batches run CONCURRENTLY (the pool's worker count is the concurrency limit):
    wall time is then roughly the slowest batch rather than the sum, and the token
    cost is identical since the batches themselves don't change. Returns None only
    if every batch failed; a line that didn't come back, or a whole failed batch,
    is None in its place.
    """
    from app.llm import LLMError

    header = ""
    if channel:
        header += f"Channel: {channel}\n"
    if title:
        header += f"Title: {title}\n"

    batches = [lines[i:i + _TRANSLATE_BATCH] for i in range(0, len(lines), _TRANSLATE_BATCH)]
    errors: list[str] = []
    loop = asyncio.get_event_loop()
    results = await asyncio.gather(*(
        loop.run_in_executor(_translate_pool, _translate_batch, b, header, errors) for b in batches
    ))
    if all(r is None for r in results):
        if errors:
            raise LLMError(errors[-1])
        return None

    out: list[str] = []
    for batch, got in zip(batches, results):
        # Index-addressed, so a line the model mangled or skipped — or a whole
        # failed batch — leaves a hole with everything else still aligned to
        # its timing.
        out.extend((got or {}).get(n) for n in range(1, len(batch) + 1))
    return out


def _parse_numbered(raw: str, count: int) -> dict[int, str] | None:
    """Parse a '<n>. text' reply into {n: text}, ignoring stray prose.

    Returns None when too little came back to trust the batch (the caller then
    retries), rather than silently leaving most of a stretch untranslated.

    Also None when the LAST line is missing, whatever else came back. That is
    what a model that joined two lines and renumbered the rest sends: every
    line after the join answers the number before its own, so each translation
    shows one sentence late, and nothing in the numbering gives it away. A
    line dropped from the middle leaves its neighbours' numbers right, and is
    only a gap.
    """
    out: dict[int, str] = {}
    for line in raw.splitlines():
        m = re.match(r"\s*(\d{1,3})\s*[.):、]\s*(.+)", line)
        if not m:
            continue
        n = int(m.group(1))
        if 1 <= n <= count:
            out[n] = m.group(2).strip()
    if count not in out:
        return None
    return out if len(out) >= max(1, int(count * 0.6)) else None


# One in-flight translation per video+source at a time. Blocks arrive as playback
# reaches them, so serializing keeps two overlapping requests from paying for the
# same lines twice and from clobbering each other's merge into `lines`.
_tr_locks: dict[str, asyncio.Lock] = {}
_TR_LOCKS_MAX = 256

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


def _validate_video_id(video_id: str) -> str:
    if not _VIDEO_ID_RE.match(video_id or ""):
        raise HTTPException(status_code=400, detail="Invalid video id")
    return video_id


def _get_tr_lock(key: str) -> asyncio.Lock:
    lock = _tr_locks.get(key)
    if lock is not None:
        return lock
    if len(_tr_locks) >= _TR_LOCKS_MAX:
        for k in [k for k, v in _tr_locks.items() if not v.locked()]:
            _tr_locks.pop(k, None)
            if len(_tr_locks) < _TR_LOCKS_MAX:
                break
    lock = asyncio.Lock()
    _tr_locks[key] = lock
    return lock


async def get_db():
    async with async_session() as session:
        yield session


@router.get("")
async def get_feed(
    age: str = Query(default="", description="publish-age range in days, e.g. 0-7"),
    sort: str = Query(default="likes", description="score | views | newest | oldest"),
    group: str | None = Query(default=None),
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """
    Return ranked videos, grouped by category.

    - age: time filter as a day range, e.g. 0-7
    - sort: sort mode (score, views, newest, oldest)
    - group: filter to a specific category (omit for all)
    """
    try:
        date_range = resolve_range(age)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None

    # 1. Load categories + channel-group mapping
    categories = get_categories()
    channel_groups = get_channel_groups()

    # 2. Build {group_name: [channel_ids]}
    groups: dict[str, list[str]] = {}
    for cid, entry in channel_groups.items():
        # entry format: "auto:科技" or "科技"
        group_name = entry.split(":", 1)[-1] if ":" in entry else entry
        groups.setdefault(group_name, []).append(cid)

    # 3. Query videos (fetch more to support lazy loading)
    #
    # Restricted to the channels this person follows. The videos table is shared
    # catalog — one row however many people hold the channel — so this join is
    # the whole of what makes the feed yours rather than the machine's.
    held = await users.held_channel_ids(db, user)
    if not held:
        return {"categories": categories, "groups": [], "age": format_range(date_range)}

    older, newer = range_cutoffs(date_range, datetime.utcnow())
    conds = [Video.channel_id.in_(held)]
    if older is not None:
        conds.append(Video.published_at >= older)
    if newer is not None:
        conds.append(Video.published_at < newer)
    stmt = (
        select(Video)
        .where(*conds)
        .order_by(Video.published_at.desc())
        .limit(2000)
    )
    result = await db.execute(stmt)
    all_videos = result.scalars().all()

    # 4. Build channel_id → channel_title + group_name map
    chan_stmt = (
        select(Channel.youtube_id, Channel.title, Channel.group_name, Channel.thumbnail_url)
        .where(Channel.youtube_id.in_(held))
    )
    chan_result = await db.execute(chan_stmt)
    channel_map = {r.youtube_id: {"title": r.title, "group": r.group_name, "thumbnail": r.thumbnail_url} for r in chan_result}
    chan_titles = {cid: info["title"] for cid, info in channel_map.items()}
    chan_thumbs = {cid: info["thumbnail"] for cid, info in channel_map.items()}

    # 5. Group and rank
    response_groups = []
    uncategorized_videos = []

    for cat in categories:
        name = cat["name"]
        if group and name != group:
            continue

        cids = groups.get(name, [])
        group_videos = [v for v in all_videos if v.channel_id in cids]
        if not group_videos:
            continue

        ranked = rank_videos(group_videos, chan_titles, sort=sort, channel_thumbnails=chan_thumbs, date_range=date_range)
        response_groups.append({
            "name": name,
            "icon": cat.get("icon", ""),
            "sort_order": cat.get("sort_order", 0),
            "videos": ranked,
        })

    # 6. Uncategorized channels (not in any category group)
    if not group:
        uncategorized = [v for v in all_videos if v.channel_id not in channel_groups]
        if uncategorized:
            ranked_uncat = rank_videos(uncategorized, chan_titles, sort=sort, channel_thumbnails=chan_thumbs, date_range=date_range)
            if ranked_uncat:
                response_groups.append({
                    "name": "其他",
                    "icon": "📌",
                    "sort_order": 99,
                    "videos": ranked_uncat,
                })

    # 6. Sort groups by sort_order
    response_groups.sort(key=lambda g: g["sort_order"])

    return {
        "categories": categories,
        "groups": response_groups,
        "age": format_range(date_range),
    }


@router.get("/storyboard/{video_id}")
async def get_storyboard(video_id: str):
    """Return storyboard (preview thumbnail) info for a video."""
    data = await _cached_fetch(
        video_id, _sb_cache, _sb_inflight,
        lambda: _fetch_storyboard(video_id), _SB_TTL,
    )
    return data or {}


async def _resolve_from_youtube(video_id: str, db: AsyncSession) -> dict:
    """Metadata for a video we hold no row for, fetched live and then kept.

    The extension's button (see `extension/open-in-app.js`) can hand the watch
    page any id on YouTube — one belonging to no subscribed channel and never
    imported. Without this the page plays it under a blank title, and the
    history reporter, which copies its fields from this response, files it
    nameless.

    Kept with source="youtube", so it serves the watch page and history while
    staying off the Imported page — that page means "videos I chose to keep".
    """
    from app.routers.imported import (
        _extract, _import_pool, _serialize, _to_record, fill_channel_avatars,
    )

    loop = asyncio.get_event_loop()
    try:
        info = await loop.run_in_executor(_import_pool, _extract, video_id)
    except Exception as exc:  # a private, deleted or region-blocked video
        print(f"[feed] could not resolve {video_id} from YouTube: {exc}")
        return {}
    if not info:
        return {}

    rec = _to_record(video_id, info, source="youtube")
    await fill_channel_avatars([rec], db)
    # Serialised BEFORE the commit: committing expires the instance, and the
    # rollback path below detaches it entirely.
    payload = _serialize(rec)
    db.add(rec)
    try:
        await db.commit()
    except IntegrityError:
        # Two tabs opened the same new video at once. The row we wanted exists.
        await db.rollback()
    return payload


@router.get("/video/{video_id}")
async def get_video(video_id: str, db: AsyncSession = Depends(get_db)):
    """Single video's metadata for the in-app watch page (deep links / refresh).

    Falls back to the imported-videos snapshot, so opening (or reloading) an
    imported video keeps its title/channel chrome even though it belongs to no
    subscribed channel. A video in neither is resolved from YouTube and cached,
    which is the path every video opened with the extension's button takes.

    `channel_subscribers` comes from the catalog's channel row when there is
    one — an imported video's too, when its channel is in the catalog — and
    otherwise from the imported row's own copy. null means it was never
    learned; the page then asks `channel_subscribers` below.
    """
    v = await db.get(Video, video_id)
    if v:
        chan = await db.get(Channel, v.channel_id)
        return {**_serialize_video(v, chan), "channel_subscribers": _subscribers(chan)}
    imp = await db.get(ImportedVideo, video_id)
    if imp:
        from app.routers.imported import _serialize as _serialize_imported
        payload = _serialize_imported(imp)
    else:
        payload = await _resolve_from_youtube(video_id, db)
        if not payload:
            return payload
    chan = await db.get(Channel, payload["channel_id"]) if payload["channel_id"] else None
    return {**payload, "channel_subscribers": _subscribers(chan) if chan else payload["channel_subscribers"]}


def _subscribers(chan: Channel | None) -> int:
    return (chan.subscriber_count or 0) if chan else 0


@router.get("/channel-subscribers/{channel_id}")
async def channel_subscribers(channel_id: str, db: AsyncSession = Depends(get_db)):
    """A channel's subscriber count, for one outside the catalog.

    What the watch page asks when `get_video` had none to give: an imported
    row from before the count was kept, or an extraction that lacked it. Looked
    up as adding a channel looks one up (the Data API, else yt-dlp) and written
    to every imported row of the channel, so it's asked once per channel. A
    lookup that fails stores nothing, and the next visit asks again.
    """
    from app.channel_lookup import _ID_RE, resolve_channel

    # An id only: anything else would be looked up as a handle.
    if not _ID_RE.match(channel_id):
        raise HTTPException(400, "Not a channel id")
    chan = await db.get(Channel, channel_id)
    if chan:
        return {"subscribers": _subscribers(chan)}

    info = await resolve_channel(channel_id)
    if not info:
        return {"subscribers": None}
    count = int(info.get("subscriber_count") or 0)
    await db.execute(
        update(ImportedVideo).where(ImportedVideo.channel_id == channel_id)
        .values(channel_subscribers=count)
    )
    await db.commit()
    return {"subscribers": count}


def _serialize_video(v: Video, chan: Channel | None) -> dict:
    """One catalog video in the shape every card and the watch page expect."""
    try:
        title_labels = json.loads(v.title_labels) if v.title_labels else None
    except (ValueError, TypeError):
        title_labels = None
    return {
        "youtube_id": v.youtube_id,
        "title": v.title,
        "channel_id": v.channel_id,
        "channel_name": chan.title if chan else "",
        "channel_thumbnail": chan.thumbnail_url if chan else "",
        "thumbnail_url": v.thumbnail_url,
        "published_at": v.published_at.isoformat(),
        "view_count": v.view_count,
        "like_count": v.like_count,
        "duration_seconds": v.duration_seconds,
        "is_short": bool(v.is_short),
        "score": round(score_video(v.view_count, v.published_at), 2),
        "title_labels": title_labels,
    }


# How far ahead the up-next walk will look for a video that passes the filters.
# Only the filtered path can skip anything, and it skips a run of consecutive
# videos — a topic you haven't picked, a stretch you've already watched. A few
# hundred in a row is a filter that has no answer, not one we gave up on.
NEXT_SCAN_CAP = 300


@router.get("/next/{video_id}")
async def next_video(
    video_id: str,
    age: str = Query(default="", description="publish-age range in days, e.g. 0-30"),
    label: str = Query(default="", description="keep only videos carrying this title-label"),
    watch: str = Query(default="", description="watch statuses to KEEP: unwatched,in_progress,watched"),
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """The channel's next video FORWARD IN TIME — what to watch after this one.

    Forward, not "most popular next": working through a channel in the order it
    was published is the thing a suggestion can actually help with, and it's the
    one order YouTube's own up-next never offers. On the channel's newest video
    there is nothing ahead, and the honest answer is null.

    Shorts and long-form stay in their own sequences, as they do everywhere else
    here — finishing an essay shouldn't hand you a 30-second clip.

    Ties on published_at are broken by id so the walk can't stall: with a bare
    `>`, two videos sharing a timestamp would each skip the other and the pair
    would be unreachable from the one before them.

    The filters are the channel page's own, passed through by the watch overlay
    because that page is still mounted behind it. They narrow WHICH videos are
    eligible, never the order — you asked for a topic, or a window, or the ones
    you haven't seen, and the next video should come from that list rather than
    from a list you aren't looking at.
    """
    v = await db.get(Video, video_id)
    if not v:
        return None

    conds = [
        Video.channel_id == v.channel_id,
        Video.is_short == v.is_short,
        or_(
            Video.published_at > v.published_at,
            and_(Video.published_at == v.published_at, Video.youtube_id > v.youtube_id),
        ),
    ]
    # Both edges, even though in practice only the upper one bites: the video
    # being watched came out of this same window, so everything after it already
    # clears the lower edge. Applying it anyway costs one condition and means the
    # answer stays right if that ever stops being true.
    if age:
        try:
            older, newer = range_cutoffs(resolve_range(age), datetime.utcnow())
            conds.append(Video.published_at < newer)
            if older is not None:
                conds.append(Video.published_at >= older)
        except ValueError:
            pass  # an unparseable window is no window, not an error to watch a video

    # Beyond this the filters are per-row predicates the query can't express
    # (labels are a JSON list, watch status lives in another table), so walk the
    # candidates in order and stop at the first that passes.
    wanted = {w.strip() for w in watch.split(",") if w.strip()}
    from app.routers.tags import WATCH_STATUSES
    if wanted.issuperset(WATCH_STATUSES):
        wanted = set()  # every status kept is the same as no filter
    hist = {}
    if wanted:
        hist = {
            r[0]: ("watched" if r[1] else "in_progress")
            for r in await db.execute(
                select(WatchHistory.youtube_id, WatchHistory.watched)
                .where(WatchHistory.user_id == user.id)
            )
        }

    limit = NEXT_SCAN_CAP if (label or wanted) else 1
    rows = (await db.execute(
        select(Video).where(*conds)
        .order_by(Video.published_at.asc(), Video.youtube_id.asc())
        .limit(limit)
    )).scalars().all()

    for row in rows:
        if label:
            try:
                labels = json.loads(row.title_labels) if row.title_labels else []
            except (ValueError, TypeError):
                labels = []
            if label not in (labels or []):
                continue
        if wanted and hist.get(row.youtube_id, "unwatched") not in wanted:
            continue
        return _serialize_video(row, await db.get(Channel, row.channel_id))
    return None


# How long a stored caption-language list is trusted. A creator can add a
# subtitle track long after publishing, and the list we derived before that would
# otherwise hide it forever — which is how a video with English subtitles ended
# up offering only 中文 in the menu. Long enough that revisits are still free.
_CL_TTL = timedelta(days=14)


def _stored_langs(row: "CaptionLangs | None") -> dict | None:
    """One caption_langs row as the endpoint's answer, or None if it can't be
    read — a corrupt row is rebuilt rather than served."""
    if not row:
        return None
    try:
        return {"langs": json.loads(row.langs), "native": row.native_lang or ""}
    except ValueError:
        return None


def _langs_stale(when: datetime | None) -> bool:
    """Whether a caption-language row is old enough to re-derive. A row written
    before the column existed has no timestamp, so it counts as old."""
    return when is None or datetime.utcnow() - when > _CL_TTL


@router.get("/caption-langs/{video_id}")
async def get_caption_langs(video_id: str, db: AsyncSession = Depends(get_db)):
    """The caption languages this video offers, plus the code of its native track.

    Served from SQLite when we've seen the video before: deriving it costs a
    yt-dlp extraction, and the caption menu's "Second subtitles" section waits on
    this call. Rows older than `_CL_TTL` are re-derived, so a track the creator
    added later shows up; the codes are derived, not the signed URLs, so nothing
    else about the row goes stale.
    """
    stored = await db.get(CaptionLangs, video_id)
    if stored and not _langs_stale(stored.updated_at):
        fresh = _stored_langs(stored)
        if fresh:
            return fresh

    langs = await _available_caption_langs(video_id)
    native = await _native_caption_lang(video_id) if langs else ""
    if langs:  # a failed extraction must not be cached as "no captions"
        try:
            await db.merge(CaptionLangs(
                video_id=video_id, langs=json.dumps(langs, ensure_ascii=False),
                native_lang=native, updated_at=datetime.utcnow(),
            ))
            await db.commit()
        except Exception:
            await db.rollback()
    else:  # the list we have beats an extraction that just failed
        return _stored_langs(stored) or {"langs": langs, "native": native}
    return {"langs": langs, "native": native}


@router.get("/captions/{video_id}")
async def get_captions(video_id: str, lang: str = ""):
    """Return timed caption cues for a video as {cues, lang}, or {cues: []}.

    `lang` selects the track language (empty = the video's native captions).
    """
    return await _captions_cached(video_id, lang) or {"cues": []}


async def _spoken_track(video_id: str) -> str:
    """The track the AI translation starts from when none was asked for: the
    video's own, as for display, unless the uploaded subtitles are all in
    another language and YouTube has captions in the one spoken — then those,
    machine-made as they are.

    The uploaded track there is itself a translation (a Korean team's English
    subtitles), and the Chinese made from it a translation of a translation:
    whatever the English had already lost, the jokes first, stays lost. The
    spoken words, misheard here and there, are the closer source. '' leaves it
    to the display's choice.
    """
    tracks = await _caption_tracks(video_id)
    if not tracks:
        return ""
    subs, auto, spoken = tracks
    if not spoken or not subs:
        return ""
    base = spoken.split("-")[0].lower()
    if any(k.split("-")[0].lower() == base for k in subs):
        return ""
    for key, tracks_ in auto.items():
        t = _json3(tracks_)
        if key.split("-")[0].lower() == base and t and "tlang=" not in t.get("url", ""):
            return base
    return ""


@router.get("/captions-translate/{video_id}")
async def get_translated_captions(
    video_id: str,
    lang: str = "",
    at: float = 0.0,
    count: int = Query(default=10, ge=1, le=50),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(auth.account),
):
    """Translate a run of SENTENCES around playback position `at`.

    Returns `{lang, sentences: [{start, end, until, text}]}` — whole translated
    sentences with the time span they cover, ready to render as-is.

    Sentences, not cues, because a cue is an arbitrary mid-clause fragment whose
    split point does not survive translation (see `_to_sentences`). Asking for a
    1:1 mapping over fragments makes the model choose between natural Chinese and
    the line count, and it drops lines; whole sentences remove the conflict.

    Requests are position-based so the client can translate as playback
    approaches, like video buffering — a long video is never translated past
    where it's watched, and a seek translates where you landed. Results merge
    into a sparse per-sentence map, so they survive a restart and a re-watch is
    free. `lang` is the SOURCE track (empty = native); the video's title and
    channel go to the model as context for domain wording.
    """
    _validate_video_id(video_id)
    src = await _captions_cached(video_id, lang or await _spoken_track(video_id))
    cues = (src or {}).get("cues") or []
    sents = _to_sentences(cues)
    if not sents:
        return {"lang": _TRANSLATE_TARGET, "sentences": []}

    idx = next((i for i, s in enumerate(sents) if at < s["end"]), len(sents) - 1)
    end = min(len(sents), idx + max(1, count))
    # Cache under the track actually served, not the code asked for: '' (native)
    # and 'en' are the same track on an English video, and keying by the request
    # translated — and paid for — the same sentences twice.
    src_key = (src or {}).get("lang") or ""
    lock = _get_tr_lock(f"{video_id}::{src_key}")

    async with lock:
        stored = await db.get(CaptionTranslation, (video_id, src_key, _TRANSLATE_TARGET))
        known = _stored_translations(stored, cues)
        # What this response shows for a line the model didn't return: its
        # source, so the stretch still reads, and never stored.
        shown: dict[int, str] = {}

        error: str | None = None
        missing = [i for i in range(idx, end) if sents[i]["text"] not in known]
        if missing:
            lo, hi = missing[0], missing[-1] + 1
            v = await db.get(Video, video_id)
            chan = await db.get(Channel, v.channel_id) if v else None
            title, channel = (v.title if v else ""), (chan.title if chan else "")
            try:
                translated = await _translate_lines(
                    [s["text"] for s in sents[lo:hi]], title, channel
                )
            except Exception as exc:
                translated = None
                error = str(exc) or "translation failed"
            if translated:
                for off, text in enumerate(translated):
                    sent = sents[lo + off]["text"]
                    if text and text.strip():
                        known[sent] = text.strip()
                    elif sent not in known:
                        shown[lo + off] = sent
                # A write failure must not lose what we just paid for, so the
                # translation is returned either way.
                try:
                    await db.merge(CaptionTranslation(
                        video_id=video_id, src_lang=src_key,
                        target_lang=_TRANSLATE_TARGET, lines="{}",
                        by_source=json.dumps(known, ensure_ascii=False),
                    ))
                    await db.commit()
                except Exception:
                    await db.rollback()

    out = {
        "lang": _TRANSLATE_TARGET,
        "sentences": [
            {"start": sents[i]["start"], "end": sents[i]["end"],
             "until": sents[i]["until"], "text": text}
            for i in range(idx, end)
            if (text := known.get(sents[i]["text"]) or shown.get(i))
        ],
    }
    if error:
        out["error"] = error
    return out


def _stored_translations(stored: "CaptionTranslation | None", cues: list[dict]) -> dict[str, str]:
    """A stored row's translations, as {source sentence: translation}.

    A row from before `by_source` is keyed by position, so it's read against
    the sentences as they split then (`legacy`). Such a row is dropped whole if
    any line is its own source. That was how a line the model didn't return
    got stored, and a reply a line short was most often one that joined two
    lines and renumbered the rest, which left everything after the join one
    sentence late. Where it started can't be told from the row, and a wrong
    line is worse than one translated again.
    """
    if not stored:
        return {}
    try:
        if stored.by_source is not None:
            return json.loads(stored.by_source)
        by_index = json.loads(stored.lines or "{}")
    except ValueError:
        return {}  # corrupt row — rebuild what we need
    old = _to_sentences(cues, legacy=True)
    known = {old[int(i)]["text"]: t for i, t in by_index.items() if int(i) < len(old)}
    if any(src == t for src, t in known.items()):
        return {}
    return known


# ── Generated captions ──────────────────────────────────────────────────────
#
# For the videos YouTube has no track for at all. See app/asr.py for the engine
# and the measurements; what lives here is the JOB — acquiring the audio, walking
# it forward, and writing the cues down as they land.
#
# A job, deliberately, rather than the position-chasing the AI translation uses
# next door. That one is position-based because each request costs tokens, and
# translating an hour you'll watch five minutes of is money burnt. Transcription
# is free once the weights are resident and runs at ~8.6x realtime, so the cheap
# thing is simply to run forward from the start and let the transcript outpace
# the viewer — which also avoids the seam problem a seek would create, since a
# window boundary has to fall where Whisper says a segment ended.

# One task per video, so a second press of the button (or a page reload while it
# runs) joins the job in flight instead of starting a rival one.
_asr_jobs: dict[str, asyncio.Task] = {}


def _asr_audio_path(video_id: str) -> str:
    _validate_video_id(video_id)
    base = Path(settings.asr_audio_dir).resolve()
    target = (base / f"{video_id}.m4a").resolve()
    if not target.is_relative_to(base):
        raise HTTPException(status_code=400, detail="Invalid audio path")
    return str(target)


def _asr_fetch_audio(video_id: str) -> str:
    """Get audio for one video on disk and return the path. Blocking.

    Audio only — a tenth the bytes of the video, and the picture is no use to a
    transcriber.
    """
    import yt_dlp

    os.makedirs(settings.asr_audio_dir, exist_ok=True)
    out = _asr_audio_path(video_id)
    if os.path.exists(out):
        return out
    opts = ytdl.opts(
        format="bestaudio[ext=m4a]/bestaudio",
        outtmpl=out,
        noplaylist=True,
        overwrites=True,
    )
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([f"https://www.youtube.com/watch?v={video_id}"])
    return out


async def _asr_source(video_id: str) -> str:
    """The file a job should read, downloading audio only if it must.

    A video already downloaded for offline playback is a local file with the
    same speech in it, so the download is skipped entirely — ffmpeg pulls the
    audio track out of the mp4 just as happily.
    """
    async with async_session() as db:
        rec = await db.get(Download, video_id)
    if rec and rec.status == "ready":
        path = os.path.join(settings.downloads_dir, f"{video_id}.mp4")
        if os.path.exists(path):
            return path
    return await asyncio.get_event_loop().run_in_executor(
        _preview_pool, _asr_fetch_audio, video_id
    )


async def _asr_save(video_id: str, **fields) -> None:
    """Merge one progress write into the row, on its own session.

    Its own, because the job outlives any request's session: the person who
    started it has very likely navigated away, and the row is the only thing
    that can still report where the work got to.
    """
    async with async_session() as db:
        await db.merge(GeneratedCaptions(
            video_id=video_id, model=settings.asr_model, **fields))
        await db.commit()


async def _run_asr_job(video_id: str) -> None:
    """Transcribe one video, writing cues forward as each window lands."""
    loop = asyncio.get_event_loop()
    path = None
    try:
        async with async_session() as db:
            row = await db.get(GeneratedCaptions, (video_id, settings.asr_model))
            cues = json.loads(row.cues) if row and row.cues else []
            at = float(row.covered or 0) if row else 0.0
            lang = (row.lang or "") if row else ""

        path = await _asr_source(video_id)
        duration = await loop.run_in_executor(_preview_pool, asr.duration_of, path)
        await _asr_save(video_id, status="running", duration=duration,
                        covered=at, lang=lang, cues=json.dumps(cues, ensure_ascii=False))

        index = 0
        # Half a second short of the end: a final sliver of audio holds no
        # sentence, and chasing it would cost a whole window's overhead.
        while at < duration - 0.5:
            out = await loop.run_in_executor(
                asr.asr_pool, asr.transcribe_window,
                path, at, asr.window_for(index), lang or None,
            )
            cues.extend(out["cues"])
            lang = lang or out["language"]
            # `end` is where the last complete segment finished, so the next
            # window starts mid-nothing. The max() is a liveness guard: a window
            # that somehow ends before it began would otherwise loop forever.
            at = max(out["end"], at + 1.0)
            index += 1
            await _asr_save(video_id, status="running", duration=duration,
                            covered=min(at, duration), lang=lang,
                            cues=json.dumps(cues, ensure_ascii=False))

        await _asr_save(video_id, status="done", duration=duration,
                        covered=duration, lang=lang,
                        cues=json.dumps(cues, ensure_ascii=False), error="")
        # The finished track is what /captions serves from here on, and the
        # in-memory cache is still holding the "no captions" it learned earlier.
        _cc_cache.pop(f"{video_id}::", None)
        _ct_cache.pop(video_id, None)
    except Exception as e:  # noqa: BLE001 — any failure has to reach the UI
        await _asr_save(video_id, status="error", error=str(e)[:500])
    finally:
        _asr_jobs.pop(video_id, None)
        # The cues are the keepsake; the audio is ten megabytes of nothing once
        # they exist, and a resumed job re-fetches it in about a second.
        if path:
            resolved = Path(path).resolve()
            if resolved.is_relative_to(Path(settings.asr_audio_dir).resolve()):
                try:
                    os.remove(resolved)
                except OSError:
                    pass


async def _asr_row(video_id: str) -> dict:
    """What the client needs to draw progress and render what has landed."""
    async with async_session() as db:
        row = await db.get(GeneratedCaptions, (video_id, settings.asr_model))
    if not row:
        return {"status": "none", "covered": 0.0, "duration": 0.0,
                "lang": "", "cues": [], "error": ""}
    try:
        cues = json.loads(row.cues or "[]")
    except ValueError:
        cues = []
    # A row left "running" by a restart is not running — nothing is. Saying so
    # lets the page offer the button again rather than spin on a dead job.
    status = row.status
    if status == "running" and video_id not in _asr_jobs:
        status = "stalled"
    return {
        "status": status, "covered": float(row.covered or 0),
        "duration": float(row.duration or 0), "lang": row.lang or "",
        "cues": cues, "error": row.error or "",
    }


@router.post("/captions-generate/{video_id}")
async def start_generated_captions(
    video_id: str,
    _user: User = Depends(auth.account),
):
    """Transcribe this video locally. Idempotent, and resumes where it stopped.

    Explicit, never implicit: it spends the GPU and pulls ten megabytes down, so
    it is a thing you asked for. Everything that READS a finished track — the
    transcript panel, Ask, the summaries — gets it for free once it exists, but
    none of them may start one.
    """
    _validate_video_id(video_id)
    if not asr.available():
        raise HTTPException(501, "This server has no local speech-to-text installed")
    if video_id not in _asr_jobs:
        _asr_jobs[video_id] = asyncio.create_task(_run_asr_job(video_id))
    return await _asr_row(video_id)


@router.get("/captions-generate/{video_id}")
async def get_generated_captions(
    video_id: str,
    _user: User = Depends(auth.account),
):
    """Progress and whatever cues have landed so far."""
    _validate_video_id(video_id)
    return {**await _asr_row(video_id), "supported": asr.available()}


@router.get("/description/{video_id}")
async def get_description(video_id: str):
    """Return a video's description and chapters for the watch page, as
    {description, chapters}; both empty when the extraction failed.

    Fetched on demand rather than stored: descriptions are multi-KB and nothing
    else reads them, so they live only in a TTL cache. `chapters` is yt-dlp's
    reading of the description's timestamp list (see _chapters_from_info), which
    the player draws on its progress bar.
    """
    data = await _cached_fetch(
        video_id, _desc_cache, _desc_inflight,
        lambda: _fetch_description(video_id), _DESC_TTL,
    )
    return data or {"description": "", "chapters": [], "chat": False}


@router.get("/comments/{video_id}")
async def get_comments(video_id: str, sort: str = "top", replies: bool = False):
    """Return a video's comments as {disabled, fetched, capped, has_replies, threads}.

    Only ever called when someone opens the comments panel — the watch page
    doesn't fetch these on load, and doesn't prefetch them on hover the way it
    warms storyboards and descriptions. That's the whole reason a fetch this
    slow is affordable: it happens when you ask for it, and only then.

    `replies` is the same section walked deeper, at several times the cost. The
    watch page asks for it right after the shallow one, so the comments can be
    read while it runs.
    """
    if sort not in COMMENT_SORTS:
        sort = "top"
    data = await _cached_fetch(
        f"{video_id}::{sort}::{int(replies)}", _cm_cache, _cm_inflight,
        lambda: _fetch_comments(video_id, sort, replies), _CM_TTL,
    )
    return data or {
        "disabled": False, "fetched": 0, "capped": False,
        "has_replies": False, "threads": [],
    }


# ── Translating a comment ────────────────────────────────────────────

# The languages a comment can be translated into (languages.TRANSLATE_LANG_OPTIONS,
# less "", which the frontend resolves to the app language), and how the model is
# told to write each.
_COMMENT_TARGETS = {
    "en": "English",
    "zh-Hant": (
        "Traditional Chinese (繁體中文, Taiwan usage). Traditional characters only, "
        "never Simplified: a comment written in Simplified Chinese is converted"
    ),
    "ja": "Japanese",
    "ko": "Korean",
    "th": "Thai",
    "vi": "Vietnamese",
}

_COMMENT_TRANSLATE_SYSTEM = (
    "You translate one YouTube comment into {target}.\n"
    "\n"
    "Reply with the translation and nothing else: no quotes around it, no notes,\n"
    "no explanation.\n"
    "\n"
    "Rules:\n"
    "- Keep the line breaks.\n"
    "- Keep timestamps (1:23, 1:02:03), @mentions, #hashtags, URLs and emoji\n"
    "  exactly as written.\n"
    "- Keep proper nouns, product names and code that have no established form\n"
    "  in the target language.\n"
    "- Translate slang and jokes for meaning, in the register the commenter used.\n"
    "- The video's title, if given, is context for ambiguous words only; never\n"
    "  translate or repeat it.\n"
    "- If the comment is already in the target language, return it unchanged."
)

# A comment is a few hundred characters at most on YouTube (10,000 is the hard
# cap); refusing past that keeps one request from being an arbitrary document.
_COMMENT_MAX_CHARS = 10_000

# Translations by (target, sha1 of the text). Fast L1 in-memory LRU backed by
# SQLite (`text_translations`) with a 30-day TTL so reopening a video after an
# app restart reuses prior translations while expired rows prune themselves.
_ct_comment_cache: "OrderedDict[tuple[str, str], str]" = OrderedDict()
_CT_COMMENT_MAX = 2000
_TEXT_TRANSLATION_TTL = timedelta(days=30)
_text_prune_at: float = 0.0
_TEXT_PRUNE_INTERVAL = 3600.0


async def _lookup_cached_translations(
    db: AsyncSession, target: str, hashes: list[str]
) -> dict[str, str]:
    """Return {text_hash: translated} from L1 memory or non-expired SQLite cache."""
    found: dict[str, str] = {}
    missing: list[str] = []
    for h in dict.fromkeys(hashes):
        key = (target, h)
        if key in _ct_comment_cache:
            _ct_comment_cache.move_to_end(key)
            found[h] = _ct_comment_cache[key]
        else:
            missing.append(h)
    if not missing:
        return found

    cutoff = datetime.utcnow() - _TEXT_TRANSLATION_TTL
    rows = (await db.execute(
        select(TextTranslation.text_hash, TextTranslation.translated).where(
            TextTranslation.target_lang == target,
            TextTranslation.text_hash.in_(missing),
            TextTranslation.updated_at >= cutoff,
        )
    )).all()
    for text_hash, translated in rows:
        found[text_hash] = translated
        key = (target, text_hash)
        _ct_comment_cache[key] = translated
        if len(_ct_comment_cache) > _CT_COMMENT_MAX:
            _ct_comment_cache.popitem(last=False)
    return found


async def _store_cached_translations(
    db: AsyncSession, target: str, entries: dict[str, str]
) -> None:
    """Persist {text_hash: translated} in L1 memory and SQLite, pruning expired rows."""
    global _text_prune_at
    if not entries:
        return
    now_dt = datetime.utcnow()
    for text_hash, translated in entries.items():
        key = (target, text_hash)
        _ct_comment_cache[key] = translated
        _ct_comment_cache.move_to_end(key)
        if len(_ct_comment_cache) > _CT_COMMENT_MAX:
            _ct_comment_cache.popitem(last=False)

    existing = {
        r.text_hash: r
        for r in (await db.execute(
            select(TextTranslation).where(
                TextTranslation.target_lang == target,
                TextTranslation.text_hash.in_(list(entries.keys())),
            )
        )).scalars().all()
    }
    for text_hash, translated in entries.items():
        row = existing.get(text_hash)
        if row is not None:
            row.translated = translated
            row.updated_at = now_dt
        else:
            db.add(TextTranslation(
                target_lang=target,
                text_hash=text_hash,
                translated=translated,
                updated_at=now_dt,
            ))

    mono = time.monotonic()
    if mono - _text_prune_at >= _TEXT_PRUNE_INTERVAL:
        _text_prune_at = mono
        await db.execute(
            delete(TextTranslation).where(
                TextTranslation.updated_at < now_dt - _TEXT_TRANSLATION_TTL
            )
        )
    await db.commit()


class CommentTranslateBody(BaseModel):
    text: str
    target: str
    video_id: str = ""


@router.post("/comments-translate")
async def translate_comment(
    body: CommentTranslateBody,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(auth.account),
):
    """One comment, translated into the app's language: `{"text": ...}`.

    Asked for one comment at a time, when someone presses Translate under it —
    a comments section is mostly things nobody opens, and translating it whole
    up front would pay for all of them.
    """
    target = _COMMENT_TARGETS.get(body.target)
    if target is None:
        raise HTTPException(400, f"can't translate into {body.target!r}")
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "nothing to translate")
    if len(text) > _COMMENT_MAX_CHARS:
        raise HTTPException(400, "comment too long to translate")

    text_hash = hashlib.sha1(text.encode()).hexdigest()
    cached = await _lookup_cached_translations(db, body.target, [text_hash])
    if text_hash in cached:
        return {"text": cached[text_hash]}

    title = ""
    if body.video_id:
        title = (await db.execute(
            select(Video.title).where(Video.youtube_id == body.video_id)
        )).scalar() or ""
    user = (f"Video title: {title}\n\n" if title else "") + "Comment:\n" + text

    from app import llm
    out, error = "", "translation came back empty"
    for model in _translate_models():
        try:
            out = await asyncio.get_event_loop().run_in_executor(
                _translate_pool,
                lambda: llm.chat(
                    _COMMENT_TRANSLATE_SYSTEM.format(target=target), user,
                    model=model,
                    max_tokens=2000, timeout=60, reasoning=False,
                    provider_sort="latency",
                    feature="comments",
                ),
            )
        except Exception as e:
            print(f"[translate] {model} failed on a comment: {str(e)[:300]}")
            error = f"translation failed: {e}"
            continue
        out = (out or "").strip()
        if out:
            break
    if not out:
        raise HTTPException(502, error)

    await _store_cached_translations(db, body.target, {text_hash: out})
    return {"text": out}


_BATCH_TRANSLATE_SYSTEM = (
    "You translate {subject} into {target}.\n"
    "\n"
    "The input is a JSON object mapping string keys to texts. Reply with ONLY\n"
    "a valid JSON object using the exact same keys, where each value is the\n"
    "translated text. No markdown fences, no notes, no extra keys.\n"
    "\n"
    "Rules:\n"
    "- Keep line breaks inside each value.\n"
    "- Keep timestamps (1:23, 1:02:03), @mentions, #hashtags, URLs and emoji\n"
    "  exactly as written.\n"
    "- Keep proper nouns, product names and code that have no established form\n"
    "  in the target language.\n"
    "- Translate slang and idioms for meaning in natural {target}.\n"
    "- If an item is already in the target language, return it unchanged."
)

_BATCH_MAX_ITEMS = 500
_BATCH_CHUNK_ITEMS = 20
_BATCH_CHUNK_CHARS = 6_000


class BatchTranslateItem(BaseModel):
    id: str
    text: str


class BatchTranslateBody(BaseModel):
    items: list[BatchTranslateItem]
    target: str
    video_id: str = ""
    kind: str = "comments"  # "comments" | "info"


def _translate_chunk_sync(
    chunk: list[tuple[str, str]],
    target: str,
    title: str,
    kind: str,
    errors: list[str],
) -> dict[str, str]:
    """Translate one chunk of (id, text) pairs via llm.chat_json."""
    from app import llm

    subject = (
        "a YouTube video's title and description"
        if kind == "info"
        else "YouTube comments"
    )
    system = _BATCH_TRANSLATE_SYSTEM.format(subject=subject, target=target)
    indexed = {str(i): text for i, (_, text) in enumerate(chunk)}
    prefix = f"Video title: {title}\n\n" if (title and kind != "info") else ""
    user = prefix + json.dumps(indexed, ensure_ascii=False)

    for model in _translate_models():
        try:
            raw = llm.chat_json(
                system,
                user,
                model=model,
                max_tokens=8000,
                timeout=120,
                reasoning=False,
                provider_sort="latency",
                feature="comments",
            )
        except Exception as e:
            msg = str(e)[:300]
            print(f"[translate] {model} batch failed: {msg}")
            errors.append(msg)
            continue
        if not isinstance(raw, dict):
            continue
        out: dict[str, str] = {}
        for i, (item_id, _) in enumerate(chunk):
            val = raw.get(str(i))
            if isinstance(val, str) and val.strip():
                out[item_id] = val.strip()
        if out:
            return out
    return {}


@router.post("/comments-translate-batch")
async def translate_comments_batch(
    body: BatchTranslateBody,
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(auth.account),
):
    """Translate multiple comments (or video info title/description) in batches."""
    target = _COMMENT_TARGETS.get(body.target)
    if target is None:
        raise HTTPException(400, f"can't translate into {body.target!r}")
    if not body.items or len(body.items) > _BATCH_MAX_ITEMS:
        raise HTTPException(400, f"expected 1..{_BATCH_MAX_ITEMS} items")

    kind = "info" if body.kind == "info" else "comments"
    cleaned: list[tuple[str, str, str]] = []
    seen_ids: set[str] = set()
    for item in body.items:
        item_id = item.id.strip()
        text = item.text.strip()
        if not item_id or not text or item_id in seen_ids:
            continue
        if len(text) > _COMMENT_MAX_CHARS:
            raise HTTPException(400, "item too long to translate")
        seen_ids.add(item_id)
        cleaned.append((item_id, text, hashlib.sha1(text.encode()).hexdigest()))

    cached = await _lookup_cached_translations(
        db, body.target, [h for _, _, h in cleaned]
    )
    translations: dict[str, str] = {}
    uncached: list[tuple[str, str, str]] = []
    for item_id, text, text_hash in cleaned:
        if text_hash in cached:
            translations[item_id] = cached[text_hash]
        else:
            uncached.append((item_id, text, text_hash))

    if not uncached:
        return {"translations": translations}

    title = ""
    if body.video_id and kind != "info":
        title = (await db.execute(
            select(Video.title).where(Video.youtube_id == body.video_id)
        )).scalar() or ""

    chunks: list[list[tuple[str, str]]] = []
    cur: list[tuple[str, str]] = []
    cur_chars = 0
    for item_id, text, _ in uncached:
        if cur and (len(cur) >= _BATCH_CHUNK_ITEMS or cur_chars + len(text) > _BATCH_CHUNK_CHARS):
            chunks.append(cur)
            cur = []
            cur_chars = 0
        cur.append((item_id, text))
        cur_chars += len(text)
    if cur:
        chunks.append(cur)

    loop = asyncio.get_event_loop()
    errors: list[str] = []
    hash_by_id = {item_id: text_hash for item_id, _, text_hash in uncached}
    results = await asyncio.gather(*(
        loop.run_in_executor(
            _translate_pool, _translate_chunk_sync, ch, target, title, kind, errors
        )
        for ch in chunks
    ))
    to_store: dict[str, str] = {}
    for chunk_out in results:
        for item_id, translated in chunk_out.items():
            translations[item_id] = translated
            th = hash_by_id.get(item_id)
            if th is not None:
                to_store[th] = translated

    if to_store:
        await _store_cached_translations(db, body.target, to_store)

    if not to_store and not translations:
        raise HTTPException(502, errors[0] if errors else "translation came back empty")
    return {"translations": translations}


@router.get("/statistics")
async def get_feed_statistics(
    user: User = Depends(auth.account), db: AsyncSession = Depends(get_db)
):
    """How big YOUR library is — the channels you follow and their videos, not
    everything the catalog happens to hold for other people."""
    from sqlalchemy import func

    held = await users.held_channel_ids(db, user)
    if not held:
        return {"channels": 0, "videos": 0}
    vid_count = (await db.execute(
        select(func.count()).select_from(Video).where(Video.channel_id.in_(held))
    )).scalar_one()
    return {"channels": len(held), "videos": vid_count}


# ── Direct stream fallback (for embed-disabled videos, errors 101 / 150) ────

_FORMAT_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,32}$")
_stream_cache: OrderedDict[str, tuple[float, dict]] = OrderedDict()
_STREAM_TTL = 1500  # 25 minutes (YouTube signed stream URLs last ~6h)
_STREAM_CACHE_MAX = 32


def _video_codec_rank(vcodec: str) -> int:
    low = (vcodec or "").lower()
    if low.startswith("avc1"):
        return 3
    if low.startswith(("vp09", "vp9")):
        return 2
    if low.startswith("av01"):
        return 1
    return 0


def _audio_codec_rank(acodec: str, ext: str) -> int:
    low = (acodec or "").lower()
    if low.startswith("mp4a") or ext == "m4a":
        return 2
    if low.startswith("opus") or ext == "webm":
        return 1
    return 0


def _clean_audio_label(note: str, lang: str) -> str:
    """Turn yt-dlp format_note like 'Chinese (Traditional) original (default), medium' into a clean track name."""
    cleaned = re.sub(r",\s*(low|medium|high|ultralow)\s*$", "", (note or "").strip(), flags=re.I)
    cleaned = re.sub(r"\s*\(default\)\s*", " ", cleaned, flags=re.I).strip()
    if cleaned and cleaned.lower() not in ("low", "medium", "high", "ultralow", "default"):
        return cleaned
    return lang or "Original"


def _select_stream_formats(video_id: str, info: dict) -> dict | None:
    """Pick browser-playable direct HTTP byte-range tracks from a yt-dlp info dict."""
    formats = info.get("formats") or []
    direct = [
        f for f in formats
        if f.get("url") and f.get("protocol") in ("https", "http")
    ]

    # Pick best video-only track per height (mp4/webm with browser-native codecs).
    by_height: dict[int, tuple[tuple[int, float], dict]] = {}
    for f in direct:
        vcodec = f.get("vcodec") or "none"
        acodec = f.get("acodec") or "none"
        ext = (f.get("ext") or "").lower()
        height = f.get("height")
        if vcodec == "none" or acodec != "none" or ext not in ("mp4", "webm"):
            continue
        if not isinstance(height, int) or height < 144:
            continue
        rank = _video_codec_rank(vcodec)
        if rank <= 0:
            continue
        tbr = float(f.get("tbr") or 0)
        score = (rank, tbr)
        prev = by_height.get(height)
        if prev is None or score > prev[0]:
            by_height[height] = (score, f)

    # Pick best audio-only track PER language/original/auto-dub variant.
    audio_by_key: dict[tuple[str, bool, bool], tuple[tuple[int, float], dict]] = {}
    for f in direct:
        vcodec = f.get("vcodec") or "none"
        acodec = f.get("acodec") or "none"
        ext = (f.get("ext") or "").lower()
        if acodec == "none" or vcodec != "none":
            continue
        rank = _audio_codec_rank(acodec, ext)
        if rank <= 0:
            continue
        note = str(f.get("format_note") or "")
        low_note = note.lower()
        lang = str(f.get("language") or "").strip()
        lang_pref = f.get("language_preference")
        is_auto_dub = "auto-dub" in low_note or "auto dub" in low_note or "autodub" in low_note
        is_original = (
            not is_auto_dub
            and (
                "original" in low_note
                or "(default)" in low_note
                or (isinstance(lang_pref, (int, float)) and lang_pref >= 5)
            )
        )
        key = (lang.lower(), is_original, is_auto_dub)
        abr = float(f.get("abr") or f.get("tbr") or 0)
        score = (rank, abr)
        prev = audio_by_key.get(key)
        if prev is None or score > prev[0]:
            audio_by_key[key] = (score, f)

    media: dict[str, dict] = {}
    tracks: list[dict] = []
    audio_tracks: list[dict] = []
    audio_meta: dict | None = None
    progressive = False

    if by_height and audio_by_key:
        for height in sorted(by_height.keys(), reverse=True):
            f = by_height[height][1]
            fid = str(f.get("format_id") or f"v{height}")
            ext = (f.get("ext") or "mp4").lower()
            mime = "video/webm" if ext == "webm" else "video/mp4"
            media[fid] = {
                "url": f["url"],
                "headers": dict(f.get("http_headers") or {}),
                "mime": mime,
            }
            tracks.append({
                "id": fid,
                "height": height,
                "label": f"{height}p",
                "mime": mime,
            })

        # If no track explicitly marked original, treat single track (or highest language_preference) as default.
        has_any_orig = any(k[1] for k in audio_by_key)
        for (lang_low, is_orig, is_auto_dub), (_, af) in audio_by_key.items():
            afid = str(af.get("format_id") or f"audio-{lang_low or 'default'}")
            aext = (af.get("ext") or "m4a").lower()
            amime = "audio/webm" if aext == "webm" else "audio/mp4"
            lang = str(af.get("language") or "").strip()
            note = str(af.get("format_note") or "")
            eff_orig = is_orig or (not has_any_orig and len(audio_by_key) == 1)
            media[afid] = {
                "url": af["url"],
                "headers": dict(af.get("http_headers") or {}),
                "mime": amime,
            }
            audio_tracks.append({
                "id": afid,
                "lang": lang,
                "name": _clean_audio_label(note, lang),
                "isDefault": eff_orig,
                "isOriginal": eff_orig,
                "isAutoDubbed": is_auto_dub,
                "mime": amime,
            })

        audio_tracks.sort(key=lambda t: (not t["isOriginal"], t["isAutoDubbed"], t["name"].lower()))
        first_audio = audio_tracks[0]
        audio_meta = {"id": first_audio["id"], "mime": first_audio["mime"]}
    else:
        # Fallback: progressive mp4/webm formats (both video + audio in one stream).
        prog_by_h: dict[int, tuple[tuple[int, float], dict]] = {}
        for f in direct:
            vcodec = f.get("vcodec") or "none"
            acodec = f.get("acodec") or "none"
            ext = (f.get("ext") or "").lower()
            height = f.get("height")
            if vcodec == "none" or acodec == "none" or ext not in ("mp4", "webm"):
                continue
            if not isinstance(height, int) or height < 144:
                continue
            score = (_video_codec_rank(vcodec), float(f.get("tbr") or 0))
            prev = prog_by_h.get(height)
            if prev is None or score > prev[0]:
                prog_by_h[height] = (score, f)
        if not prog_by_h:
            return None
        progressive = True
        for height in sorted(prog_by_h.keys(), reverse=True):
            f = prog_by_h[height][1]
            fid = str(f.get("format_id") or f"p{height}")
            ext = (f.get("ext") or "mp4").lower()
            mime = "video/webm" if ext == "webm" else "video/mp4"
            media[fid] = {
                "url": f["url"],
                "headers": dict(f.get("http_headers") or {}),
                "mime": mime,
            }
            tracks.append({
                "id": fid,
                "height": height,
                "label": f"{height}p",
                "mime": mime,
            })

    return {
        "public": {
            "video_id": video_id,
            "duration": int(info.get("duration") or 0),
            "tracks": tracks,
            "audio": audio_meta,
            "audio_tracks": audio_tracks,
            "progressive": progressive,
        },
        "media": media,
    }


def _extract_stream_sync(video_id: str) -> dict | None:
    import yt_dlp

    opts = ytdl.opts(skip_download=True, noplaylist=True)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    if not isinstance(info, dict):
        return None
    return _select_stream_formats(video_id, info)


async def _get_stream_entry(video_id: str, force_refresh: bool = False) -> dict | None:
    now = time.time()
    if not force_refresh:
        cached = _stream_cache.get(video_id)
        if cached and now - cached[0] < _STREAM_TTL:
            _stream_cache.move_to_end(video_id)
            return cached[1]
    loop = asyncio.get_running_loop()
    try:
        entry = await loop.run_in_executor(_preview_pool, _extract_stream_sync, video_id)
    except Exception:
        return None
    if entry is None:
        return None
    _stream_cache[video_id] = (time.time(), entry)
    _stream_cache.move_to_end(video_id)
    while len(_stream_cache) > _STREAM_CACHE_MAX:
        _stream_cache.popitem(last=False)
    return entry


@router.get("/stream/{video_id}")
async def get_direct_stream(
    video_id: str,
    user: User = Depends(auth.account),
):
    """Extract browser-playable direct stream metadata for videos whose uploader disabled embedding."""
    _validate_video_id(video_id)
    entry = await _get_stream_entry(video_id)
    if not entry:
        raise HTTPException(404, "Direct stream unavailable for this video.")
    return entry["public"]


@router.get("/stream/{video_id}/media/{format_id}")
async def proxy_direct_stream_media(
    video_id: str,
    format_id: str,
    request: Request,
    user: User = Depends(auth.account),
):
    """Stream a cached video or audio track with HTTP Range support so seeking is instant."""
    _validate_video_id(video_id)
    if not _FORMAT_ID_RE.match(format_id or ""):
        raise HTTPException(400, "Invalid format id")

    entry = await _get_stream_entry(video_id)
    track = (entry or {}).get("media", {}).get(format_id)
    if not track:
        raise HTTPException(404, "Stream format not found")

    range_header = request.headers.get("range")

    async def _open_upstream(media_track: dict) -> tuple[httpx.AsyncClient, httpx.Response]:
        headers = {
            k: v for k, v in (media_track.get("headers") or {}).items()
            if k.lower() not in ("host", "range", "accept-encoding")
        }
        headers["Accept-Encoding"] = "identity"
        if range_header:
            headers["Range"] = range_header
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=15.0, read=60.0, write=15.0, pool=15.0),
            follow_redirects=True,
        )
        try:
            req = client.build_request("GET", media_track["url"], headers=headers)
            resp = await client.send(req, stream=True)
            return client, resp
        except Exception:
            await client.aclose()
            raise

    try:
        client, upstream = await _open_upstream(track)
    except httpx.HTTPError:
        raise HTTPException(502, "Could not reach upstream media stream") from None

    # YouTube signed URLs can expire before TTL; refresh once on 403/410.
    if upstream.status_code in (403, 410):
        await upstream.aclose()
        await client.aclose()
        refreshed = await _get_stream_entry(video_id, force_refresh=True)
        track = (refreshed or {}).get("media", {}).get(format_id)
        if not track:
            raise HTTPException(404, "Stream format not found")
        try:
            client, upstream = await _open_upstream(track)
        except httpx.HTTPError:
            raise HTTPException(502, "Could not reach upstream media stream") from None

    if upstream.status_code not in (200, 206):
        status = upstream.status_code
        await upstream.aclose()
        await client.aclose()
        raise HTTPException(502 if status >= 500 else status, "Upstream media rejected request")

    out_headers = {
        "Accept-Ranges": upstream.headers.get("accept-ranges", "bytes"),
        "Cache-Control": "private, max-age=300",
    }
    if "content-length" in upstream.headers:
        out_headers["Content-Length"] = upstream.headers["content-length"]
    if "content-range" in upstream.headers:
        out_headers["Content-Range"] = upstream.headers["content-range"]
    media_type = upstream.headers.get("content-type") or track["mime"]

    async def _body():
        try:
            async for chunk in upstream.aiter_bytes(65536):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(
        _body(),
        status_code=upstream.status_code,
        media_type=media_type,
        headers=out_headers,
    )
