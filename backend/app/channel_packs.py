"""Channel packs: each channel's video list, shared through the sync server.

A channel's videos are the same for everyone, so the server keeps one
compressed copy per channel for every account on it (sync/src/worker.js,
/v1/packs). A Mac that holds fewer of a channel's videos than its pack takes
the rest from it: a new Mac's channel pages and search reach back as far as
your oldest Mac's do on the first day, where a scan alone sees only each
channel's recent videos. A Mac that holds more sends a new pack.

Once a day for each channel you follow, a channel is checked: one small
request, and a download or an upload only when one side has more. What a Mac
already holds always wins over a pack's copy of the same video.
"""

from __future__ import annotations

import gzip
import json
import re
import time
import zlib
from datetime import datetime, timezone
from typing import Any

import httpx

from app import sync

CHECK_EVERY = 24 * 3600
# A pack untouched this long is sent again even at the same size, so its
# counts and titles don't go stale (the server takes it from 30 days).
REFRESH_AFTER = 30 * 24 * 3600
TIMEOUT = 60.0
# Upper bound on decompressed pack size so a malformed/bomb payload cannot exhaust RAM.
MAX_PACK_UNCOMPRESSED_BYTES = 64 * 1024 * 1024

VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
CHANNEL_ID = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
THUMBS = ("https://i.ytimg.com/", "https://i9.ytimg.com/")
# What a pack carries of a video. Not `title_labels`: those are this Mac's own.
FIELDS = ("youtube_id", "title", "description", "thumbnail_url", "published_at", "duration_seconds",
          "view_count", "like_count", "comment_count", "is_short")


def _followed(conn) -> list[str]:
    return [r[0] for r in conn.execute("SELECT DISTINCT channel_id FROM user_channels")
            if CHANNEL_ID.match(r[0] or "")]


def _checked(conn) -> dict[str, float]:
    try:
        return json.loads(sync._state(conn, "packs_checked", "{}"))
    except ValueError:
        return {}


def build(conn, channel_id: str) -> tuple[bytes, int]:
    """This Mac's videos of one channel, as a gzipped pack, and how many."""
    rows = conn.execute(
        f"SELECT {', '.join(FIELDS)} FROM videos WHERE channel_id = ? ORDER BY published_at",
        (channel_id,)).fetchall()
    videos = [{k: r[k] for k in FIELDS} for r in rows]
    body = json.dumps({"v": 1, "channel_id": channel_id, "videos": videos},
                      ensure_ascii=False, default=str).encode()
    return gzip.compress(body, 6), len(videos)


def _clean(v: Any, channel_id: str) -> dict[str, Any] | None:
    """One video from a pack, as this Mac would store it; None if it isn't one."""
    if not isinstance(v, dict) or not VIDEO_ID.match(str(v.get("youtube_id", ""))):
        return None
    title, description, thumb = v.get("title") or "", v.get("description") or "", v.get("thumbnail_url") or ""
    if not all(isinstance(x, str) for x in (title, description, thumb)):
        return None
    if thumb and not thumb.startswith(THUMBS):
        return None  # pictures come from YouTube's own servers, nowhere else
    try:
        published = datetime.fromisoformat(str(v.get("published_at")).replace("Z", "+00:00"))
    except ValueError:
        return None
    numbers = {}
    for k in ("duration_seconds", "view_count", "like_count", "comment_count"):
        n = v.get(k) or 0
        if not isinstance(n, int) or isinstance(n, bool) or n < 0:
            return None
        numbers[k] = n
    return {
        "youtube_id": v["youtube_id"], "channel_id": channel_id,
        "title": title[:500], "description": description[:10_000], "thumbnail_url": thumb,
        "published_at": published.replace(tzinfo=None).isoformat(sep=" "),
        "is_short": 1 if v.get("is_short") else 0, **numbers,
    }


def _decompress_bounded(data: bytes, max_bytes: int = MAX_PACK_UNCOMPRESSED_BYTES) -> bytes:
    """Decompress gzip bytes up to `max_bytes`; raise ValueError if exceeded."""
    d = zlib.decompressobj(16 + zlib.MAX_WBITS)
    out = d.decompress(data, max_bytes + 1)
    if len(out) > max_bytes or d.unconsumed_tail:
        raise ValueError(f"channel pack exceeds {max_bytes} bytes uncompressed")
    tail = d.flush(max_bytes + 1 - len(out))
    if len(out) + len(tail) > max_bytes:
        raise ValueError(f"channel pack exceeds {max_bytes} bytes uncompressed")
    return out + tail


def take(conn, client: httpx.Client, channel_id: str, parts: int) -> int:
    """Add the videos of a channel's pack this Mac doesn't have. Returns how many."""
    data = b"".join(client.get(f"/v1/packs/{channel_id}/{i}").raise_for_status().content for i in range(parts))
    pack = json.loads(_decompress_bounded(data))
    if not isinstance(pack, dict) or pack.get("channel_id") != channel_id:
        return 0
    videos = [c for c in (_clean(v, channel_id) for v in pack.get("videos") or []) if c]
    if not videos:
        return 0
    # Now, not the pack's date: what arrives is indexed for search in this run.
    now = datetime.now(timezone.utc).replace(tzinfo=None).isoformat(sep=" ")
    cols = [*videos[0].keys(), "last_updated"]
    before = conn.total_changes
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.executemany(
            f"INSERT OR IGNORE INTO videos ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
            [(*v.values(), now) for v in videos])
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    return conn.total_changes - before


def send(client: httpx.Client, channel_id: str, body: bytes, count: int) -> bool:
    """Whether the server has a pack at least this large now: this one, or a
    larger one another Mac sent first (409)."""
    res = client.put(f"/v1/packs/{channel_id}", content=body,
                     headers={"X-Videos": str(count), "Content-Type": "application/octet-stream"})
    return res.status_code in (200, 409)


def run_once(now: float | None = None) -> dict[str, int]:
    """Check each followed channel due a check: take its pack if it holds more
    than this Mac, send one if this Mac holds more. Blocking; never raises."""
    cfg = sync.configured()
    out = {"checked": 0, "taken": 0, "videos": 0, "sent": 0}
    if not cfg:
        return out
    now = now or time.time()
    conn = sync.connect()
    try:
        sync.install(conn)
        checked = _checked(conn)
        due = [ch for ch in _followed(conn) if now - checked.get(ch, 0) >= CHECK_EVERY]
        if not due:
            return out
        with httpx.Client(base_url=cfg[0], headers={"Authorization": f"Bearer {cfg[1]}"}, timeout=TIMEOUT) as client:
            for ch in due:
                try:
                    res = client.get(f"/v1/packs/{ch}")
                    if res.status_code not in (200, 404):
                        res.raise_for_status()
                    meta = res.json() if res.status_code == 200 else None
                    held = conn.execute("SELECT COUNT(*) FROM videos WHERE channel_id = ?", (ch,)).fetchone()[0]
                    if meta and meta["videos"] > held:
                        added = take(conn, client, ch, int(meta["parts"]))
                        out["taken"] += 1
                        out["videos"] += added
                        held += added
                    stale = meta and now * 1000 - meta["updated_at"] > REFRESH_AFTER * 1000
                    if held and (not meta or held > meta["videos"] or (stale and held >= meta["videos"])):
                        body, count = build(conn, ch)
                        if not send(client, ch, body, count):
                            continue  # tried again next run, not tomorrow
                        out["sent"] += 1
                    checked[ch] = now
                    out["checked"] += 1
                except (httpx.HTTPError, ValueError, OSError, KeyError, TypeError) as e:
                    print(f"[packs] {ch}: {type(e).__name__}: {str(e)[:120]}", flush=True)
                sync._set_state(conn, "packs_checked", json.dumps(checked))
    except httpx.HTTPError as e:
        print(f"[packs] can't reach the sync server: {type(e).__name__}", flush=True)
    finally:
        conn.close()
    return out
