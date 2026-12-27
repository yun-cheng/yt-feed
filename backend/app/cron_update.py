"""
Cron job: fetch latest videos for all channels and update DB.

Uses a hybrid approach:
  Phase 1 — yt-dlp flat mode (fast) to scan channels and get video IDs
  Phase 2 — YouTube Data API (batch, 50/request) to fetch real stats

This avoids yt-dlp's slow JS challenge solvers from full extraction.

Run:  cd /Users/zeke/personal-youtube-feed/backend
      source .venv/bin/activate
      python -m app.cron_update
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone, timedelta

from sqlalchemy import select

from app.database import async_session, init_db
from app.models import Channel, Video
from app.fetcher import fetch_latest_videos, fetch_video_details
from app import archive, quota
from app.youtube_api import (
    QuotaExceeded,
    batch_fetch_video_stats,
    get_quota_used,
    take_quota_delta,
)


YOUTUBE_THUMB = "https://i.ytimg.com/vi/{vid}/mqdefault.jpg"

# How many Shorts to pull from the /shorts tab when labelling a backfill. Shorts
# have no Data API playlist of their own, so we flag uploads as Shorts by tab
# membership. Shorts older than this cap fall back to long-form (rare tail).
SHORTS_LABEL_CAP = 500

# Historical note: a channel's first scan used to also walk a year of uploads
# through the Data API. Depth now belongs to app/archive.py, which does it under
# a quota budget instead of as an unpriced side effect of adding a channel.


def _publication_time(entry: dict) -> datetime:
    """Extract publication time from a yt-dlp entry (flat-mode fallback)."""
    ts = entry.get("published_at") or entry.get("timestamp")
    if isinstance(ts, (int, float)):
        return datetime.fromtimestamp(ts, tz=timezone.utc)
    return datetime.now(timezone.utc)


async def scan_channel_videos(
    channel: Channel,
    since: datetime | None = None,
) -> list[str]:
    """
    Scan a channel's latest videos using yt-dlp flat mode (fast).
    Upserts into DB with whatever stats are available.
    Returns list of NEWLY INSERTED video IDs (need stats via API).
    """
    url = f"https://www.youtube.com/channel/{channel.youtube_id}"
    # Flat mode is fast — no JS challenges, no format extraction.
    # Shorts and live streams each live on a tab of their own, so scan all
    # three. Videos first, then shorts, then streams: if a video somehow appears
    # in more than one, the first-seen wins. A stream that is on air now comes
    # in with no length; the stats refresh fills it in once it has ended.
    videos_data = await asyncio.to_thread(
        fetch_latest_videos, url, max_results=50, since=since, detailed=False
    )
    videos_data += await asyncio.to_thread(
        fetch_latest_videos, url, max_results=50, since=since, detailed=False, tab="shorts"
    )
    videos_data += await asyncio.to_thread(
        fetch_latest_videos, url, max_results=50, since=since, detailed=False, tab="streams"
    )

    if not videos_data:
        return []

    new_ids = []
    seen: set[str] = set()
    async with async_session() as session:
        for v in videos_data:
            pub = _publication_time(v)
            vid = v.get("youtube_id")
            if not vid or vid in seen:
                continue
            seen.add(vid)

            existing = await session.execute(
                select(Video).where(Video.youtube_id == vid)
            )
            exists = existing.scalar_one_or_none()
            thumb = v.get("thumbnail_url") or YOUTUBE_THUMB.format(vid=vid)
            duration = v.get("duration_seconds", 0)
            is_short = bool(v.get("is_short"))

            if exists:
                # Update thumbnail/duration if missing, but NOT view_count
                # (view_count will come from YouTube API). Do NOT touch last_updated:
                # it tracks when STATS were last refreshed, and the stale-refresh phase
                # relies on it. Bumping it here (without refreshing stats) would make
                # the video look fresh and starve the stats refresh — freezing counts.
                if not exists.thumbnail_url:
                    exists.thumbnail_url = thumb
                if not exists.duration_seconds and duration:
                    exists.duration_seconds = duration
                # Backfill the shorts flag on rows that predate this column.
                if is_short and not exists.is_short:
                    exists.is_short = True
            else:
                session.add(Video(
                    youtube_id=vid,
                    channel_id=channel.youtube_id,
                    title=v.get("title", ""),
                    thumbnail_url=thumb,
                    published_at=pub,
                    duration_seconds=duration,
                    is_short=is_short,
                    view_count=0,
                    like_count=0,
                    last_updated=datetime.now(timezone.utc),
                ))
                new_ids.append(vid)

        # `channel` was loaded in another (now-closed) session, so it's detached
        # here — mutating it wouldn't persist. Update the row attached to THIS
        # session instead, and mirror it back onto the passed-in object.
        now_ts = datetime.now(timezone.utc)
        ch_row = await session.get(Channel, channel.youtube_id)
        if ch_row:
            ch_row.last_video_fetched = now_ts
        channel.last_video_fetched = now_ts
        await session.commit()

    return new_ids


async def batch_update_stats(new_ids: list[str], ytdlp_fallback: bool = False):
    """
    Batch-fetch real stats via YouTube Data API and update DB.

    When `ytdlp_fallback` is set, any IDs the Data API didn't return (e.g. the
    OAuth token is expired/revoked) are fetched via yt-dlp instead — slower, but
    it keeps stats flowing without the API. Reserved for small sets (new videos);
    the large stale-refresh set skips it to avoid a very slow run.
    """
    if not new_ids:
        return

    stats = await asyncio.to_thread(batch_fetch_video_stats, new_ids)

    if ytdlp_fallback:
        missing = [vid for vid in new_ids if vid not in stats]
        if missing:
            loop = asyncio.get_event_loop()
            details = await loop.run_in_executor(None, fetch_video_details, missing)
            for d in details:
                stats[d["youtube_id"]] = {
                    "view_count": d.get("view_count", 0) or 0,
                    "like_count": d.get("like_count", 0) or 0,
                    "published_at": d.get("published_at"),
                    "duration_seconds": d.get("duration_seconds", 0) or 0,
                    # yt-dlp details don't carry these — leave existing values alone
                    "title": None,
                    "thumbnail_url": None,
                }

    if not stats:
        return

    updated = 0
    async with async_session() as session:
        for vid, s in stats.items():
            existing = await session.execute(
                select(Video).where(Video.youtube_id == vid)
            )
            v = existing.scalar_one_or_none()
            if not v:
                continue

            if s.get("title"):
                v.title = s["title"]
            v.view_count = s["view_count"]
            v.like_count = s["like_count"]
            if s["published_at"]:
                v.published_at = s["published_at"]
            if s["duration_seconds"]:
                v.duration_seconds = s["duration_seconds"]
            if s["thumbnail_url"]:
                v.thumbnail_url = s["thumbnail_url"]
            v.last_updated = datetime.now(timezone.utc)
            updated += 1

        await session.commit()

    if updated:
        print(f"  [stats] YouTube API: {updated} videos updated")


MISSING_COUNTS_PER_RUN = 5000


async def fill_missing_counts(limit: int = MISSING_COUNTS_PER_RUN) -> int:
    """Ask for the counts of videos that have none: 0 views and 0 likes.

    At most `limit` a run (a hundred requests), so a Mac with a whole library
    to catch up spreads it over a few runs. A video that truly has no views yet
    is asked again next run, which costs one request per 50 of them.
    """
    async with async_session() as session:
        ids = [r[0] for r in await session.execute(
            select(Video.youtube_id)
            .where(Video.view_count == 0, Video.like_count == 0)
            .order_by(Video.published_at.desc())
            .limit(limit)
        )]
    for i in range(0, len(ids), 250):
        await batch_update_stats(ids[i:i + 250])
    return len(ids)


async def label_channel_shorts(channel_id: str) -> int:
    """Correct the is_short flag for a channel, from the /shorts tab.

    Shorts have no Data API listing of their own, so tab membership is the only
    signal — and it costs a fixed ~4s yt-dlp call however few videos are being
    checked. That's why the archive fill calls this once, when a channel's walk
    finishes, rather than once per page it fetched.

    Shorts older than SHORTS_LABEL_CAP stay filed as long-form (rare tail, and
    it self-corrects if the cap is ever raised).
    """
    loop = asyncio.get_event_loop()
    url = f"https://www.youtube.com/channel/{channel_id}"
    shorts_data = await loop.run_in_executor(
        None,
        lambda: fetch_latest_videos(url, max_results=SHORTS_LABEL_CAP, detailed=False, tab="shorts"),
    )
    short_ids = {v["youtube_id"] for v in shorts_data if v.get("youtube_id")}
    if not short_ids:
        return 0

    fixed = 0
    async with async_session() as session:
        rows = (await session.execute(
            select(Video).where(
                Video.channel_id == channel_id,
                Video.youtube_id.in_(short_ids),
                Video.is_short.is_(False),
            )
        )).scalars().all()
        for v in rows:
            v.is_short = True
            fixed += 1
        await session.commit()
    return fixed


async def run_update() -> int:
    """Main cron task: update all channels and batch-fetch stats. Returns how
    many channels it went through."""
    await init_db()

    async with async_session() as session:
        result = await session.execute(select(Channel))
        channels = result.scalars().all()

    start = datetime.now(timezone.utc)

    # Phase 0: channel packs (app/channel_packs.py). Each followed channel, once
    # a day: take the history other Macs hold from its shared pack, or send one
    # when this Mac holds more. Before the scan, which only sees recent videos.
    try:
        from app import channel_packs
        p = await asyncio.to_thread(channel_packs.run_once)
        if p["checked"]:
            print(f"Phase 0: packs checked for {p['checked']} channels, {p['videos']} videos "
                  f"taken from {p['taken']}, {p['sent']} sent")
    except Exception as e:  # noqa: BLE001 — the scan goes on without them
        print(f"  [packs] skipped: {e}")

    # Phase 1: Scan all channels with yt-dlp flat mode (fast)
    all_new_ids: list[str] = []
    total = 0

    print(f"Scanning {len(channels)} channels (yt-dlp flat mode)...")
    for ch in channels:
        try:
            if ch.last_video_fetched is None:
                # First time we've seen this channel: take everything the free
                # flat scan will give. Depth is the archive fill's job (phase 4),
                # which is quota-priced and therefore budgeted.
                new_ids = await scan_channel_videos(ch, since=None)
            else:
                since = ch.last_video_fetched - timedelta(hours=12)
                new_ids = await scan_channel_videos(ch, since=since)

            count = len(new_ids)
            all_new_ids.extend(new_ids)
            total += count
            if count > 0:
                print(f"  [{ch.title[:30]:30s}] +{count:3d} new")
        except Exception as e:
            print(f"  [ERROR] {ch.title[:30]:30s}: {e}")

    scan_elapsed = (datetime.now(timezone.utc) - start).total_seconds()
    print(f"\nPhase 1 done: {total} new videos found in {scan_elapsed:.0f}s")

    # Phase 2: Batch-fetch stats via YouTube API for new videos (yt-dlp fallback
    # so newly-added videos still get real counts if the Data API is unavailable).
    out_of_quota = False
    if all_new_ids:
        print(f"Fetching stats for {len(all_new_ids)} new videos via YouTube API...")
        try:
            await batch_update_stats(all_new_ids, ytdlp_fallback=True)
        except QuotaExceeded as e:
            out_of_quota = True
            print(f"  [quota] {e}")
        await quota.record(take_quota_delta(), category="feed_refresh")
        print(f"  API quota used: ~{get_quota_used()} units")
    else:
        print("No new videos to update.")

    # Phase 3: Age-based stale video refresh
    #   published < 1d  AND last_updated > 15m → refresh
    #   published < 3d  AND last_updated > 1h  → refresh
    #   published < 1w  AND last_updated > 6h  → refresh
    #   published < 1m  AND last_updated > 24h → refresh
    #   published < 3m  AND last_updated > 3d  → refresh
    #   published < 6m  AND last_updated > 7d  → refresh
    #   older videos → never refresh (stats stable)
    now = datetime.now(timezone.utc)
    age_rules: list[tuple[timedelta, timedelta]] = [
        (timedelta(days=1),    timedelta(minutes=15)),
        (timedelta(days=3),    timedelta(hours=1)),
        (timedelta(days=7),    timedelta(hours=6)),
        (timedelta(days=30),   timedelta(hours=24)),
        (timedelta(days=90),   timedelta(days=3)),
        (timedelta(days=180),  timedelta(days=7)),
    ]

    stale_ids: set[str] = set()
    async with async_session() as session:
        # Build OR query: (age < X AND last_updated_age > Y) for each rule
        from sqlalchemy import or_
        conditions = []
        for max_age, max_stale in age_rules:
            published_cutoff = now - max_age
            stale_cutoff = now - max_stale
            conditions.append(
                (Video.published_at >= published_cutoff) &
                (Video.last_updated < stale_cutoff)
            )
        if conditions:
            result = await session.execute(
                select(Video.youtube_id).where(or_(*conditions)).limit(2000)
            )
            stale_ids = {r[0] for r in result}

    if stale_ids and not out_of_quota:
        stale_list = list(stale_ids)
        print(f"Phase 3: {len(stale_list)} stale videos need stats refresh")
        # Process in batches of 50 to keep quota usage low
        for i in range(0, len(stale_list), 250):
            batch = stale_list[i:i + 250]
            try:
                await batch_update_stats(batch)
            except QuotaExceeded as e:
                out_of_quota = True
                print(f"  [quota] {e}; stopping the refresh")
                break
            print(f"  refreshed {min(i + 250, len(stale_list))}/{len(stale_list)}")
        await quota.record(take_quota_delta(), category="feed_refresh")
        print(f"  Total API quota: ~{get_quota_used()} units")
    else:
        print("No stale videos to refresh.")

    # Phase 3b: counts that never arrived, whatever the video's age. Phase 3
    # leaves anything past six months alone, so a Mac that listed a channel's
    # back catalogue before it could ask for counts would show 0 views forever.
    if not out_of_quota:
        try:
            filled = await fill_missing_counts()
            if filled:
                print(f"Phase 3b: asked for counts on {filled} videos that had none")
        except QuotaExceeded as e:
            out_of_quota = True
            print(f"  [quota] {e}; stopping the catch-up")
        await quota.record(take_quota_delta(), category="feed_refresh")

    # Lifetime upload counts, so the channel pages can say how much of each
    # archive we hold. ~3 units for a whole library; never gated, because the
    # readout is useful whether or not the fill below is switched on.
    try:
        await archive.refresh_lifetime_counts()
        await quota.record(take_quota_delta(), category="feed_refresh")
    except Exception as e:
        print(f"  [archive] lifetime counts skipped: {e}")

    # Phase 4: deep history, under whatever quota the phases above left. Does
    # nothing unless archive_fill_enabled — see app/archive.py.
    if not out_of_quota:
        try:
            await archive.archive_phase()
        except Exception as e:
            print(f"  [archive] skipped: {e}")

    print(f"\nDone. {total} new videos across {len(channels)} channels.")

    # Keep the search index current with the freshly-updated titles/stats:
    # just what this run touched, not the whole corpus.
    try:
        from app import search_index
        counts = await search_index.index_changed_since(start)
        print(f"  [search] reindexed {counts['videos']} videos, {counts['channels']} channels")
    except Exception as e:
        print(f"  [search] reindex skipped: {e}")
    return len(channels)


if __name__ == "__main__":
    asyncio.run(run_update())