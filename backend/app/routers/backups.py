"""The library's backups (app/backup.py), and what's wrong right now
(app/problems.py). Both are the owner's: they're about the install."""

import asyncio
import os
import signal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from pydantic import BaseModel

from app import auth, backup, problems
from app.config import settings
from app.models import User

router = APIRouter()


async def _is_owner(user: User | None) -> bool:
    return user is not None and await auth.is_owner(user)


async def _owner(request: Request, user: User | None) -> None:
    from app.routers.setup import authorize_write

    await authorize_write(request, user)
    if not await _is_owner(user):
        raise HTTPException(403, "Only this app's owner manages its backups.")


@router.get("/problems")
async def list_problems(fresh: bool = False, user: User | None = Depends(auth.user_or_sole)):
    """`restored` changes when a restore has gone in, which is how pages still
    open on the old library know to load again."""
    if not await _is_owner(user):
        return {"problems": [], "restored": None}
    last = await asyncio.to_thread(backup.last_restore)
    return {"problems": await problems.current(fresh), "restored": last["at"] if last else None}


@router.get("/backups")
async def list_backups(request: Request, user: User | None = Depends(auth.user_or_sole)):
    await _owner(request, user)
    last = await asyncio.to_thread(backup.last_restore)
    return {"backups": await asyncio.to_thread(backup.all_backups), "folder": str(backup.folder()),
            "restored": last["at"] if last else None}


@router.post("/backups")
async def back_up_now(request: Request, user: User | None = Depends(auth.user_or_sole)):
    await _owner(request, user)
    try:
        return await asyncio.to_thread(backup.create, "manual")
    except backup.BackupError as e:
        raise HTTPException(500, str(e)) from None


class Restore(BaseModel):
    name: str


@router.post("/backups/restore")
async def restore_backup(body: Restore, request: Request, background: BackgroundTasks,
                         user: User | None = Depends(auth.user_or_sole)):
    """Goes in at the next start. The Mac app starts its backend again whenever
    it stops, so there it only has to stop."""
    await _owner(request, user)
    try:
        await asyncio.to_thread(backup.restore, body.name)
    except backup.BackupError as e:
        raise HTTPException(400, str(e)) from None
    if settings.ytfeed_desktop:
        background.add_task(_stop)
    return {"restarting": settings.ytfeed_desktop}


async def _stop() -> None:
    await asyncio.sleep(0.3)  # the answer goes out first
    os.kill(os.getpid(), signal.SIGTERM)
