"""Sync: the same library, history and notes on each of your Macs.

Each Mac keeps its own whole database and works offline. What's yours (the
tables in `TABLES`) also goes to a small server (`sync/`, a Cloudflare Worker),
and every Mac takes from it what the others changed. The feed itself (186k
videos, the search index) never travels: each Mac scans YouTube on its own.

**Recording changes.** SQLite triggers on each synced table write the key of
every row that changes into `sync_outbox`, whichever code path changed it, so
nothing in the rest of the app has to remember to call anything. A row the
server sent is applied with `sync_applying` holding a row, which the triggers
check, so applying a change doesn't record it as a new one.

**Who wins.** The newer change, by when a Mac made it (`changed_at`, ms). The
server keeps only the newest version of each row; a Mac skips an incoming row
when it holds a newer change to that row that it hasn't pushed yet.

**Rows numbered by the database** (playlists, bookmarks, loops, Ask messages)
would collide: two Macs each make bookmark 120. Each gets a global id instead
(`sync_ids`), worked out from what the row *is* (its table, when it was made,
what it's about), so the same row imported onto two Macs gets the same id on
both rather than arriving twice. A playlist item names its playlist by that id
on the wire.

**One person per install.** Rows belong to the install's owner (the lowest
user id): `user_id` is left off on the way out and set to the owner on the way
in. Sync is for the Mac app, where that is always the case.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

import httpx

from app import runtime_config
from app.statusline import at, line, part
from app.config import settings

# How often a Mac pushes what changed here and pulls what changed elsewhere.
# Each tick is two small requests when nothing changed.
INTERVAL_SECONDS = 20
# The server refuses a push holding a row over 1MB (sync/src/worker.js), and
# would go on refusing it. A row that big (a transcript of a six-hour stream)
# stays on this Mac instead.
MAX_ROW_BYTES = 900_000
PUSH_BATCH = 200
PULL_PAGE = 500
TIMEOUT = 20.0
# How many pull pages a deferred row (missing parent FK) may stay in
# `sync_pending` before being dropped as permanently orphaned.
MAX_PENDING_ATTEMPTS = 5

NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
GID_NAMESPACE = uuid.UUID("6b1f3c2e-8d4a-4f6e-9a57-2c1e0d9b7f31")


@dataclass(frozen=True)
class Table:
    name: str
    # The row's key across Macs, without user_id. Empty for numbered tables,
    # whose key is their global id.
    key: tuple[str, ...] = ()
    user: bool = True
    # Numbered by the database: `id` stays local, the row travels by global id.
    numbered: bool = False
    # What identifies a numbered row, for its global id (see module docstring).
    identity: tuple[str, ...] = ()
    # Columns naming another numbered table's row: column -> that table.
    refs: dict[str, str] = field(default_factory=dict)
    # Only these columns travel (and only their changes count). Empty: all.
    columns: tuple[str, ...] = ()
    # Columns kept local even though the table travels.
    local: tuple[str, ...] = ()
    # The unique constraint to upsert on, when it isn't the key's own columns.
    conflict: tuple[str, ...] = ()
    # Only rows with this column at this value travel: (column, value).
    only: tuple[str, str] | None = None

    def sends(self, row) -> bool:
        return self.only is None or row[self.only[0]] == self.only[1]

    def only_sql(self, row: str) -> str:
        """The same test in SQL, for a trigger (`row` is NEW) or a query."""
        if self.only is None:
            return "1"
        column, value = self.only
        return f"{row}.\"{column}\" = '{value}'"



# Parents before children: a pull applies a page in this order.
TABLES: tuple[Table, ...] = (
    # Channels: what one is, and how it's grouped and labelled. Not where the
    # scan got to, which each Mac keeps for itself.
    Table("channels", key=("youtube_id",), user=False, columns=(
        "youtube_id", "title", "description", "thumbnail_url", "subscriber_count",
        "group_name", "created_at", "topics", "llm_labels", "video_label_vocab",
        "video_label_version", "label_stop_words", "source")),
    Table("imported_videos", key=("youtube_id",), user=False),
    Table("caption_translations", key=("video_id", "src_lang", "target_lang"), user=False),
    # Transcripts made on a Mac (Whisper), once finished: made again elsewhere,
    # they'd cost that Mac the same minutes of work.
    Table("generated_captions", key=("video_id", "model"), user=False, only=("status", "done")),
    Table("playlists", numbered=True, identity=("created_at", "name", "youtube_id")),
    Table("playlist_items", user=False, numbered=True,
          identity=("playlist_id", "youtube_id", "added_at"), refs={"playlist_id": "playlists"}),
    Table("user_channels", key=("channel_id",)),
    Table("hidden_channels", key=("channel_id",)),
    Table("channel_tags", key=("channel_id", "tag_name")),
    Table("channel_tag_rejections", key=("channel_id", "tag_name")),
    Table("user_settings", key=("key",)),
    Table("user_imports", key=("youtube_id",)),
    Table("watch_history", key=("youtube_id",)),
    Table("watch_later", key=("youtube_id",)),
    Table("video_notes", key=("video_id",), local=("id",), conflict=("user_id", "video_id")),
    Table("filter_presets", key=("name",), local=("id",), conflict=("user_id", "name")),
    Table("bookmarks", numbered=True, identity=("video_id", "created_at")),
    Table("video_loops", numbered=True, identity=("video_id", "created_at")),
    # Ask, summaries included: the answers are what cost money.
    Table("chat_messages", numbered=True, identity=("video_id", "role", "created_at")),
)
BY_NAME = {t.name: t for t in TABLES}
ORDER = {t.name: i for i, t in enumerate(TABLES)}


# ── Configuration and status ─────────────────────────────────────────


def configured() -> tuple[str, str] | None:
    url = runtime_config.get("sync_url").strip().rstrip("/")
    key = runtime_config.get("sync_key").strip()
    return (url, key) if url and key else None


@dataclass
class Status:
    last_ok: float | None = None
    error: str = ""
    # When it stopped working, while it doesn't (app/problems.py), and whether
    # that's the server not knowing the key.
    failing_since: float | None = None
    refused: bool = False
    pushed: int = 0
    pulled: int = 0
    # What the server said about sharing its owner's AI key with this account,
    # last round (see llm._endpoint). None until the first round.
    ai: dict | None = None
    # This Mac's account on the server, so the Admin page can tell it apart.
    account: str | None = None


status = Status()


def _failed(error: str, *, refused: bool = False) -> None:
    status.error, status.refused = error, refused
    status.failing_since = status.failing_since or time.time()


def status_line() -> dict[str, Any]:
    if not configured():
        return line(part("Off. Set the sync server's address and your sync key to turn it on."))
    if status.error:
        return line(part("Not syncing: {error}", error=status.error))
    if status.last_ok is None:
        return line(part("Starting…"))
    parts = [part("In sync, checked {ago}. {pushed} changes sent, {pulled} received since the app started.",
                  ago=at(status.last_ok), pushed=status.pushed, pulled=status.pulled)]
    ai = status.ai or {}
    if ai.get("allowed") and ai.get("available") and not runtime_config.openrouter_api_key():
        parts.append(part("AI features use the shared key: ${spent} of ${cap} this month.",
                          spent=f"{ai.get('spent_usd', 0):.2f}", cap=f"{ai.get('cap_usd', 0):.2f}"))
    return line(*parts)


def status_text() -> str:
    return status_line()["text"]


# ── The local bookkeeping ────────────────────────────────────────────


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(settings.db_path, timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


def _columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [r["name"] for r in conn.execute(f'PRAGMA table_info("{table}")')]


def _key_sql(t: Table, row: str) -> str:
    """The SQL for a row's key in a trigger (`row` is NEW or OLD)."""
    if t.numbered:
        return f"CAST({row}.id AS TEXT)"
    return "json_array(" + ", ".join(f'{row}."{c}"' for c in t.key) + ")"


_OWNER_SQL = "(SELECT id FROM users ORDER BY id LIMIT 1)"


def _trigger_plan(conn: sqlite3.Connection) -> tuple[str, list[str], list[str]]:
    """Build trigger DDL for all present synced tables and a deterministic version hash."""
    quiet = "NOT EXISTS (SELECT 1 FROM sync_applying)"
    record = (
        "INSERT INTO sync_outbox (tbl, k, changed_at, deleted) VALUES ('{tbl}', {key}, {now}, {deleted}) "
        "ON CONFLICT (tbl, k) DO UPDATE SET changed_at = excluded.changed_at, deleted = excluded.deleted;"
    )
    expected: list[str] = []
    scripts: list[str] = []
    for t in TABLES:
        if not _columns(conn, t.name):
            continue  # an older database without this table yet
        new_key, old_key = _key_sql(t, "NEW"), _key_sql(t, "OLD")
        of = (" OF " + ", ".join(f'"{c}"' for c in t.columns)) if t.columns else ""
        ins_owner = f" AND NEW.user_id = {_OWNER_SQL}" if t.user else ""
        upd_owner = f" AND (NEW.user_id = {_OWNER_SQL} OR OLD.user_id = {_OWNER_SQL})" if t.user else ""
        del_owner = f" AND OLD.user_id = {_OWNER_SQL}" if t.user else ""
        expected.extend((f"sync_{t.name}_ins", f"sync_{t.name}_upd", f"sync_{t.name}_del"))
        scripts.append(f"""
            DROP TRIGGER IF EXISTS sync_{t.name}_ins;
            DROP TRIGGER IF EXISTS sync_{t.name}_upd;
            DROP TRIGGER IF EXISTS sync_{t.name}_del;
            CREATE TRIGGER sync_{t.name}_ins AFTER INSERT ON "{t.name}" WHEN {quiet} AND {t.only_sql("NEW")}{ins_owner} BEGIN
                {record.format(tbl=t.name, key=new_key, now=NOW_MS, deleted=0)}
            END;
            CREATE TRIGGER sync_{t.name}_upd AFTER UPDATE{of} ON "{t.name}" WHEN {quiet} AND {t.only_sql("NEW")}{upd_owner} BEGIN
                INSERT INTO sync_outbox (tbl, k, changed_at, deleted)
                    SELECT '{t.name}', {old_key}, {NOW_MS}, 1 WHERE {old_key} IS NOT {new_key}
                    ON CONFLICT (tbl, k) DO UPDATE SET changed_at = excluded.changed_at, deleted = 1;
                {record.format(tbl=t.name, key=new_key, now=NOW_MS, deleted=0)}
            END;
            CREATE TRIGGER sync_{t.name}_del AFTER DELETE ON "{t.name}" WHEN {quiet}{del_owner} BEGIN
                {record.format(tbl=t.name, key=old_key, now=NOW_MS, deleted=1)}
            END;
        """)
    version = hashlib.sha256("\n".join(scripts).encode()).hexdigest()[:16]
    return version, expected, scripts


def install(conn: sqlite3.Connection, *, force: bool = False) -> None:
    """The bookkeeping tables and the triggers. Idempotent; skips trigger DDL
    when every expected trigger is already installed at the current version."""
    conn.executescript(f"""
        CREATE TABLE IF NOT EXISTS sync_outbox (
            tbl TEXT NOT NULL, k TEXT NOT NULL, changed_at INTEGER NOT NULL,
            deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tbl, k));
        CREATE TABLE IF NOT EXISTS sync_ids (
            tbl TEXT NOT NULL, local_id INTEGER NOT NULL, gid TEXT NOT NULL,
            PRIMARY KEY (tbl, local_id), UNIQUE (tbl, gid));
        CREATE TABLE IF NOT EXISTS sync_pending (
            tbl TEXT NOT NULL, k TEXT NOT NULL, change TEXT NOT NULL, PRIMARY KEY (tbl, k));
        CREATE TABLE IF NOT EXISTS sync_state (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sync_applying (x INTEGER);
        DELETE FROM sync_applying;
    """)
    version, expected, scripts = _trigger_plan(conn)
    if not force and _state(conn, "triggers_version") == version:
        existing = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")
        }
        if set(expected).issubset(existing):
            return
    for script in scripts:
        conn.executescript(script)
    _set_state(conn, "triggers_version", version)


def uninstall(conn: sqlite3.Connection) -> None:
    """Stop recording: sync was turned off. The next time it's turned on starts
    with a full snapshot, so nothing changed in between is lost."""
    for t in TABLES:
        for kind in ("ins", "upd", "del"):
            conn.execute(f"DROP TRIGGER IF EXISTS sync_{t.name}_{kind}")
    conn.execute("DELETE FROM sync_state WHERE name IN ('snapshot', 'triggers_version')")


def _state(conn, name: str, default: str = "") -> str:
    row = conn.execute("SELECT value FROM sync_state WHERE name = ?", (name,)).fetchone()
    return row["value"] if row else default


def _set_state(conn, name: str, value: str) -> None:
    conn.execute("INSERT INTO sync_state (name, value) VALUES (?, ?) "
                 "ON CONFLICT (name) DO UPDATE SET value = excluded.value", (name, value))


def owner_id(conn) -> int | None:
    row = conn.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()
    return row["id"] if row else None


# Tables that began to travel after the first Macs had sent everything. A Mac
# whose snapshot predates one ("snapshot" = "1") still sends that one's rows.
ADDED_LATER = {"generated_captions"}


def _snapshotted(conn) -> set[str]:
    done = _state(conn, "snapshot")
    if done == "1":
        return {t.name for t in TABLES} - ADDED_LATER
    try:
        return set(json.loads(done)) if done else set()
    except ValueError:
        return set()


def snapshot(conn: sqlite3.Connection) -> None:
    """Put every row already here into the outbox, once for each table: when
    sync is first turned on, and when a table begins to travel. Each is dated by
    its own timestamps where it has them, else as old as can be: a row the
    server holds a newer version of keeps that one."""
    done = _snapshotted(conn)
    # A table this database doesn't have yet waits for the round after it does.
    todo = [t for t in TABLES if t.name not in done and _columns(conn, t.name)]
    if not todo:
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        for t in todo:
            cols = _columns(conn, t.name)
            stamps = [f'"{c}"' for c in ("updated_at", "edited_at", "created_at", "added_at") if c in cols]
            stamp = stamps[0] if len(stamps) == 1 else f"COALESCE({', '.join(stamps)})"
            when = (f"COALESCE(CAST((julianday({stamp}) - 2440587.5) * 86400000 AS INTEGER), 1)"
                    if stamps else "1")
            table = f'"{t.name}"'
            owner_filter = f" AND {table}.user_id = {_OWNER_SQL}" if t.user else ""
            # A WHERE, even `WHERE 1`: SQLite needs one to tell the upsert from a join.
            conn.execute(
                f"INSERT INTO sync_outbox (tbl, k, changed_at, deleted) "
                f"SELECT '{t.name}', {_key_sql(t, table)}, {when}, 0 FROM {table} "
                f"WHERE {t.only_sql(table)}{owner_filter} "
                f"ON CONFLICT (tbl, k) DO NOTHING")
        _set_state(conn, "snapshot", json.dumps(sorted(done | {t.name for t in todo})))
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise


# Set in the database a backup puts back (app/backup.py), until it's been acted on.
RESTORED = "restored"


def send_restored(conn: sqlite3.Connection) -> None:
    """After a restore: everything in it counts as changed now, so it wins over
    what the server has, the deletions since included. What was added since
    stays, here and on your other Macs, because nothing here speaks against it."""
    if not _state(conn, RESTORED):
        return
    todo = [t for t in TABLES if _columns(conn, t.name)]
    conn.execute("BEGIN IMMEDIATE")
    try:
        for t in todo:
            table = f'"{t.name}"'
            owner_filter = f" AND {table}.user_id = {_OWNER_SQL}" if t.user else ""
            conn.execute(
                f"INSERT INTO sync_outbox (tbl, k, changed_at, deleted) "
                f"SELECT '{t.name}', {_key_sql(t, table)}, {NOW_MS}, 0 FROM {table} "
                f"WHERE {t.only_sql(table)}{owner_filter} "
                f"ON CONFLICT (tbl, k) DO UPDATE SET changed_at = excluded.changed_at, deleted = 0")
        _set_state(conn, "snapshot", json.dumps(sorted(_snapshotted(conn) | {t.name for t in todo})))
        conn.execute("DELETE FROM sync_state WHERE name = ?", (RESTORED,))
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise


# ── Global ids ───────────────────────────────────────────────────────


def _gid_for(conn, t: Table, row: sqlite3.Row) -> str:
    """This numbered row's global id, made on first use from what it is."""
    found = conn.execute("SELECT gid FROM sync_ids WHERE tbl = ? AND local_id = ?",
                         (t.name, row["id"])).fetchone()
    if found:
        return found["gid"]
    parts = []
    for c in t.identity:
        v = row[c] if c in row.keys() else None
        if c in t.refs and v is not None:
            v = _gid_for_id(conn, t.refs[c], v)
        parts.append(v)
    gid = str(uuid.uuid5(GID_NAMESPACE, json.dumps([t.name, *parts], default=str)))
    taken = conn.execute("SELECT 1 FROM sync_ids WHERE tbl = ? AND gid = ?", (t.name, gid)).fetchone()
    if taken:  # two rows that are the same thing, made here: keep them apart
        gid = str(uuid.uuid4())
    conn.execute("INSERT INTO sync_ids (tbl, local_id, gid) VALUES (?, ?, ?)", (t.name, row["id"], gid))
    return gid


def _gid_for_id(conn, table: str, local_id: int) -> str | None:
    row = conn.execute(f'SELECT * FROM "{table}" WHERE id = ?', (local_id,)).fetchone()
    if row is None:
        found = conn.execute("SELECT gid FROM sync_ids WHERE tbl = ? AND local_id = ?",
                             (table, local_id)).fetchone()
        return found["gid"] if found else None
    return _gid_for(conn, BY_NAME[table], row)


def _local_id(conn, table: str, gid: str) -> int | None:
    row = conn.execute("SELECT local_id FROM sync_ids WHERE tbl = ? AND gid = ?", (table, gid)).fetchone()
    return row["local_id"] if row else None


# ── Push ─────────────────────────────────────────────────────────────


def _outgoing(conn, t: Table, k: str, deleted: bool, owner: int | None) -> dict[str, Any] | None:
    """What the server is sent for one outbox entry, or None for nothing."""
    if t.numbered:
        local_id = int(k)
        row = None if deleted else conn.execute(f'SELECT * FROM "{t.name}" WHERE id = ?', (local_id,)).fetchone()
        if row is not None and t.user and row["user_id"] != owner:
            return None
        if row is None:
            gid = conn.execute("SELECT gid FROM sync_ids WHERE tbl = ? AND local_id = ?",
                               (t.name, local_id)).fetchone()
            # Made and deleted before it was ever sent: nothing to tell anyone.
            return {"key": gid["gid"], "deleted": True} if gid else None
        gid = _gid_for(conn, t, row)
        data = {c: row[c] for c in row.keys() if c not in ("id", "user_id")}
        for col, parent in t.refs.items():
            data[col] = _gid_for_id(conn, parent, row[col]) if row[col] is not None else None
        return {"key": gid, "deleted": False, "data": data}

    values = json.loads(k)
    where = " AND ".join(f'"{c}" IS ?' for c in t.key)
    params = list(values)
    if t.user:
        where += " AND user_id = ?"
        params.append(owner)
    row = None if deleted else conn.execute(f'SELECT * FROM "{t.name}" WHERE {where}', params).fetchone()
    if row is None:
        return {"key": k, "deleted": True}
    if not t.sends(row):
        return None
    keep = t.columns or tuple(row.keys())
    data = {c: row[c] for c in keep if c in row.keys() and c != "user_id" and c not in t.local}
    return {"key": k, "deleted": False, "data": data}


def _fits(out: dict[str, Any]) -> bool:
    """Whether the server will take this row. One it won't is kept here."""
    size = len(json.dumps(out.get("data"), default=str).encode())
    if size <= MAX_ROW_BYTES:
        return True
    print(f"[sync] kept on this Mac, too large to sync ({size // 1000} KB): {out['key'][:80]}", flush=True)
    return False


def push_once(conn, client: httpx.Client) -> int:
    """Send one batch from the outbox. Returns how many were sent."""
    owner = owner_id(conn)
    entries = conn.execute(
        "SELECT tbl, k, changed_at, deleted FROM sync_outbox ORDER BY changed_at LIMIT ?", (PUSH_BATCH,)
    ).fetchall()
    if not entries:
        return 0
    changes, sent = [], []
    conn.execute("BEGIN IMMEDIATE")  # global ids are written as they're made
    try:
        for e in entries:
            t = BY_NAME.get(e["tbl"])
            out = _outgoing(conn, t, e["k"], bool(e["deleted"]), owner) if t else None
            sent.append(e)
            if out is not None and _fits(out):
                changes.append({"tbl": e["tbl"], "updated_at": e["changed_at"], **out})
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    if changes:
        res = client.post("/v1/push", json={"changes": changes})
        res.raise_for_status()
    # Only entries nothing has changed since: a newer change goes next time.
    conn.executemany(
        "DELETE FROM sync_outbox WHERE tbl = ? AND k = ? AND changed_at = ?",
        [(e["tbl"], e["k"], e["changed_at"]) for e in sent])
    return len(changes)


# ── Pull ─────────────────────────────────────────────────────────────


class Later(Exception):
    """A change that names a row not here yet (a playlist item before its
    playlist); kept, and tried again after each page."""


def _local_newer(conn, t: Table, k: str, updated_at: int) -> bool:
    row = conn.execute("SELECT changed_at FROM sync_outbox WHERE tbl = ? AND k = ?", (t.name, k)).fetchone()
    return bool(row) and row["changed_at"] > updated_at


def apply_change(conn, c: dict[str, Any], owner: int | None) -> None:
    t = BY_NAME.get(c["tbl"])
    if t is None:
        return  # a table a newer version syncs; this one doesn't know it
    cols = set(_columns(conn, t.name))
    if not cols:
        return
    data = c.get("data") or {}

    if t.numbered:
        local_id = _local_id(conn, t.name, c["key"])
        if local_id is not None and _local_newer(conn, t, str(local_id), c["updated_at"]):
            return
        if c.get("deleted"):
            if local_id is not None:
                conn.execute(f'DELETE FROM "{t.name}" WHERE id = ?', (local_id,))
                conn.execute("DELETE FROM sync_ids WHERE tbl = ? AND local_id = ?", (t.name, local_id))
            return
        row = {k: v for k, v in data.items() if k in cols and k not in ("id", "user_id")}
        for col, parent in t.refs.items():
            if col not in row or row[col] is None:
                # Missing/null parent reference cannot satisfy a NOT NULL FK; drop safely.
                return
            parent_id = _local_id(conn, parent, row[col])
            if parent_id is None:
                raise Later()
            row[col] = parent_id
        if t.user:
            row["user_id"] = owner
        if local_id is not None and conn.execute(f'SELECT 1 FROM "{t.name}" WHERE id = ?', (local_id,)).fetchone():
            sets = ", ".join(f'"{k}" = ?' for k in row)
            conn.execute(f'UPDATE "{t.name}" SET {sets} WHERE id = ?', [*row.values(), local_id])
        else:
            names = ", ".join(f'"{k}"' for k in row)
            cur = conn.execute(f'INSERT INTO "{t.name}" ({names}) VALUES ({", ".join("?" * len(row))})',
                               list(row.values()))
            conn.execute("INSERT OR REPLACE INTO sync_ids (tbl, local_id, gid) VALUES (?, ?, ?)",
                         (t.name, cur.lastrowid, c["key"]))
        return

    if _local_newer(conn, t, c["key"], c["updated_at"]):
        return
    values = json.loads(c["key"])
    if c.get("deleted"):
        where = " AND ".join(f'"{col}" IS ?' for col in t.key)
        params = list(values)
        if t.user:
            where += " AND user_id = ?"
            params.append(owner)
        conn.execute(f'DELETE FROM "{t.name}" WHERE {where}', params)
        return
    row = {k: v for k, v in data.items() if k in cols and k != "user_id" and k not in t.local}
    row.update(dict(zip(t.key, values)))
    if t.user:
        row["user_id"] = owner
    target = t.conflict or ((*t.key, "user_id") if t.user else t.key)
    names = ", ".join(f'"{k}"' for k in row)
    updates = ", ".join(f'"{k}" = excluded."{k}"' for k in row if k not in target) or f'"{target[0]}" = "{target[0]}"'
    conn.execute(
        f'INSERT INTO "{t.name}" ({names}) VALUES ({", ".join("?" * len(row))}) '
        f'ON CONFLICT ({", ".join(chr(34) + x + chr(34) for x in target)}) DO UPDATE SET {updates}',
        list(row.values()))


# Called after a round that brought subscriptions from another Mac, so their
# videos are fetched now rather than at the next scheduled scan (up to 15
# minutes, the whole of a new install's first wait). Set by main's lifespan.
on_new_channels: Callable[[], Any] | None = None
_channels_arrived = False


def _apply_page(conn, changes: list[dict[str, Any]], owner: int | None) -> int:
    global _channels_arrived
    applied = 0
    changes = sorted(changes, key=lambda c: (ORDER.get(c["tbl"], 999), c.get("seq", 0)))
    pending = [json.loads(r["change"]) for r in conn.execute("SELECT change FROM sync_pending")]
    conn.execute("DELETE FROM sync_pending")
    for c in [*changes, *pending]:
        try:
            apply_change(conn, c, owner)
            applied += 1
            if c["tbl"] == "user_channels":
                _channels_arrived = True
        except Later:
            attempts = int(c.get("_attempts") or 0) + 1
            if attempts < MAX_PENDING_ATTEMPTS:
                deferred = {**c, "_attempts": attempts}
                conn.execute("INSERT OR REPLACE INTO sync_pending (tbl, k, change) VALUES (?, ?, ?)",
                             (c["tbl"], c["key"], json.dumps(deferred)))
            else:
                print(f"[sync] dropping orphaned pending change after {attempts} attempts: "
                      f"{c['tbl']} {str(c['key'])[:60]}", flush=True)
    return applied


def _catch_up_new_tables(conn) -> None:
    """A Mac whose app now syncs a table it didn't takes everything from the
    start, once: an older version passed that table's rows by, and moved its
    place in the server's list past them."""
    raw = _state(conn, "tables")
    try:
        known = set(json.loads(raw)) if raw else {t.name for t in TABLES} - ADDED_LATER
    except ValueError:
        known = set()
    if set(BY_NAME) - known:
        _set_state(conn, "cursor", "0")
    if set(BY_NAME) != known:
        _set_state(conn, "tables", json.dumps(sorted(BY_NAME)))


def pull_once(conn, client: httpx.Client) -> tuple[int, bool]:
    """Take one page from the server. Returns (changes applied, more waiting)."""
    _catch_up_new_tables(conn)
    since = int(_state(conn, "cursor", "0"))
    res = client.get("/v1/pull", params={"since": since, "limit": PULL_PAGE})
    res.raise_for_status()
    body = res.json()
    owner = owner_id(conn)
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute("INSERT INTO sync_applying (x) VALUES (1)")
        applied = _apply_page(conn, body["changes"], owner)
        conn.execute("DELETE FROM sync_applying")
        _set_state(conn, "cursor", str(body["cursor"]))
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    return applied, bool(body.get("more"))


# ── Running it ───────────────────────────────────────────────────────

_lock = threading.Lock()


def client_for(url: str, key: str) -> httpx.Client:
    return httpx.Client(base_url=url, headers={"Authorization": f"Bearer {key}"}, timeout=TIMEOUT)


def sync_now(push_only: bool = False) -> None:
    """One full round: everything out, then everything in. Blocking."""
    cfg = configured()
    if not cfg:
        return
    with _lock:
        conn = connect()
        try:
            install(conn)
            # A fresh install is nobody's until it's claimed (the Mac app does
            # that within a second of starting). Its rows have to be someone's.
            if owner_id(conn) is None:
                return
            # The account changed (a new key, or a new server): start over from
            # nothing on the server side, and send everything again.
            identity = f"{cfg[0]} {cfg[1][-12:]}"
            if _state(conn, "identity") != identity:
                conn.execute("DELETE FROM sync_state WHERE name IN ('snapshot', 'cursor')")
                _set_state(conn, "identity", identity)
            send_restored(conn)
            snapshot(conn)
            with client_for(*cfg) as client:
                me = client.get("/v1/me")
                me.raise_for_status()
                status.ai = me.json().get("ai")
                status.account = me.json().get("account")
                while (n := push_once(conn, client)):
                    status.pushed += n
                more = not push_only
                while more:
                    n, more = pull_once(conn, client)
                    status.pulled += n
            status.last_ok, status.error = time.time(), ""
            status.failing_since, status.refused = None, False
            _scan_new_channels()
        except httpx.HTTPStatusError as e:
            refused = e.response.status_code == 401
            _failed("the server doesn't know this sync key" if refused
                    else f"the server answered {e.response.status_code}", refused=refused)
            raise
        except httpx.HTTPError as e:
            _failed(f"can't reach the server ({type(e).__name__})")
            raise
        except Exception as e:
            _failed(str(e)[:200] or type(e).__name__)
            raise
        finally:
            conn.close()


def _scan_new_channels() -> None:
    global _channels_arrived
    if not _channels_arrived:
        return
    _channels_arrived = False
    if on_new_channels:
        try:
            on_new_channels()
        except Exception as e:  # noqa: BLE001 — the scheduled scan gets them anyway
            print(f"[sync] starting a scan: {e}", flush=True)


def turned_off() -> None:
    conn = connect()
    try:
        uninstall(conn)
    finally:
        conn.close()


_wake = asyncio.Event()


def wake() -> None:
    """Sync soon rather than at the next tick (a setting changed, "sync now")."""
    _wake.set()


async def loop() -> None:
    """The background job: a round every INTERVAL_SECONDS while sync is on."""
    was_on = None
    while True:
        on = configured() is not None
        try:
            if on:
                await asyncio.to_thread(sync_now)
            elif was_on:
                await asyncio.to_thread(turned_off)
        except Exception as e:  # noqa: BLE001 — reported in status; the next tick retries
            if status.failing_since is None:  # turning it off, or opening the database
                _failed(str(e)[:200] or type(e).__name__)
            print(f"[sync] {status.error}", flush=True)
        was_on = on
        _wake.clear()
        try:
            await asyncio.wait_for(_wake.wait(), timeout=INTERVAL_SECONDS)
        except asyncio.TimeoutError:
            pass
