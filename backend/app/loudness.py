"""How loud a video file is overall, for balanced volume.

YouTube says it of its own videos; a file on disk has to be measured, by reading
the whole of its sound once. The answer is kept on the file's row, so that
happens the first time a file is played and not again.
"""

import asyncio
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor

# What a file with no sound, or nothing but silence, is stored as: ebur128's own
# floor. A figure like any other, so it isn't measured again on every play.
SILENT = -70.0

_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="loudness")
_running: dict[str, asyncio.Future] = {}


def _measure(path: str) -> float | None:
    """The file's integrated loudness in LUFS; None if it couldn't be read."""
    try:
        out = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-vn", "-sn", "-dn", "-i", path,
             "-map", "0:a:0?", "-af", "ebur128=framelog=quiet", "-f", "null", "-"],
            capture_output=True, text=True, errors="replace", timeout=900,
        )
    except Exception:  # noqa: BLE001 — no ffmpeg, or it took too long: ask again next time
        return None
    found = re.findall(r"^\s+I:\s+(-?[\d.]+) LUFS", out.stderr, re.M)
    if found:
        return max(SILENT, float(found[-1]))
    return SILENT if "Input #0" in out.stderr and "Audio:" not in out.stderr else None


async def measure(path: str) -> float | None:
    """`_measure`, off the event loop, once however many ask at the same time."""
    task = _running.get(path)
    if task is None:
        task = asyncio.get_running_loop().run_in_executor(_pool, _measure, path)
        _running[path] = task
        task.add_done_callback(lambda _: _running.pop(path, None))
    return await asyncio.shield(task)


def answer(lufs: float | None) -> dict:
    """What the player is told. Silence has no level to bring anywhere."""
    return {"lufs": None if lufs is None or lufs <= SILENT else lufs}
