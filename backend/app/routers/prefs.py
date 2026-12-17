"""Your window settings: language, theme, captions, danmaku, the chat overlay,
volume and the like.

The page keeps each in its own storage, where it reads them at once. A copy
lives here too, in `user_settings` under `ui:<name>`, so that sync carries it
to your other Macs and a new Mac opens the way you left the last one. The
server never reads inside a value: what each means is the page's business.
"""

import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import delete, select

from app import auth
from app.database import async_session
from app.models import User, UserSetting

router = APIRouter(prefix="/prefs")

PREFIX = "ui:"
NAME = re.compile(r"^[a-z0-9:_.\-]{1,60}$")
# The largest is the per-channel caption choices, a few dozen bytes a channel.
MAX_VALUE = 100_000


class Pref(BaseModel):
    value: str | None


@router.get("")
async def read_prefs(user: User = Depends(auth.account)) -> dict[str, str]:
    async with async_session() as session:
        rows = (await session.execute(
            select(UserSetting).where(UserSetting.user_id == user.id, UserSetting.key.startswith(PREFIX))
        )).scalars().all()
    return {r.key[len(PREFIX):]: r.value for r in rows}


@router.put("/{name}")
async def save_pref(name: str, body: Pref, user: User = Depends(auth.account)) -> dict:
    """Store one setting as the page has it; a null value forgets it."""
    if not NAME.match(name):
        raise HTTPException(400, "not a setting's name")
    if body.value is not None and len(body.value) > MAX_VALUE:
        raise HTTPException(413, "too large for a setting")
    key = PREFIX + name
    async with async_session() as session:
        row = (await session.execute(
            select(UserSetting).where(UserSetting.user_id == user.id, UserSetting.key == key)
        )).scalar_one_or_none()
        if body.value is None:
            if row is not None:
                await session.execute(delete(UserSetting).where(
                    UserSetting.user_id == user.id, UserSetting.key == key))
        elif row is None:
            session.add(UserSetting(user_id=user.id, key=key, value=body.value))
        elif row.value != body.value:
            row.value = body.value
        await session.commit()
    return {"ok": True}
