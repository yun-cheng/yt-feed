"""The Admin page's backend (the sync server's accounts, owner only) and
signing in to a sync server with Google. The sync server is a fake here; the
real one has its own tests in sync/test/."""

import hashlib
import json
import types

import httpx
import pytest

from app import runtime_config
from app.models import User
from app.routers import sync as sync_router


@pytest.fixture
def server(monkeypatch):
    """A sync server that records what reached it and answers from `replies`."""
    seen = []
    replies = {}

    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        seen.append({"method": request.method, "path": request.url.path, "auth": request.headers.get("authorization"), "body": body})
        reply = replies.get((request.method, request.url.path))
        if callable(reply):
            reply = reply(body)
        return reply or httpx.Response(404, json={"error": "not found"})

    def client(**kw):
        return httpx.AsyncClient(transport=httpx.MockTransport(handle), **kw)

    monkeypatch.setattr(sync_router, "httpx", types.SimpleNamespace(
        AsyncClient=client, HTTPError=httpx.HTTPError, Response=httpx.Response))
    return types.SimpleNamespace(seen=seen, replies=replies)


async def configure(client, **values):
    r = await client.put("/api/settings", json={"values": values})
    assert r.status_code == 200, r.text


async def test_the_admin_page_shows_only_once_the_admin_key_is_set(client, server):
    assert (await client.get("/api/sync/admin")).json() == {"enabled": False, "url": ""}
    await configure(client, sync_url="https://sync.example", sync_admin_key="adm_" + "x" * 30)
    assert (await client.get("/api/sync/admin")).json() == {"enabled": True, "url": "https://sync.example"}


async def test_only_the_owner_counts(db):
    owner = (await db.get(User, 1))
    other = User(name="Family", email="family@example.com", google_sub="g2", api_key="k2")
    db.add(other)
    await db.commit()
    assert await sync_router._is_owner(owner)
    assert not await sync_router._is_owner(other)
    assert not await sync_router._is_owner(None)


async def test_adding_a_friend_by_email_passes_the_admin_key_along(client, server):
    await configure(client, sync_url="https://sync.example/", sync_admin_key="adm_" + "x" * 30)
    server.replies[("POST", "/v1/admin/accounts")] = lambda b: httpx.Response(201, json={"id": "f", **b, "accounts": []})
    r = await client.post("/api/sync/accounts", json={"email": "friend@example.com", "ai_cap_usd": 3})
    assert r.status_code == 200
    assert server.seen[-1] == {"method": "POST", "path": "/v1/admin/accounts", "auth": "Bearer adm_" + "x" * 30,
                               "body": {"name": "", "email": "friend@example.com", "ai_cap_usd": 3}}
    assert "adm_" not in r.text  # the page never sees the admin key


async def test_a_wrong_admin_key_says_so(client, server):
    await configure(client, sync_url="https://sync.example", sync_admin_key="adm_" + "y" * 30)
    server.replies[("GET", "/v1/admin/accounts")] = httpx.Response(401, json={"error": "not the admin key"})
    r = await client.get("/api/sync/accounts")
    assert r.status_code == 403
    assert "doesn't accept this admin key" in r.json()["detail"]


async def test_signing_in_with_google_saves_this_macs_key(client, server):
    await configure(client, sync_url="https://sync.example")
    begun = {}

    def begin(body):
        begun.update(body)
        return httpx.Response(200, json={"login": "L1", "url": "https://accounts.google.com/o/oauth2/v2/auth?x=1"})

    signed_in = {"yet": False}

    def finish(body):
        assert hashlib.sha256(body["verifier"].encode()).hexdigest() == begun["challenge"]
        if not signed_in["yet"]:
            return httpx.Response(202, json={"pending": True})
        return httpx.Response(200, json={"key": "ytf_" + "k" * 43, "name": "friend@example.com", "email": "friend@example.com"})

    server.replies[("POST", "/v1/auth/google/begin")] = begin
    server.replies[("POST", "/v1/auth/google/finish")] = finish
    start = (await client.post("/api/sync/google/start")).json()
    assert start == {"login": "L1", "url": "https://accounts.google.com/o/oauth2/v2/auth?x=1"}
    assert (await client.post("/api/sync/google/finish", json={"login": "L1"})).json() == {"pending": True}
    signed_in["yet"] = True
    done = (await client.post("/api/sync/google/finish", json={"login": "L1"})).json()
    assert done == {"pending": False, "name": "friend@example.com", "email": "friend@example.com"}
    assert runtime_config.get("sync_key") == "ytf_" + "k" * 43
    # And the sign-in is used up.
    assert (await client.post("/api/sync/google/finish", json={"login": "L1"})).status_code == 404


async def test_an_email_not_on_the_list_is_told_so(client, server):
    await configure(client, sync_url="https://sync.example")
    server.replies[("POST", "/v1/auth/google/begin")] = httpx.Response(200, json={"login": "L2", "url": "u"})
    server.replies[("POST", "/v1/auth/google/finish")] = httpx.Response(
        403, json={"error": "stranger@example.com isn't on this sync server's list", "email": "stranger@example.com"})
    await client.post("/api/sync/google/start")
    r = await client.post("/api/sync/google/finish", json={"login": "L2"})
    assert r.status_code == 403
    # Which email, so the page can say who to ask to add it.
    assert r.json()["detail"]["not_listed"] == "stranger@example.com"
    assert "stranger@example.com isn't on" in r.json()["detail"]["text"]
    assert runtime_config.get("sync_key") == ""


async def test_sign_in_needs_the_servers_address(client, server, monkeypatch):
    from app.config import settings
    monkeypatch.setattr(settings, "sync_url", "")  # SYNC_URL= in .env: no default server
    r = await client.post("/api/sync/google/start")
    assert r.status_code == 400
