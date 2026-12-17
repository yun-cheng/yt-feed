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
from sqlalchemy.dialects.sqlite import insert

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
        if body.value is None:
            await session.execute(delete(UserSetting).where(
                UserSetting.user_id == user.id, UserSetting.key == key))
        else:
            # One statement, so two windows saving the same setting at once
            # can't both find it missing and both insert it. Writing the value
            # it already has is left alone, so sync isn't told of a change.
            await session.execute(
                insert(UserSetting).values(user_id=user.id, key=key, value=body.value)
                .on_conflict_do_update(
                    index_elements=[UserSetting.user_id, UserSetting.key],
                    set_={"value": body.value},
                    where=UserSetting.value != body.value,
                )
            )
        await session.commit()
    return {"ok": True}
