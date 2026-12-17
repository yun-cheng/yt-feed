"""Sync between two Macs (app/sync.py), against a stand-in for the server.

Each "Mac" is a database file of its own with the app's real schema. The
server here keeps the same rules as sync/src/worker.js (the newer change wins,
a change older than what's stored is dropped and keeps no number, pulling is
by sequence number) and its own tests check the Worker against those rules.
"""

import json
import sqlite3

import httpx
import pytest
from sqlalchemy import create_engine

from app import sync
from app.models import Base


class Server:
    def __init__(self):
        self.rows: dict[tuple[str, str], dict] = {}
        self.seq = 0

    def handle(self, request: httpx.Request) -> httpx.Response:
        if request.headers.get("authorization") != "Bearer ytf_test_key_000000000000":
            return httpx.Response(401, json={"error": "unknown sync key"})
        if request.url.path == "/v1/me":
            return httpx.Response(200, json={"account": "a", "name": "Me", "ai": {"allowed": False}})
        if request.url.path == "/v1/push":
            accepted = 0
            changes = json.loads(request.content)["changes"]
            # As the Worker: one row over 1MB and the whole push is refused.
            if any(len(json.dumps(c.get("data")).encode()) > 1_000_000 for c in changes):
                return httpx.Response(400, json={"error": "a row is too large"})
            for c in changes:
                old = self.rows.get((c["tbl"], c["key"]))
                if old and old["updated_at"] >= c["updated_at"]:
                    continue
                self.seq += 1
                accepted += 1
                self.rows[(c["tbl"], c["key"])] = {
                    "tbl": c["tbl"], "key": c["key"], "updated_at": c["updated_at"],
                    "deleted": bool(c.get("deleted")), "data": None if c.get("deleted") else c["data"],
                    "seq": self.seq}
            return httpx.Response(200, json={"accepted": accepted, "cursor": self.seq})
        since = int(request.url.params["since"])
        limit = int(request.url.params["limit"])
        newer = sorted((r for r in self.rows.values() if r["seq"] > since), key=lambda r: r["seq"])
        page = newer[:limit]
        return httpx.Response(200, json={
            "changes": page, "cursor": page[-1]["seq"] if page else since, "more": len(newer) > limit})

    def client(self):
        return httpx.Client(base_url="http://sync", transport=httpx.MockTransport(self.handle),
                            headers={"Authorization": "Bearer ytf_test_key_000000000000"})


class Mac:
    def __init__(self, path, owner_id=1):
        create_engine(f"sqlite:///{path}").dispose()
        engine = create_engine(f"sqlite:///{path}")
        Base.metadata.create_all(engine)
        engine.dispose()
        self.path = path
        self.conn = sqlite3.connect(path, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("INSERT INTO users (id, google_sub, api_key, email, name) VALUES (?, ?, ?, 'me@example.com', 'Me')",
                          (owner_id, f"local:{owner_id}", f"key{owner_id}"))
        self.owner = owner_id
        sync.install(self.conn)

    def run(self, sql, *params):
        return self.conn.execute(sql, params)

    def rows(self, sql, *params):
        return [dict(r) for r in self.conn.execute(sql, params)]

    def round(self, server):
        """What the app does every 20 seconds."""
        sync.snapshot(self.conn)
        with server.client() as client:
            while sync.push_once(self.conn, client):
                pass
            more = True
            while more:
                _, more = sync.pull_once(self.conn, client)


@pytest.fixture
def macs(tmp_path):
    return Mac(tmp_path / "a.db"), Mac(tmp_path / "b.db", owner_id=7), Server()


def both(a, b, server):
    a.round(server)
    b.round(server)
    a.round(server)


def history(mac):
    return mac.rows("SELECT user_id, youtube_id, position_seconds FROM watch_history ORDER BY youtube_id")


def test_a_watch_position_reaches_the_other_mac_and_comes_back(macs):
    a, b, server = macs
    a.run("INSERT INTO watch_history (user_id, title, youtube_id, position_seconds, duration_seconds, watched, is_short) "
          "VALUES (1, 'T', 'vid00000001', 30, 600, 0, 0)")
    both(a, b, server)
    # The row is the other Mac's owner's, whatever their id there.
    assert history(b) == [{"user_id": 7, "youtube_id": "vid00000001", "position_seconds": 30}]
    b.run("UPDATE watch_history SET position_seconds = 400 WHERE youtube_id = 'vid00000001'")
    both(b, a, server)
    assert history(a) == [{"user_id": 1, "youtube_id": "vid00000001", "position_seconds": 400}]


def test_applying_a_change_doesnt_send_it_back(macs):
    a, b, server = macs
    a.run("INSERT INTO watch_later (user_id, youtube_id, title, score) VALUES (1, 'vid00000002', 'T', 0)")
    both(a, b, server)
    assert b.rows("SELECT * FROM sync_outbox") == []
    seq = server.seq
    b.round(server)
    assert server.seq == seq


def test_the_newer_change_wins_on_both_macs(macs):
    a, b, server = macs
    a.run("INSERT INTO watch_history (user_id, title, youtube_id, position_seconds, duration_seconds, watched, is_short) "
          "VALUES (1, 'T', 'vid00000003', 10, 600, 0, 0)")
    both(a, b, server)
    # Both change it while offline; B's change is the later one.
    a.run("UPDATE watch_history SET position_seconds = 100 WHERE youtube_id = 'vid00000003'")
    b.run("UPDATE watch_history SET position_seconds = 200 WHERE youtube_id = 'vid00000003'")
    a.run("UPDATE sync_outbox SET changed_at = changed_at - 5000")
    a.round(server)  # A's older change reaches the server first
    both(b, a, server)
    assert history(a)[0]["position_seconds"] == 200
    assert history(b)[0]["position_seconds"] == 200


def test_a_deletion_travels(macs):
    a, b, server = macs
    a.run("INSERT INTO watch_later (user_id, youtube_id, title, score) VALUES (1, 'vid00000004', 'T', 0)")
    both(a, b, server)
    assert len(b.rows("SELECT * FROM watch_later")) == 1
    b.run("DELETE FROM watch_later WHERE youtube_id = 'vid00000004'")
    both(b, a, server)
    assert a.rows("SELECT * FROM watch_later") == []


def test_playlists_keep_their_items_and_dont_collide(macs):
    a, b, server = macs
    a.run("INSERT INTO playlists (id, name, created_at, user_id, youtube_id) VALUES (1, 'Cooking', '2026-12-01 10:00:00', 1, '')")
    a.run("INSERT INTO playlist_items (playlist_id, youtube_id, title, added_at) VALUES (1, 'vid00000005', 'Soup', '2026-12-01 10:01:00')")
    # B already has a playlist numbered 1 of its own.
    b.run("INSERT INTO playlists (id, name, created_at, user_id, youtube_id) VALUES (1, 'Music', '2026-12-02 09:00:00', 7, '')")
    both(a, b, server)
    got = b.rows("SELECT p.name, i.youtube_id FROM playlists p LEFT JOIN playlist_items i ON i.playlist_id = p.id ORDER BY p.name")
    assert got == [{"name": "Cooking", "youtube_id": "vid00000005"}, {"name": "Music", "youtube_id": None}]
    assert [r["name"] for r in a.rows("SELECT name FROM playlists ORDER BY name")] == ["Cooking", "Music"]
    # Renaming on one Mac renames it, rather than adding a third.
    b.run("UPDATE playlists SET name = 'Recipes' WHERE name = 'Cooking'")
    both(b, a, server)
    assert [r["name"] for r in a.rows("SELECT name FROM playlists ORDER BY name")] == ["Music", "Recipes"]


def test_an_item_that_arrives_before_its_playlist_waits_for_it(macs):
    a, b, server = macs
    a.run("INSERT INTO playlists (id, name, created_at, user_id, youtube_id) VALUES (1, 'P', '2026-12-01 10:00:00', 1, '')")
    a.run("INSERT INTO playlist_items (playlist_id, youtube_id, title, added_at) VALUES (1, 'vid00000006', 'X', '2026-12-01 10:01:00')")
    a.round(server)
    # Renamed afterwards: the playlist's newest version now comes after its item.
    a.run("UPDATE playlists SET name = 'P2'")
    a.round(server)
    with server.client() as client:  # B pulls one row a page
        more, pages = True, 0
        while more:
            body = client.get("/v1/pull", params={"since": sync._state(b.conn, "cursor", "0"), "limit": 1}).json()
            b.conn.execute("BEGIN IMMEDIATE")
            b.conn.execute("INSERT INTO sync_applying (x) VALUES (1)")
            sync._apply_page(b.conn, body["changes"], 7)
            b.conn.execute("DELETE FROM sync_applying")
            sync._set_state(b.conn, "cursor", str(body["cursor"]))
            b.conn.execute("COMMIT")
            more, pages = body["more"], pages + 1
    assert pages == 2
    assert b.rows("SELECT p.name, i.youtube_id FROM playlist_items i JOIN playlists p ON p.id = i.playlist_id") == [
        {"name": "P2", "youtube_id": "vid00000006"}]
    assert b.rows("SELECT * FROM sync_pending") == []


def test_the_same_data_on_both_macs_doesnt_arrive_twice(macs):
    a, b, server = macs
    for mac, uid in ((a, 1), (b, 7)):  # as if both imported the same data folder
        mac.run("DROP TRIGGER sync_bookmarks_ins")
        mac.run("INSERT INTO bookmarks (video_id, position_seconds, note, created_at, user_id) "
                "VALUES ('vid00000007', 12, 'good bit', '2026-11-30 08:00:00.123456', ?)", uid)
        mac.run("INSERT INTO chat_messages (user_id, video_id, role, content, created_at) "
                "VALUES (?, 'vid00000007', 'assistant', 'A summary', '2026-11-30 08:05:00')", uid)
        sync.install(mac.conn)
    both(a, b, server)
    for mac in (a, b):
        assert len(mac.rows("SELECT * FROM bookmarks")) == 1
        assert len(mac.rows("SELECT * FROM chat_messages")) == 1


def test_where_a_channels_scan_got_to_stays_on_each_mac(macs):
    a, b, server = macs
    a.run("INSERT INTO channels (youtube_id, title, archive_exhausted, source, group_name) "
          "VALUES ('UCxxxxxxxxxxxxxxxxxxxxxx', 'Chan', 0, 'subscription', 'Science')")
    a.run("INSERT INTO user_channels (user_id, channel_id, source) VALUES (1, 'UCxxxxxxxxxxxxxxxxxxxxxx', 'subscription')")
    both(a, b, server)
    assert b.rows("SELECT title, group_name, last_video_fetched FROM channels") == [
        {"title": "Chan", "group_name": "Science", "last_video_fetched": None}]
    assert len(b.rows("SELECT * FROM user_channels WHERE user_id = 7")) == 1
    a.run("DELETE FROM sync_outbox")
    a.run("UPDATE channels SET last_video_fetched = '2026-12-16 00:00:00', archive_cursor = 'x'")
    assert a.rows("SELECT * FROM sync_outbox") == []
    a.run("UPDATE channels SET group_name = 'Physics'")
    both(a, b, server)
    assert b.rows("SELECT group_name, last_video_fetched FROM channels") == [
        {"group_name": "Physics", "last_video_fetched": None}]


def test_notes_and_presets_meet_on_what_they_are_about(macs):
    a, b, server = macs
    a.run("INSERT INTO video_notes (user_id, video_id, labels, fields, note) VALUES (1, 'vid00000008', '[]', '{}', 'from A')")
    a.run("INSERT INTO filter_presets (user_id, name, filters) VALUES (1, 'short ones', '{}')")
    b.run("INSERT INTO video_notes (user_id, video_id, labels, fields, note) VALUES (7, 'vid00000009', '[]', '{}', 'from B')")
    both(a, b, server)
    assert [r["note"] for r in b.rows("SELECT note FROM video_notes ORDER BY video_id")] == ["from A", "from B"]
    assert b.rows("SELECT name FROM filter_presets") == [{"name": "short ones"}]
    b.run("UPDATE filter_presets SET name = 'quick'")
    both(b, a, server)
    assert a.rows("SELECT name FROM filter_presets") == [{"name": "quick"}]


def test_a_wrong_key_is_reported_as_such(macs, monkeypatch):
    a, _, server = macs
    monkeypatch.setattr(sync, "configured", lambda: ("http://sync", "ytf_wrong_key_0000000000000"))
    monkeypatch.setattr(sync.settings, "db_path", str(a.path))
    monkeypatch.setattr(sync, "client_for", lambda url, key: httpx.Client(
        base_url=url, transport=httpx.MockTransport(server.handle), headers={"Authorization": f"Bearer {key}"}))
    with pytest.raises(httpx.HTTPStatusError):
        sync.sync_now()
    assert "doesn't know this sync key" in sync.status_text()


def test_an_install_nobody_owns_yet_waits(tmp_path, monkeypatch):
    server = Server()
    a = Mac(tmp_path / "a.db")
    a.run("INSERT INTO playlists (id, name, created_at, user_id, youtube_id) VALUES (1, 'P', '2026-12-01', 1, '')")
    a.round(server)
    fresh = tmp_path / "fresh.db"
    Mac(fresh).run("DELETE FROM users")
    monkeypatch.setattr(sync.settings, "db_path", str(fresh))
    monkeypatch.setattr(sync, "configured", lambda: ("http://sync", "ytf_test_key_000000000000"))
    monkeypatch.setattr(sync, "client_for", lambda url, key: server.client())
    sync.sync_now()
    conn = sqlite3.connect(fresh)
    assert conn.execute("SELECT count(*) FROM playlists").fetchone() == (0,)
    conn.execute("INSERT INTO users (id, google_sub, api_key, email, name) VALUES (3, 'local:3', 'k3', 'x', 'X')")
    conn.commit()
    sync.sync_now()
    assert conn.execute("SELECT name, user_id FROM playlists").fetchall() == [("P", 3)]


def test_subscriptions_from_another_mac_start_a_scan(macs, monkeypatch):
    """A new install signs in and gets your channels, but no videos: each Mac
    fetches those itself. Waiting for the next scheduled scan left its feed
    empty for up to 15 minutes, so a round that brings subscriptions starts one."""
    a, b, server = macs
    scans = []
    monkeypatch.setattr(sync, "on_new_channels", lambda: scans.append(1))
    monkeypatch.setattr(sync, "_channels_arrived", False)

    a.run("INSERT INTO watch_later (user_id, youtube_id, title, score) VALUES (1, 'vid00000009', 'T', 0)")
    both(a, b, server)
    sync._scan_new_channels()
    assert scans == []  # nothing to scan for

    a.run("INSERT INTO channels (youtube_id, title, archive_exhausted, source) "
          "VALUES ('UCyyyyyyyyyyyyyyyyyyyyyy', 'Chan', 0, 'subscription')")
    a.run("INSERT INTO user_channels (user_id, channel_id, source) VALUES (1, 'UCyyyyyyyyyyyyyyyyyyyyyy', 'subscription')")
    a.round(server)
    b.round(server)
    sync._scan_new_channels()
    sync._scan_new_channels()
    assert scans == [1]  # once, for that round


def transcript(mac, vid, status, cues="[]"):
    mac.run("INSERT OR REPLACE INTO generated_captions (video_id, model, lang, cues, covered, duration, status, error) "
            "VALUES (?, 'whisper', 'zh', ?, 10, 10, ?, '')", vid, cues, status)


def transcripts(mac):
    return mac.rows("SELECT video_id, status, cues FROM generated_captions ORDER BY video_id")


def test_a_finished_transcript_reaches_the_other_mac_and_one_being_made_waits(macs):
    """Made again on the other Mac, it would cost that Mac the same minutes."""
    a, b, server = macs
    transcript(a, "vid00000001", "done", '[{"start":0,"text":"你好"}]')
    transcript(a, "vid00000002", "running")
    transcript(a, "vid00000003", "error")
    both(a, b, server)
    assert transcripts(b) == [{"video_id": "vid00000001", "status": "done", "cues": '[{"start":0,"text":"你好"}]'}]
    a.run("UPDATE generated_captions SET status = 'done', cues = '[1]' WHERE video_id = 'vid00000002'")
    both(a, b, server)
    assert [t["video_id"] for t in transcripts(b)] == ["vid00000001", "vid00000002"]


def test_transcripts_made_before_they_synced_still_go(macs):
    """A Mac that sent everything before transcripts traveled sends those it
    already has, and nothing it had sent already."""
    a, b, server = macs
    # Before: a Watch Later entry, sent long ago, and a transcript that didn't travel.
    sync.uninstall(a.conn)
    a.run("INSERT INTO watch_later (user_id, youtube_id, title) VALUES (1, 'vid00000009', 'T')")
    transcript(a, "vid00000001", "done")
    a.run("DELETE FROM sync_outbox")
    sync._set_state(a.conn, "snapshot", "1")
    sync.install(a.conn)
    a.round(server)
    assert {tbl for tbl, _ in server.rows} == {"generated_captions"}
    assert json.loads(sync._state(a.conn, "snapshot")) == sorted(t.name for t in sync.TABLES)
    b.round(server)
    assert [t["video_id"] for t in transcripts(b)] == ["vid00000001"]


def test_a_row_too_large_for_the_server_stays_and_the_rest_go(macs):
    """The server refuses a push holding a row over 1MB, and would go on
    refusing it: everything after would never sync."""
    a, b, server = macs
    huge = json.dumps([{"start": i, "text": "字" * 40} for i in range(9000)])
    assert len(huge.encode()) > sync.MAX_ROW_BYTES
    transcript(a, "vid00000001", "done", huge)
    transcript(a, "vid00000002", "done")
    a.run("INSERT INTO watch_later (user_id, youtube_id, title) VALUES (1, 'vid00000009', 'T')")
    both(a, b, server)
    assert [t["video_id"] for t in transcripts(b)] == ["vid00000002"]
    assert b.rows("SELECT youtube_id FROM watch_later") == [{"youtube_id": "vid00000009"}]


def test_a_mac_whose_app_learns_a_table_takes_its_rows_from_before(macs, monkeypatch):
    """The older app skipped the transcripts other Macs sent, and moved on past
    them. Updated, it goes back for them."""
    a, b, server = macs
    transcript(a, "vid00000001", "done")
    a.round(server)
    # b, as the version before transcripts traveled.
    older = {k: v for k, v in sync.BY_NAME.items() if k != "generated_captions"}
    monkeypatch.setattr(sync, "BY_NAME", older)
    b.round(server)
    assert transcripts(b) == []
    b.run("DELETE FROM sync_state WHERE name = 'tables'")   # older versions kept no list
    monkeypatch.undo()
    b.round(server)
    assert [t["video_id"] for t in transcripts(b)] == ["vid00000001"]
    # Once: the next round starts from where this one left off.
    assert json.loads(sync._state(b.conn, "tables")) == sorted(sync.BY_NAME)
