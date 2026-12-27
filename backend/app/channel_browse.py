"""A channel's own lists, read off YouTube's web page rather than our tables.

What the channel page shows for a channel you don't follow: its videos, Shorts,
streams and playlists, YouTube's three orders, a search inside it, and what one
playlist holds. Same public web endpoint family as `youtube_search`, so it costs
no Data API quota and needs no sign-in, and nothing here is written down: the
page asks again each time it's opened.

The price of that is precision. A list carries a view count rounded to three
figures and an age like "9 days ago", and no like count at all, so every video
goes out marked `rough` and the cards leave out what isn't known.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

import httpx

from app.youtube_search import (
    _CHANNEL_ID_RE,
    _VIDEO_ID_RE,
    INNERTUBE_CLIENT,
    _best_thumb,
    _parse_video_renderer,
    parse_duration,
    parse_published_time,
    parse_view_count,
)

BROWSE_URL = "https://www.youtube.com/youtubei/v1/browse"

# Each tab as (the `params` that ask for it, its title in English). The title is
# checked on the way back: asked for a tab the channel hasn't got, YouTube
# answers with its Home tab instead of saying so.
TABS = {
    "videos": ("EgZ2aWRlb3PyBgQKAjoA", "Videos"),
    "shorts": ("EgZzaG9ydHPyBgUKA5oBAA==", "Shorts"),
    "live": ("EgdzdHJlYW1z8gYECgJ6AA==", "Live"),
    "playlists": ("EglwbGF5bGlzdHPyBgQKAkIA", "Playlists"),
}
SEARCH_TAB = ("EgZzZWFyY2jyBgQKAloA", "Search")
SORTS = {"latest": "Latest", "popular": "Popular", "oldest": "Oldest"}

PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,64}$")
_COUNT_RE = re.compile(r"([\d,]+)\s+(?:video|episode|lesson)", re.IGNORECASE)

# What one entry of a list can arrive as.
_ITEMS = ("lockupViewModel", "shortsLockupViewModel", "videoRenderer")


class BrowseUnavailable(RuntimeError):
    """YouTube didn't answer, or answered in a shape this doesn't read."""


def _find(node: Any, *keys: str):
    """Every (key, value) under `node` with one of `keys`, in document order.

    Doesn't look inside a match, so an entry's own menu can't be mistaken for
    another entry.
    """
    if isinstance(node, dict):
        for k, v in node.items():
            if k in keys:
                yield k, v
            else:
                yield from _find(v, *keys)
    elif isinstance(node, list):
        for v in node:
            yield from _find(v, *keys)


def _content(node: Any) -> str:
    text = node.get("content") if isinstance(node, dict) else None
    return text.strip() if isinstance(text, str) else ""


def _parts(meta: Any) -> list[dict]:
    """The small grey texts under a title: channel, views, age."""
    return [
        p["text"]
        for _, group in _find(meta, "metadataParts")
        for p in (group if isinstance(group, list) else [])
        if isinstance(p, dict) and isinstance(p.get("text"), dict)
    ]


def _views(texts: list[str]) -> int:
    return next((parse_view_count(t) for t in texts if "view" in t or "watching" in t), 0)


def _video(vid: str, title: str, thumb: str, **rest: Any) -> dict[str, Any]:
    return {
        "youtube_id": vid,
        "title": title,
        "channel_id": "",
        "channel_name": "",
        "channel_thumbnail": "",
        "thumbnail_url": thumb or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
        "published_at": "",
        "view_count": 0,
        "like_count": 0,
        "duration_seconds": 0,
        "is_short": False,
        "score": 0,
        **rest,
    }


def _parse_lockup(item: dict, now: datetime | None) -> tuple[str, dict] | None:
    """A video or a playlist card, as ("video" | "playlist", row)."""
    cid = str(item.get("contentId") or "")
    meta = (item.get("metadata") or {}).get("lockupMetadataViewModel") or {}
    title = _content(meta.get("title"))
    kind = str(item.get("contentType") or "")
    badges = [str(b.get("text") or "") for _, b in _find(item.get("contentImage"), "thumbnailBadgeViewModel")
              if isinstance(b, dict)]
    image = next((i for _, i in _find(item.get("contentImage"), "image") if isinstance(i, dict)), {})
    thumb = _best_thumb(image.get("sources"))
    if not title:
        return None

    if kind == "LOCKUP_CONTENT_TYPE_PLAYLIST" or kind == "LOCKUP_CONTENT_TYPE_PODCAST":
        if not PLAYLIST_ID_RE.match(cid):
            return None
        count = next((m for m in map(_COUNT_RE.search, badges) if m), None)
        return "playlist", {
            "youtube_id": cid,
            "title": title,
            "thumbnail_url": thumb,
            "video_count": int(count.group(1).replace(",", "")) if count else None,
        }

    if not _VIDEO_ID_RE.match(cid):
        return None
    parts = _parts(meta.get("metadata"))
    texts = [_content(p) for p in parts]
    # A list of one channel's videos names no channel; a playlist's does, as a
    # link on the first of its small texts.
    channel_id = channel_name = ""
    for p in parts:
        owner = next((e.get("browseId") for _, e in _find(p, "browseEndpoint") if isinstance(e, dict)), None)
        if isinstance(owner, str) and _CHANNEL_ID_RE.match(owner):
            channel_id, channel_name = owner, _content(p)
            break
    avatar = next((i for _, i in _find(meta.get("image"), "image") if isinstance(i, dict) and i.get("sources")), {})
    return "video", _video(
        cid, title, thumb,
        channel_id=channel_id,
        channel_name=channel_name,
        channel_thumbnail=_best_thumb(avatar.get("sources")),
        published_at=next(filter(None, (parse_published_time(t, now=now) for t in texts)), ""),
        view_count=_views(texts),
        duration_seconds=next(filter(None, map(parse_duration, badges)), 0),
    )


def _parse_short(item: dict) -> dict[str, Any] | None:
    vid = next((str(e.get("videoId") or "") for _, e in _find(item.get("onTap"), "reelWatchEndpoint")), "")
    over = item.get("overlayMetadata") or {}
    title = _content(over.get("primaryText"))
    if not _VIDEO_ID_RE.match(vid) or not title:
        return None
    image = next((i for _, i in _find(item.get("thumbnailViewModel"), "image") if isinstance(i, dict)), {})
    texts = [_content(over.get("secondaryText")), *map(_content, _parts(over.get("secondRow")))]
    return _video(vid, title, _best_thumb(image.get("sources")), view_count=_views(texts), is_short=True)


def _selected(data: dict) -> tuple[Any, str, list[str]]:
    """(the open tab's content, its title, every tab's title)."""
    tabs = ((data.get("contents") or {}).get("twoColumnBrowseResultsRenderer") or {}).get("tabs") or []
    content, title, titles = None, "", []
    for t in tabs:
        r = t.get("tabRenderer") or t.get("expandableTabRenderer") or {}
        name = str(r.get("title") or "")
        titles.append(name)
        if r.get("selected"):
            content, title = r.get("content"), name
    return content, title, titles


def parse_list(content: Any, *, channel_id: str = "", now: datetime | None = None) -> dict[str, Any]:
    """One page of a list: {videos, playlists, continuation}.

    `channel_id` is whose list it is, for the entries that don't say.
    """
    videos: list[dict] = []
    playlists: list[dict] = []
    seen: set[str] = set()
    found = 0
    for key, item in _find(content, *_ITEMS):
        found += 1
        if not isinstance(item, dict):
            continue
        kind = "video"
        if key == "videoRenderer":
            row = _parse_video_renderer(item, now=now)
        elif key == "shortsLockupViewModel":
            row = _parse_short(item)
        else:
            kind, row = _parse_lockup(item, now) or ("", None)
        if not row or row["youtube_id"] in seen:
            continue
        seen.add(row["youtube_id"])
        if kind == "playlist":
            playlists.append(row)
        else:
            row["channel_id"] = row["channel_id"] or channel_id
            row["rough"] = True
            videos.append(row)

    # Entries we could see but not read, or a grid of something unknown, is
    # YouTube having changed its page, not a channel with nothing on it.
    grid = any(True for _ in _find(content, "richItemRenderer"))
    if (found or grid) and not (videos or playlists):
        raise BrowseUnavailable("a list with nothing readable in it")

    token = None
    for _, more in _find(content, "continuationItemRenderer"):
        for _, cmd in _find(more, "continuationCommand"):
            token = cmd.get("token") or token
    return {"videos": videos, "playlists": playlists, "continuation": token}


def _sort_tokens(content: Any) -> dict[str, str]:
    """The tab's order buttons, as {sort: the token that asks for it}."""
    names = {label: key for key, label in SORTS.items()}
    out = {}
    for _, chip in _find(content, "chipViewModel"):
        key = names.get(str(chip.get("text") or ""))
        token = next((c.get("token") for _, c in _find(chip, "continuationCommand")), None)
        if key and token:
            out[key] = token
    return out


async def _ask(client: httpx.AsyncClient, body: dict) -> dict:
    # English, because the ages and counts are read out of its sentences.
    context = {"client": {**INNERTUBE_CLIENT, "hl": "en", "gl": "US"}}
    try:
        res = await client.post(BROWSE_URL, json={"context": context, **body})
        res.raise_for_status()
        data = res.json()
    except (httpx.HTTPError, ValueError) as e:
        raise BrowseUnavailable(f"YouTube's channel page didn't answer: {e!r}") from e
    if not isinstance(data, dict):
        raise BrowseUnavailable("YouTube's channel page answered with something else")
    return data


async def browse(
    channel_id: str,
    *,
    tab: str = "videos",
    sort: str = "latest",
    q: str = "",
    playlist: str = "",
    continuation: str = "",
) -> dict[str, Any]:
    """One page of what a channel has.

    `playlist` opens one of its playlists, `q` searches inside the channel, and
    otherwise it's `tab` in the order `sort`. `continuation` is the token the
    page before came with, and stands for all of the above by itself.

    Returns {videos, playlists, continuation}, and on a first page also `tabs`
    (the ones this channel has), `sorts` (the orders the tab offers, none on a
    channel too small to need them) and `title` (an opened playlist's).
    """
    async with httpx.AsyncClient(timeout=10.0) as client:
        if continuation:
            data = await _ask(client, {"continuation": continuation})
            return parse_list(data.get("onResponseReceivedActions"), channel_id=channel_id)

        if playlist:
            data = await _ask(client, {"browseId": f"VL{playlist}"})
            content, _, _ = _selected(data)
            if content is None:
                raise BrowseUnavailable("that playlist can't be read")
            about = (data.get("metadata") or {}).get("playlistMetadataRenderer") or {}
            return {**parse_list(content), "tabs": [], "sorts": [], "title": str(about.get("title") or "")}

        params, want = SEARCH_TAB if q else TABS[tab]
        data = await _ask(client, {"browseId": channel_id, "params": params, **({"query": q} if q else {})})
        content, title, titles = _selected(data)
        if not titles:
            raise BrowseUnavailable("a channel page with no tabs")
        head = {"tabs": [k for k, (_, name) in TABS.items() if name in titles], "sorts": [], "title": ""}
        if title != want:
            return {"videos": [], "playlists": [], "continuation": None, **head}
        orders = {} if q else _sort_tokens(content)
        if sort != "latest" and sort in orders:
            data = await _ask(client, {"continuation": orders[sort]})
            content = data.get("onResponseReceivedActions")
        return {**parse_list(content, channel_id=channel_id), **head,
                "sorts": [s for s in SORTS if s in orders]}
