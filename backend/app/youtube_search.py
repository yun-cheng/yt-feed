"""Global YouTube search and live keyword autocomplete.

Queries YouTube's own public web search and suggestion endpoints directly — no
Google API key, no sign-in, and zero YouTube Data API quota cost. Falls back to
yt-dlp's `ytsearch` extractor if YouTube's web search JSON changes or fails.
"""

from __future__ import annotations

import asyncio
import re
import time
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Any

import httpx

from app import ytdl

SUGGEST_URL = "https://suggestqueries.google.com/complete/search"
INNERTUBE_SEARCH_URL = "https://www.youtube.com/youtubei/v1/search"
INNERTUBE_CLIENT = {
    "clientName": "WEB",
    "clientVersion": "2.20250101.00.00",
}

_SUGGEST_TTL_SEC = 60.0
_SUGGEST_CACHE_MAX = 200
_suggest_cache: dict[tuple[str, str], tuple[float, list[str]]] = {}

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
_COMPACT_COUNT_RE = re.compile(r"([\d,.]+)\s*([KMB])?\b", re.IGNORECASE)
_RELATIVE_TIME_RE = re.compile(
    r"(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago",
    re.IGNORECASE,
)


def _text(node: Any) -> str:
    """Extract plain text from YouTube's `{simpleText}` or `{runs: [{text}]}`."""
    if not isinstance(node, dict):
        return ""
    if isinstance(node.get("simpleText"), str):
        return node["simpleText"]
    runs = node.get("runs")
    if isinstance(runs, list):
        return "".join(r.get("text", "") for r in runs if isinstance(r, dict))
    return ""


def _norm_url(url: str) -> str:
    if not url:
        return ""
    if url.startswith("//"):
        return f"https:{url}"
    return url


def _best_thumb(thumbs: Any) -> str:
    if isinstance(thumbs, dict):
        thumbs = thumbs.get("thumbnails")
    if not isinstance(thumbs, list) or not thumbs:
        return ""
    for item in reversed(thumbs):
        if isinstance(item, dict) and item.get("url"):
            return _norm_url(str(item["url"]))
    return ""


def parse_duration(raw: str) -> int:
    """Turn '4:05' or '1:02:03' into whole seconds; 0 for live or unparseable."""
    text = (raw or "").strip()
    if not text:
        return 0
    parts = text.split(":")
    if len(parts) not in (2, 3) or not all(p.isdigit() for p in parts):
        return 0
    total = 0
    for part in parts:
        total = total * 60 + int(part)
    return total


def parse_view_count(raw: str) -> int:
    """Turn '1,234,567 views', '10,015 watching', or '1.2M views' into an int."""
    text = (raw or "").strip()
    if not text:
        return 0
    m = _COMPACT_COUNT_RE.search(text)
    if not m:
        return 0
    try:
        num = float(m.group(1).replace(",", ""))
    except ValueError:
        return 0
    suffix = (m.group(2) or "").upper()
    mult = {"K": 1_000, "M": 1_000_000, "B": 1_000_000_000}.get(suffix, 1)
    return int(num * mult)


def parse_published_time(raw: str, *, now: datetime | None = None) -> str:
    """Convert '2 days ago' / 'Streamed 3 hours ago' into an ISO UTC timestamp."""
    text = (raw or "").strip()
    if not text:
        return ""
    m = _RELATIVE_TIME_RE.search(text)
    if not m:
        return ""
    amount = int(m.group(1))
    unit = m.group(2).lower()
    ref = now or datetime.now(timezone.utc)
    deltas = {
        "second": timedelta(seconds=amount),
        "minute": timedelta(minutes=amount),
        "hour": timedelta(hours=amount),
        "day": timedelta(days=amount),
        "week": timedelta(weeks=amount),
        "month": timedelta(days=amount * 30),
        "year": timedelta(days=amount * 365),
    }
    return (ref - deltas[unit]).replace(microsecond=0).isoformat()


def _parse_video_renderer(v: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any] | None:
    vid = str(v.get("videoId") or "")
    if not _VIDEO_ID_RE.match(vid):
        return None
    title = _text(v.get("title")).strip()
    if not title:
        return None

    owner = v.get("ownerText") or v.get("longBylineText") or {}
    channel_name = _text(owner).strip()
    channel_id = ""
    runs = owner.get("runs") if isinstance(owner, dict) else None
    if isinstance(runs, list):
        for r in runs:
            if not isinstance(r, dict):
                continue
            bid = (
                r.get("navigationEndpoint", {})
                .get("browseEndpoint", {})
                .get("browseId", "")
            )
            if isinstance(bid, str) and _CHANNEL_ID_RE.match(bid):
                channel_id = bid
                break

    avatar_box = v.get("channelThumbnailSupportedRenderers") or {}
    avatar_renderer = avatar_box.get("channelThumbnailWithLinkRenderer") or {}
    channel_thumb = _best_thumb(avatar_renderer.get("thumbnail"))
    if not channel_id:
        bid = (
            avatar_renderer.get("navigationEndpoint", {})
            .get("browseEndpoint", {})
            .get("browseId", "")
        )
        if isinstance(bid, str) and _CHANNEL_ID_RE.match(bid):
            channel_id = bid

    thumb = _best_thumb(v.get("thumbnail")) or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    duration = parse_duration(_text(v.get("lengthText")))
    views = parse_view_count(_text(v.get("viewCountText")) or _text(v.get("shortViewCountText")))
    published = parse_published_time(_text(v.get("publishedTimeText")), now=now)

    nav = v.get("navigationEndpoint") or {}
    is_short = "reelWatchEndpoint" in nav
    if not is_short:
        for ov in v.get("thumbnailOverlays") or []:
            if not isinstance(ov, dict):
                continue
            style = ov.get("thumbnailOverlayTimeStatusRenderer", {}).get("style")
            if style == "SHORTS":
                is_short = True
                break

    return {
        "youtube_id": vid,
        "title": title,
        "channel_id": channel_id,
        "channel_name": channel_name,
        "channel_thumbnail": channel_thumb,
        "thumbnail_url": thumb,
        "published_at": published,
        "view_count": views,
        "like_count": 0,
        "duration_seconds": duration,
        "is_short": is_short,
        "score": 0,
    }


def _parse_channel_renderer(c: dict[str, Any]) -> dict[str, Any] | None:
    cid = str(c.get("channelId") or "")
    if not _CHANNEL_ID_RE.match(cid):
        return None
    title = _text(c.get("title")).strip()
    if not title:
        return None
    thumb = _best_thumb(c.get("thumbnail"))
    # YouTube has alternated whether subscriberCountText holds the handle or
    # subscriber count alongside videoCountText; surface whichever is present.
    sub_text = _text(c.get("videoCountText")).strip() or _text(c.get("subscriberCountText")).strip()
    handle_text = _text(c.get("subscriberCountText")).strip()
    if handle_text.startswith("@"):
        handle = handle_text
    else:
        canon = (
            c.get("navigationEndpoint", {})
            .get("browseEndpoint", {})
            .get("canonicalBaseUrl", "")
        )
        handle = canon.lstrip("/") if isinstance(canon, str) and canon.startswith("/@") else ""
        if not sub_text:
            sub_text = handle_text
    return {
        "youtube_id": cid,
        "title": title,
        "thumbnail_url": thumb,
        "handle": handle,
        "subscriber_text": sub_text if sub_text != handle else "",
    }


def parse_innertube_search(
    data: dict[str, Any],
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Parse initial or continuation JSON from `youtubei/v1/search`."""
    sections: list[dict[str, Any]] = []
    primary = (
        data.get("contents", {})
        .get("twoColumnSearchResultsRenderer", {})
        .get("primaryContents", {})
        .get("sectionListRenderer", {})
        .get("contents")
    )
    if isinstance(primary, list):
        sections.extend(s for s in primary if isinstance(s, dict))

    for cmd in data.get("onResponseReceivedCommands") or []:
        if not isinstance(cmd, dict):
            continue
        cont_items = (
            cmd.get("appendContinuationItemsAction", {})
            .get("continuationItems")
        )
        if isinstance(cont_items, list):
            sections.extend(s for s in cont_items if isinstance(s, dict))

    channels: list[dict[str, Any]] = []
    videos: list[dict[str, Any]] = []
    seen_channels: set[str] = set()
    seen_videos: set[str] = set()
    continuation: str | None = None

    def visit_item(item: dict[str, Any]) -> None:
        if "videoRenderer" in item and isinstance(item["videoRenderer"], dict):
            parsed = _parse_video_renderer(item["videoRenderer"], now=now)
            if parsed and parsed["youtube_id"] not in seen_videos:
                seen_videos.add(parsed["youtube_id"])
                videos.append(parsed)
        elif "channelRenderer" in item and isinstance(item["channelRenderer"], dict):
            parsed = _parse_channel_renderer(item["channelRenderer"])
            if parsed and parsed["youtube_id"] not in seen_channels:
                seen_channels.add(parsed["youtube_id"])
                channels.append(parsed)
        elif "shelfRenderer" in item and isinstance(item["shelfRenderer"], dict):
            shelf_items = (
                item["shelfRenderer"]
                .get("content", {})
                .get("verticalListRenderer", {})
                .get("items")
            )
            if isinstance(shelf_items, list):
                for sub in shelf_items:
                    if isinstance(sub, dict):
                        visit_item(sub)

    for sec in sections:
        if "itemSectionRenderer" in sec and isinstance(sec["itemSectionRenderer"], dict):
            for item in sec["itemSectionRenderer"].get("contents") or []:
                if isinstance(item, dict):
                    visit_item(item)
        elif "continuationItemRenderer" in sec and isinstance(sec["continuationItemRenderer"], dict):
            tok = (
                sec["continuationItemRenderer"]
                .get("continuationEndpoint", {})
                .get("continuationCommand", {})
                .get("token")
            )
            if isinstance(tok, str) and tok:
                continuation = tok

    return {
        "channels": channels,
        "videos": videos,
        "continuation": continuation,
    }


def _normalize_hl(lang: str) -> str:
    raw = (lang or "en").strip()
    if raw.lower().startswith("zh"):
        return "zh-TW"
    if len(raw) >= 2:
        return raw[:5]
    return "en"


async def suggest(query: str, *, hl: str = "en") -> list[str]:
    """Return up to 10 YouTube autocomplete keyword suggestions for `query`."""
    q = (query or "").strip()
    if not q:
        return []
    lang = _normalize_hl(hl)
    key = (q.lower(), lang)
    now = time.monotonic()
    cached = _suggest_cache.get(key)
    if cached and now - cached[0] < _SUGGEST_TTL_SEC:
        return list(cached[1])

    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            res = await client.get(
                SUGGEST_URL,
                params={"client": "firefox", "ds": "yt", "q": q, "hl": lang},
            )
            res.raise_for_status()
            payload = res.json()
    except Exception:
        return []

    raw_items = payload[1] if isinstance(payload, list) and len(payload) > 1 and isinstance(payload[1], list) else []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        text = str(item).strip()
        low = text.lower()
        if text and low not in seen:
            seen.add(low)
            out.append(text)
            if len(out) >= 10:
                break

    if len(_suggest_cache) >= _SUGGEST_CACHE_MAX:
        _suggest_cache.clear()
    _suggest_cache[key] = (now, out)
    return list(out)


def _ytdlp_search_sync(query: str, limit: int = 20) -> dict[str, Any]:
    """Fallback global search via yt-dlp when YouTube's web search fails."""
    import yt_dlp

    opts = ytdl.opts(
        quiet=True,
        no_warnings=True,
        extract_flat="in_playlist",
        skip_download=True,
        ignoreerrors=True,
    )
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False) or {}

    videos: list[dict[str, Any]] = []
    seen: set[str] = set()
    for e in info.get("entries") or []:
        if not isinstance(e, dict):
            continue
        vid = str(e.get("id") or "")
        if not _VIDEO_ID_RE.match(vid) or vid in seen:
            continue
        seen.add(vid)
        thumb = _best_thumb(e.get("thumbnails")) or str(e.get("thumbnail") or "") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
        upload = str(e.get("upload_date") or "")
        published = ""
        if len(upload) == 8 and upload.isdigit():
            published = f"{upload[:4]}-{upload[4:6]}-{upload[6:8]}T00:00:00+00:00"
        videos.append({
            "youtube_id": vid,
            "title": str(e.get("title") or "").strip() or vid,
            "channel_id": str(e.get("channel_id") or ""),
            "channel_name": str(e.get("channel") or e.get("uploader") or ""),
            "channel_thumbnail": "",
            "thumbnail_url": thumb,
            "published_at": published,
            "view_count": int(e.get("view_count") or 0),
            "like_count": 0,
            "duration_seconds": int(e.get("duration") or 0),
            "is_short": False,
            "score": 0,
        })
    return {"channels": [], "videos": videos, "continuation": None}


async def search_youtube(
    query: str,
    *,
    continuation: str | None = None,
    hl: str = "en",
) -> dict[str, Any]:
    """Search YouTube globally, returning channels, videos, and next-page token."""
    q = (query or "").strip()
    if not q and not continuation:
        return {"channels": [], "videos": [], "continuation": None}

    lang = _normalize_hl(hl)
    body: dict[str, Any] = {
        "context": {
            "client": {
                **INNERTUBE_CLIENT,
                "hl": "en",
                "gl": "TW" if lang == "zh-TW" else "US",
            }
        }
    }
    if continuation:
        body["continuation"] = continuation
    else:
        body["query"] = q

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            res = await client.post(INNERTUBE_SEARCH_URL, json=body)
            res.raise_for_status()
            parsed = parse_innertube_search(res.json())
        if parsed["videos"] or parsed["channels"] or continuation:
            return parsed
    except Exception:
        if continuation:
            return {"channels": [], "videos": [], "continuation": None}

    # Initial page fell back (network/format change): use yt-dlp.
    try:
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(None, partial(_ytdlp_search_sync, q))
    except Exception:
        return {"channels": [], "videos": [], "continuation": None}
