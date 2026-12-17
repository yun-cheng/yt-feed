"""Window settings kept in the synced `user_settings` table, so a new Mac opens
the way you left the last one."""

import json

from app import app_settings


async def test_a_setting_is_kept_and_comes_back(client):
    assert (await client.get("/api/prefs")).json() == {}
    danmaku = json.dumps({"on": True, "opacity": 0.6})
    assert (await client.put("/api/prefs/ytfeed:danmaku", json={"value": danmaku})).status_code == 200
    assert (await client.put("/api/prefs/ytfeed:theme", json={"value": "light"})).status_code == 200
    assert (await client.put("/api/prefs/ytfeed:theme", json={"value": "dark"})).status_code == 200
    assert (await client.get("/api/prefs")).json() == {"ytfeed:danmaku": danmaku, "ytfeed:theme": "dark"}


async def test_forgetting_one_removes_it(client):
    await client.put("/api/prefs/ytfeed:lang", json={"value": "ja"})
    await client.put("/api/prefs/ytfeed:lang", json={"value": None})
    assert (await client.get("/api/prefs")).json() == {}


async def test_it_travels_with_sync(client):
    """Kept in user_settings, which sync carries, and which the settings page
    ignores: its own keys are a fixed list."""
    from app import sync
    conn = sync.connect()
    try:
        sync.install(conn)
        await client.put("/api/prefs/yt-feed-audio-v1", json={"value": '{"volume":40}'})
        queued = [r["k"] for r in conn.execute("SELECT k FROM sync_outbox WHERE tbl = 'user_settings'")]
    finally:
        sync.uninstall(conn)
        conn.close()
    assert queued == [json.dumps(["ui:yt-feed-audio-v1"])]
    assert "ui:yt-feed-audio-v1" not in await app_settings.all_values(1)


async def test_names_and_sizes_are_bounded(client):
    assert (await client.put("/api/prefs/Not A Name", json={"value": "x"})).status_code == 400
    assert (await client.put("/api/prefs/" + "a" * 61, json={"value": "x"})).status_code == 400
    assert (await client.put("/api/prefs/ytfeed:big", json={"value": "x" * 100_001})).status_code == 413


async def test_two_windows_saving_one_setting_at_once_both_succeed(client):
    import asyncio
    results = await asyncio.gather(*[
        client.put("/api/prefs/ytfeed:speed-badge", json={"value": str(i % 2)}) for i in range(8)
    ])
    assert all(r.status_code == 200 for r in results)
    assert (await client.get("/api/prefs")).json()["ytfeed:speed-badge"] in ("0", "1")
