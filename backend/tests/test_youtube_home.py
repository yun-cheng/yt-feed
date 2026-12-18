"""YouTube Home sync: storing, enriching, replacing and isolating homepage feeds."""

from datetime import datetime, timedelta

import pytest

from app import users, youtube_api
from app.models import Channel, User, Video
from app.routers import imported, youtube_home


@pytest.fixture(autouse=True)
def stub_network(monkeypatch):
    """Keep stats and avatar lookups off the network by default."""
    monkeypatch.setattr(youtube_api, "batch_fetch_video_stats", lambda ids: {})
    monkeypatch.setattr(youtube_api, "take_quota_delta", lambda: 0)
    monkeypatch.setattr(imported, "fetch_channel_avatars", lambda ids: {})
    youtube_home._refresh_requested.clear()
    youtube_home._last_error.clear()
    yield
    youtube_home._refresh_requested.clear()
    youtube_home._last_error.clear()


async def test_empty_before_first_sync(client):
    res = await client.get("/api/youtube-home")
    assert res.status_code == 200
    assert res.json() == {
        "videos": [],
        "synced_at": None,
        "refresh_requested_at": None,
        "last_error": None,
    }


async def test_sync_preserves_order_deduplicates_and_enriches(client, db, monkeypatch):
    # One video already known in the local catalog.
    db.add(Channel(youtube_id="UCknown111", title="Known Chan", thumbnail_url="https://img/known.jpg"))
    db.add(Video(
        youtube_id="aaaaaaaaaaa",
        channel_id="UCknown111",
        title="Catalog Title",
        thumbnail_url="https://img/a.jpg",
        published_at=datetime.utcnow() - timedelta(days=1),
        duration_seconds=300,
        view_count=12000,
        like_count=800,
    ))
    await db.commit()

    # The second video is enriched by the batch stats lookup.
    pub = datetime(2026, 12, 10, 12, 0, 0)
    monkeypatch.setattr(youtube_api, "batch_fetch_video_stats", lambda ids: {
        "bbbbbbbbbbb": {
            "title": "Localized Full Title",
            "channel_id": "UCext222",
            "channel_name": "External Chan",
            "view_count": 50000,
            "like_count": 3200,
            "published_at": pub,
            "duration_seconds": 615,
            "thumbnail_url": "https://img/b.jpg",
        },
        "eeeeeeeeeee": {
            "title": "Fallback API Title",
        },
    })
    monkeypatch.setattr(imported, "fetch_channel_avatars", lambda ids: {
        "UCext222": "https://img/ext-avatar.jpg",
    })

    res = await client.post("/api/youtube-home", json={
        "videos": [
            {"youtube_id": "not-valid"},
            {"youtube_id": "bbbbbbbbbbb", "title": "User Language Title"},
            {"youtube_id": "aaaaaaaaaaa", "title": "Page Title"},
            {"youtube_id": "bbbbbbbbbbb", "title": "Duplicate"},
            {"youtube_id": "ccccccccccc", "title": "Short Clip", "is_short": True},
            {"youtube_id": "eeeeeeeeeee", "title": ""},
        ],
    })
    assert res.status_code == 200
    body = res.json()
    assert body["count"] == 4
    assert body["synced_at"]

    got = (await client.get("/api/youtube-home")).json()
    assert got["synced_at"] == body["synced_at"]
    vids = got["videos"]
    assert [v["youtube_id"] for v in vids] == ["bbbbbbbbbbb", "aaaaaaaaaaa", "ccccccccccc", "eeeeeeeeeee"]

    b, a, c, e = vids
    assert b["title"] == "User Language Title"
    assert b["channel_id"] == "UCext222"
    assert b["channel_name"] == "External Chan"
    assert b["channel_thumbnail"] == "https://img/ext-avatar.jpg"
    assert b["view_count"] == 50000
    assert b["like_count"] == 3200
    assert b["duration_seconds"] == 615
    assert b["published_at"] == pub.isoformat()
    assert b["score"] > 0

    assert a["title"] == "Page Title"
    assert a["channel_name"] == "Known Chan"
    assert a["channel_thumbnail"] == "https://img/known.jpg"
    assert a["view_count"] == 12000

    assert c["is_short"] is True
    assert c["thumbnail_url"] == "https://i.ytimg.com/vi/ccccccccccc/hqdefault.jpg"
    assert e["title"] == "Fallback API Title"


async def test_resync_replaces_list_and_keeps_cached_stats(client, monkeypatch):
    pub = datetime(2026, 12, 15, 8, 0, 0)
    monkeypatch.setattr(youtube_api, "batch_fetch_video_stats", lambda ids: {
        "aaaaaaaaaaa": {
            "title": "Video A",
            "channel_id": "UC1",
            "channel_name": "Chan 1",
            "view_count": 9000,
            "like_count": 400,
            "published_at": pub,
            "duration_seconds": 180,
            "thumbnail_url": "https://img/a.jpg",
        },
    })
    await client.post("/api/youtube-home", json={
        "videos": [{"youtube_id": "aaaaaaaaaaa"}, {"youtube_id": "ddddddddddd", "title": "Old"}],
    })

    # Second sync: stats API returns nothing (simulating 1-hour cache skip).
    monkeypatch.setattr(youtube_api, "batch_fetch_video_stats", lambda ids: {})
    res = await client.post("/api/youtube-home", json={
        "videos": [{"youtube_id": "aaaaaaaaaaa", "title": "Video A"}],
    })
    assert res.status_code == 200
    vids = (await client.get("/api/youtube-home")).json()["videos"]
    assert [v["youtube_id"] for v in vids] == ["aaaaaaaaaaa"]
    assert vids[0]["view_count"] == 9000
    assert vids[0]["like_count"] == 400
    assert vids[0]["published_at"] == pub.isoformat()


async def test_empty_sync_rejected_without_wiping_existing_feed(client):
    await client.post("/api/youtube-home", json={
        "videos": [{"youtube_id": "aaaaaaaaaaa", "title": "Keep Me"}],
    })
    res = await client.post("/api/youtube-home", json={"videos": [{"youtube_id": "bad"}]})
    assert res.status_code == 400

    vids = (await client.get("/api/youtube-home")).json()["videos"]
    assert [v["youtube_id"] for v in vids] == ["aaaaaaaaaaa"]


async def test_refresh_request_lifecycle(client):
    assert (await client.get("/api/youtube-home/refresh-status")).json()["pending"] is False

    req = await client.post("/api/youtube-home/refresh-request")
    assert req.status_code == 200
    assert req.json()["requested_at"]

    status = (await client.get("/api/youtube-home/refresh-status")).json()
    assert status["pending"] is True

    await client.post("/api/youtube-home", json={
        "videos": [{"youtube_id": "aaaaaaaaaaa", "title": "Fresh"}],
    })
    assert (await client.get("/api/youtube-home/refresh-status")).json()["pending"] is False


async def test_sync_error_reporting_and_clearing(client):
    await client.post("/api/youtube-home/refresh-request")
    err = await client.post("/api/youtube-home/sync-error", json={
        "error": "Sign in to YouTube in Chrome to sync YouTube Home.",
    })
    assert err.status_code == 200
    assert (await client.get("/api/youtube-home/refresh-status")).json()["pending"] is False
    assert (await client.get("/api/youtube-home")).json()["last_error"] == (
        "Sign in to YouTube in Chrome to sync YouTube Home."
    )

    # A new refresh request clears the previous error.
    await client.post("/api/youtube-home/refresh-request")
    assert (await client.get("/api/youtube-home")).json()["last_error"] is None


@pytest.mark.no_seeded_user
async def test_youtube_home_is_isolated_per_user(client, db):
    me = await users.ensure_local_user(db)
    them = User(google_sub="sub-home-2", email="other@example.test", api_key=users.new_api_key())
    db.add(them)
    await db.commit()
    mine = {"Authorization": f"Bearer {me.api_key}"}
    theirs = {"Authorization": f"Bearer {them.api_key}"}

    await client.post("/api/youtube-home", headers=mine, json={
        "videos": [{"youtube_id": "aaaaaaaaaaa", "title": "Mine"}],
    })
    await client.post("/api/youtube-home/refresh-request", headers=mine)

    assert len((await client.get("/api/youtube-home", headers=mine)).json()["videos"]) == 1
    assert (await client.get("/api/youtube-home", headers=theirs)).json()["videos"] == []
    assert (await client.get("/api/youtube-home/refresh-status", headers=theirs)).json()["pending"] is False
