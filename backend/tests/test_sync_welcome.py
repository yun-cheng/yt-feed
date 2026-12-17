"""The Mac app's welcome screen (sign in to a sync server before using it) and
the default sync server it starts with."""

import pytest

from app import runtime_config
from app.config import DEFAULT_SYNC_URL, settings


@pytest.fixture
def desktop(monkeypatch):
    monkeypatch.setattr(settings, "ytfeed_desktop", True)
    monkeypatch.setattr(settings, "sync_url", DEFAULT_SYNC_URL)


async def test_the_mac_app_opens_on_it_with_the_default_server(client, desktop):
    assert (await client.get("/api/sync/welcome")).json() == {"show": True, "url": DEFAULT_SYNC_URL}


async def test_it_offers_the_address_already_set(client, desktop):
    await client.put("/api/settings", json={"values": {"sync_url": "https://mine.example"}})
    assert (await client.get("/api/sync/welcome")).json() == {"show": True, "url": "https://mine.example"}


async def test_once_connected_it_never_shows(client, desktop):
    await client.put("/api/settings", json={"values": {"sync_key": "ytf_" + "k" * 43}})
    assert (await client.get("/api/sync/welcome")).json() == {"show": False, "url": ""}


async def test_the_web_app_never_shows_it(client, monkeypatch):
    monkeypatch.setattr(settings, "ytfeed_desktop", False)
    assert (await client.get("/api/sync/welcome")).json()["show"] is False


async def test_it_can_be_turned_off(client, desktop, monkeypatch):
    # SYNC_REQUIRED=0, as the desktop smoke test runs.
    monkeypatch.setattr(settings, "sync_required", False)
    assert (await client.get("/api/sync/welcome")).json()["show"] is False


async def test_settings_call_the_built_in_server_the_default(client, monkeypatch):
    monkeypatch.setattr(settings, "sync_url", DEFAULT_SYNC_URL)
    view = (await client.get("/api/settings")).json()["values"]["sync_url"]
    assert view["set"] and view["default"] and not view["from_env"]
    # Saving another address replaces it, and it's no longer the default.
    await client.put("/api/settings", json={"values": {"sync_url": "https://mine.example"}})
    view = (await client.get("/api/settings")).json()["values"]["sync_url"]
    assert view["set"] and not view["default"] and not view["from_env"]
    assert runtime_config.get("sync_url") == "https://mine.example"


async def test_an_address_in_the_environment_is_from_env(client, monkeypatch):
    monkeypatch.setattr(settings, "sync_url", "https://env.example")
    view = (await client.get("/api/settings")).json()["values"]["sync_url"]
    assert view["from_env"] and not view["default"]


async def test_the_status_says_when_a_round_last_finished(client, monkeypatch):
    """The welcome screen waits for it before opening the app, which reads your
    presets and playlists once: opened sooner, they showed empty."""
    from app import sync
    monkeypatch.setattr(sync.status, "last_ok", None)
    assert (await client.get("/api/sync/status")).json()["last_ok"] is None
    monkeypatch.setattr(sync.status, "last_ok", 1797500000.5)
    assert (await client.get("/api/sync/status")).json()["last_ok"] == 1797500000.5
