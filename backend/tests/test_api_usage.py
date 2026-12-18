"""API usage endpoint and per-feature breakdowns (YouTube Data API + AI)."""

from datetime import datetime, timedelta, timezone

import pytest

from app import ai_usage, quota, users
from app.models import QuotaLedger, User


@pytest.mark.asyncio
async def test_youtube_quota_breakdown_and_percentages(client):
    await quota.record(60, category="feed_refresh")
    await quota.record(25, category="youtube_home")
    await quota.record(15, category="search")

    res = await client.get("/api/settings/usage")
    assert res.status_code == 200
    yt = res.json()["youtube"]
    assert yt["daily_limit"] == quota.DAILY_UNITS
    assert yt["today"]["units"] == 100
    assert yt["today"]["percent_of_limit"] == 1.0
    assert yt["today"]["breakdown"] == [
        {"category": "feed_refresh", "units": 60, "percent": 60.0},
        {"category": "youtube_home", "units": 25, "percent": 25.0},
        {"category": "search", "units": 15, "percent": 15.0},
    ]
    assert yt["last_7_days"]["units"] == 100
    assert len(yt["last_7_days"]["days"]) == 7
    assert yt["last_7_days"]["days"][-1]["units"] == 100


@pytest.mark.asyncio
async def test_youtube_legacy_rows_without_breakdown_fall_into_other(client, db):
    today = quota.quota_day()
    db.add(QuotaLedger(quota_day=today, units=50, archive_units=20, breakdown="{}"))
    await db.commit()

    res = await client.get("/api/settings/usage")
    assert res.status_code == 200
    bd = res.json()["youtube"]["today"]["breakdown"]
    assert bd == [
        {"category": "other", "units": 30, "percent": 60.0},
        {"category": "archive", "units": 20, "percent": 40.0},
    ]


@pytest.mark.asyncio
async def test_ai_usage_breakdown_by_feature_and_multi_day(client, monkeypatch):
    # Record two features today via sync and async paths.
    ai_usage.record_sync(
        "captions",
        {"prompt_tokens": 2000, "completion_tokens": 1000, "total_tokens": 3000, "cost": 0.0012},
    )
    await ai_usage.record(
        "summaries",
        {"prompt_tokens": 800, "completion_tokens": 200, "total_tokens": 1000, "cost": 0.0004},
    )

    # Record yesterday too to verify 7-day aggregation stays distinct from today.
    yesterday = (datetime.now(timezone.utc) - timedelta(days=1)).date().isoformat()
    monkeypatch.setattr(ai_usage, "usage_day", lambda now=None: yesterday)
    ai_usage.record_sync(
        "ask",
        {"prompt_tokens": 3000, "completion_tokens": 1000, "total_tokens": 4000, "cost": 0.0020},
    )
    monkeypatch.undo()

    res = await client.get("/api/settings/usage")
    assert res.status_code == 200
    ai = res.json()["ai"]
    assert ai["today"]["calls"] == 2
    assert ai["today"]["total_tokens"] == 4000
    assert ai["today"]["breakdown"] == [
        {
            "feature": "captions",
            "calls": 1,
            "prompt_tokens": 2000,
            "completion_tokens": 1000,
            "total_tokens": 3000,
            "cost_usd": 0.0012,
            "percent": 75.0,
        },
        {
            "feature": "summaries",
            "calls": 1,
            "prompt_tokens": 800,
            "completion_tokens": 200,
            "total_tokens": 1000,
            "cost_usd": 0.0004,
            "percent": 25.0,
        },
    ]
    assert ai["last_7_days"]["calls"] == 3
    assert ai["last_7_days"]["total_tokens"] == 8000
    assert [b["feature"] for b in ai["last_7_days"]["breakdown"]] == ["ask", "captions", "summaries"]
    assert [b["percent"] for b in ai["last_7_days"]["breakdown"]] == [50.0, 37.5, 12.5]


@pytest.mark.no_seeded_user
@pytest.mark.asyncio
async def test_usage_endpoint_is_owner_only(client, db):
    owner = await users.ensure_local_user(db)
    guest = User(google_sub="sub-guest-usage", email="guest@example.test", api_key=users.new_api_key())
    db.add(guest)
    await db.commit()

    ok = await client.get("/api/settings/usage", headers={"Authorization": f"Bearer {owner.api_key}"})
    assert ok.status_code == 200

    denied = await client.get("/api/settings/usage", headers={"Authorization": f"Bearer {guest.api_key}"})
    assert denied.status_code == 403
