"""Sync with your other Macs: how it's going, a round on demand (app/sync.py),
signing in to a friend's sync server with Google, and the Admin page's
management of your own server's accounts."""

import asyncio
import hashlib
import os
import re
import secrets
import time

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app import auth, runtime_config, sync
from app.models import User

router = APIRouter(prefix="/sync")

_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _validate_account_id(account_id: str) -> str:
    if not _ACCOUNT_ID_RE.match(account_id or ""):
        raise HTTPException(400, "Invalid account id.")
    return account_id


@router.get("/status")
async def sync_status():
    """The settings page's live line under the sync key. Says whether it works,
    never what the key is."""
    # `last_ok` lets the welcome screen wait for the first round after signing in
    # before it opens the app, which reads its lists once.
    return {"on": sync.configured() is not None, "text": sync.status_text(), "last_ok": sync.status.last_ok}


@router.post("/now")
async def sync_now(request: Request, user: User | None = Depends(auth.user_or_sole)):
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not sync.configured():
        raise HTTPException(400, "Sync isn't set up.")
    try:
        await asyncio.to_thread(sync.sync_now)
    except Exception:  # noqa: BLE001 — the status line says what went wrong
        pass
    return {"ok": not sync.status.error, "text": sync.status_text()}


@router.get("/welcome")
async def welcome(user: User | None = Depends(auth.user_or_sole)):
    """Whether the Mac app should open on the welcome screen: it isn't connected
    to a sync server yet, and you're the one who'd set that up. The web app,
    which a household or a server runs, never shows it. `url` fills the
    screen's address field: the default server's, or whatever's set."""
    from app.config import settings

    show = (settings.ytfeed_desktop and settings.sync_required
            and sync.configured() is None and await auth.is_owner(user))
    return {"show": bool(show), "url": runtime_config.get("sync_url").strip() if show else ""}


# ── Managing the sync server's accounts (the Admin page) ─────────────
#
# Passed through to the server with the admin key, which stays here: the page
# never sees it, as it never sees any key. Only the app's owner, the first
# account, gets past `_admin`, the reads included, since they show who has
# access and what they spent: on a household server the admin key is the
# app's, but the server it manages is one person's.


async def admin_call(method: str, path: str, json: dict | None = None) -> dict:
    url = runtime_config.get("sync_url").strip().rstrip("/")
    key = runtime_config.get("sync_admin_key").strip()
    if not url or not key:
        raise HTTPException(400, "Set the sync server's address and its admin key first.")
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.request(method, f"{url}/v1/admin/accounts{path}", json=json,
                                headers={"Authorization": f"Bearer {key}"})
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Couldn't reach the sync server: {type(e).__name__}") from None
    if r.status_code == 401:
        raise HTTPException(403, "The sync server doesn't accept this admin key.")
    if r.status_code >= 400:
        try:
            detail = r.json().get("error") or r.text
        except ValueError:
            detail = r.text
        raise HTTPException(r.status_code, f"The sync server said: {detail[:200]}")
    body = r.json()
    # Your own account, so the page doesn't offer to delete it.
    for a in body.get("accounts", []):
        a["is_you"] = a.get("id") == sync.status.account
    return body


async def _is_owner(user: User | None) -> bool:
    # Signed in as the owner: unlike settings, never the setup state.
    return user is not None and await auth.is_owner(user)


async def _admin(request: Request, user: User | None) -> None:
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not await _is_owner(user):
        raise HTTPException(403, "Only this app's owner manages the sync server.")


@router.get("/admin")
async def admin_available(user: User | None = Depends(auth.user_or_sole)):
    """Whether to show the Admin page: the admin key is set, and you're the
    owner. Says nothing about the key."""
    enabled = bool(runtime_config.get("sync_admin_key").strip()) and await _is_owner(user)
    # The address is what you send a friend, so the page shows it.
    return {"enabled": enabled, "url": runtime_config.get("sync_url").strip() if enabled else ""}


class NewAccount(BaseModel):
    name: str = ""
    email: str | None = None
    ai_cap_usd: float | None = None


class AccountChange(BaseModel):
    name: str | None = None
    # The Google email that signs in to this account; "" detaches it.
    email: str | None = None
    ai_allowed: bool | None = None
    ai_cap_usd: float | None = None


@router.get("/accounts")
async def list_accounts(request: Request, user: User | None = Depends(auth.user_or_sole)):
    await _admin(request, user)
    return await admin_call("GET", "")


@router.post("/accounts")
async def create_account(body: NewAccount, request: Request, user: User | None = Depends(auth.user_or_sole)):
    """The new account, with its sync key: the one time anyone sees it."""
    await _admin(request, user)
    return await admin_call("POST", "", body.model_dump(exclude_none=True))


@router.patch("/accounts/{account_id}")
async def change_account(account_id: str, body: AccountChange, request: Request,
                         user: User | None = Depends(auth.user_or_sole)):
    await _admin(request, user)
    _validate_account_id(account_id)
    return await admin_call("PATCH", f"/{account_id}", body.model_dump(exclude_none=True))


@router.delete("/accounts/{account_id}")
async def delete_account(account_id: str, request: Request, user: User | None = Depends(auth.user_or_sole)):
    await _admin(request, user)
    _validate_account_id(account_id)
    return await admin_call("DELETE", f"/{account_id}")


# ── Signing in with Google, to a sync server someone shares with you ──
#
# The server only lets in emails its owner listed. This app starts the sign-in
# holding a secret (`verifier`) and gives the server only its hash; the server
# hands this Mac its key only to whoever shows the secret. The browser that
# signs in never carries the key, so it never lands in history or a log.

_LOGINS: dict[str, tuple[str, float]] = {}  # login id -> (verifier, started)
_LOGIN_TTL = 600


async def _server(method: str, path: str, json: dict) -> httpx.Response:
    url = runtime_config.get("sync_url").strip().rstrip("/")
    if not url:
        raise HTTPException(400, "Enter the sync server's address first.")
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            return await c.request(method, f"{url}{path}", json=json)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Couldn't reach the sync server: {type(e).__name__}") from None


def _error(r: httpx.Response) -> str:
    try:
        return r.json().get("error") or r.text
    except ValueError:
        return r.text


@router.post("/google/start")
async def google_start(request: Request, user: User | None = Depends(auth.user_or_sole)):
    """The Google page to open."""
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not await auth.is_owner(user):
        raise HTTPException(403, "Only this app's owner can connect sync.")
    verifier = secrets.token_urlsafe(32)
    r = await _server("POST", "/v1/auth/google/begin",
                      {"challenge": hashlib.sha256(verifier.encode()).hexdigest()})
    if r.status_code != 200:
        raise HTTPException(r.status_code if r.status_code < 500 else 502, f"The sync server said: {_error(r)[:200]}")
    now = time.time()
    for k in [k for k, (_, t) in _LOGINS.items() if now - t > _LOGIN_TTL]:
        _LOGINS.pop(k, None)
    body = r.json()
    _LOGINS[body["login"]] = (verifier, now)
    return {"login": body["login"], "url": body["url"]}


class Finish(BaseModel):
    login: str


@router.post("/google/finish")
async def google_finish(body: Finish, request: Request, user: User | None = Depends(auth.user_or_sole)):
    """`{pending: true}` until the person has signed in. Then this Mac's key is
    saved as the sync key, which turns sync (and the shared AI, where it's
    shared) on."""
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not await auth.is_owner(user):
        raise HTTPException(403, "Only this app's owner can connect sync.")
    held = _LOGINS.get(body.login)
    if not held:
        raise HTTPException(404, "That sign-in expired. Start again.")
    r = await _server("POST", "/v1/auth/google/finish", {"login": body.login, "verifier": held[0]})
    if r.status_code == 202:
        return {"pending": True}
    _LOGINS.pop(body.login, None)
    if r.status_code == 403:
        try:
            email = r.json().get("email")
        except ValueError:
            email = None
        # Signed in with Google, but the server's owner hasn't added this email
        # yet: the page says so, and who to ask, rather than a bare refusal.
        raise HTTPException(403, {"text": _error(r)[:200], "not_listed": email} if email else _error(r)[:200])
    if r.status_code != 200:
        raise HTTPException(502, _error(r)[:200])
    got = r.json()
    from app import app_settings

    await app_settings.put({"sync_key": got["key"]}, user.id if user else None)
    sync.wake()
    return {"pending": False, "name": got.get("name"), "email": got.get("email")}


# ── Connect YouTube, through the sync server ──
#
# This Mac has no Google client of its own, so it asks the sync server's: the
# server returns a Google page asking to read this person's YouTube account,
# and, once they allow it, an access token good for an hour. It is lent to the
# YouTube calls in memory (youtube_api.lend_token), never saved, and used at
# once to bring in the subscriptions; the playlist importer can list theirs
# until it runs out.

_LINKS: dict[str, float] = {}  # link id -> started
_BRINGING: dict = {"state": "idle"}

_REFUSED = {
    "no_youtube": "YouTube wasn’t ticked on Google’s page. Start again and leave it ticked.",
    "cancelled": "Connecting YouTube was cancelled.",
}


async def _keyed(method: str, path: str) -> httpx.Response:
    server = sync.configured()
    if server is None:
        raise HTTPException(400, "Sign in to a sync server first.")
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            return await c.request(method, f"{server[0]}{path}", headers={"Authorization": f"Bearer {server[1]}"})
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Couldn't reach the sync server: {type(e).__name__}") from None


@router.post("/youtube/start")
async def youtube_start(request: Request, user: User | None = Depends(auth.user_or_sole)):
    """The Google page to open."""
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not await auth.is_owner(user):
        raise HTTPException(403, "Only this app's owner can connect YouTube.")
    r = await _keyed("POST", "/v1/youtube/link")
    if r.status_code != 200:
        raise HTTPException(r.status_code if r.status_code < 500 else 502, f"The sync server said: {_error(r)[:200]}")
    now = time.time()
    for k in [k for k, t in _LINKS.items() if now - t > _LOGIN_TTL]:
        _LINKS.pop(k, None)
    body = r.json()
    _LINKS[body["link"]] = now
    return {"link": body["link"], "url": body["url"]}


@router.post("/youtube/finish")
async def youtube_finish(body: Finish, request: Request, user: User | None = Depends(auth.user_or_sole)):
    """`{pending: true}` until they've allowed it on Google's page. Then the
    token is lent and the subscriptions start coming in: `/youtube/status`
    says how that went."""
    from app import youtube_api
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not await auth.is_owner(user):
        raise HTTPException(403, "Only this app's owner can connect YouTube.")
    if body.login not in _LINKS:
        raise HTTPException(404, "That expired. Start again.")
    r = await _keyed("GET", f"/v1/youtube/link/{body.login}")
    if r.status_code == 202:
        return {"pending": True}
    _LINKS.pop(body.login, None)
    if r.status_code == 403:
        reason = _error(r)
        raise HTTPException(403, _REFUSED.get(reason, "Google didn’t connect YouTube. Try again."))
    if r.status_code != 200:
        raise HTTPException(502, _error(r)[:200])
    got = r.json()
    youtube_api.lend_token(got["token"], int(got.get("expires_in") or 0))
    if user is not None and _BRINGING.get("state") != "importing":
        _BRINGING.clear()
        _BRINGING.update(state="importing")
        asyncio.create_task(_bring_in_subscriptions(user.id))
    return {"pending": False}


@router.get("/youtube/status")
async def youtube_status():
    """How bringing in the subscriptions went, and whether the lent token is
    still good (which is when the playlist importer can list theirs)."""
    from app import youtube_api

    from app.auth_google import TOKEN_PATH

    lent = youtube_api.lent_token()
    return {
        **_BRINGING,
        "connected_until": lent.expiry.isoformat() + "Z" if lent and lent.expiry else None,
        # A copy that signed in to YouTube itself keeps its own token, which
        # comes first; connecting through the server would change nothing.
        "own_token": os.path.exists(TOKEN_PATH),
        "sync": sync.configured() is not None,
    }


async def _bring_in_subscriptions(user_id: int, wait: float = 1800) -> None:
    """The daily resync, now: it adds what they subscribe to (and stops
    following the subscriptions they've dropped). A scan underway holds the
    same guard, so this waits its turn."""
    from app import main

    out: dict = {}
    give_up = time.monotonic() + wait
    try:
        while main._refreshing and time.monotonic() < give_up:
            await asyncio.sleep(2)
        await main._run_resync(user_id, out)
    finally:
        if "aborted" in out:
            state = {"state": "failed", "error": f"This would stop following {out['aborted']} channels, so nothing was changed."}
        elif "error" in out or "live_subscriptions" not in out:
            state = {"state": "failed", "error": out.get("error") or "YouTube didn’t answer. Try again."}
        else:
            state = {"state": "done", "subscriptions": out.get("live_subscriptions", 0), "added": out.get("added_channels", 0)}
        _BRINGING.clear()
        _BRINGING.update(state)
