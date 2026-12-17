"""Sync with your other Macs: how it's going, a round on demand (app/sync.py),
signing in to a friend's sync server with Google, and the Admin page's
management of your own server's accounts."""

import asyncio
import hashlib
import secrets
import time

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app import auth, runtime_config, sync
from app.models import User

router = APIRouter(prefix="/sync")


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
    return await admin_call("PATCH", f"/{account_id}", body.model_dump(exclude_none=True))


@router.delete("/accounts/{account_id}")
async def delete_account(account_id: str, request: Request, user: User | None = Depends(auth.user_or_sole)):
    await _admin(request, user)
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
