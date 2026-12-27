"""What has stopped working, for the notice at the top of the app.

The jobs behind the feed run unattended: the scan, sync, the backups. When one
fails it tries again by itself, and most failures are over before anyone would
care. This is where the ones that aren't get said, with since when and what
would mend it. The page words them (components/ProblemNotice.tsx); this decides
which there are.

Each: `{id, since, detail}`, `since` in epoch seconds. In memory, like the state
it reads: after a restart a problem that is still there comes back by itself.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select

from app import backup, sync, youtube_api, ytdl
from app.database import async_session
from app.models import Channel, User, UserChannel

# Sync tries every 20 seconds: a server restarting, or a Mac waking up before
# its Wi-Fi has, is over well before this.
SYNC_GRACE = 5 * 60
# Scans in a row that got nothing through, 15 minutes apart.
SCAN_FAILURES = 2
# How old your subscriptions get before a reminder. They come in when you ask
# (Connect YouTube) on an app with no YouTube sign-in of its own.
SUBSCRIPTIONS_DAYS = 14

_scan_failures = 0
_scan_since: float | None = None
_scan_blocked = False
_scan_error = ""


def scan_finished(started: float, channels: int, bot_checks_before: int = 0) -> None:
    """After a scan: whether anything at all came through."""
    global _scan_failures, _scan_since, _scan_blocked, _scan_error
    if not channels or (ytdl.last_ok() or 0) >= started:
        _scan_failures, _scan_since, _scan_blocked, _scan_error = 0, None, False, ""
        return
    scan_failed(started, ytdl.last_error(), blocked=ytdl.bot_checks() > bot_checks_before)


def scan_failed(started: float, error: str, *, blocked: bool = False) -> None:
    global _scan_failures, _scan_since, _scan_blocked, _scan_error
    _scan_failures += 1
    _scan_since = _scan_since or started
    _scan_blocked, _scan_error = blocked, error[:300]


def _scan() -> dict[str, Any] | None:
    if _scan_failures < SCAN_FAILURES or _scan_since is None:
        return None
    if (ytdl.last_ok() or 0) > _scan_since:  # the scan now running gets through
        return None
    return {"id": "scan_blocked" if _scan_blocked else "scan", "since": _scan_since, "detail": _scan_error}


def _sync() -> dict[str, Any] | None:
    s = sync.status
    if sync.configured() is None or s.failing_since is None:
        return None
    if s.refused:  # the key itself: waiting won't mend it
        return {"id": "sync_key", "since": s.failing_since, "detail": s.error}
    if time.time() - s.failing_since < SYNC_GRACE:
        return None
    return {"id": "sync", "since": s.failing_since, "detail": s.error}


def _backup() -> dict[str, Any] | None:
    if not backup.last_error or backup.last_error_at is None:
        return None
    return {"id": "library" if backup.last_error_damaged else "backup",
            "since": backup.last_error_at, "detail": backup.last_error}


def _recovered() -> dict[str, Any] | None:
    last = backup.last_restore()
    if not last or last.get("why") != "damaged":
        return None
    return {"id": "recovered", "since": last["at"], "detail": "", "made_at": last.get("made_at")}


def _youtube(fresh: bool) -> dict[str, Any] | None:
    s = youtube_api.youtube_credentials_status(force=fresh)
    return {"id": "youtube", "since": None, "detail": s["reason"]} if s["ok"] is False else None


async def _subscriptions() -> dict[str, Any] | None:
    async with async_session() as db:
        user = (await db.execute(select(User).order_by(User.id).limit(1))).scalar_one_or_none()
        if user is None:
            return None
        since = user.last_resync_at or user.created_at
        if since is None or (datetime.utcnow() - since).days < SUBSCRIPTIONS_DAYS:
            return None
        # Only for someone whose channels came from YouTube.
        theirs = await db.scalar(
            select(func.count()).select_from(UserChannel)
            .join(Channel, Channel.youtube_id == UserChannel.channel_id)
            .where(UserChannel.user_id == user.id, Channel.source == "subscription"))
        if not theirs:
            return None
        return {"id": "subscriptions", "since": since.replace(tzinfo=timezone.utc).timestamp(),
                "detail": "", "never": user.last_resync_at is None}


async def current(fresh: bool = False) -> list[dict[str, Any]]:
    """The ones there are now, the most serious first. `fresh` asks about the
    YouTube sign-in again rather than taking the last few minutes' answer."""
    youtube = await asyncio.to_thread(_youtube, fresh)  # it may refresh a token
    found = [_backup(), _recovered(), _sync(), _scan(), youtube]
    if youtube is None and sync.configured() is not None:
        found.append(await _subscriptions())
    found = [p for p in found if p]
    order = ("library", "recovered", "sync_key", "sync", "scan_blocked", "scan", "youtube", "backup", "subscriptions")
    return sorted(found, key=lambda p: order.index(p["id"]))
