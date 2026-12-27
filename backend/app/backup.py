"""Copies of the library, and putting one back.

The library is one SQLite file, and everything a person has made here is in it:
what they follow, their history, notes, playlists and answers. A copy is taken
once a day, before a new version of the app first touches the file, and on
request. Each is a zip in `backups/` in the data directory, holding the database
and the topic list (`categories.yaml`). Downloads, thumbnails and the search
index stay out: they can be fetched or built again.

**A copy is checked before it counts.** It's taken with SQLite's own backup
call, which reads a consistent moment while the app goes on writing, then
`quick_check`ed. One that fails is thrown away, and the copies already here stay
as they are.

**Restoring happens at the next start**, before anything has the database open:
swapping the file under a running app is how SQLite files get hurt. `restore`
unpacks and checks the copy, and `at_startup` puts it in place. What was there
is saved first, as a backup of its own, so a restore can be undone the same way.
The keys and connections (`app_settings`) stay as they are now, because an old
key may have been replaced since.

**With sync on**, the server holds everything that changed after the copy was
made, and would send it straight back. So a restore you asked for marks its rows
as changed now (`sync.RESTORED`), and they win. A library put back because the
file was damaged isn't marked: there, the newer changes on the server are what
you want.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import threading
import time
import zipfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app import runtime_config
from app.config import settings

DAY = 24 * 60 * 60
# How many of each are kept. Beyond the daily ones, one a week goes back a month.
KEEP = {"daily": 7, "update": 3, "manual": 5, "restore": 3}
KEEP_WEEKS = 4
# Left free on the disk after a copy, whatever its size.
SPARE_BYTES = 200_000_000

DB_NAME = "youtube_feed.db"
CONFIG_FILES = ("categories.yaml",)
_NAME = re.compile(r"^ytfeed-(\d{8}T\d{6}Z)-(daily|update|manual|restore)\.zip$")
_lock = threading.Lock()

# How the last attempt went, for app/problems.py. In memory: a restart tries
# again within minutes if one is due.
last_error: str = ""
last_error_at: float | None = None
last_error_damaged = False


class BackupError(Exception):
    """Said to the person as it is."""


class Damaged(BackupError):
    """The library itself doesn't pass its check."""


def folder() -> Path:
    return Path(settings.data_dir) / "backups"


def _db() -> Path:
    return Path(settings.db_path)


def _sidecars(db: Path) -> list[Path]:
    return [Path(f"{db}-wal"), Path(f"{db}-shm")]


def _size(db: Path) -> int:
    return sum(p.stat().st_size for p in (db, *_sidecars(db)) if p.exists())


def _check(path: Path) -> None:
    try:
        with closing(sqlite3.connect(path)) as conn:
            answer = conn.execute("PRAGMA quick_check(1)").fetchone()[0]
            conn.execute("SELECT 1 FROM users LIMIT 1").fetchone()
    except sqlite3.DatabaseError as e:
        raise Damaged(f"The library didn't pass its check: {e}") from e
    if answer != "ok":
        raise Damaged(f"The library didn't pass its check: {answer[:200]}")


# ── The copies ───────────────────────────────────────────────────────


def all_backups() -> list[dict[str, Any]]:
    """Every copy, newest first."""
    out = []
    try:
        files = list(folder().iterdir())
    except OSError:
        return []
    for f in files:
        m = _NAME.match(f.name)
        if not m:
            continue
        try:
            size = f.stat().st_size
            at = datetime.strptime(m[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        except (OSError, ValueError):
            continue
        out.append({"name": f.name, "made_at": at.timestamp(), "reason": m[2], "size": size})
    return sorted(out, key=lambda b: b["made_at"], reverse=True)


def create(reason: str) -> dict[str, Any]:
    """Take a copy now. Blocking (about a second for 190k videos)."""
    global last_error, last_error_at, last_error_damaged
    with _lock:
        try:
            made = _create(reason)
        except Exception as e:
            last_error = str(e)[:300] or type(e).__name__
            last_error_at = last_error_at or time.time()  # since when, not the latest try
            last_error_damaged = isinstance(e, Damaged)
            if isinstance(e, BackupError):
                raise
            raise BackupError(last_error) from e
        last_error, last_error_at, last_error_damaged = "", None, False
    _prune()
    print(f"[backup] {made['name']} ({made['size'] // 1_000_000} MB)", flush=True)
    return made


def _create(reason: str) -> dict[str, Any]:
    if reason not in KEEP:
        raise ValueError(reason)
    db = _db()
    if not db.exists():
        raise BackupError("There is no library to back up yet.")
    home = folder()
    home.mkdir(parents=True, exist_ok=True)
    home.chmod(0o700)  # the keys are in the database
    # The plain copy and the zip, both here for a moment.
    if shutil.disk_usage(home).free < 2 * _size(db) + SPARE_BYTES:
        raise BackupError("There isn't enough free space on the disk for a backup.")
    work = home / ".making"
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir()
    try:
        copy = work / DB_NAME
        try:
            with closing(sqlite3.connect(db, timeout=30)) as src, closing(sqlite3.connect(copy)) as dst:
                src.backup(dst)
                dst.execute("PRAGMA journal_mode = DELETE")  # one file, no -wal beside it
        except sqlite3.OperationalError:
            raise
        except sqlite3.DatabaseError as e:
            raise Damaged(f"The library couldn't be read: {e}") from e
        _check(copy)
        packed = work / "backup.zip"
        with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
            z.write(copy, DB_NAME)
            for name in CONFIG_FILES:
                f = Path(settings.config_dir) / name
                if f.is_file():
                    z.write(f, f"config/{name}")
        packed.chmod(0o600)
        with open(packed, "rb") as f:
            os.fsync(f.fileno())
        at = int(time.time())
        while True:  # two within a second keep both
            name = f"ytfeed-{datetime.fromtimestamp(at, timezone.utc):%Y%m%dT%H%M%SZ}-{reason}.zip"
            if not (home / name).exists():
                break
            at += 1
        os.replace(packed, home / name)
        return {"name": name, "made_at": float(at), "reason": reason, "size": (home / name).stat().st_size}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _kept(backups: list[dict[str, Any]]) -> set[str]:
    keep: set[str] = set()
    for reason, n in KEEP.items():
        keep.update(b["name"] for b in [b for b in backups if b["reason"] == reason][:n])
    # The newest daily one of each of the last weeks that have any.
    weeks: dict[tuple[int, int], str] = {}
    for b in backups:
        if b["reason"] == "daily":
            year, week, _ = datetime.fromtimestamp(b["made_at"], timezone.utc).isocalendar()
            weeks.setdefault((year, week), b["name"])
    keep.update(list(weeks.values())[:KEEP_WEEKS])
    return keep


def _prune() -> None:
    backups = all_backups()
    keep = _kept(backups)
    for b in backups:
        if b["name"] not in keep:
            (folder() / b["name"]).unlink(missing_ok=True)


def due(now: float | None = None) -> bool:
    """Whether today's copy is still to be made."""
    last = next((b["made_at"] for b in all_backups() if b["reason"] == "daily"), None)
    return last is None or (now or time.time()) - last >= DAY


# ── Putting one back ─────────────────────────────────────────────────


def _pending() -> Path:
    return folder() / ".restoring"


def _last_restore() -> Path:
    return folder() / "last-restore.json"


def last_restore() -> dict[str, Any] | None:
    """{at, name, made_at, why}: 'asked', or 'damaged' when the app put the
    library back by itself."""
    try:
        return json.loads(_last_restore().read_text())
    except (OSError, ValueError):
        return None


def restore(name: str, why: str = "asked") -> None:
    """Get a copy ready to take the library's place at the next start."""
    m = _NAME.match(name)
    source = folder() / name
    if not m or not source.is_file():
        raise BackupError("That backup isn't here any more.")
    with _lock:
        pending = _pending()
        shutil.rmtree(pending, ignore_errors=True)
        pending.mkdir()
        try:
            with zipfile.ZipFile(source) as z:
                if shutil.disk_usage(pending).free < 2 * z.getinfo(DB_NAME).file_size + SPARE_BYTES:
                    raise BackupError("There isn't enough free space on the disk to restore this.")
                # By name, one by one: nothing else in the zip is written anywhere.
                for member in (DB_NAME, *(f"config/{n}" for n in CONFIG_FILES)):
                    if member not in z.namelist():
                        continue
                    with z.open(member) as src, open(pending / Path(member).name, "wb") as dst:
                        shutil.copyfileobj(src, dst)
            _check(pending / DB_NAME)
            made = next(b["made_at"] for b in all_backups() if b["name"] == name)
            # Written last: without it, a half-unpacked folder is no restore.
            (pending / "restore.json").write_text(json.dumps({"name": name, "made_at": made, "why": why}))
        except (zipfile.BadZipFile, KeyError, OSError) as e:
            shutil.rmtree(pending, ignore_errors=True)
            raise BackupError(f"That backup can't be read: {e}") from e
        except BackupError:
            shutil.rmtree(pending, ignore_errors=True)
            raise


def _apply_pending() -> bool:
    """Put the prepared copy in place. Every step can be done twice, so one cut
    short is finished at the next start."""
    pending = _pending()
    try:
        about = json.loads((pending / "restore.json").read_text())
    except (OSError, ValueError):
        shutil.rmtree(pending, ignore_errors=True)
        return False
    new, db = pending / DB_NAME, _db()
    if new.exists():
        saved = False
        if db.exists():
            try:
                create("restore")
                saved = True
            except BackupError as e:
                print(f"[backup] couldn't save the library first: {e}", flush=True)
        _prepare(new, db if saved else None, asked=about.get("why") == "asked")
        # The old -wal must be gone before the new file arrives, or SQLite
        # would replay it into the wrong database.
        aside = "" if saved else f".damaged-{int(time.time())}"
        for old in (*_sidecars(db), *(() if saved else (db,))):
            if old.exists():
                old.unlink() if saved else os.replace(old, f"{old}{aside}")
        os.replace(new, db)
    for name in CONFIG_FILES:
        if (pending / name).is_file():
            os.replace(pending / name, Path(settings.config_dir) / name)
    _last_restore().write_text(json.dumps({**about, "at": time.time()}))
    shutil.rmtree(pending, ignore_errors=True)
    runtime_config.invalidate()
    print(f"[backup] restored {about.get('name')} ({about.get('why')})", flush=True)
    return True


def _prepare(new: Path, current: Path | None, *, asked: bool) -> None:
    """Before it goes in: today's keys and connections, and the note to sync."""
    from app import sync

    with closing(sqlite3.connect(new)) as conn:
        if current is not None:
            conn.execute("ATTACH ? AS now", (str(current),))
            has = "SELECT 1 FROM {}.sqlite_master WHERE type = 'table' AND name = 'app_settings'"
            if all(conn.execute(has.format(s)).fetchone() for s in ("main", "now")):
                with conn:
                    conn.execute("DELETE FROM main.app_settings")
                    conn.execute("INSERT INTO main.app_settings (key, value, updated_at) "
                                 "SELECT key, value, updated_at FROM now.app_settings")
            conn.execute("DETACH now")
        if asked:
            with conn:
                conn.execute("CREATE TABLE IF NOT EXISTS sync_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
                conn.execute("INSERT OR REPLACE INTO sync_state (name, value) VALUES (?, '1')", (sync.RESTORED,))


def _unreadable(db: Path) -> str:
    """Why the library can't be opened at all, or ""."""
    if not db.exists():
        return ""
    try:
        with closing(sqlite3.connect(db, timeout=30)) as conn:
            conn.execute("SELECT count(*) FROM sqlite_master").fetchone()
    except sqlite3.OperationalError:
        return ""  # busy, or no permission: nothing a backup would mend
    except sqlite3.DatabaseError as e:
        return str(e)
    return ""


def at_startup() -> None:
    """Before the database is opened: finish a restore, put a damaged library
    back, and copy it before a new version of the app changes it."""
    if _pending().exists():
        _finish()
    why = _unreadable(_db())
    if why:
        # Without this the app wouldn't start, and couldn't offer the backups.
        for b in all_backups():
            try:
                restore(b["name"], why="damaged")
            except BackupError as e:
                print(f"[backup] {b['name']}: {e}", flush=True)
                continue
            print(f"[backup] the library can't be opened ({why})", flush=True)
            _finish()
            break
    _before_update()


def _finish() -> None:
    try:
        _apply_pending()
    except Exception as e:  # noqa: BLE001
        # The library is still the one from before, unless the swap itself was
        # under way: then the next start has to finish it.
        if not _db().exists():
            raise
        print(f"[backup] the restore didn't go in: {e}", flush=True)
        shutil.rmtree(_pending(), ignore_errors=True)


def _before_update() -> None:
    version = os.environ.get("YTFEED_VERSION", "")
    if not version:
        return
    mark = folder() / ".version"
    try:
        if mark.read_text().strip() == version:
            return
    except OSError:
        pass
    if _db().exists():
        try:
            create("update")
        except BackupError as e:  # shown as a problem; the app still starts
            print(f"[backup] before updating: {e}", flush=True)
            return
    folder().mkdir(parents=True, exist_ok=True)
    mark.write_text(version)
