"""YouTube Home — the user's signed-in YouTube homepage feed, synced by the extension.

YouTube exposes no RSS feed or Data API endpoint for personalized homepage
recommendations. The companion Chrome extension reads the ordered video list
(including the titles YouTube rendered in the user's own language) from the
user's signed-in youtube.com session and posts it here; we enrich the batch
with exact stats, publish dates, channel avatars and scores so every YT Feed
sort and filter works on it.
"""

from __future__ import annotations

import asyncio
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import auth, quota, youtube_api
from app.database import async_session
from app.models import Channel, ImportedVideo, User, Video, YouTubeHomeItem
from app.ranking import score_video
from app.routers import imported

router = APIRouter(prefix="/youtube-home")

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_MAX_ITEMS = 200
_REFRESH_TTL = timedelta(minutes=5)

# Per-user pending refresh requests and sync errors (ephemeral). Set when the
# UI asks for a fresh sync (especially from the Mac app, where no browser
# content script runs), cleared as soon as the extension posts a new snapshot.
_refresh_requested: dict[int, datetime] = {}
_last_error: dict[int, tuple[datetime, str]] = {}


async def get_db():
    async with async_session() as session:
        yield session


class HomeVideoIn(BaseModel):
    youtube_id: str
    title: str = ""
    channel_id: str = ""
    channel_name: str = ""
    channel_thumbnail: str = ""
    thumbnail_url: str = ""
    duration_seconds: int = 0
    is_short: bool = False


class SyncHomeRequest(BaseModel):
    videos: list[HomeVideoIn]
    debug: dict | None = None


class SyncErrorRequest(BaseModel):
    error: str = ""


class _AvatarRow:
    """Thin adapter so `imported.fill_channel_avatars` can enrich dicts in place."""

    def __init__(self, d: dict):
        self.channel_id = d.get("channel_id") or ""
        self.channel_thumbnail = d.get("channel_thumbnail") or ""


def _parse_iso(raw: str) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt
    except ValueError:
        return None


def _serialize(item: YouTubeHomeItem) -> dict:
    return {
        "youtube_id": item.youtube_id,
        "title": item.title,
        "channel_id": item.channel_id,
        "channel_name": item.channel_name,
        "channel_thumbnail": item.channel_thumbnail or "",
        "thumbnail_url": item.thumbnail_url,
        "duration_seconds": item.duration_seconds,
        "published_at": item.published_at,
        "view_count": item.view_count,
        "like_count": item.like_count,
        "is_short": bool(item.is_short),
        "score": item.score,
        "created_at": item.synced_at.isoformat() if item.synced_at else None,
    }


async def _enrich(db: AsyncSession, user_id: int, videos: list[dict]) -> list[dict]:
    """Fill stats, publish dates, channel avatars, scores and missing titles.

    Runs BEFORE the write transaction so network calls never hold SQLite's
    write lock. Reads local snapshots first (previous home items, subscribed
    videos, imported snapshots) so re-syncing within `batch_fetch_video_stats`'s
    hour-long cache keeps all numbers intact.

    Titles from the extension are preserved as-is: `ytInitialData` carries full
    titles in the user's signed-in YouTube language (including YouTube's
    auto-translations), whereas `videos.list` uses a fixed `hl` and only
    returns creator-supplied translations. Local/API titles only fill blanks.
    """
    ids = [v["youtube_id"] for v in videos if v.get("youtube_id")]
    if not ids:
        return videos

    # 1. Existing home-feed rows for this user (covers videos still in the
    #    1-hour stats cache on a quick re-sync).
    prev_rows = {
        r.youtube_id: r
        for r in (await db.execute(
            select(YouTubeHomeItem).where(
                YouTubeHomeItem.user_id == user_id,
                YouTubeHomeItem.youtube_id.in_(ids),
            )
        )).scalars().all()
    }
    for v in videos:
        prev = prev_rows.get(v["youtube_id"])
        if prev is None:
            continue
        for key in ("title", "channel_id", "channel_name", "channel_thumbnail", "thumbnail_url", "published_at"):
            val = getattr(prev, key, "")
            if val and not v.get(key):
                v[key] = val
        for key in ("duration_seconds", "view_count", "like_count"):
            val = getattr(prev, key, 0)
            if val and not v.get(key):
                v[key] = val
        if prev.is_short and not v.get("is_short"):
            v["is_short"] = True

    # 2. Subscribed-catalog videos + their channels (free).
    known_videos = {
        r[0]: r
        for r in await db.execute(
            select(
                Video.youtube_id, Video.title, Video.channel_id, Video.view_count,
                Video.like_count, Video.duration_seconds, Video.published_at,
                Video.thumbnail_url, Video.is_short,
            ).where(Video.youtube_id.in_(ids))
        )
    }
    chan_ids_from_videos = {r[2] for r in known_videos.values() if r[2]}
    known_channels = {
        r[0]: (r[1], r[2])
        for r in (await db.execute(
            select(Channel.youtube_id, Channel.title, Channel.thumbnail_url)
            .where(Channel.youtube_id.in_(chan_ids_from_videos))
        )).all()
    } if chan_ids_from_videos else {}

    for v in videos:
        row = known_videos.get(v["youtube_id"])
        if row is None:
            continue
        _, title, cid, views, likes, secs, published, thumb, is_short = row
        if title and not v.get("title"):
            v["title"] = title
        if cid and not v.get("channel_id"):
            v["channel_id"] = cid
        if cid and cid in known_channels:
            cname, cthumb = known_channels[cid]
            if cname and not v.get("channel_name"):
                v["channel_name"] = cname
            if cthumb and not v.get("channel_thumbnail"):
                v["channel_thumbnail"] = cthumb
        if secs and not v.get("duration_seconds"):
            v["duration_seconds"] = secs
        if views and not v.get("view_count"):
            v["view_count"] = views
        if likes and not v.get("like_count"):
            v["like_count"] = likes
        if thumb and not v.get("thumbnail_url"):
            v["thumbnail_url"] = thumb
        if published and not v.get("published_at"):
            v["published_at"] = published.isoformat()
        if is_short and not v.get("is_short"):
            v["is_short"] = True

    # 3. Imported-video snapshots (free).
    known_imported = {
        r.youtube_id: r
        for r in (await db.execute(
            select(ImportedVideo).where(ImportedVideo.youtube_id.in_(ids))
        )).scalars().all()
    }
    for v in videos:
        imp = known_imported.get(v["youtube_id"])
        if imp is None:
            continue
        for key in ("title", "channel_id", "channel_name", "channel_thumbnail", "thumbnail_url", "published_at"):
            val = getattr(imp, key, "")
            if val and not v.get(key):
                v[key] = val
        for key in ("duration_seconds", "view_count", "like_count"):
            val = getattr(imp, key, 0)
            if val and not v.get(key):
                v[key] = val
        if imp.is_short and not v.get("is_short"):
            v["is_short"] = True

    # 4. YouTube Data API batch stats (1 quota unit per 50 videos; best-effort).
    loop = asyncio.get_event_loop()
    stats: dict[str, dict] = {}
    try:
        stats = await loop.run_in_executor(
            None, youtube_api.batch_fetch_video_stats, ids
        )
    except youtube_api.QuotaExceeded:
        stats = {}
    finally:
        await quota.record(youtube_api.take_quota_delta(), category="youtube_home")

    for v in videos:
        s = stats.get(v["youtube_id"])
        if not s:
            continue
        for key in ("title", "channel_id", "channel_name", "duration_seconds", "view_count", "like_count", "thumbnail_url"):
            if s.get(key) and not v.get(key):
                v[key] = s[key]
        if s.get("published_at") and not v.get("published_at"):
            v["published_at"] = s["published_at"].isoformat()

    # 5. Channel avatars for any video that didn't already carry one.
    rows = [_AvatarRow(v) for v in videos]
    await imported.fill_channel_avatars(rows, db)
    for v, row in zip(videos, rows):
        if row.channel_thumbnail and not v.get("channel_thumbnail"):
            v["channel_thumbnail"] = row.channel_thumbnail

    # 6. Compute ranking score and guarantee a thumbnail URL.
    for v in videos:
        if not v.get("thumbnail_url"):
            v["thumbnail_url"] = f"https://i.ytimg.com/vi/{v['youtube_id']}/hqdefault.jpg"
        pub_dt = _parse_iso(v.get("published_at") or "")
        if pub_dt is not None:
            v["score"] = round(score_video(int(v.get("view_count") or 0), pub_dt), 2)
        else:
            v["score"] = float(v.get("score") or 0.0)

    return videos


async def _latest_synced_at(db: AsyncSession, user_id: int) -> datetime | None:
    return (await db.execute(
        select(YouTubeHomeItem.synced_at)
        .where(YouTubeHomeItem.user_id == user_id)
        .order_by(YouTubeHomeItem.synced_at.desc())
        .limit(1)
    )).scalar_one_or_none()


def _pending_request(user_id: int, synced_at: datetime | None) -> datetime | None:
    req = _refresh_requested.get(user_id)
    if req is None:
        return None
    if datetime.utcnow() - req > _REFRESH_TTL:
        _refresh_requested.pop(user_id, None)
        return None
    if synced_at is not None and synced_at >= req:
        _refresh_requested.pop(user_id, None)
        return None
    return req


def _active_error(user_id: int, synced_at: datetime | None) -> str | None:
    entry = _last_error.get(user_id)
    if entry is None:
        return None
    ts, message = entry
    if datetime.utcnow() - ts > _REFRESH_TTL:
        _last_error.pop(user_id, None)
        return None
    if synced_at is not None and synced_at >= ts:
        _last_error.pop(user_id, None)
        return None
    return message or None


@router.get("")
async def get_youtube_home(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """The user's latest synced YouTube Home feed, in YouTube's order."""
    rows = (await db.execute(
        select(YouTubeHomeItem)
        .where(YouTubeHomeItem.user_id == user.id)
        .order_by(YouTubeHomeItem.position.asc())
    )).scalars().all()
    synced_at = max((r.synced_at for r in rows if r.synced_at), default=None)
    pending = _pending_request(user.id, synced_at)
    return {
        "videos": [_serialize(r) for r in rows],
        "synced_at": synced_at.isoformat() if synced_at else None,
        "refresh_requested_at": pending.isoformat() if pending else None,
        "last_error": _active_error(user.id, synced_at),
    }


@router.post("")
async def sync_youtube_home(
    body: SyncHomeRequest,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Replace the user's YouTube Home snapshot with the list read by the extension."""
    seen: set[str] = set()
    cleaned: list[dict] = []
    for v in body.videos:
        vid = (v.youtube_id or "").strip()
        if not _VIDEO_ID_RE.match(vid) or vid in seen:
            continue
        seen.add(vid)
        cleaned.append({
            "youtube_id": vid,
            "title": (v.title or "").strip(),
            "channel_id": (v.channel_id or "").strip(),
            "channel_name": (v.channel_name or "").strip(),
            "channel_thumbnail": (v.channel_thumbnail or "").strip(),
            "thumbnail_url": (v.thumbnail_url or "").strip(),
            "duration_seconds": max(0, int(v.duration_seconds or 0)),
            "published_at": "",
            "view_count": 0,
            "like_count": 0,
            "is_short": bool(v.is_short),
            "score": 0.0,
        })
        if len(cleaned) >= _MAX_ITEMS:
            break

    if not cleaned:
        raise HTTPException(400, "No valid videos in YouTube Home sync.")

    enriched = await _enrich(db, user.id, cleaned)
    now = datetime.utcnow()

    await db.execute(
        delete(YouTubeHomeItem).where(YouTubeHomeItem.user_id == user.id)
    )
    items = [
        YouTubeHomeItem(
            user_id=user.id,
            youtube_id=v["youtube_id"],
            position=idx,
            title=v["title"],
            channel_id=v["channel_id"],
            channel_name=v["channel_name"],
            channel_thumbnail=v["channel_thumbnail"],
            thumbnail_url=v["thumbnail_url"],
            duration_seconds=v["duration_seconds"],
            published_at=v["published_at"],
            view_count=v["view_count"],
            like_count=v["like_count"],
            is_short=bool(v["is_short"]),
            score=v["score"],
            synced_at=now,
        )
        for idx, v in enumerate(enriched)
    ]
    db.add_all(items)
    await db.commit()
    _refresh_requested.pop(user.id, None)
    _last_error.pop(user.id, None)
    if body.debug:
        print(f"[youtube-home] synced {len(items)} videos ({body.debug})", flush=True)
    return {"count": len(items), "synced_at": now.isoformat()}


@router.post("/refresh-request")
async def request_refresh(
    user: User = Depends(auth.account),
):
    """Mark that the UI asked for a fresh YouTube Home sync from the extension."""
    now = datetime.utcnow()
    _refresh_requested[user.id] = now
    _last_error.pop(user.id, None)
    return {"requested_at": now.isoformat()}


@router.post("/sync-error")
async def report_sync_error(
    body: SyncErrorRequest,
    user: User = Depends(auth.account),
):
    """Record why a background sync from the extension couldn't complete."""
    msg = (body.error or "").strip()[:300]
    _refresh_requested.pop(user.id, None)
    if msg:
        _last_error[user.id] = (datetime.utcnow(), msg)
    return {"status": "ok"}


@router.get("/refresh-status")
async def refresh_status(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Checked by the extension's background worker to fulfill pending refreshes."""
    synced_at = await _latest_synced_at(db, user.id)
    pending = _pending_request(user.id, synced_at)
    return {
        "pending": pending is not None,
        "requested_at": pending.isoformat() if pending else None,
        "synced_at": synced_at.isoformat() if synced_at else None,
    }
