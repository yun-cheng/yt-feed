"""App settings — the preferences that live in the app rather than in .env."""

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app import app_settings, auth, runtime_config
from app.config import settings as env_settings
from app.models import User

router = APIRouter(prefix="/settings")


class SettingsUpdate(BaseModel):
    values: dict


def _filter_for_caller(specs: list[dict], values: dict, *, owner: bool) -> tuple[list[dict], dict]:
    """Hide owner-only secret specs and values from non-owner callers."""
    if owner:
        return specs, values
    hidden = {s["key"] for s in specs if s["type"] == "secret"}
    return (
        [s for s in specs if s["key"] not in hidden],
        {k: v for k, v in values.items() if k not in hidden},
    )


@router.get("")
async def read_settings(user: User | None = Depends(auth.user_or_sole)):
    """Every setting, with the spec the page renders itself from.

    Serving the spec rather than a bare value map is what keeps adding a setting
    to one entry in `app_settings.SPEC` — the page grows a control on its own.
    Each entry carries its `scope`, so the page can say which switches it's
    changing for everyone.
    """
    owner = await auth.is_owner(user)
    specs, values = _filter_for_caller(
        app_settings.described(),
        await app_settings.all_values(user.id if user else None),
        owner=owner,
    )
    return {"settings": specs, "values": values, "owner": owner}


async def _require_owner_for_keys(keys, user: User | None) -> None:
    owner_only = [
        k for k in keys
        if (spec := app_settings._BY_KEY.get(k))
        and (spec.type == "secret" or spec.scope == "app")
    ]
    if owner_only and not await auth.is_owner(user):
        raise HTTPException(403, "Only this app's owner can change app-wide settings.")


@router.put("")
async def write_settings(
    body: SettingsUpdate,
    request: Request,
    user: User | None = Depends(auth.user_or_sole),
):
    """Partial update. An unknown key or a malformed value is a 400, not a
    silent no-op.

    `authorize_write` is what stands between a fresh deployment and whoever
    reaches its URL first. Before accounts exist `user` is None here, and this
    endpoint now writes API keys — so "nobody is signed in" had to stop meaning
    "go ahead". See app/routers/setup.py.
    """
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    await _require_owner_for_keys(body.values, user)
    try:
        values = await app_settings.put(body.values, user.id if user else None)
    except (KeyError, ValueError) as e:
        raise HTTPException(400, str(e)) from None
    except PermissionError as e:
        raise HTTPException(401, str(e)) from None
    if {"sync_url", "sync_key"} & set(body.values):
        from app import sync
        sync.wake()
    owner = await auth.is_owner(user)
    specs, filtered_values = _filter_for_caller(
        app_settings.described(), values, owner=owner
    )
    return {"settings": specs, "values": filtered_values}


# --- Checking a credential against the thing it's for ------------------------
#
# A key you typed is either right or wrong, and the difference doesn't show until
# something in the app quietly stops working — a channel that never gets tagged,
# a search that always comes back empty. One round trip at the moment of typing
# turns that into an answer.
#
# Only the two that can be checked cheaply and without side effects. The Google
# OAuth client can't: the only way to know it's right is to complete a consent
# flow, which is a browser round trip and is its own answer. Cookies can't
# either — they're checked by extracting a video, which is what the cookies
# field's live status line reports on instead.


async def _test_openrouter() -> tuple[bool, str]:
    key = runtime_config.openrouter_api_key()
    if not key:
        return False, "No key set."
    try:
        async with httpx.AsyncClient(timeout=10) as c:
            r = await c.get(
                f"{env_settings.openrouter_base_url}/key",
                headers={"Authorization": f"Bearer {key}"},
            )
    except httpx.HTTPError as e:
        return False, f"Couldn't reach OpenRouter: {e!r}"
    if r.status_code == 401:
        return False, "OpenRouter rejected the key."
    if r.status_code != 200:
        return False, f"OpenRouter answered {r.status_code}."
    # `/key` describes the key it was called with, which is the one thing worth
    # reporting back: a working key with no credit left fails later, not here.
    data = (r.json() or {}).get("data") or {}
    limit, usage = data.get("limit"), data.get("usage")
    if limit is None:
        return True, "Key works." if usage is None else f"Key works — ${usage:.2f} used."
    return True, f"Key works — ${usage or 0:.2f} of ${limit:.2f} used."


async def _test_meili() -> tuple[bool, str]:
    from app import search_index

    if not await search_index.is_available():
        return False, f"No answer from {env_settings.meili_url}."
    try:
        async with await search_index._client(5.0) as c:
            r = await c.get("/indexes")
    except httpx.HTTPError as e:
        return False, f"Couldn't reach Meilisearch: {e!r}"
    if r.status_code in (401, 403):
        return False, "Meilisearch rejected the key."
    if r.status_code != 200:
        return False, f"Meilisearch answered {r.status_code}."
    return True, "Search is connected."


async def _test_sync() -> tuple[bool, str]:
    from app import sync

    cfg = sync.configured()
    if not cfg:
        return False, "Set the sync server's address too."
    try:
        async with httpx.AsyncClient(base_url=cfg[0], timeout=10,
                                     headers={"Authorization": f"Bearer {cfg[1]}"}) as c:
            r = await c.get("/v1/me")
    except httpx.HTTPError as e:
        return False, f"Couldn't reach the sync server: {type(e).__name__}"
    if r.status_code == 401:
        return False, "The sync server doesn't know this key."
    if r.status_code != 200:
        return False, f"The sync server answered {r.status_code}."
    name = r.json().get("name") or "your account"
    return True, f"Connected as {name}."


async def _test_sync_admin() -> tuple[bool, str]:
    from app.routers.sync import admin_call

    try:
        r = await admin_call("GET", "")
    except HTTPException as e:
        return False, str(e.detail)
    n = len(r.get("accounts", []))
    return True, f"Managing {n} account{'' if n == 1 else 's'}."


_TESTS = {
    "openrouter_api_key": _test_openrouter, "meili_master_key": _test_meili,
    "sync_key": _test_sync, "sync_admin_key": _test_sync_admin,
}


@router.post("/test/{key}")
async def test_setting(key: str, request: Request, user: User | None = Depends(auth.user_or_sole)):
    """Check one credential against the service it's for.

    Behind the same auth as writing it, and it reports only whether the thing
    worked — never the value it used.
    """
    check = _TESTS.get(key)
    if check is None:
        raise HTTPException(404, f"{key} can't be tested")
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    await _require_owner_for_keys([key], user)
    ok, text = await check()
    return {"ok": ok, "text": text}


@router.get("/usage")
async def read_usage(
    days: int = 7,
    refresh_credit: bool = False,
    user: User | None = Depends(auth.user_or_sole),
):
    """YouTube Data API and AI/OpenRouter usage with per-feature breakdowns."""
    if not await auth.is_owner(user):
        raise HTTPException(403, "Only this app's owner can view API usage.")
    from app import ai_usage, quota

    span = max(1, min(int(days or 7), 30))
    return {
        "youtube": await quota.summary(days=span),
        "ai": await ai_usage.summary(days=span, refresh_credit=refresh_credit),
    }
