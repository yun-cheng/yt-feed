"""What every yt-dlp call in this app has in common, and how it reports back.

Two jobs, and they are the same job from different ends.

**Cookies and a proxy, in one place.** yt-dlp is reached from nine places here —
the scan, channel lookup, the hover preview, captions, comments, downloads, ASR
audio, imports — and none of them is the right place to decide how to get past
YouTube's bot check. Hosted anywhere but home, a plain request is answered with
"Sign in to confirm you're not a bot" often enough that the app is unusable, and
the answers are a signed-in cookie jar or somebody else's address. Both are one
option each, and both have to be on *every* call or the app half-works in a way
that is very hard to read: titles arrive, captions don't.

**Saying so when it isn't working.** A blocked deployment doesn't look blocked
from inside the app. It looks like channels with no new videos, previews that
never load, a download stuck at "error". So failures are recorded as they happen
and `status()` says what has been going on — shown under the cookies field
on the settings page, which is where somebody trying to fix this is looking.

Deliberately NOT a unification of the nine option dicts. Their other settings
differ for reasons each one documents — the scan's retry caps exist because of a
socket leak that once exhausted the machine's ephemeral ports, and the comments
call has its own `extractor_args` that a shared one would clobber. Only the floor
is shared.
"""

from __future__ import annotations

import re
import time
from typing import Any

from app import runtime_config
from app.config import settings
from app.statusline import at, line, part

# What YouTube says when it wants a signed-in session. Matched on so that the one
# failure with a known remedy can be reported as itself rather than as "extraction
# failed", which is what sends people looking in the wrong place.
_BOT_CHECK_MARKERS = (
    "confirm you're not a bot",
    "confirm you are not a bot",
    "sign in to confirm",
    "not a bot",
)

# The last outcome, and a count since the process started. In memory and
# therefore per-process, which is the right lifetime: this answers "is it working
# *now*", and a restart is exactly the event after which the old answer is worth
# discarding.
_last_ok: float | None = None
_last_error: str = ""
_last_error_at: float | None = None
_bot_checks = 0
_errors = 0


class _Recorder:
    """A yt-dlp logger that keeps the last error.

    Installed by `opts()`, so every call site reports failures by virtue of using
    the shared options rather than by remembering to. yt-dlp calls `error` for the
    things that stopped it; `debug`/`info`/`warning` are noise here (the options
    already ask for `quiet`), so they are swallowed as yt-dlp's own logging would
    have been.
    """

    def debug(self, msg: str) -> None:
        pass

    def info(self, msg: str) -> None:
        pass

    def warning(self, msg: str) -> None:
        # Warnings carry the bot check too, on the calls that recover from it.
        if _is_bot_check(msg):
            note_failure(msg)

    def error(self, msg: str) -> None:
        # A channel with no Shorts or no Live tab is an answer, not a failure:
        # the scan asks every channel for all three, every time.
        if _is_missing_tab(msg):
            return
        note_failure(msg)


def _is_missing_tab(msg: str) -> bool:
    return bool(re.search(r"does not have an? \w+ tab", msg))


def _is_bot_check(msg: str) -> bool:
    low = msg.lower()
    return any(m in low for m in _BOT_CHECK_MARKERS)


def note_failure(msg: str) -> None:
    global _last_error, _last_error_at, _bot_checks, _errors
    _last_error = msg.strip()[:300]
    _last_error_at = time.time()
    _errors += 1
    if _is_bot_check(msg):
        _bot_checks += 1


def note_success() -> None:
    """Called by the scan, which is the app's heartbeat against YouTube.

    Only from there. Every other call site is something a person triggered, and a
    hover preview that worked says less about the deployment's health than a scan
    that walked every channel.
    """
    global _last_ok
    _last_ok = time.time()


def last_ok() -> float | None:
    return _last_ok


def last_error() -> str:
    return _last_error


def bot_checks() -> int:
    return _bot_checks


def opts(**extra: Any) -> dict[str, Any]:
    """The shared floor, plus whatever this call site needs.

    `extra` wins, so a site that has a reason to differ keeps it. Cookies and the
    proxy are read per call rather than captured, because both are settings now
    and pasting cookies has to take effect on the next request rather than after
    a restart.
    """
    out: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "logger": _Recorder(),
    }
    cookies = runtime_config.youtube_cookies_file()
    if cookies:
        out["cookiefile"] = cookies
    proxy = runtime_config.youtube_proxy()
    if proxy:
        out["proxy"] = proxy
    if settings.ytdlp_node_path:
        # deno first, as yt-dlp would on its own, then the Node we were given.
        out["js_runtimes"] = {"deno": {}, "node": {"path": settings.ytdlp_node_path}}
    out.update(extra)
    return out


def status() -> dict[str, Any]:
    """How extraction has been going, for the settings page's live status line.

    Phrased for the person reading it under the cookies field: whether the last
    scan worked, and if things are failing, whether it is the failure cookies fix.
    """
    if _bot_checks:
        parts = [part(
            "YouTube asked to confirm you’re not a bot (times: {n}, last {ago}). "
            "Cookies from a signed-in browser, or a proxy, is what answers that.",
            n=_bot_checks, ago=at(_last_error_at))]
    elif _last_ok is None and _errors:
        parts = [part("Nothing has come through from YouTube yet. Failures: {n}. Last: {error}",
                      n=_errors, error=_last_error)]
    elif _last_ok is None:
        parts = [part("Nothing fetched yet. The first scan runs shortly after startup.")]
    else:
        parts = [part("Working. Last scan {ago}.", ago=at(_last_ok))]
        if _errors:
            parts.append(part("Failures along the way: {n}, last {ago}.",
                              n=_errors, ago=at(_last_error_at)))

    cookies, proxy = runtime_config.youtube_cookies_file(), runtime_config.youtube_proxy()
    if cookies and proxy:
        parts.append(part("Using cookies and a proxy."))
    elif cookies:
        parts.append(part("Using cookies."))
    elif proxy:
        parts.append(part("Using a proxy."))

    return {
        **line(*parts),
        "ok": _errors == 0 or _last_ok is not None,
        "blocked": _bot_checks > 0,
        "failures": _errors,
        "bot_checks": _bot_checks,
    }


def reset() -> None:
    """Forget the recorded history. For tests."""
    global _last_ok, _last_error, _last_error_at, _bot_checks, _errors
    _last_ok = _last_error_at = None
    _last_error = ""
    _bot_checks = _errors = 0
