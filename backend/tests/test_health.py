"""/api/health: up or not, and whether this is the Mac app's backend.

The browser extension reads `desktop` to decide how "open in YT Feed" opens a
video: a ytfeed:// link that brings the Mac app forward, or a browser tab.
"""

from app.config import settings


async def test_a_backend_says_it_is_up(client):
    r = await client.get("/api/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "desktop": False}


async def test_the_mac_apps_backend_says_so(client, monkeypatch):
    monkeypatch.setattr(settings, "ytfeed_desktop", True)
    assert (await client.get("/api/health")).json()["desktop"] is True
