"""Tests for two-way video likes & dislikes (`routers/likes.py`)."""

from __future__ import annotations

import pytest

from app import app_settings, youtube_api
from app.routers import imported, likes as likes_router


@pytest.fixture(autouse=True)
def _reset_likes_state(monkeypatch):
    likes_router._sync_requested.clear()
    likes_router._last_error.clear()
    likes_router._last_pull_at.clear()
    monkeypatch.setattr(youtube_api, "batch_fetch_video_stats", lambda ids: {})

    async def _noop_avatars(rows, db):
        return None

    monkeypatch.setattr(imported, "fill_channel_avatars", _noop_avatars)


async def test_set_list_and_clear_rating(client):
    vid = "dQw4w9WgXcQ"
    r = await client.put(
        f"/api/likes/{vid}",
        json={"rating": "like", "title": "Never Gonna", "channel_id": "UC1", "channel_name": "Rick"},
    )
    assert r.status_code == 200
    assert r.json()["rating"] == "like"
    assert r.json()["item"]["title"] == "Never Gonna"

    listed = (await client.get("/api/likes")).json()
    assert [x["youtube_id"] for x in listed] == [vid]

    rmap = (await client.get("/api/likes/map")).json()["ratings"]
    assert rmap == {vid: "like"}

    # Dislike removes it from the Liked list but keeps it in the ratings map.
    r2 = await client.put(f"/api/likes/{vid}", json={"rating": "dislike"})
    assert r2.status_code == 200
    assert (await client.get("/api/likes")).json() == []
    assert (await client.get("/api/likes/map")).json()["ratings"] == {vid: "dislike"}

    # Clearing removes it from both.
    r3 = await client.put(f"/api/likes/{vid}", json={"rating": "none"})
    assert r3.status_code == 200
    assert (await client.get("/api/likes/map")).json()["ratings"] == {}


async def test_writeback_pending_and_ack(client):
    vid = "abc12345678"
    await client.put(f"/api/likes/{vid}", json={"rating": "like", "title": "Clip"})

    pending = (await client.get("/api/likes/writeback/pending")).json()
    assert pending["enabled"] is True
    assert [i["youtube_id"] for i in pending["items"]] == [vid]
    assert pending["items"][0]["rating"] == "like"

    ack = (await client.post("/api/likes/writeback/ack", json={
        "items": [{"youtube_id": vid, "rating": "like", "ok": True}],
    })).json()
    assert ack["acked"] == 1

    pending2 = (await client.get("/api/likes/writeback/pending")).json()
    assert pending2["items"] == []

    # Unliking later re-queues `none` for writeback (`removelike`).
    await client.put(f"/api/likes/{vid}", json={"rating": "none"})
    pending3 = (await client.get("/api/likes/writeback/pending")).json()
    assert pending3["items"][0]["rating"] == "none"

    # Stale ack (rating='like' when local is now 'none') does not clear pending.
    ack_stale = (await client.post("/api/likes/writeback/ack", json={
        "items": [{"youtube_id": vid, "rating": "like", "ok": True}],
    })).json()
    assert ack_stale["acked"] == 0
    assert len((await client.get("/api/likes/writeback/pending")).json()["items"]) == 1


async def test_two_way_sync_from_youtube_preserves_unsynced_local_changes(client):
    v1 = "11111111111"
    v2 = "22222222222"
    v3 = "33333333333"

    # Initial pull from YouTube LL brings in v1 and v2 already marked synced.
    res = (await client.post("/api/likes/sync", json={
        "complete": True,
        "videos": [
            {"youtube_id": v1, "title": "First"},
            {"youtube_id": v2, "title": "Second"},
        ],
    })).json()
    assert res["status"] == "ok"
    assert res["count"] == 2
    assert [x["youtube_id"] for x in (await client.get("/api/likes")).json()] == [v1, v2]
    # Pulled items do not re-queue for writeback.
    assert (await client.get("/api/likes/writeback/pending")).json()["items"] == []

    # User unlikes v1 locally (unsynced local change).
    await client.put(f"/api/likes/{v1}", json={"rating": "none"})

    # Another YouTube pull happens before writeback finishes — still contains v1,
    # drops v2 (unliked on phone), and adds v3 (liked on phone).
    await client.post("/api/likes/sync", json={
        "complete": True,
        "videos": [
            {"youtube_id": v3, "title": "From phone"},
            {"youtube_id": v1, "title": "First"},
        ],
    })
    liked_ids = [x["youtube_id"] for x in (await client.get("/api/likes")).json()]
    # v1 stays unliked locally (unsynced local change wins), v2 removed, v3 added!
    assert liked_ids == [v3]


async def test_sync_disabled_respects_setting(client):
    r = await client.put("/api/settings", json={"values": {"youtube_likes_sync": False}})
    assert r.status_code == 200
    await client.put("/api/likes/11111111111", json={"rating": "like", "title": "A"})

    pending = (await client.get("/api/likes/writeback/pending")).json()
    assert pending["enabled"] is False
    assert pending["items"] == []

    sync_res = (await client.post("/api/likes/sync", json={
        "complete": True,
        "videos": [{"youtube_id": "22222222222", "title": "B"}],
    })).json()
    assert sync_res["status"] == "off"
