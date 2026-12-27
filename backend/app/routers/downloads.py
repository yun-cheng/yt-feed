"""
Offline downloads — download videos to disk (server-side) and serve them back
for in-app playback, like YouTube's "Downloads" library.
"""

import asyncio
import os
import re
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import auth, loudness, ytdl
from app.config import settings
from app.database import async_session
from app.models import Download, User
from app.ranking import saved_score
# See watch_later.py — the module, not the function, so a monkeypatch reaches it.
from app.routers import imported

router = APIRouter(prefix="/downloads")

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


def _validate_video_id(video_id: str) -> str:
    if not _VIDEO_ID_RE.match(video_id or ""):
        raise HTTPException(status_code=400, detail="Invalid video id")
    return video_id


async def get_db():
    async with async_session() as session:
        yield session


class DownloadRequest(BaseModel):
    youtube_id: str
    title: str = ""
    channel_id: str = ""
    channel_name: str = ""
    channel_thumbnail: str = ""
    thumbnail_url: str = ""
    duration_seconds: int = 0
    published_at: str = ""
    view_count: int = 0
    like_count: int = 0
    score: float = 0.0


def _file_path(video_id: str) -> str:
    _validate_video_id(video_id)
    base = Path(settings.downloads_dir).resolve()
    target = (base / f"{video_id}.mp4").resolve()
    if not target.is_relative_to(base):
        raise HTTPException(status_code=400, detail="Invalid download path")
    return str(target)


def _serialize(d: Download) -> dict:
    return {
        "youtube_id": d.youtube_id,
        "title": d.title,
        "channel_id": d.channel_id,
        "channel_name": d.channel_name,
        "channel_thumbnail": d.channel_thumbnail or "",
        "thumbnail_url": d.thumbnail_url,
        "duration_seconds": d.duration_seconds,
        "published_at": d.published_at or "",
        "view_count": d.view_count or 0,
        "like_count": d.like_count or 0,
        "score": saved_score(d.score, d.view_count, d.published_at),
        "status": d.status,
        "error": d.error or "",
        "filesize": d.filesize or 0,
        "created_at": d.created_at.isoformat() if d.created_at else None,
    }


def _download_file(video_id: str) -> int:
    """Blocking yt-dlp download to disk. Returns file size in bytes."""
    import yt_dlp

    os.makedirs(settings.downloads_dir, exist_ok=True)
    opts = ytdl.opts(
        # Prefer mp4/m4a (h264+aac) so the browser <video> can play it; ffmpeg
        # merges the separate streams into a single .mp4 (higher quality than the
        # progressive-only formats a stdout stream would be limited to).
        format="bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
        merge_output_format="mp4",
        outtmpl=os.path.join(settings.downloads_dir, "%(id)s.%(ext)s"),
        noplaylist=True,
        overwrites=True,
    )
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([f"https://www.youtube.com/watch?v={video_id}"])
    path = _file_path(video_id)
    return os.path.getsize(path) if os.path.exists(path) else 0


async def _run_download(video_id: str):
    """Run the download off the event loop, then record the outcome."""
    loop = asyncio.get_event_loop()
    try:
        size = await loop.run_in_executor(None, _download_file, video_id)
        status, err = ("ready", "") if size > 0 else ("error", "no output file")
    except Exception as e:  # noqa: BLE001 — surface any yt-dlp/ffmpeg failure to the UI
        size, status, err = 0, "error", str(e)[:500]
    async with async_session() as session:
        rec = await session.get(Download, video_id)
        if rec:
            rec.status = status
            rec.filesize = size
            rec.loudness = None
            rec.error = err
            await session.commit()


@router.get("")
async def list_downloads(
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(select(Download).order_by(Download.created_at.desc()))
    return [_serialize(d) for d in result.scalars().all()]


@router.post("")
async def create_download(
    req: DownloadRequest,
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    _validate_video_id(req.youtube_id)
    existing = await db.get(Download, req.youtube_id)
    if existing and existing.status in ("downloading", "ready"):
        return _serialize(existing)  # already downloading or done — idempotent

    if existing:  # retry a previously failed download
        existing.status = "downloading"
        existing.error = ""
        rec = existing
    else:
        rec = Download(
            youtube_id=req.youtube_id,
            title=req.title,
            channel_id=req.channel_id,
            channel_name=req.channel_name,
            channel_thumbnail=req.channel_thumbnail,
            thumbnail_url=req.thumbnail_url,
            duration_seconds=req.duration_seconds,
            published_at=req.published_at,
            view_count=req.view_count,
            like_count=req.like_count,
            score=req.score,
            status="downloading",
        )
        db.add(rec)
        await imported.fill_channel_avatars([rec], db)
    await db.commit()

    asyncio.create_task(_run_download(req.youtube_id))
    return _serialize(rec)


@router.get("/{video_id}/file")
async def get_download_file(video_id: str, _user: User = Depends(auth.account)):
    """Serve the downloaded file (FileResponse supports range requests for seeking)."""
    path = _file_path(video_id)
    resolved = Path(path).resolve()
    if not resolved.is_relative_to(Path(settings.downloads_dir).resolve()):
        raise HTTPException(status_code=400, detail="Invalid download path")
    if not resolved.exists():
        raise HTTPException(status_code=404, detail="Not downloaded")
    return FileResponse(str(resolved), media_type="video/mp4")


@router.get("/{video_id}/loudness")
async def get_download_loudness(video_id: str, _user: User = Depends(auth.account)):
    """How loud the file is overall, measured on the first ask (see local.py's)."""
    path = _file_path(video_id)
    async with async_session() as db:
        rec = await db.get(Download, video_id)
    if rec is None or rec.status != "ready" or not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Not downloaded")
    if rec.loudness is not None:
        return loudness.answer(rec.loudness)
    measured = await loudness.measure(path)
    if measured is not None:
        async with async_session() as db:
            now = await db.get(Download, video_id)
            # Not if it was downloaded afresh while it was being read.
            if now is not None and now.status == "ready" and now.filesize == rec.filesize:
                now.loudness = measured
                await db.commit()
    return loudness.answer(measured)


@router.delete("/{video_id}")
async def delete_download(
    video_id: str,
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Delete the file and forget it.

    `removed` is the receipt: the row as the Downloads page saw it, which is
    everything `POST /api/downloads` needs. So undoing this is a re-download —
    the file itself is gone from disk and no bookkeeping can bring it back, but
    the click that fetches it again costs you nothing to find.
    """
    _validate_video_id(video_id)
    rec = await db.get(Download, video_id)
    receipt = _serialize(rec) if rec else None
    if rec:
        await db.delete(rec)
        await db.commit()
    path = _file_path(video_id)
    resolved = Path(path).resolve()
    if resolved.is_relative_to(Path(settings.downloads_dir).resolve()) and resolved.exists():
        try:
            os.remove(resolved)
        except OSError:
            pass
    return {"ok": True, "removed": receipt}
