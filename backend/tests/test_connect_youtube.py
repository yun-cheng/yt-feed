"""Connect YouTube through the sync server: a Mac with no Google client of its
own borrows its person's one-hour YouTube permission, in memory only."""

import asyncio
import json

import httpx
import pytest

from app import auth_google, main, youtube_api
from app.routers import sync as sync_router


@pytest.fixture(autouse=True)
def no_token_file(tmp_path, monkeypatch):
    monkeypatch.setattr(youtube_api, "_TOKEN_PATHS", [str(tmp_path / "none.json")])
    monkeypatch.setattr(auth_google, "TOKEN_PATH", str(tmp_path / "none.json"))
    monkeypatch.setattr(youtube_api, "_lent", None)
    monkeypatch.setattr(youtube_api, "_cred_check", None)
    sync_router._LINKS.clear()
    sync_router._BRINGING.clear()
    sync_router._BRINGING.update(state="idle")
    yield tmp_path


def test_a_lent_token_is_used_while_it_lasts_and_never_saved(no_token_file):
    assert youtube_api.youtube_credentials_status(force=True)["ok"] is None
    youtube_api.lend_token("ya29.lent", 3600)
    assert youtube_api._get_creds().token == "ya29.lent"
    assert auth_google._get_token().token == "ya29.lent"
    assert youtube_api.youtube_credentials_status(force=True)["ok"] is True
    assert list(no_token_file.iterdir()) == []
    # Run out: back to how it was, "not connected" rather than "broken".
    youtube_api.lend_token("ya29.lent", 0)
    with pytest.raises(FileNotFoundError):
        youtube_api._get_creds()
    assert auth_google._get_token() is None
    assert youtube_api.youtube_credentials_status(force=True)["ok"] is None


def test_a_token_file_comes_first(no_token_file, monkeypatch):
    path = no_token_file / "token.json"
    path.write_text(json.dumps({"token": "ya29.file", "refresh_token": "r", "client_id": "c", "client_secret": "s",
                                "expiry": "2099-01-01T00:00:00Z"}))
    monkeypatch.setattr(youtube_api, "_TOKEN_PATHS", [str(path)])
    youtube_api.lend_token("ya29.lent", 3600)
    assert youtube_api._get_creds().token == "ya29.file"


class Server:
    """The sync server's side, as routers/sync.py asks for it."""

    def __init__(self):
        self.answers = [httpx.Response(202, json={"pending": True}),
                        httpx.Response(200, json={"token": "ya29.friend", "expires_in": 3500})]

    async def __call__(self, method, path):
        if method == "POST":
            assert path == "/v1/youtube/link"
            return httpx.Response(200, json={"link": "L1", "url": "https://accounts.google.com/o/oauth2/v2/auth?x"})
        assert path == "/v1/youtube/link/L1"
        return self.answers.pop(0)


async def wait_until_done():
    for _ in range(200):
        if sync_router._BRINGING.get("state") != "importing":
            return
        await asyncio.sleep(0.01)


async def test_connecting_lends_the_token_and_brings_in_subscriptions(client, monkeypatch):
    monkeypatch.setattr(sync_router, "_keyed", Server())
    seen = {}

    async def resync(user_id, out=None):
        seen["token"] = youtube_api._get_creds().token
        out.update(live_subscriptions=120, added_channels=7)
        return True
    monkeypatch.setattr(main, "_run_resync", resync)

    started = (await client.post("/api/sync/youtube/start")).json()
    assert started["url"].startswith("https://accounts.google.com/")
    assert (await client.post("/api/sync/youtube/finish", json={"login": "L1"})).json() == {"pending": True}
    assert (await client.post("/api/sync/youtube/finish", json={"login": "L1"})).json() == {"pending": False}
    await wait_until_done()
    status = (await client.get("/api/sync/youtube/status")).json()
    assert (status["state"], status["subscriptions"], status["added"]) == ("done", 120, 7)
    assert status["connected_until"]
    assert seen["token"] == "ya29.friend"
    # Collected once: the same id again is gone.
    assert (await client.post("/api/sync/youtube/finish", json={"login": "L1"})).status_code == 404


async def test_a_large_removal_is_left_undone_and_said(client, monkeypatch):
    server = Server()
    server.answers.pop(0)
    monkeypatch.setattr(sync_router, "_keyed", server)

    async def resync(user_id, out=None):
        out["aborted"] = 40
        return False
    monkeypatch.setattr(main, "_run_resync", resync)
    await client.post("/api/sync/youtube/start")
    await client.post("/api/sync/youtube/finish", json={"login": "L1"})
    await wait_until_done()
    status = (await client.get("/api/sync/youtube/status")).json()
    assert status["state"] == "failed" and "40 channels" in status["error"]


async def test_youtube_left_unticked_says_what_to_do(client, monkeypatch):
    server = Server()
    server.answers = [httpx.Response(403, json={"error": "no_youtube"})]
    monkeypatch.setattr(sync_router, "_keyed", server)
    await client.post("/api/sync/youtube/start")
    res = await client.post("/api/sync/youtube/finish", json={"login": "L1"})
    assert res.status_code == 403
    assert "ticked" in res.json()["detail"]
    assert youtube_api.lent_token() is None


async def test_it_needs_a_sync_server(client):
    res = await client.post("/api/sync/youtube/start")
    assert res.status_code == 400
    assert "sync server" in res.json()["detail"]
