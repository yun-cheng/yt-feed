"""Search endpoint — proxies queries to Meilisearch, returns two result sections."""

import asyncio
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app import auth, quota, search_index, users, youtube_api, youtube_search
from app.models import User
from app.ranking import score_video

router = APIRouter(prefix="/search")


@router.get("")
async def search(
    q: str = Query(default="", description="search query (channel name or video title)"),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=30, ge=1, le=100),
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(auth.get_db),
):
    """Return {'channels', 'videos', 'videos_total'} ranked, typo-tolerant.

    Narrowed to the channels you follow. The index is shared catalog, so without
    this a search would reach straight past the feed into everybody's library.
    """
    return await search_index.search(
        q, limit=limit, offset=offset,
        channel_ids=await users.held_channel_ids(db, user),
    )


@router.get("/suggest")
async def search_suggest(
    q: str = Query(default="", max_length=200),
    hl: str = Query(default="en", max_length=16),
    _user: User = Depends(auth.account),
):
    """Live YouTube keyword completions for the search box dropdown."""
    suggestions = await youtube_search.suggest(q, hl=hl)
    return {"query": q, "suggestions": suggestions}


@router.get("/youtube")
async def search_youtube(
    q: str = Query(default="", max_length=200),
    continuation: str = Query(default="", max_length=4000),
    hl: str = Query(default="en", max_length=16),
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(auth.get_db),
):
    """Global YouTube video and channel search with pagination and like counts."""
    result = await youtube_search.search_youtube(
        q,
        continuation=continuation or None,
        hl=hl,
    )
    videos = [dict(v) for v in result["videos"]]
    video_ids = [v["youtube_id"] for v in videos if v.get("youtube_id")]
    if video_ids:
        loop = asyncio.get_running_loop()
        stats: dict = {}
        try:
            stats = await loop.run_in_executor(
                None, youtube_api.batch_fetch_video_stats, video_ids
            )
        except youtube_api.QuotaExceeded:
            stats = {}
        except Exception:
            stats = {}
        finally:
            await quota.record(youtube_api.take_quota_delta(), category="search")
        for v in videos:
            s = stats.get(v["youtube_id"])
            if not s:
                continue
            if s.get("like_count") is not None:
                v["like_count"] = int(s["like_count"])
            if s.get("view_count"):
                v["view_count"] = int(s["view_count"])
            if s.get("published_at"):
                v["published_at"] = s["published_at"].isoformat()
            if s.get("duration_seconds") and not v.get("duration_seconds"):
                v["duration_seconds"] = int(s["duration_seconds"])
            if s.get("channel_id") and not v.get("channel_id"):
                v["channel_id"] = s["channel_id"]
            if s.get("channel_name") and not v.get("channel_name"):
                v["channel_name"] = s["channel_name"]

    for v in videos:
        pub_raw = v.get("published_at") or ""
        if pub_raw:
            try:
                pub_dt = datetime.fromisoformat(pub_raw.replace("Z", "+00:00"))
                if pub_dt.tzinfo is None:
                    pub_dt = pub_dt.replace(tzinfo=timezone.utc)
                v["score"] = round(score_video(int(v.get("view_count") or 0), pub_dt), 2)
            except ValueError:
                pass

    held = await users.held_channel_ids(db, user)
    channels = [
        {**c, "in_feed": c["youtube_id"] in held}
        for c in result["channels"]
    ]
    return {
        "channels": channels,
        "videos": videos,
        "continuation": result["continuation"],
    }


@router.post("/reindex")
async def reindex():
    """Force a full re-push of channels + videos into Meilisearch."""
    await search_index.ensure_indexes()
    return await search_index.reindex_all()
