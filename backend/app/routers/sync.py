"""Sync with your other Macs: how it's going, and a round on demand (app/sync.py)."""

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Request

from app import auth, sync
from app.models import User

router = APIRouter(prefix="/sync")


@router.get("/status")
async def sync_status():
    """The settings page's live line under the sync key. Says whether it works,
    never what the key is."""
    return {"on": sync.configured() is not None, "text": sync.status_text()}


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
