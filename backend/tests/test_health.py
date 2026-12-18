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


async def test_desktop_open_requires_mac_app(client):
    r = await client.post("/api/desktop/open", json={"video_id": "jNQXAC9IVRw"})
    assert r.status_code == 404


async def test_desktop_open_validates_video_id(client, monkeypatch):
    monkeypatch.setattr(settings, "ytfeed_desktop", True)
    monkeypatch.setattr(settings, "ytfeed_desktop_open_url", "http://127.0.0.1:1/open")
    r = await client.post("/api/desktop/open", json={"video_id": "../../api"})
    assert r.status_code == 422


async def test_desktop_open_forwards_validated_link(client, monkeypatch):
    import httpx
    from app import main as main_mod

    sent = {}

    class DummyClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def post(self, url, json=None, headers=None):
            sent.update(url=url, json=json, headers=headers)
            return httpx.Response(200, json={"opened": True})

    monkeypatch.setattr(settings, "ytfeed_desktop", True)
    monkeypatch.setattr(settings, "ytfeed_desktop_open_url", "http://127.0.0.1:49999/open")
    monkeypatch.setattr(settings, "ytfeed_desktop_open_token", "tok123")
    monkeypatch.setattr(main_mod.httpx, "AsyncClient", DummyClient)

    r = await client.post("/api/desktop/open", json={"video_id": "jNQXAC9IVRw", "t": 42})
    assert r.status_code == 200
    assert r.json() == {"opened": True}
    assert sent == {
        "url": "http://127.0.0.1:49999/open",
        "json": {"url": "ytfeed://watch/jNQXAC9IVRw?t=42"},
        "headers": {"X-YTFeed-Token": "tok123"},
    }
