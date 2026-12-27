"""Video likes & dislikes — stored locally and synced two-way with YouTube.

In-app ratings save immediately to `video_ratings` with a metadata snapshot so
the Liked list renders full cards offline and without extra lookups. When
`youtube_likes_sync` is enabled, the companion Chrome extension:
  1. Pushes local rating changes (`like` / `dislike` / `none`) to YouTube's
     first-party `like/like`, `like/dislike`, and `like/removelike` endpoints.
  2. Pulls the user's YouTube Liked videos playlist (`LL`) and merges it here,
     preserving any newer unsynced local rating changes.
"""

from __future__ import annotations

import asyncio
import re
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import app_settings, auth, quota, youtube_api
from app.database import async_session
from app.models import Channel, ImportedVideo, User, Video, VideoRating
from app.ranking import saved_score, score_video
from app.routers import imported
from app.statusline import line, part

router = APIRouter(prefix="/likes")

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_MAX_SYNC_ITEMS = 200
_REQUEST_TTL = timedelta(minutes=5)
_ERROR_TTL = timedelta(minutes=15)

_sync_requested: dict[int, datetime] = {}
_last_error: dict[int, tuple[datetime, str]] = {}
_last_pull_at: dict[int, datetime] = {}


async def get_db():
    async with async_session() as session:
        yield session


class _AvatarRow:
    def __init__(self, d: dict):
        self.channel_id = d.get("channel_id") or ""
        self.channel_thumbnail = d.get("channel_thumbnail") or ""


def _parse_iso(raw: datetime | str | None) -> datetime | None:
    if not raw:
        return None
    if isinstance(raw, datetime):
        dt = raw
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
        return dt
    except ValueError:
        return None


def _serialize(r: VideoRating) -> dict:
    return {
        "youtube_id": r.youtube_id,
        "rating": r.rating,
        "title": r.title,
        "channel_id": r.channel_id,
        "channel_name": r.channel_name,
        "channel_thumbnail": r.channel_thumbnail or "",
        "thumbnail_url": r.thumbnail_url,
        "duration_seconds": r.duration_seconds or 0,
        "published_at": r.published_at or "",
        "view_count": r.view_count or 0,
        "like_count": r.like_count or 0,
        "is_short": bool(r.is_short),
        "score": saved_score(r.score, r.view_count, r.published_at),
        "created_at": r.updated_at.isoformat() if r.updated_at else None,
    }


def _needs_writeback(row: VideoRating) -> bool:
    return row.rating != (row.synced_rating or "")


class SetRatingBody(BaseModel):
    rating: Literal["like", "dislike", "none"]
    title: str = ""
    channel_id: str = ""
    channel_name: str = ""
    channel_thumbnail: str = ""
    thumbnail_url: str = ""
    duration_seconds: int = 0
    published_at: str = ""
    view_count: int = 0
    like_count: int = 0
    is_short: bool = False
    score: float = 0.0


class LikeVideoIn(BaseModel):
    youtube_id: str
    title: str = ""
    channel_id: str = ""
    channel_name: str = ""
    channel_thumbnail: str = ""
    thumbnail_url: str = ""
    duration_seconds: int = 0
    is_short: bool = False


class SyncLikesRequest(BaseModel):
    videos: list[LikeVideoIn]
    complete: bool = False


class SyncErrorRequest(BaseModel):
    error: str = ""


class WritebackAckItem(BaseModel):
    youtube_id: str
    rating: Literal["like", "dislike", "none"]
    ok: bool = True
    error: str = ""


class WritebackAckBody(BaseModel):
    items: list[WritebackAckItem]


async def _enrich(db: AsyncSession, user_id: int, videos: list[dict]) -> list[dict]:
    """Fill stats, publish dates, channel avatars and scores before DB writes."""
    ids = [v["youtube_id"] for v in videos if v.get("youtube_id")]
    if not ids:
        return videos

    prev_rows = {
        r.youtube_id: r
        for r in (await db.execute(
            select(VideoRating).where(
                VideoRating.user_id == user_id,
                VideoRating.youtube_id.in_(ids),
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
    chan_ids = {r[2] for r in known_videos.values() if r[2]}
    known_channels = {
        r[0]: (r[1], r[2])
        for r in (await db.execute(
            select(Channel.youtube_id, Channel.title, Channel.thumbnail_url)
            .where(Channel.youtube_id.in_(chan_ids))
        )).all()
    } if chan_ids else {}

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
        if views and not v.get("view_count"):
            v["view_count"] = views
        if likes and not v.get("like_count"):
            v["like_count"] = likes
        if secs and not v.get("duration_seconds"):
            v["duration_seconds"] = secs
        if published and not v.get("published_at"):
            v["published_at"] = published.isoformat()
        if thumb and not v.get("thumbnail_url"):
            v["thumbnail_url"] = thumb
        if is_short and not v.get("is_short"):
            v["is_short"] = True

    still_missing = [v["youtube_id"] for v in videos if not v.get("published_at") or not v.get("view_count")]
    if still_missing:
        known_imported = {
            r.youtube_id: r
            for r in (await db.execute(
                select(ImportedVideo).where(ImportedVideo.youtube_id.in_(still_missing))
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

    need_api = [v["youtube_id"] for v in videos if not v.get("published_at") or not v.get("view_count")]
    if need_api:
        youtube_api.take_quota_delta()
        stats = await asyncio.to_thread(youtube_api.batch_fetch_video_stats, need_api)
        await quota.record(youtube_api.take_quota_delta(), category="playlists")
        for v in videos:
            st = stats.get(v["youtube_id"])
            if not st:
                continue
            if st.get("title") and not v.get("title"):
                v["title"] = st["title"]
            if st.get("channel_id") and not v.get("channel_id"):
                v["channel_id"] = st["channel_id"]
            if st.get("channel_name") and not v.get("channel_name"):
                v["channel_name"] = st["channel_name"]
            if st.get("thumbnail_url") and not v.get("thumbnail_url"):
                v["thumbnail_url"] = st["thumbnail_url"]
            if st.get("duration_seconds") and not v.get("duration_seconds"):
                v["duration_seconds"] = st["duration_seconds"]
            if st.get("published_at"):
                pub_val = st["published_at"]
                v["published_at"] = pub_val.isoformat() if isinstance(pub_val, datetime) else str(pub_val)
            if st.get("view_count"):
                v["view_count"] = st["view_count"]
            if st.get("like_count"):
                v["like_count"] = st["like_count"]

    adapters = [_AvatarRow(v) for v in videos]
    await imported.fill_channel_avatars(adapters, db)
    for v, ad in zip(videos, adapters):
        if ad.channel_thumbnail:
            v["channel_thumbnail"] = ad.channel_thumbnail

    for v in videos:
        if not v.get("thumbnail_url"):
            v["thumbnail_url"] = f"https://i.ytimg.com/vi/{v['youtube_id']}/hqdefault.jpg"
        raw_pub = v.get("published_at")
        if isinstance(raw_pub, datetime):
            v["published_at"] = raw_pub.isoformat()
        pub = _parse_iso(v.get("published_at") or "")
        v["score"] = score_video(v.get("view_count") or 0, pub) if pub else 0.0

    return videos


@router.get("")
async def list_liked(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Videos the user has liked, most recently liked first."""
    rows = (await db.execute(
        select(VideoRating)
        .where(VideoRating.user_id == user.id, VideoRating.rating == "like")
        .order_by(VideoRating.updated_at.desc())
    )).scalars().all()
    return [_serialize(r) for r in rows]


@router.get("/map")
async def ratings_map(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Compact map of youtube_id -> 'like' | 'dislike' for instant watch-page state."""
    rows = (await db.execute(
        select(VideoRating.youtube_id, VideoRating.rating)
        .where(VideoRating.user_id == user.id, VideoRating.rating.in_(("like", "dislike")))
    )).all()
    return {"ratings": {vid: rating for vid, rating in rows}}


@router.get("/writeback/pending")
async def pending_writeback(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Rating changes waiting to be pushed to YouTube by the Chrome extension."""
    enabled = bool(await app_settings.get("youtube_likes_sync", user.id))
    if not enabled:
        return {"enabled": False, "items": []}

    rows = (await db.execute(
        select(VideoRating)
        .where(
            VideoRating.user_id == user.id,
            or_(
                VideoRating.synced_rating.is_(None),
                VideoRating.rating != VideoRating.synced_rating,
            ),
        )
        .order_by(VideoRating.updated_at.asc())
        .limit(10)
    )).scalars().all()
    return {
        "enabled": True,
        "items": [
            {
                "youtube_id": r.youtube_id,
                "rating": r.rating,
                "updated_at": r.updated_at.isoformat() if r.updated_at else None,
            }
            for r in rows
            if _needs_writeback(r)
        ],
    }


@router.post("/writeback/ack")
async def ack_writeback(
    body: WritebackAckBody,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Record which rating changes the extension successfully sent to YouTube."""
    now = datetime.utcnow()
    acked = 0
    for item in body.items:
        row = await db.get(VideoRating, (user.id, item.youtube_id))
        if row is None:
            continue
        if item.ok:
            # Only acknowledge if the user hasn't flipped the rating again while
            # the extension request was in flight.
            if row.rating == item.rating:
                row.synced_rating = item.rating
                row.synced_at = now
                acked += 1
            _last_error.pop(user.id, None)
        elif item.error:
            _last_error[user.id] = (now, item.error.strip()[:300])
    await db.commit()
    return {"status": "ok", "acked": acked}


@router.post("/sync")
async def sync_liked_from_youtube(
    body: SyncLikesRequest,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Merge the user's YouTube Liked videos playlist (`LL`) into local storage."""
    if not await app_settings.get("youtube_likes_sync", user.id):
        _sync_requested.pop(user.id, None)
        return {"status": "off", "count": 0}

    cleaned: list[dict] = []
    seen: set[str] = set()
    truncated = False
    for item in body.videos:
        vid = (item.youtube_id or "").strip()
        if not _VIDEO_ID_RE.match(vid) or vid in seen:
            continue
        if len(cleaned) >= _MAX_SYNC_ITEMS:
            truncated = True
            break
        seen.add(vid)
        cleaned.append(item.model_dump())

    enriched = await _enrich(db, user.id, cleaned)
    now = datetime.utcnow()

    existing_rows = {
        r.youtube_id: r
        for r in (await db.execute(
            select(VideoRating).where(VideoRating.user_id == user.id)
        )).scalars().all()
    }

    # Newly discovered YouTube likes get descending micro-stepped timestamps so
    # they keep YouTube's newest-liked-first order without overtaking newer
    # in-app likes.
    n = len(enriched)
    for idx, v in enumerate(enriched):
        vid = v["youtube_id"]
        row = existing_rows.get(vid)
        if row is not None and _needs_writeback(row):
            # Local unsynced change (e.g., user just unliked/disliked in-app)
            # wins until writeback completes.
            continue
        if row is None:
            row = VideoRating(
                user_id=user.id,
                youtube_id=vid,
                rating="like",
                updated_at=now - timedelta(seconds=idx),
                synced_rating="like",
                synced_at=now,
            )
            db.add(row)
            existing_rows[vid] = row
        else:
            if row.rating != "like":
                row.rating = "like"
                row.updated_at = now - timedelta(seconds=idx)
            row.synced_rating = "like"
            row.synced_at = now
        if v.get("title"):
            row.title = v["title"]
        if v.get("channel_id"):
            row.channel_id = v["channel_id"]
        if v.get("channel_name"):
            row.channel_name = v["channel_name"]
        if v.get("channel_thumbnail"):
            row.channel_thumbnail = v["channel_thumbnail"]
        if v.get("thumbnail_url"):
            row.thumbnail_url = v["thumbnail_url"]
        if v.get("duration_seconds"):
            row.duration_seconds = v["duration_seconds"]
        if v.get("published_at"):
            row.published_at = v["published_at"]
        if v.get("view_count"):
            row.view_count = v["view_count"]
        if v.get("like_count"):
            row.like_count = v["like_count"]
        if v.get("is_short"):
            row.is_short = True
        if v.get("score"):
            row.score = v["score"]

    # If the extension read the complete LL playlist (and the payload was not
    # truncated by _MAX_SYNC_ITEMS), any previously synced like no longer
    # present in `seen` was unliked on YouTube.
    if body.complete and not truncated:
        for vid, row in existing_rows.items():
            if vid in seen:
                continue
            if row.rating == "like" and row.synced_rating == "like":
                row.rating = "none"
                row.synced_rating = "none"
                row.synced_at = now
                row.updated_at = now

    await db.commit()
    _sync_requested.pop(user.id, None)
    _last_error.pop(user.id, None)
    _last_pull_at[user.id] = now

    return {"status": "ok", "count": n, "synced_at": now.isoformat()}


@router.post("/sync/request")
async def request_likes_sync(user: User = Depends(auth.account)):
    """Ask the Chrome extension to pull fresh YouTube likes & flush writeback."""
    _sync_requested[user.id] = datetime.utcnow()
    _last_error.pop(user.id, None)
    return {"status": "ok", "requested": True}


@router.get("/sync/pending")
async def pending_likes_sync(user: User = Depends(auth.account)):
    """Polled by the extension to detect an on-demand Sync button click."""
    enabled = bool(await app_settings.get("youtube_likes_sync", user.id))
    ts = _sync_requested.get(user.id)
    if not enabled or ts is None:
        return {"enabled": enabled, "requested": False}
    if datetime.utcnow() - ts > _REQUEST_TTL:
        _sync_requested.pop(user.id, None)
        return {"enabled": enabled, "requested": False}
    return {"enabled": enabled, "requested": True}


@router.post("/sync/error")
async def report_likes_sync_error(
    body: SyncErrorRequest,
    user: User = Depends(auth.account),
):
    _sync_requested.pop(user.id, None)
    msg = (body.error or "").strip()[:300]
    if msg:
        _last_error[user.id] = (datetime.utcnow(), msg)
    return {"status": "ok"}


@router.get("/sync/status")
async def likes_sync_status(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Live sync state for Settings → Library and the Liked page header."""
    enabled = bool(await app_settings.get("youtube_likes_sync", user.id))
    liked_count = int((await db.execute(
        select(func.count()).select_from(VideoRating).where(
            VideoRating.user_id == user.id, VideoRating.rating == "like"
        )
    )).scalar() or 0)
    pending_wb = int((await db.execute(
        select(func.count()).select_from(VideoRating).where(
            VideoRating.user_id == user.id,
            or_(
                VideoRating.synced_rating.is_(None),
                VideoRating.rating != VideoRating.synced_rating,
            ),
        )
    )).scalar() or 0)
    latest_synced = (await db.execute(
        select(func.max(VideoRating.synced_at)).where(VideoRating.user_id == user.id)
    )).scalar()
    pull_at = _last_pull_at.get(user.id)
    synced_at = max([t for t in (latest_synced, pull_at) if t is not None], default=None)

    req_ts = _sync_requested.get(user.id)
    sync_requested = bool(req_ts and datetime.utcnow() - req_ts <= _REQUEST_TTL)
    err_entry = _last_error.get(user.id)
    last_error = ""
    if err_entry and datetime.utcnow() - err_entry[0] <= _ERROR_TTL:
        last_error = err_entry[1]

    if not enabled:
        now = {"text": None}  # the switch beside it says so
    elif last_error:
        now = line(part("Last YouTube sync failed: {error}", error=last_error))
    elif pending_wb:
        now = line(part("Likes and dislikes waiting for the Chrome extension: {n}.", n=pending_wb))
    elif synced_at:
        now = line(part("In sync with YouTube. Liked videos: {n}.", n=liked_count))
    else:
        now = line(part("Waiting for the Chrome extension to sync."))

    return {
        "enabled": enabled,
        "count": liked_count,
        "pending_writeback": pending_wb,
        "sync_requested": sync_requested,
        "synced_at": synced_at.isoformat() if synced_at else None,
        "last_error": last_error,
        **now,
    }


@router.get("/{video_id}")
async def get_rating(
    video_id: str,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="Invalid video id")
    row = await db.get(VideoRating, (user.id, video_id))
    return {"youtube_id": video_id, "rating": row.rating if row else "none"}


@router.put("/{video_id}")
async def set_rating(
    video_id: str,
    body: SetRatingBody,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Set or clear a video's like/dislike locally and queue YouTube writeback."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="Invalid video id")

    now = datetime.utcnow()
    row = await db.get(VideoRating, (user.id, video_id))
    if row is None:
        row = VideoRating(
            user_id=user.id,
            youtube_id=video_id,
            rating=body.rating,
            updated_at=now,
        )
        db.add(row)
    else:
        row.rating = body.rating
        row.updated_at = now

    if body.title:
        row.title = body.title
        row.channel_id = body.channel_id
        row.channel_name = body.channel_name
        row.channel_thumbnail = body.channel_thumbnail
        row.thumbnail_url = body.thumbnail_url
        row.duration_seconds = body.duration_seconds
        row.published_at = body.published_at
        row.view_count = body.view_count
        row.like_count = body.like_count
        row.is_short = body.is_short
        row.score = body.score

    # Fill missing snapshot fields from local catalog if the caller sent only the rating.
    if body.rating == "like" and not row.title:
        vid = await db.get(Video, video_id)
        if vid is not None:
            row.title = vid.title
            row.channel_id = vid.channel_id
            row.thumbnail_url = vid.thumbnail_url or ""
            row.duration_seconds = vid.duration_seconds or 0
            row.published_at = vid.published_at.isoformat() if vid.published_at else ""
            row.view_count = vid.view_count or 0
            row.like_count = vid.like_count or 0
            row.is_short = bool(vid.is_short)
            ch = await db.get(Channel, vid.channel_id) if vid.channel_id else None
            if ch:
                row.channel_name = ch.title or ""
                row.channel_thumbnail = ch.thumbnail_url or ""
        else:
            imp = await db.get(ImportedVideo, video_id)
            if imp is not None:
                row.title = imp.title or ""
                row.channel_id = imp.channel_id or ""
                row.channel_name = imp.channel_name or ""
                row.channel_thumbnail = imp.channel_thumbnail or ""
                row.thumbnail_url = imp.thumbnail_url or ""
                row.duration_seconds = imp.duration_seconds or 0
                row.published_at = imp.published_at or ""
                row.view_count = imp.view_count or 0
                row.like_count = imp.like_count or 0

    if not row.thumbnail_url:
        row.thumbnail_url = f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    await imported.fill_channel_avatars([row], db)
    await db.commit()

    return {
        "status": "ok",
        "youtube_id": video_id,
        "rating": row.rating,
        "item": _serialize(row) if row.rating == "like" else None,
    }
