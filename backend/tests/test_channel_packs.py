"""Channel packs (app/channel_packs.py): a channel's video list shared through
the sync server, so a new Mac reaches as far back as the oldest one does."""

import gzip
import json
import sqlite3

import httpx
import pytest
from sqlalchemy import create_engine

from app import channel_packs, sync
from app.models import Base

CH = "UCabcdefghijklmnopqrstuv"
DAY = 24 * 3600


class Server:
    """The pack rules of sync/src/worker.js (its own tests check the Worker)."""

    def __init__(self):
        self.packs: dict[str, dict] = {}
        self.requests = 0

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests += 1
        parts = request.url.path.split("/")
        ch = parts[3]
        meta = self.packs.get(ch)
        if request.method == "GET" and len(parts) == 4:
            if not meta:
                return httpx.Response(404, json={"error": "no pack"})
            return httpx.Response(200, json={k: meta[k] for k in ("videos", "parts", "bytes", "updated_at")})
        if request.method == "GET":
            return httpx.Response(200, content=meta["body"][int(parts[4]) * 1000:(int(parts[4]) + 1) * 1000])
        videos = int(request.headers["x-videos"])
        if meta and videos < meta["videos"]:
            return httpx.Response(409, json={"videos": meta["videos"]})
        body = request.content
        self.packs[ch] = {"videos": videos, "parts": -(-len(body) // 1000), "bytes": len(body),
                          "updated_at": int(self.now * 1000), "body": body}
        return httpx.Response(200, json={"videos": videos})


class Mac:
    def __init__(self, path):
        engine = create_engine(f"sqlite:///{path}")
        Base.metadata.create_all(engine)
        engine.dispose()
        self.path = str(path)
        self.conn = sqlite3.connect(path, isolation_level=None)
        self.conn.execute("INSERT INTO users (id, google_sub, api_key, email, name) VALUES (1, 'local:1', 'k', 'me@example.com', 'Me')")
        self.conn.execute("INSERT INTO channels (youtube_id, title) VALUES (?, 'Big Talk')", (CH,))
        self.conn.execute("INSERT INTO user_channels (user_id, channel_id, source) VALUES (1, ?, 'subscription')", (CH,))

    def add(self, vid, title="t", day=1, views=10, thumb="https://i.ytimg.com/vi/x/hq.jpg"):
        self.conn.execute(
            "INSERT INTO videos (youtube_id, channel_id, title, description, thumbnail_url, published_at, "
            "duration_seconds, view_count, like_count, comment_count, is_short, last_updated) "
            "VALUES (?, ?, ?, 'd', ?, ?, 60, ?, 1, 0, 0, '2026-01-01 00:00:00')",
            (vid, CH, title, thumb, f"2020-01-{day:02d} 00:00:00", views))

    def videos(self):
        return dict(self.conn.execute("SELECT youtube_id, title FROM videos WHERE channel_id = ? ORDER BY youtube_id", (CH,)))


@pytest.fixture
def world(tmp_path, monkeypatch):
    server = Server()
    server.now = 1_800_000_000.0
    real = httpx.Client
    monkeypatch.setattr(channel_packs.httpx, "Client",
                        lambda **kw: real(transport=httpx.MockTransport(server.handle), **kw))
    monkeypatch.setattr(sync, "configured", lambda: ("http://sync", "ytf_test_key_000000000000"))
    macs = {"old": Mac(tmp_path / "old.db"), "new": Mac(tmp_path / "new.db")}
    current = {}

    def run(name, now=None):
        current["mac"] = macs[name]
        monkeypatch.setattr(sync, "connect", lambda: sqlite3.connect(macs[name].path, isolation_level=None,
                                                                    factory=sqlite3.Connection))
        return channel_packs.run_once(now or server.now)
    return server, macs, run


@pytest.fixture(autouse=True)
def rows(monkeypatch):
    # sync.connect gives rows by name; so does this stand-in.
    real = sqlite3.connect

    def connect(*a, **kw):
        kw.pop("factory", None)
        c = real(*a, **kw)
        c.row_factory = sqlite3.Row
        return c
    monkeypatch.setattr(sqlite3, "connect", connect)


def test_a_new_mac_takes_the_history_the_old_one_holds(world):
    server, macs, run = world
    for i in range(30):
        macs["old"].add(f"old{i:08d}", title=f"old video {i}", day=1 + i % 28)
    assert run("old")["sent"] == 1
    macs["new"].add("old00000001", title="what this Mac fetched itself")
    got = run("new")
    assert got["taken"] == 1 and got["videos"] == 29
    videos = macs["new"].videos()
    assert len(videos) == 30
    assert videos["old00000002"] == "old video 2"
    # What a Mac already holds wins over the pack's copy.
    assert videos["old00000001"] == "what this Mac fetched itself"


def test_a_mac_holding_fewer_never_shrinks_the_pack_and_one_holding_more_grows_it(world):
    server, macs, run = world
    for i in range(10):
        macs["old"].add(f"old{i:08d}")
    run("old")
    macs["new"].add("new00000001")
    run("new")  # takes the 10, then holds 11: more than the pack
    assert server.packs[CH]["videos"] == 11
    # The old Mac, a day later, takes the one it lacks.
    run("old", server.now + DAY)
    assert len(macs["old"].videos()) == 11


def test_each_channel_is_checked_once_a_day(world):
    server, macs, run = world
    macs["old"].add("old00000001")
    run("old")
    before = server.requests
    assert run("old", server.now + 3600)["checked"] == 0
    assert server.requests == before
    assert run("old", server.now + DAY)["checked"] == 1


def test_a_pack_untouched_for_a_month_is_sent_again(world):
    server, macs, run = world
    macs["old"].add("old00000001", views=10)
    run("old")
    macs["old"].conn.execute("UPDATE videos SET view_count = 999")
    run("old", server.now + 2 * DAY)
    assert server.packs[CH]["videos"] == 1
    assert b"999" not in gzip.decompress(server.packs[CH]["body"])
    run("old", server.now + 31 * DAY)
    assert json.loads(gzip.decompress(server.packs[CH]["body"]))["videos"][0]["view_count"] == 999


def test_what_isnt_a_video_from_youtube_stays_out(world):
    server, macs, run = world
    good = {"youtube_id": "good0000001", "title": "real", "published_at": "2020-01-01 00:00:00", "view_count": 5}
    bad = [
        {**good, "youtube_id": "../../x"},
        {**good, "youtube_id": "bad00000001", "thumbnail_url": "https://evil.example/pic.jpg"},
        {**good, "youtube_id": "bad00000002", "view_count": -3},
        {**good, "youtube_id": "bad00000003", "published_at": "yesterday"},
        {**good, "youtube_id": "bad00000004", "title": {"not": "text"}},
        "not a video",
    ]
    body = gzip.compress(json.dumps({"v": 1, "channel_id": CH, "videos": [good, *bad]}).encode())
    server.packs[CH] = {"videos": 7, "parts": -(-len(body) // 1000), "bytes": len(body),
                        "updated_at": int(server.now * 1000), "body": body}
    assert run("new")["videos"] == 1
    assert macs["new"].videos() == {"good0000001": "real"}


def test_a_pack_for_another_channel_is_ignored(world):
    server, macs, run = world
    body = gzip.compress(json.dumps({"v": 1, "channel_id": "UCzzzzzzzzzzzzzzzzzzzzzz",
                                     "videos": [{"youtube_id": "good0000001", "published_at": "2020-01-01"}]}).encode())
    server.packs[CH] = {"videos": 1, "parts": 1, "bytes": len(body), "updated_at": int(server.now * 1000), "body": body}
    assert run("new")["videos"] == 0
    assert macs["new"].videos() == {}


def test_without_a_sync_server_nothing_happens(world, monkeypatch):
    server, macs, run = world
    monkeypatch.setattr(sync, "configured", lambda: None)
    assert run("old") == {"checked": 0, "taken": 0, "videos": 0, "sent": 0}
    assert server.requests == 0


def test_a_pack_the_server_refused_is_sent_again_next_run(world, monkeypatch):
    """A server that can't take packs yet (one not updated) answers 404: that's
    no reason to wait a day."""
    server, macs, run = world
    macs["old"].add("old00000001")
    real = server.handle
    monkeypatch.setattr(server, "handle", lambda r: httpx.Response(404, json={"error": "not found"}))
    assert run("old")["sent"] == 0
    monkeypatch.setattr(server, "handle", real)
    assert run("old", server.now + 60)["sent"] == 1
