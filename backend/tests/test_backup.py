"""The library's backups (app/backup.py): each one checked, kept for so long,
and put back whole, with sync told about it."""

import io
import os
import sqlite3
import sys
import time
import zipfile

import pytest

from app import backup, logstamp, problems, runtime_config, sync, youtube_api, ytdl
from app.config import settings
from tests.test_sync import Mac, Server, both


@pytest.fixture
def home(tmp_path, monkeypatch):
    """A library of its own, with one person and a history row in it."""
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "db_path", str(tmp_path / "youtube_feed.db"))
    monkeypatch.setattr(settings, "config_dir", str(tmp_path / "config"))
    (tmp_path / "config").mkdir()
    (tmp_path / "config" / "categories.yaml").write_text("topics: [old]\n")
    for name, value in (("last_error", ""), ("last_error_at", None), ("last_error_damaged", False)):
        monkeypatch.setattr(backup, name, value)
    mac = Mac(tmp_path / "youtube_feed.db")
    mac.run("PRAGMA journal_mode = WAL")
    watch(mac, "vid00000001", 30)
    runtime_config.invalidate()
    yield mac
    mac.conn.close()
    runtime_config.invalidate()


def watch(mac, vid, position):
    mac.run("INSERT INTO watch_history (user_id, title, youtube_id, position_seconds, duration_seconds, watched, is_short) "
            "VALUES (1, 'T', ?, ?, 600, 0, 0)", vid, position)


def positions(path=None):
    with sqlite3.connect(path or settings.db_path) as c:
        return dict(c.execute("SELECT youtube_id, position_seconds FROM watch_history"))


def restart(home):
    """What a restart is to the file: closed, then the startup step."""
    home.conn.close()
    backup.at_startup()


def test_a_backup_holds_the_library_and_the_topics_and_only_you_can_read_it(home, tmp_path):
    made = backup.create("manual")
    f = backup.folder() / made["name"]
    assert f.stat().st_mode & 0o077 == 0 and backup.folder().stat().st_mode & 0o077 == 0
    with zipfile.ZipFile(f) as z:
        assert sorted(z.namelist()) == ["config/categories.yaml", "youtube_feed.db"]
        (tmp_path / "x.db").write_bytes(z.read("youtube_feed.db"))
    # The row was still in the -wal, not in the file itself.
    assert positions(tmp_path / "x.db") == {"vid00000001": 30}
    assert [b["name"] for b in backup.all_backups()] == [made["name"]]
    assert not (backup.folder() / ".making").exists()


def test_a_damaged_library_is_not_kept_as_a_backup(home):
    good = backup.create("daily")
    home.run("PRAGMA wal_checkpoint(TRUNCATE)")
    home.conn.close()
    with open(settings.db_path, "r+b") as f:  # everything past the first pages
        f.seek(4096 * 4)
        f.write(b"\xff" * (os.path.getsize(settings.db_path) - 4096 * 4))
    with pytest.raises(backup.Damaged):
        backup.create("daily")
    assert [b["name"] for b in backup.all_backups()] == [good["name"]]
    assert backup.last_error_damaged


def test_no_room_says_so_and_a_later_success_clears_it(home, monkeypatch):
    monkeypatch.setattr(backup, "SPARE_BYTES", 10**18)
    with pytest.raises(backup.BackupError, match="free space"):
        backup.create("daily")
    since = backup.last_error_at
    with pytest.raises(backup.BackupError):
        backup.create("daily")
    assert backup.last_error_at == since and not backup.last_error_damaged
    assert problems._backup()["id"] == "backup"
    monkeypatch.setattr(backup, "SPARE_BYTES", 0)
    backup.create("daily")
    assert problems._backup() is None


def test_what_is_kept(home):
    backup.folder().mkdir()
    now = time.time()
    def put(reason, days):
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now - days * 86400))
        (backup.folder() / f"ytfeed-{stamp}-{reason}.zip").write_bytes(b"x")
    for d in range(60):
        put("daily", d)
    for d in range(6):
        put("update", d)
        put("manual", d)
    (backup.folder() / "mine.zip").write_bytes(b"x")
    backup._prune()
    left = backup.all_backups()
    age = lambda reason: [round((now - b["made_at"]) / 86400) for b in left if b["reason"] == reason]
    assert age("update") == [0, 1, 2] and age("manual") == [0, 1, 2, 3, 4]
    daily = age("daily")
    assert daily[:7] == [0, 1, 2, 3, 4, 5, 6]
    # Then a week apart, about a month back.
    assert 2 <= len(daily) - 7 <= 3 and 14 <= daily[-1] <= 28
    assert (backup.folder() / "mine.zip").exists()  # nobody else's file


def test_one_a_day(home):
    assert backup.due()
    backup.create("daily")
    assert not backup.due()
    assert backup.due(time.time() + backup.DAY + 5)


def test_a_restore_brings_the_library_back_and_saves_what_was_there(home, tmp_path):
    made = backup.create("manual")
    home.run("DELETE FROM watch_history")
    watch(home, "vid00000002", 7)
    (tmp_path / "config" / "categories.yaml").write_text("topics: [new]\n")
    home.run("INSERT INTO app_settings (key, value) VALUES ('sync_key', 'todays')")

    backup.restore(made["name"])
    assert positions() == {"vid00000002": 7}  # nothing yet: the app has it open
    restart(home)
    assert positions() == {"vid00000001": 30}
    assert (tmp_path / "config" / "categories.yaml").read_text() == "topics: [old]\n"
    # The keys are today's.
    with sqlite3.connect(settings.db_path) as c:
        assert c.execute("SELECT value FROM app_settings WHERE key = 'sync_key'").fetchone() == ("todays",)
    assert backup.last_restore()["why"] == "asked"
    assert problems._recovered() is None

    # And back again, from the copy the restore made.
    undo = next(b for b in backup.all_backups() if b["reason"] == "restore")
    backup.restore(undo["name"])
    backup.at_startup()
    assert positions() == {"vid00000002": 7}


def test_a_start_with_nothing_to_restore_changes_nothing(home):
    restart(home)
    assert positions() == {"vid00000001": 30} and backup.all_backups() == []


def test_a_restore_cut_short_is_finished_or_forgotten(home):
    made = backup.create("manual")
    home.run("DELETE FROM watch_history")
    # Stopped while unpacking: no marker, so it's no restore.
    (backup.folder() / ".restoring").mkdir()
    (backup.folder() / ".restoring" / backup.DB_NAME).write_bytes(b"half")
    restart(home)
    assert positions() == {} and not (backup.folder() / ".restoring").exists()
    # Stopped with the old file gone and the new one not in yet.
    backup.restore(made["name"])
    os.unlink(settings.db_path)
    backup.at_startup()
    assert positions() == {"vid00000001": 30}


def test_only_a_backup_can_be_restored(home, tmp_path):
    (tmp_path / "elsewhere.zip").write_bytes(b"x")
    for name in ("../elsewhere.zip", "elsewhere.zip", "ytfeed-20260101T000000Z-daily.zip"):
        with pytest.raises(backup.BackupError):
            backup.restore(name)
    backup.folder().mkdir(exist_ok=True)
    (backup.folder() / "ytfeed-20260101T000000Z-daily.zip").write_bytes(b"not a zip")
    with pytest.raises(backup.BackupError, match="can't be read"):
        backup.restore("ytfeed-20260101T000000Z-daily.zip")
    assert not (backup.folder() / ".restoring").exists()


def test_a_library_that_cant_be_opened_comes_back_by_itself(home, tmp_path):
    backup.create("daily")
    home.conn.close()
    for f in tmp_path.glob("youtube_feed.db*"):
        f.unlink()
    (tmp_path / "youtube_feed.db").write_bytes(b"\x00garbage" * 2000)
    backup.at_startup()
    assert positions() == {"vid00000001": 30}
    assert problems._recovered()["id"] == "recovered"
    assert list(tmp_path.glob("youtube_feed.db.damaged-*"))  # kept, not deleted
    # The server's newer changes are wanted here, so nothing claims to be new.
    with sqlite3.connect(settings.db_path) as c:
        assert not c.execute("SELECT 1 FROM sync_state WHERE name = 'restored'").fetchone()


def test_a_new_version_copies_the_library_first_and_once(home, monkeypatch):
    monkeypatch.setenv("YTFEED_VERSION", "2027.1.1")
    restart(home)
    backup.at_startup()
    assert [b["reason"] for b in backup.all_backups()] == ["update"]
    monkeypatch.setenv("YTFEED_VERSION", "2027.1.2")
    backup.at_startup()
    assert [b["reason"] for b in backup.all_backups()] == ["update", "update"]


def test_with_sync_a_restore_wins_over_what_was_deleted_since(home, tmp_path):
    server, other = Server(), Mac(tmp_path / "other.db", owner_id=7)
    home.run("INSERT INTO playlists (id, user_id, name, created_at, youtube_id) VALUES (5, 1, 'Mine', '2026-01-01', '')")
    both(home, other, server)
    made = backup.create("manual")
    home.run("DELETE FROM watch_history")
    home.run("DELETE FROM playlists")
    watch(home, "vid00000002", 7)
    both(home, other, server)
    assert other.rows("SELECT name FROM playlists") == []

    time.sleep(0.01)  # a change is dated to the millisecond
    backup.restore(made["name"])
    restart(home)
    home.conn = sqlite3.connect(settings.db_path, isolation_level=None)
    home.conn.row_factory = sqlite3.Row
    sync.install(home.conn)
    sync.send_restored(home.conn)
    both(home, other, server)
    for mac in (home, other):
        # What was deleted is back on both, and what was added since is still there.
        assert {r["youtube_id"]: r["position_seconds"] for r in mac.rows("SELECT * FROM watch_history")} == {
            "vid00000001": 30, "vid00000002": 7}
        assert mac.rows("SELECT name FROM playlists") == [{"name": "Mine"}]
    # Once: the next round has nothing more to say.
    sync.send_restored(home.conn)
    assert home.rows("SELECT * FROM sync_outbox") == []


# ── The endpoints ────────────────────────────────────────────────────


@pytest.fixture
def folder(tmp_path, monkeypatch):
    monkeypatch.setattr(backup, "folder", lambda: tmp_path / "backups")
    for name, value in (("last_error", ""), ("last_error_at", None), ("last_error_damaged", False)):
        monkeypatch.setattr(backup, name, value)
    return tmp_path / "backups"


async def test_back_up_and_restore_over_the_api(client, folder, monkeypatch):
    from app.routers import backups

    stopped = []
    async def stop():
        stopped.append(True)
    monkeypatch.setattr(backups, "_stop", stop)
    made = (await client.post("/api/backups")).json()
    assert (await client.get("/api/backups")).json()["backups"][0]["name"] == made["name"]
    r = await client.post("/api/backups/restore", json={"name": made["name"]})
    assert r.json() == {"restarting": False} and not stopped
    monkeypatch.setattr(settings, "ytfeed_desktop", True)
    r = await client.post("/api/backups/restore", json={"name": made["name"]})
    assert r.json() == {"restarting": True} and stopped
    assert (await client.post("/api/backups/restore", json={"name": "../x"})).status_code == 400


@pytest.mark.no_seeded_user
async def test_nobody_signed_in_gets_neither(client, folder):
    assert (await client.get("/api/backups")).status_code in (401, 403)
    assert (await client.post("/api/backups")).status_code in (401, 403)
    assert (await client.get("/api/problems")).json() == {"problems": [], "restored": None}


# ── What's wrong ─────────────────────────────────────────────────────


@pytest.fixture
def calm(monkeypatch, folder):
    for name, value in (("_scan_failures", 0), ("_scan_since", None), ("_scan_blocked", False), ("_scan_error", "")):
        monkeypatch.setattr(problems, name, value)
    monkeypatch.setattr(sync, "status", sync.Status())
    monkeypatch.setattr(sync, "configured", lambda: ("http://sync", "k"))
    monkeypatch.setattr(youtube_api, "youtube_credentials_status", lambda force=False: {"ok": None, "reason": ""})
    ytdl.reset()
    yield
    ytdl.reset()


async def ids(client):
    return [p["id"] for p in (await client.get("/api/problems")).json()["problems"]]


async def test_sync_is_a_problem_after_a_while_and_a_refused_key_at_once(client, calm):
    assert await ids(client) == []
    sync._failed("the server answered 500")
    assert await ids(client) == []  # 20 seconds of trouble isn't news
    sync.status.failing_since -= problems.SYNC_GRACE
    sync._failed("the server answered 500")  # the next try: still since then
    assert await ids(client) == ["sync"]
    sync.status = sync.Status()
    sync._failed("the server doesn't know this sync key", refused=True)
    assert await ids(client) == ["sync_key"]


async def test_scans_that_get_nothing_through(client, calm):
    t = time.time()
    problems.scan_finished(t, channels=3)
    assert await ids(client) == []  # once could be a Mac waking up
    problems.scan_finished(t + 1, channels=3)
    assert await ids(client) == ["scan"]
    ytdl.note_failure("Sign in to confirm you're not a bot")
    problems.scan_finished(t + 2, channels=3, bot_checks_before=0)
    assert await ids(client) == ["scan_blocked"]
    ytdl.note_success()
    assert await ids(client) == []  # the scan now running gets through
    problems.scan_finished(t, channels=3)
    assert problems._scan_failures == 0
    problems.scan_finished(time.time() + 5, channels=0)  # following nobody
    assert problems._scan_failures == 0


async def test_a_youtube_sign_in_gone_bad(client, calm, monkeypatch):
    monkeypatch.setattr(youtube_api, "youtube_credentials_status", lambda force=False: {"ok": False, "reason": "expired"})
    assert await ids(client) == ["youtube"]


async def test_old_subscriptions_are_a_reminder(client, calm, db, seeded_user):
    from datetime import datetime, timedelta

    from app.models import Channel, User, UserChannel

    user = await db.get(User, seeded_user.id)
    user.last_resync_at = datetime.utcnow() - timedelta(days=20)
    await db.commit()
    assert await ids(client) == []  # follows nobody from YouTube
    db.add(Channel(youtube_id="UC1", title="A", source="subscription"))
    db.add(UserChannel(user_id=user.id, channel_id="UC1"))
    await db.commit()
    assert await ids(client) == ["subscriptions"]
    user.last_resync_at = datetime.utcnow()
    await db.commit()
    assert await ids(client) == []


# ── The log ──────────────────────────────────────────────────────────


def test_every_line_of_the_log_says_when(monkeypatch):
    out = io.StringIO()
    log = logstamp.Stamped(out)
    print("one", file=log)
    print("two\nthree", end="", file=log)
    print("", file=log)
    print("", file=log)
    lines = out.getvalue().splitlines()
    assert [l[20:] for l in lines[:3]] == ["one", "two", "three"] and lines[3] == ""
    assert all(l[4] == "-" and l[13] == ":" for l in lines[:3])
