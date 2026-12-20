"""Targeted regression tests for P0-P2 backend security and correctness fixes (C3-C6, H1-H9, M8-M9)."""

from __future__ import annotations

import asyncio
import gzip
import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import create_engine, func, select

from app import (
    app_settings,
    archive,
    auth,
    auth_google,
    channel_packs,
    cron_update,
    llm,
    sync,
    users,
    video_labels,
    youtube_api,
)
from app.config import settings
from app.database import Base, async_session
from app.main import app
from app.models import (
    Channel,
    ChannelTag,
    ChannelTagRejection,
    ChatMessage,
    FilterPreset,
    LocalFolder,
    LocalVideo,
    Notification,
    SummaryJob,
    User,
    Video,
    VideoLoop,
    VideoRating,
    YouTubeHistoryWriteback,
    YouTubeHomeItem,
)
from app.routers import feed as feed_router
from app.routers import imported as imported_router
from app.routers import likes as likes_router
from app.routers import local as local_router
from app.routers import subscriptions as subs_router
from app.routers import tags as tags_router


# ── C3: People management authorization & full user-data cleanup ──────


@pytest.mark.no_seeded_user
async def test_c3_non_owner_cannot_manage_people(client, db):
    owner = await users.ensure_local_user(db)
    sister = User(name="Sister", api_key=users.new_api_key(), login_token="tok-sis")
    brother = User(name="Brother", api_key=users.new_api_key(), login_token="tok-bro")
    db.add_all([sister, brother])
    await db.commit()

    sis_headers = {"Authorization": f"Bearer {sister.api_key}"}
    assert (await client.post("/api/users", json={"name": "Intruder"}, headers=sis_headers)).status_code == 403
    assert (await client.post(f"/api/users/{owner.id}/link", headers=sis_headers)).status_code == 403
    assert (await client.post(f"/api/users/{brother.id}/link", headers=sis_headers)).status_code == 403
    assert (await client.delete(f"/api/users/{owner.id}", headers=sis_headers)).status_code == 403
    assert (await client.delete(f"/api/users/{brother.id}", headers=sis_headers)).status_code == 403


@pytest.mark.no_seeded_user
async def test_c3_removing_person_deletes_all_user_owned_tables(client, db):
    owner = await users.ensure_local_user(db)
    sister = User(name="Sister", api_key=users.new_api_key(), login_token="tok-sis")
    db.add(sister)
    await db.commit()

    # Seed all 8 previously-missed user-owned tables for both owner and sister.
    for u in (owner, sister):
        db.add(FilterPreset(user_id=u.id, name=f"preset-{u.id}", filters="{}"))
        db.add(VideoLoop(user_id=u.id, video_id="vid12345678", a_seconds=1.0, b_seconds=5.0))
        db.add(ChatMessage(user_id=u.id, video_id="vid12345678", role="user", content="hi"))
        db.add(SummaryJob(user_id=u.id, video_id="vid12345678", status="done"))
        db.add(Notification(user_id=u.id, kind="summary", title="done"))
        db.add(YouTubeHomeItem(user_id=u.id, youtube_id="vid12345678", title="home"))
        db.add(VideoRating(user_id=u.id, youtube_id="vid12345678", rating="like"))
        db.add(YouTubeHistoryWriteback(user_id=u.id, youtube_id="vid12345678", position_seconds=10.0))
    await db.commit()

    owner_headers = {"Authorization": f"Bearer {owner.api_key}"}
    r = await client.delete(f"/api/users/{sister.id}", headers=owner_headers)
    assert r.status_code == 200, r.text

    for model in (
        FilterPreset,
        VideoLoop,
        ChatMessage,
        SummaryJob,
        Notification,
        YouTubeHomeItem,
        VideoRating,
        YouTubeHistoryWriteback,
    ):
        sis_count = (
            await db.execute(select(func.count()).select_from(model).where(model.user_id == sister.id))
        ).scalar_one()
        own_count = (
            await db.execute(select(func.count()).select_from(model).where(model.user_id == owner.id))
        ).scalar_one()
        assert sis_count == 0, f"{model.__tablename__} leaked rows for deleted user"
        assert own_count == 1, f"{model.__tablename__} touched owner rows"


# ── C4: OAuth state CSRF, return_to open redirect, XSS escape, thread offload ─


class _OAuthCreds:
    token = "tok"
    refresh_token = "ref"
    token_uri = "https://oauth2.googleapis.com/token"
    client_id = "cid"
    client_secret = "csec"
    scopes = ["openid"]


@pytest.mark.no_seeded_user
async def test_c4_oauth_callback_requires_matching_single_use_state_and_offloads_fetch(
    client, monkeypatch
):
    fetch_threads: list[int] = []
    main_thread = threading.get_ident()

    class _Flow:
        redirect_uri = None
        code_verifier = "pkce-verifier"
        credentials = _OAuthCreds()

        def authorization_url(self, **kwargs):
            return ("https://accounts.google.com/o/oauth2/auth?state=s-unique", "s-unique")

        def fetch_token(self, code=None):
            fetch_threads.append(threading.get_ident())
            return {}

    async def _userinfo(_token):
        return {"sub": "sub-c4", "email": "c4@example.test", "name": "C4"}

    monkeypatch.setattr(auth_google, "_make_flow", lambda redirect_uri=None: _Flow())
    monkeypatch.setattr(auth_google, "_fetch_userinfo", _userinfo)
    monkeypatch.setattr(settings, "open_signup", True)
    monkeypatch.setattr(settings, "allowed_emails", "")

    # Missing state / no login session -> rejected.
    r_missing = await client.get("/api/auth/callback", params={"code": "x"})
    assert r_missing.status_code == 400
    assert "Invalid or expired sign-in state" in r_missing.text

    # Start login with an untrusted external Referer -> should not redirect there.
    r_login = await client.get(
        "/api/auth/login", headers={"Referer": "https://evil.example/phish"}
    )
    assert r_login.status_code in (302, 307)

    # Mismatched state -> rejected AND consumes the stored state.
    r_wrong = await client.get("/api/auth/callback", params={"code": "x", "state": "wrong"})
    assert r_wrong.status_code == 400

    # Replay with previously valid state after mismatch -> rejected.
    r_after = await client.get("/api/auth/callback", params={"code": "x", "state": "s-unique"})
    assert r_after.status_code == 400

    # Fresh login -> matching state succeeds, redirects to settings.app_origin (not evil.example),
    # runs fetch_token on a worker thread, and cannot be replayed.
    await client.get("/api/auth/login", headers={"Referer": "https://evil.example/phish"})
    r_ok = await client.get("/api/auth/callback", params={"code": "x", "state": "s-unique"})
    assert r_ok.status_code in (302, 307)
    assert r_ok.headers["location"] == settings.app_origin
    assert fetch_threads and fetch_threads[-1] != main_thread

    r_replay = await client.get("/api/auth/callback", params={"code": "x", "state": "s-unique"})
    assert r_replay.status_code == 400


def test_c4_error_page_escapes_html():
    resp = auth_google._error_page('<script>alert("xss")</script>')
    body = resp.body.decode()
    assert "<script>" not in body
    assert "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;" in body


# ── C5, M8, M9: Input validation, auth gating, symlink escape, bounded locks ─


async def test_c5_invalid_video_ids_and_count_bounds_are_rejected(client):
    for bad in ("../etc/passwd", "short", "has space!!", "waytoolongvideoid"):
        assert (await client.post("/api/downloads", json={"youtube_id": bad})).status_code == 400
    # Path-safe invalid IDs in URL path segments.
    for bad in ("short", "bad$char123", "waytoolongvideoid"):
        assert (await client.get(f"/api/downloads/{bad}/file")).status_code == 400
        assert (await client.delete(f"/api/downloads/{bad}")).status_code == 400
        assert (await client.get(f"/api/feed/captions-translate/{bad}")).status_code == 400
        assert (await client.post(f"/api/feed/captions-generate/{bad}")).status_code == 400
        assert (await client.get(f"/api/feed/captions-generate/{bad}")).status_code == 400

    # count query parameter bounds (1..50).
    assert (await client.get("/api/feed/captions-translate/vid12345678?count=0")).status_code == 422
    assert (await client.get("/api/feed/captions-translate/vid12345678?count=51")).status_code == 422


@pytest.mark.no_seeded_user
async def test_c5_unauthenticated_routes_require_auth(client):
    assert (await client.get("/api/downloads")).status_code == 401
    assert (await client.post("/api/downloads", json={"youtube_id": "vid12345678"})).status_code == 401
    assert (await client.get("/api/downloads/vid12345678/file")).status_code == 401
    assert (await client.delete("/api/downloads/vid12345678")).status_code == 401
    assert (await client.get("/api/local/folders")).status_code == 401
    assert (await client.post("/api/local/folders", json={"path": "/tmp"})).status_code == 401
    assert (await client.get("/api/feed/captions-translate/vid12345678")).status_code == 401
    assert (await client.post("/api/feed/captions-generate/vid12345678")).status_code == 401
    assert (await client.post("/api/feed/comments-translate", json={"text": "hi", "target": "en"})).status_code == 401
    assert (await client.get("/api/channels/lookup?q=test")).status_code == 401
    assert (await client.post("/api/channels/UC123/labels/build")).status_code == 401
    assert (await client.post("/api/channels/UC123/archive")).status_code == 401
    assert (await client.post("/api/channels/auto-categorize")).status_code == 401


async def test_m8_local_folder_blocks_escaping_symlinks_in_walk_and_probe(tmp_path, db, monkeypatch):
    outside = tmp_path / "outside.mp4"
    outside.write_bytes(b"secret")
    root = tmp_path / "root"
    root.mkdir()
    (root / "ok.mp4").write_bytes(b"ok")
    (root / "escape.mp4").symlink_to(outside)

    # _walk skips symlink pointing outside root.
    walked = [rel for rel, _ in local_router._walk(str(root))]
    assert walked == ["ok.mp4"]

    # Even if a stale DB row references an escaping symlink, _probe_folder must not probe it.
    probed_paths: list[str] = []
    monkeypatch.setattr(local_router, "_probe_duration", lambda p: (probed_paths.append(p), 42)[1])
    folder = LocalFolder(path=str(root), name="Root")
    db.add(folder)
    await db.commit()
    db.add(LocalVideo(id="esc1", folder_id=folder.id, rel_path="escape.mp4", title="esc", probed=False))
    await db.commit()

    await local_router._probe_folder(folder.id)
    assert probed_paths == []


def test_m9_tr_locks_evicts_unlocked_entries_at_cap():
    feed_router._tr_locks.clear()
    try:
        for i in range(feed_router._TR_LOCKS_MAX + 25):
            feed_router._get_tr_lock(f"vid{i:08d}::en")
        assert len(feed_router._tr_locks) <= feed_router._TR_LOCKS_MAX
    finally:
        feed_router._tr_locks.clear()


# ── C6: Sole-account fallback restricted to direct local loopback ─────


async def test_c6_sole_account_fallback_disabled_for_forwarded_and_remote_requests(client, seeded_user):
    # Direct loopback (ASGITransport default 127.0.0.1) resolves sole user.
    assert (await client.get("/api/auth/me")).json()["resolved"] is True

    # Reverse-proxied headers must NOT fall back to sole user.
    r_xff = await client.get("/api/auth/me", headers={"X-Forwarded-For": "203.0.113.5"})
    assert r_xff.json() == {"signed_in": False, "resolved": False}
    assert (await client.get("/api/history", headers={"X-Forwarded-For": "203.0.113.5"})).status_code == 401

    r_fwd = await client.get("/api/auth/me", headers={"Forwarded": "for=203.0.113.5"})
    assert r_fwd.json() == {"signed_in": False, "resolved": False}

    # Explicit API key still works behind a proxy.
    r_auth = await client.get(
        "/api/auth/me",
        headers={
            "X-Forwarded-For": "203.0.113.5",
            "Authorization": f"Bearer {seeded_user.api_key}",
        },
    )
    assert r_auth.json()["signed_in"] is True
    assert r_auth.json()["resolved"] is True

    # Non-loopback TCP client IP must NOT fall back to sole user.
    async with AsyncClient(
        transport=ASGITransport(app=app, client=("192.168.1.99", 54321)),
        base_url="http://192.168.1.10",
    ) as lan_client:
        assert (await lan_client.get("/api/auth/me")).json() == {"signed_in": False, "resolved": False}
        assert (await lan_client.get("/api/history")).status_code == 401


# ── H1 & H2: Likes datetime normalization & truncated sync pruning ────


async def test_h1_likes_enrich_handles_datetime_published_at(client, monkeypatch):
    pub_dt = datetime(2026, 6, 1, 12, 0, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(
        youtube_api,
        "batch_fetch_video_stats",
        lambda ids: {
            "dQw4w9WgXcQ": {
                "title": "Never Gonna",
                "channel_id": "UC123",
                "channel_name": "Rick",
                "published_at": pub_dt,
                "view_count": 100_000,
                "like_count": 5_000,
                "duration_seconds": 212,
            }
        },
    )

    async def _noop_avatars(rows, db):
        return None

    monkeypatch.setattr(imported_router, "fill_channel_avatars", _noop_avatars)

    r = await client.post(
        "/api/likes/sync",
        json={"complete": True, "videos": [{"youtube_id": "dQw4w9WgXcQ"}]},
    )
    assert r.status_code == 200, r.text
    items = (await client.get("/api/likes")).json()
    assert len(items) == 1
    assert items[0]["published_at"].startswith("2026-06-01T12:00:00")
    assert items[0]["score"] > 0


async def test_h2_likes_sync_does_not_prune_when_truncated(client, db, seeded_user, monkeypatch):
    monkeypatch.setattr(youtube_api, "batch_fetch_video_stats", lambda ids: {})

    async def _noop_avatars(rows, db):
        return None

    monkeypatch.setattr(imported_router, "fill_channel_avatars", _noop_avatars)
    monkeypatch.setattr(likes_router, "_MAX_SYNC_ITEMS", 2)

    # Seed an older synced like that would fall past the 2-item cap.
    db.add(VideoRating(
        user_id=seeded_user.id,
        youtube_id="olderLike01",
        rating="like",
        synced_rating="like",
        title="Older Like",
    ))
    await db.commit()

    # Extension sends 3 items with complete=True, triggering truncation at 2.
    r = await client.post(
        "/api/likes/sync",
        json={
            "complete": True,
            "videos": [
                {"youtube_id": "freshLike01", "title": "1"},
                {"youtube_id": "freshLike02", "title": "2"},
                {"youtube_id": "olderLike01", "title": "Older Like"},
            ],
        },
    )
    assert r.status_code == 200, r.text
    liked_ids = {x["youtube_id"] for x in (await client.get("/api/likes")).json()}
    assert "olderLike01" in liked_ids


# ── H3: Resync creates missing Channel rows for new subscriptions ─────


async def test_h3_resync_inserts_new_channel_rows_before_sync_and_autotag(client, db, monkeypatch):
    async def _live():
        return {
            "channels": [
                {
                    "youtube_id": "UCnewchannel000000000001",
                    "title": "Brand New Channel",
                    "description": "Python coding tutorials",
                    "thumbnail_url": "https://i.ytimg.com/thumb.jpg",
                }
            ]
        }

    async def _details(ids):
        return [
            subs_router.ImportChannel(
                youtube_id=cid,
                title="Brand New Channel (Refreshed)",
                description="Python coding tutorials",
                thumbnail_url="https://i.ytimg.com/thumb.jpg",
                subscriber_count=12345,
                topics=["Technology"],
            )
            for cid in ids
        ]

    tagged_channels: list[str] = []

    async def _fake_autotag(session, channels, user_id, force=False):
        tagged_channels.extend(c.youtube_id for c in channels)
        return len(channels)

    monkeypatch.setattr("app.auth_google.fetch_subscriptions", _live)
    monkeypatch.setattr(subs_router, "_write_subscriptions", lambda ids: None)
    monkeypatch.setattr(subs_router, "_fetch_channel_details", _details)
    monkeypatch.setattr(tags_router, "assign_auto_tags", _fake_autotag)

    r = await client.post("/api/subscriptions/resync")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["added_channels"] == 1
    assert body["tags_assigned"] == 1
    assert tagged_channels == ["UCnewchannel000000000001"]

    ch = await db.get(Channel, "UCnewchannel000000000001")
    assert ch is not None
    assert ch.title == "Brand New Channel (Refreshed)"
    assert ch.subscriber_count == 12345


# ── H4: archive_phase stops mid-sweep when disabled ───────────────────


async def test_h4_archive_phase_stops_mid_sweep_when_disabled(monkeypatch):
    async with async_session() as s:
        for cid in ("c1", "c2", "c3"):
            s.add(Channel(youtube_id=cid, title=cid, lifetime_count=100))
        await s.commit()

    await app_settings.put({"archive_fill_enabled": True})
    walked: list[str] = []

    async def _fill(channel_id, budget):
        walked.append(channel_id)
        await app_settings.put({"archive_fill_enabled": False})
        return {"added": 0, "new_ids": [], "spent": 1, "pages": 1, "exhausted": False, "stopped": "budget"}

    async def _no_counts(*a, **k):
        return 0

    monkeypatch.setattr(archive, "fill_channel", _fill)
    monkeypatch.setattr(archive, "refresh_lifetime_counts", _no_counts)

    result = await archive.archive_phase()
    assert result is not None
    assert result["stopped"] == "disabled"
    assert len(walked) == 1


# ── H5: video_labels distinguishes transient failures from empty labels ─


async def test_h5_transient_llm_failure_does_not_stamp_empty_vocab_or_labels(db, monkeypatch):
    db.add(Channel(youtube_id="ch-fail", title="Fail Channel"))
    db.add(Video(
        youtube_id="v-fail-1", channel_id="ch-fail", title="Title 1",
        published_at=datetime.utcnow(), duration_seconds=60,
    ))
    db.add(Video(
        youtube_id="v-fail-2", channel_id="ch-fail", title="Title 2",
        published_at=datetime.utcnow(), duration_seconds=60,
    ))
    await db.commit()

    def _boom(*args, **kwargs):
        raise RuntimeError("OpenRouter 503")

    monkeypatch.setattr(llm, "chat_json", _boom)

    vocab = await video_labels.build_channel_vocab(db, "ch-fail")
    assert vocab == []

    db.expire_all()
    ch = await db.get(Channel, "ch-fail")
    assert ch.video_label_vocab is None
    assert ch.video_label_version is None
    assert (await db.get(Video, "v-fail-1")).title_labels is None
    assert (await db.get(Video, "v-fail-2")).title_labels is None


# ── H6: tags IntegrityError fixes & SQL upper-bound filter ────────────


async def test_h6_set_and_remove_channel_tags_no_integrity_error(client, db, seeded_user):
    db.add(Channel(youtube_id="ch-tags", title="Tagged Channel"))
    db.add(ChannelTag(user_id=seeded_user.id, channel_id="ch-tags", tag_name="coding", auto_assigned=1))
    # Pre-existing rejection row for "coding" should not crash remove_channel_tag.
    db.add(ChannelTagRejection(user_id=seeded_user.id, channel_id="ch-tags", tag_name="coding"))
    await db.commit()

    # Removing an auto tag when a rejection already exists must succeed.
    r_del = await client.delete("/api/tags/ch-tags/tag/coding")
    assert r_del.status_code == 200, r_del.text

    # Re-add auto tag, then set_channel_tags with duplicates + existing auto tag must succeed.
    db.add(ChannelTag(user_id=seeded_user.id, channel_id="ch-tags", tag_name="coding", auto_assigned=1))
    await db.commit()

    r_set = await client.post("/api/tags/ch-tags", json=["coding", "coding", "piano", "  "])
    assert r_set.status_code == 200, r_set.text
    assert r_set.json()["tags"] == ["coding", "piano"]

    db.expire_all()
    row = await db.get(ChannelTag, (seeded_user.id, "ch-tags", "coding"))
    assert row is not None and row.auto_assigned == 0


async def test_h6_feed_by_tags_applies_newer_cutoff_in_sql(client, db, seeded_user, monkeypatch):
    db.add(Channel(youtube_id="ch-win", title="Window Channel"))
    await users.hold(db, seeded_user, "ch-win")
    now = datetime.utcnow()
    # Two very recent videos (age < 3d) and one target video in the 3-7d window.
    db.add(Video(youtube_id="recent00001", channel_id="ch-win", title="R1", published_at=now - timedelta(hours=1), view_count=10))
    db.add(Video(youtube_id="recent00002", channel_id="ch-win", title="R2", published_at=now - timedelta(hours=2), view_count=10))
    db.add(Video(youtube_id="window00001", channel_id="ch-win", title="W1", published_at=now - timedelta(days=5), view_count=10))
    await db.commit()

    # Cap SQL fetch to 1 row: without `Video.published_at < newer` in SQL, the
    # newest video would consume the entire cap and hide `window00001`!
    monkeypatch.setattr(tags_router, "WINDOW_FETCH_CAP", 1)
    r = await client.get("/api/tags/feed?age=3-7")
    assert r.status_code == 200, r.text
    assert [v["youtube_id"] for v in r.json()["videos"]] == ["window00001"]


# ── H7: Settings app-scope owner gate, PUT filtering, sync account_id & owner ─


@pytest.mark.no_seeded_user
async def test_h7_settings_and_sync_owner_gates_and_account_id_validation(client, db):
    owner = await users.ensure_local_user(db)
    sister = User(name="Sister", api_key=users.new_api_key(), login_token="tok-s")
    db.add(sister)
    await db.commit()

    sis_h = {"Authorization": f"Bearer {sister.api_key}"}
    own_h = {"Authorization": f"Bearer {owner.api_key}"}

    # Non-owner cannot change app-scoped setting (`archive_fill_enabled`).
    r_app = await client.put("/api/settings", json={"values": {"archive_fill_enabled": True}}, headers=sis_h)
    assert r_app.status_code == 403

    # Non-owner PUT response filters out secret specs & values.
    r_put = await client.put("/api/settings", json={"values": {"theme": "light"}}, headers=sis_h)
    assert r_put.status_code == 200, r_put.text
    body = r_put.json()
    assert "openrouter_api_key" not in body["values"]
    assert all(s["type"] != "secret" for s in body["settings"])

    # Non-owner refused on sync google/youtube connect routes.
    assert (await client.post("/api/sync/google/start", headers=sis_h)).status_code == 403
    assert (await client.post("/api/sync/google/finish", json={"login": "L1"}, headers=sis_h)).status_code == 403
    assert (await client.post("/api/sync/youtube/start", headers=sis_h)).status_code == 403
    assert (await client.post("/api/sync/youtube/finish", json={"login": "L1"}, headers=sis_h)).status_code == 403

    # Invalid account_id rejected with 400 (even for owner).
    assert (await client.patch("/api/sync/accounts/bad id!", json={"name": "x"}, headers=own_h)).status_code == 400
    assert (await client.delete("/api/sync/accounts/bad$id", headers=own_h)).status_code == 400


# ── H8: Sync trigger version, multi-user delete safety, orphan drop, gzip cap ─


def test_h8_sync_trigger_version_multiuser_delete_and_orphan_drop(tmp_path):
    db_path = tmp_path / "sync_h8.db"
    eng = create_engine(f"sqlite:///{db_path}")
    Base.metadata.create_all(eng)
    eng.dispose()
    conn = sqlite3.connect(db_path, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("INSERT INTO users (id, google_sub, api_key, email, name) VALUES (1, 's1', 'k1', 'a@t', 'Owner')")
    conn.execute("INSERT INTO users (id, google_sub, api_key, email, name) VALUES (2, 's2', 'k2', 'b@t', 'Sister')")

    sync.install(conn)
    v1 = sync._state(conn, "triggers_version")
    assert v1

    # Second install skips recreating triggers when all exist at same version.
    # Verify by checking triggers_version stays set and existing triggers remain.
    sync.install(conn)
    assert sync._state(conn, "triggers_version") == v1

    # Non-owner inserting and deleting watch_later must NOT write to sync_outbox!
    conn.execute("INSERT INTO watch_later (user_id, youtube_id, title, score) VALUES (2, 'vid00000001', 'Sis', 0)")
    conn.execute("DELETE FROM watch_later WHERE user_id = 2 AND youtube_id = 'vid00000001'")
    assert conn.execute("SELECT * FROM sync_outbox").fetchall() == []

    # Owner insert and delete DOES write to sync_outbox.
    conn.execute("INSERT INTO watch_later (user_id, youtube_id, title, score) VALUES (1, 'vid00000001', 'Own', 0)")
    assert len(conn.execute("SELECT * FROM sync_outbox").fetchall()) == 1

    # Permanently orphaned playlist_item is dropped after MAX_PENDING_ATTEMPTS cycles.
    orphan = {
        "tbl": "playlist_items",
        "key": "gid-orphan-1",
        "updated_at": 1000,
        "deleted": False,
        "data": {"playlist_id": "gid-missing-parent", "youtube_id": "vid00000001", "title": "Orphan"},
    }
    conn.execute("INSERT INTO sync_applying (x) VALUES (1)")
    sync._apply_page(conn, [orphan], owner=1)
    assert len(conn.execute("SELECT * FROM sync_pending").fetchall()) == 1
    for _ in range(sync.MAX_PENDING_ATTEMPTS):
        sync._apply_page(conn, [], owner=1)
    assert conn.execute("SELECT * FROM sync_pending").fetchall() == []

    # Malformed playlist_item with playlist_id=None is dropped safely without crashing.
    bad_ref = {
        "tbl": "playlist_items",
        "key": "gid-bad-ref",
        "updated_at": 1001,
        "deleted": False,
        "data": {"playlist_id": None, "youtube_id": "vid00000001", "title": "Bad"},
    }
    sync._apply_page(conn, [bad_ref], owner=1)
    assert conn.execute("SELECT * FROM sync_pending").fetchall() == []
    conn.close()


def test_h8_channel_packs_bounded_decompression():
    payload = gzip.compress(b"a" * 10_000)
    assert len(channel_packs._decompress_bounded(payload, max_bytes=20_000)) == 10_000
    with pytest.raises(ValueError, match="exceeds"):
        channel_packs._decompress_bounded(payload, max_bytes=1024)


# ── H9: Offload blocking yt-dlp scan off the event loop ───────────────


async def test_h9_scan_channel_videos_runs_ytdlp_in_worker_thread(db, monkeypatch):
    ch = Channel(youtube_id="UCthreadtest000000000001", title="Thread Test")
    db.add(ch)
    await db.commit()

    main_tid = threading.get_ident()
    worker_tids: list[int] = []

    def _fake_fetch(url, **kwargs):
        worker_tids.append(threading.get_ident())
        return []

    monkeypatch.setattr(cron_update, "fetch_latest_videos", _fake_fetch)
    await cron_update.scan_channel_videos(ch)
    assert len(worker_tids) == 3
    assert all(tid != main_tid for tid in worker_tids)
