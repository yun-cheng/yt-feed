"""Watch history — where you got to in every video you've opened.

Three things read this: the watch page (resume from where you stopped), the
video card (the red progress bar drawn before you hover), and the History page.

Progress is reported by the client every few seconds while a video plays, so
writes here are frequent and small — one upsert keyed by video id, no history
of individual sessions.
"""

from datetime import datetime, timedelta

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import app_settings, auth, receipts
from app.database import async_session
from app.models import User, WatchHistory, YouTubeHistoryWriteback
from app.ranking import saved_score
from app.statusline import line, part

router = APIRouter(prefix="/history")

# Minimum progress movement (in seconds) before re-reporting an already-synced
# video back to YouTube, so normal 10s heartbeats don't spam YouTube.
_WRITEBACK_STEP_SECONDS = 30.0
_WRITEBACK_ERR_TTL = timedelta(minutes=15)
_writeback_last_error: dict[int, tuple[datetime, str]] = {}

# A video counts as watched at 90% — past that it's credits, outros and end
# cards — or within the last minute, which covers long videos where 90% still
# leaves a quarter of an hour to go.
WATCHED_RATIO = 0.9
WATCHED_TAIL_SECONDS = 60

# Below this, an open isn't a watch: it's a misclick, or a card you bounced off.
# Nothing is recorded until playback passes it, so history stays meaningful.
MIN_POSITION_SECONDS = 5


async def get_db():
    async with async_session() as session:
        yield session


class ProgressUpdate(BaseModel):
    youtube_id: str
    position_seconds: float = 0.0
    duration_seconds: int = 0
    # A live broadcast: the position is recorded, but it can't mean "finished"
    # — see report_progress. The client decides this: it can see the player, and
    # liveness is a property of the moment rather than of the video.
    live: bool = False
    # Metadata snapshot, so the History page can render a card for a video that
    # is no longer (or never was) in the feed.
    title: str = ""
    channel_id: str = ""
    channel_name: str = ""
    channel_thumbnail: str = ""
    thumbnail_url: str = ""
    published_at: str = ""
    view_count: int = 0
    like_count: int = 0
    is_short: bool = False
    score: float = 0.0


def is_watched(position: float, duration: int) -> bool:
    """Whether this position counts as having finished the video."""
    if duration <= 0:
        return False
    return position >= duration * WATCHED_RATIO or duration - position <= WATCHED_TAIL_SECONDS


def _serialize(h: WatchHistory) -> dict:
    """Shaped like a feed VideoItem, plus the playback fields."""
    return {
        "youtube_id": h.youtube_id,
        "title": h.title,
        "channel_id": h.channel_id,
        "channel_name": h.channel_name,
        "channel_thumbnail": h.channel_thumbnail or "",
        "thumbnail_url": h.thumbnail_url,
        "duration_seconds": h.duration_seconds or 0,
        "published_at": h.published_at or "",
        "view_count": h.view_count or 0,
        "like_count": h.like_count or 0,
        "is_short": bool(h.is_short),
        "score": saved_score(h.score, h.view_count, h.published_at),
        "position_seconds": h.position_seconds or 0.0,
        "watched": bool(h.watched),
        "watched_at": h.updated_at.isoformat() if h.updated_at else None,
    }


@router.get("")
async def list_history(
    user: User = Depends(auth.account), db: AsyncSession = Depends(get_db)
):
    """Everything you've watched, most recently watched first."""
    rows = (await db.execute(
        select(WatchHistory)
        .where(WatchHistory.user_id == user.id)
        .order_by(WatchHistory.updated_at.desc())
    )).scalars().all()
    return [_serialize(h) for h in rows]


def _needs_writeback(row: YouTubeHistoryWriteback) -> bool:
    if row.synced_at is None or row.synced_position is None:
        return True
    if row.updated_at is None or row.updated_at <= row.synced_at:
        return False
    if row.watched and row.duration_seconds > 0 and row.synced_position < row.duration_seconds * WATCHED_RATIO:
        return True
    return abs((row.position_seconds or 0.0) - row.synced_position) >= _WRITEBACK_STEP_SECONDS


class WritebackAckItem(BaseModel):
    youtube_id: str
    position_seconds: float = 0.0
    ok: bool = True
    error: str = ""


class WritebackAckBody(BaseModel):
    items: list[WritebackAckItem]


@router.get("/youtube-writeback/pending")
async def pending_youtube_writeback(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Videos watched in YT Feed waiting for the extension to report to YouTube."""
    enabled = bool(await app_settings.get("youtube_history_writeback", user.id))
    if not enabled:
        return {"enabled": False, "items": []}
    rows = (await db.execute(
        select(YouTubeHistoryWriteback)
        .where(YouTubeHistoryWriteback.user_id == user.id)
        .order_by(YouTubeHistoryWriteback.updated_at.asc())
    )).scalars().all()
    pending = [
        {
            "youtube_id": r.youtube_id,
            "position_seconds": round(float(r.position_seconds or 0.0), 1),
            "duration_seconds": int(r.duration_seconds or 0),
            "watched": bool(r.watched),
        }
        for r in rows
        if _needs_writeback(r)
    ][:10]
    return {"enabled": True, "items": pending}


@router.post("/youtube-writeback/ack")
async def ack_youtube_writeback(
    body: WritebackAckBody,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Record which queued watches the extension reported to YouTube."""
    now = datetime.utcnow()
    acked = 0
    last_err = ""
    for item in body.items:
        row = await db.get(YouTubeHistoryWriteback, (user.id, item.youtube_id))
        if item.ok:
            if row is not None:
                row.synced_position = float(item.position_seconds or row.position_seconds or 0.0)
                row.synced_at = now
                acked += 1
        elif item.error:
            last_err = item.error.strip()[:240]
    await db.commit()
    if acked > 0:
        _writeback_last_error.pop(user.id, None)
    elif last_err:
        _writeback_last_error[user.id] = (now, last_err)
    return {"status": "ok", "acked": acked}


@router.get("/youtube-writeback/status")
async def youtube_writeback_status(
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Live one-line readout under Settings → Library."""
    if not await app_settings.get("youtube_history_writeback", user.id):
        return {"text": None}
    rows = (await db.execute(
        select(YouTubeHistoryWriteback).where(YouTubeHistoryWriteback.user_id == user.id)
    )).scalars().all()
    pending = sum(1 for r in rows if _needs_writeback(r))
    synced = sum(1 for r in rows if r.synced_at is not None)
    err_entry = _writeback_last_error.get(user.id)
    if err_entry and datetime.utcnow() - err_entry[0] <= _WRITEBACK_ERR_TTL:
        return line(part("Last YouTube sync failed: {error}", error=err_entry[1]))
    if pending:
        return line(part("Videos waiting for the Chrome extension: {n}. Synced: {synced}.",
                         n=pending, synced=synced))
    if synced:
        return line(part("Videos synced to YouTube: {n}.", n=synced))
    return line(part("Ready: what you watch in YT Feed syncs through Chrome."))


@router.get("/{video_id}")
async def get_history(
    video_id: str,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """One video's progress, for resuming. `{}` if it's never been watched."""
    h = await db.get(WatchHistory, (user.id, video_id))
    return _serialize(h) if h else {}


async def _record_progress(
    p: ProgressUpdate,
    user: User,
    db: AsyncSession,
    *,
    enqueue_writeback: bool,
):
    if p.position_seconds < MIN_POSITION_SECONDS:
        return {"status": "ignored"}

    # A broadcast's position is stored like any other — it means the same thing,
    # this far in from the start of the stream — but it can never mark the video
    # finished. Watching live puts the play head at the "end" by definition, so
    # `is_watched` would say yes to a stream you joined ten seconds ago. Once it
    # has aired, the same id reports as an ordinary recording and this decides
    # normally.
    watched = False if p.live else is_watched(p.position_seconds, p.duration_seconds)
    now = datetime.utcnow()
    h = await db.get(WatchHistory, (user.id, p.youtube_id))
    if h is None:
        h = WatchHistory(user_id=user.id, youtube_id=p.youtube_id, created_at=now)
        db.add(h)
    h.position_seconds = p.position_seconds
    if p.duration_seconds:
        h.duration_seconds = p.duration_seconds
    # Sticky — reaching the end once is enough; a later rewatch that stops
    # halfway shouldn't mark the video unfinished again.
    h.watched = bool(h.watched) or watched
    h.updated_at = now
    # Refresh the snapshot only from a payload that actually carries one, so a
    # progress ping sent before the watch page resolved its metadata can't blank
    # out a row that already has it.
    if p.title:
        h.title = p.title
        h.channel_id = p.channel_id
        h.channel_name = p.channel_name
        h.channel_thumbnail = p.channel_thumbnail
        h.thumbnail_url = p.thumbnail_url
        h.published_at = p.published_at
        h.view_count = p.view_count
        h.like_count = p.like_count
        h.is_short = p.is_short
        h.score = p.score
    if enqueue_writeback and await app_settings.get("youtube_history_writeback", user.id):
        wb = await db.get(YouTubeHistoryWriteback, (user.id, p.youtube_id))
        if wb is None:
            wb = YouTubeHistoryWriteback(
                user_id=user.id,
                youtube_id=p.youtube_id,
                position_seconds=p.position_seconds,
                duration_seconds=p.duration_seconds or h.duration_seconds or 0,
                watched=bool(h.watched),
                updated_at=now,
            )
            db.add(wb)
        else:
            wb.position_seconds = p.position_seconds
            if p.duration_seconds:
                wb.duration_seconds = p.duration_seconds
            wb.watched = bool(wb.watched) or bool(h.watched)
            wb.updated_at = now
    await db.commit()
    return {"status": "ok", "watched": h.watched}


@router.post("")
async def report_progress(
    p: ProgressUpdate,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Record how far into a video the player has got (upsert).

    Called on a timer while playing, and once more when the page closes.
    """
    return await _record_progress(p, user, db, enqueue_writeback=True)


class ProgressById(BaseModel):
    position_seconds: float = 0.0
    duration_seconds: int = 0


@router.post("/by-id/{video_id}")
async def report_progress_by_id(
    video_id: str,
    p: ProgressById,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Progress from a caller that knows the play head and nothing else.

    The extension reports what you watch on youtube.com itself (see
    `extension/open-in-app.js`), and it is on YouTube's page rather than in the
    app: it has a video id and a `<video>` element. The same argument as
    `add_watch_later_by_id` applies — the metadata is resolved here instead of
    scraped out of markup that changes, and YouTube gives a content script no
    reliable channel id anyway. So a video from a channel we hold costs a row
    read, and one we've never seen is fetched once and cached like any other.

    Only looked up while the row still has no snapshot, because this is called
    every ten seconds of playback and the answer can't change.

    The `youtube_history_sync` setting is checked here as well as in the
    extension, which is what makes turning it off take effect at once: the
    extension holds the flag for up to a minute, so a report already on its way
    when you flip the switch has to be refused rather than written.
    """
    if not await app_settings.get("youtube_history_sync", user.id):
        return {"status": "off"}

    if p.position_seconds < MIN_POSITION_SECONDS:
        return {"status": "ignored"}

    snapshot: dict = {}
    existing = await db.get(WatchHistory, (user.id, video_id))
    if existing is None or not existing.title:
        from app.routers.feed import get_video

        meta = await get_video(video_id, db)
        snapshot = {
            field: meta[field]
            for field in ProgressUpdate.model_fields
            if field not in ("youtube_id", "position_seconds")
            and meta.get(field) is not None
        }

    # The player's own duration is authoritative and wins; the resolved one is
    # there for the case it can't be read (a live stream reports none).
    resolved_duration = int(snapshot.pop("duration_seconds", 0) or 0)
    duration = p.duration_seconds or resolved_duration

    return await _record_progress(
        ProgressUpdate(
            youtube_id=video_id,
            **snapshot,
            position_seconds=p.position_seconds,
            duration_seconds=duration,
        ),
        user,
        db,
        enqueue_writeback=False,
    )


@router.delete("/{video_id}")
async def remove_history(
    video_id: str,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Forget a video, and hand back what was forgotten.

    The `removed` row is a RECEIPT: it's the whole row as the History page saw
    it, and `POST /restore` takes it back. That's what lets the UI offer Undo
    without holding a shadow copy of the row it just deleted — and it's why the
    resume point and the "Watched" badge survive a misclick, which re-reporting
    progress could never restore (a 30-second position doesn't imply a video you
    had already finished).
    """
    h = await db.get(WatchHistory, (user.id, video_id))
    if h is None:
        return {"status": "ok", "removed": None}
    receipt = _serialize(h)
    await db.execute(delete(WatchHistory).where(
        WatchHistory.user_id == user.id, WatchHistory.youtube_id == video_id
    ))
    await db.commit()
    return {"status": "ok", "removed": receipt}


class HistoryRestore(ProgressUpdate):
    """A removal's receipt, back again. `ProgressUpdate` plus the two fields
    that are read off the row rather than reported by a player."""

    watched: bool = False
    # When it was last watched, so an undone removal goes back to its place in
    # the list instead of to the top of it.
    watched_at: str = ""


@router.post("/restore")
async def restore_history(
    p: HistoryRestore,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Put a removed row back exactly as it was — the undo of remove_history.

    Verbatim, and none of `report_progress`'s judgement: no MIN_POSITION floor
    (the row cleared it once already), and `watched` is taken rather than
    recomputed.

    A row that exists again is left alone. Between the removal and the undo you
    can have opened the video, and that newer position is the true one — there
    is no sense in which undoing a delete should rewind where you are now.
    """
    if await db.get(WatchHistory, (user.id, p.youtube_id)) is not None:
        return {"status": "ok", "restored": False}

    watched_at = receipts.stamp_or_now(p.watched_at)
    h = WatchHistory(
        user_id=user.id,
        youtube_id=p.youtube_id,
        position_seconds=p.position_seconds,
        duration_seconds=p.duration_seconds,
        watched=p.watched,
        title=p.title,
        channel_id=p.channel_id,
        channel_name=p.channel_name,
        channel_thumbnail=p.channel_thumbnail,
        thumbnail_url=p.thumbnail_url,
        published_at=p.published_at,
        view_count=p.view_count,
        like_count=p.like_count,
        is_short=p.is_short,
        score=p.score,
        created_at=watched_at,
        updated_at=watched_at,
    )
    db.add(h)
    await db.commit()
    return {"status": "ok", "restored": True}
