"""
The YouTube Data API quota, as a thing we can budget against.

`youtube_api` counts units in memory as it spends them, which is enough to print
at the end of a run but useless as a budget: it zeroes on every process restart,
so a crash mid-sweep would look like a fresh allowance. This module persists the
spend per **quota-day** and answers the only question the archive fill needs —
"how much may I spend right now?".

Two things are easy to get wrong here and both are load-bearing:

- **The day boundary is midnight US/Pacific**, not UTC and not local. Get it
  wrong and you either throw away hours of allowance or blow through the reset.
- **The archive is subordinate.** Keeping the feed fresh (stats for new videos,
  the stale refresh) always outranks fetching a channel's back catalogue, so the
  archive gets a cap of its own AND has to leave a reserve untouched for the
  essential work that hasn't run yet today.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import select

from app.database import async_session
from app.models import QuotaLedger

# YouTube resets the quota at midnight Pacific.
PACIFIC = ZoneInfo("America/Los_Angeles")

# A default Data API project allowance. Not discoverable through the API, so
# it's a constant we budget conservatively against rather than a measurement.
DAILY_UNITS = 10_000

# The archive fill may spend at most this share of a day's allowance...
ARCHIVE_SHARE = 0.25

# ...and must always leave this much untouched, whatever its own cap says, so
# the evening's stale-stats refresh never finds the cupboard bare. Measured at
# ~335 units/day of essential work, so this is roughly triple the headroom.
ESSENTIAL_RESERVE = 1_000

CATEGORIES = (
    "feed_refresh",
    "archive",
    "youtube_home",
    "search",
    "playlists",
    "channels",
    "other",
)


def quota_day(now: datetime | None = None) -> str:
    """The YouTube quota-day a moment belongs to, as an ISO date string."""
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return now.astimezone(PACIFIC).date().isoformat()


def next_reset_utc(now: datetime | None = None) -> datetime:
    """Next midnight US/Pacific expressed in UTC."""
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    pac = now.astimezone(PACIFIC)
    next_midnight = datetime(
        pac.year, pac.month, pac.day, tzinfo=PACIFIC
    ) + timedelta(days=1)
    return next_midnight.astimezone(timezone.utc)


def _parse_breakdown(raw: str | None) -> dict[str, int]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    if not isinstance(parsed, dict):
        return {}
    out: dict[str, int] = {}
    for k, v in parsed.items():
        if isinstance(k, str) and isinstance(v, (int, float)) and v > 0:
            out[k] = int(v)
    return out


def _format_breakdown(counts: dict[str, int], total: int) -> list[dict]:
    """Turn a {category: units} map into sorted items with percentages."""
    merged = {k: v for k, v in counts.items() if v > 0}
    tracked = sum(merged.values())
    if total > tracked:
        merged["other"] = merged.get("other", 0) + (total - tracked)
    denom = sum(merged.values())
    if denom <= 0:
        return []
    items = [
        {
            "category": cat,
            "units": units,
            "percent": round((units / denom) * 100, 1),
        }
        for cat, units in merged.items()
    ]
    items.sort(key=lambda x: (-x["units"], x["category"]))
    return items


async def record(
    units: int,
    *,
    archive: bool = False,
    category: str | None = None,
    db=None,
) -> None:
    """Add units to today's ledger. `archive` also charges the archive's cap.

    Pass `db` when already inside an open write transaction so SQLite never
    deadlocks on a second writer session.
    """
    if units <= 0:
        return
    cat = category or ("archive" if archive else "other")
    if cat not in CATEGORIES:
        cat = "other"
    day = quota_day()

    async def _write(session) -> None:
        row = (await session.execute(
            select(QuotaLedger).where(QuotaLedger.quota_day == day)
        )).scalar_one_or_none()
        if row is None:
            row = QuotaLedger(quota_day=day, units=0, archive_units=0, breakdown="{}")
            session.add(row)
        row.units = (row.units or 0) + units
        if archive:
            row.archive_units = (row.archive_units or 0) + units
        bd = _parse_breakdown(row.breakdown)
        bd[cat] = bd.get(cat, 0) + units
        row.breakdown = json.dumps(bd)

    if db is not None:
        await _write(db)
        return
    async with async_session() as session:
        await _write(session)
        await session.commit()


async def spent_today() -> tuple[int, int]:
    """(total units, archive units) spent in the current quota-day."""
    async with async_session() as session:
        row = (await session.execute(
            select(QuotaLedger).where(QuotaLedger.quota_day == quota_day())
        )).scalar_one_or_none()
    return (row.units or 0, row.archive_units or 0) if row else (0, 0)


async def archive_budget() -> int:
    """Units the archive fill may still spend today. Never negative."""
    total, archive = await spent_today()
    own_cap = int(DAILY_UNITS * ARCHIVE_SHARE) - archive
    day_left = DAILY_UNITS - ESSENTIAL_RESERVE - total
    return max(0, min(own_cap, day_left))


async def summary(days: int = 7) -> dict:
    """Today's and recent days' YouTube Data API usage with category breakdown."""
    from app import youtube_api

    now = datetime.now(timezone.utc)
    today_date = now.astimezone(PACIFIC).date()
    day_keys = [
        (today_date - timedelta(days=offset)).isoformat()
        for offset in range(days - 1, -1, -1)
    ]
    today_key = day_keys[-1]

    async with async_session() as session:
        rows = (await session.execute(
            select(QuotaLedger).where(QuotaLedger.quota_day.in_(day_keys))
        )).scalars().all()
    by_day = {r.quota_day: r for r in rows}

    today_row = by_day.get(today_key)
    today_units = (today_row.units or 0) if today_row else 0
    today_archive = (today_row.archive_units or 0) if today_row else 0
    today_bd = _parse_breakdown(today_row.breakdown) if today_row else {}
    if today_archive > 0 and "archive" not in today_bd and not today_bd:
        today_bd["archive"] = today_archive

    total_7d = 0
    agg_bd: dict[str, int] = {}
    daily_series = []
    for d in day_keys:
        r = by_day.get(d)
        u = (r.units or 0) if r else 0
        au = (r.archive_units or 0) if r else 0
        total_7d += u
        daily_series.append({"day": d, "units": u, "archive_units": au})
        if r:
            bd = _parse_breakdown(r.breakdown)
            if au > 0 and "archive" not in bd and not bd:
                bd["archive"] = au
            tracked = sum(bd.values())
            for k, v in bd.items():
                agg_bd[k] = agg_bd.get(k, 0) + v
            if u > tracked:
                agg_bd["other"] = agg_bd.get("other", 0) + (u - tracked)

    return {
        "daily_limit": DAILY_UNITS,
        "archive_cap": int(DAILY_UNITS * ARCHIVE_SHARE),
        "essential_reserve": ESSENTIAL_RESERVE,
        "quota_day": today_key,
        "resets_at": next_reset_utc(now).isoformat(),
        "source": youtube_api.quota_source(),
        "today": {
            "units": today_units,
            "archive_units": today_archive,
            "percent_of_limit": round((today_units / DAILY_UNITS) * 100, 1),
            "breakdown": _format_breakdown(today_bd, today_units),
        },
        "last_7_days": {
            "units": total_7d,
            "breakdown": _format_breakdown(agg_bd, total_7d),
            "days": daily_series,
        },
    }
