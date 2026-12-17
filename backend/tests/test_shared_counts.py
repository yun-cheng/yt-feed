"""View and like counts on a Mac with no YouTube token of its own: the sync
server answers videos.list with its key (sync/src/worker.js)."""

from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import select

from app import sync, youtube_api
from app.cron_update import fill_missing_counts
from app.models import Channel, Video


def _item(vid, views, likes):
    return {"id": vid, "statistics": {"viewCount": str(views), "likeCount": str(likes)},
            "snippet": {"title": f"t {vid}", "publishedAt": "2020-01-02T03:04:05Z"},
            "contentDetails": {"duration": "PT1M"}}


@pytest.fixture
def no_token(monkeypatch, tmp_path):
    monkeypatch.setattr(youtube_api, "_TOKEN_PATHS", [str(tmp_path / "missing.json")])
    monkeypatch.setattr(youtube_api, "_fetch_cache", {})


@pytest.fixture
def server(monkeypatch):
    """A sync server, as the HTTP client reaches it. Answers with `answer`."""
    asked: list[httpx.Request] = []
    state = {"status": 200, "body": None}

    def handle(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        if state["body"] is not None:
            return httpx.Response(state["status"], json=state["body"])
        ids = request.url.params["id"].split(",")
        return httpx.Response(200, json={"items": [_item(v, 1000 + i, 10 + i) for i, v in enumerate(ids)]})

    real = httpx.Client
    monkeypatch.setattr(youtube_api.httpx, "Client",
                        lambda **kw: real(transport=httpx.MockTransport(handle), **kw))
    monkeypatch.setattr(sync, "configured", lambda: ("https://sync.example", "k" * 30))
    return asked, state


def test_counts_come_from_the_sync_server_without_a_token(no_token, server):
    asked, _ = server
    ids = [f"vid{i:08d}" for i in range(60)]
    stats = youtube_api.batch_fetch_video_stats(ids)
    assert stats["vid00000000"]["view_count"] == 1000
    assert stats["vid00000059"]["like_count"] == 19
    assert len(stats) == 60
    # 50 to a request, with this Mac's sync key, never a YouTube key.
    assert [len(r.url.params["id"].split(",")) for r in asked] == [50, 10]
    assert str(asked[0].url).startswith("https://sync.example/v1/youtube/videos?")
    assert asked[0].headers["authorization"] == "Bearer " + "k" * 30
    assert "key" not in asked[0].url.params


def test_a_used_up_day_stops_the_run(no_token, server):
    _, state = server
    state.update(status=403, body={"error": {"errors": [{"reason": "quotaExceeded"}]}})
    with pytest.raises(youtube_api.QuotaExceeded):
        youtube_api.batch_fetch_video_stats(["vid00000000"])


def test_a_server_that_shares_no_counts_is_asked_once(no_token, server):
    asked, state = server
    state.update(status=503, body={"error": "view counts aren't shared on this sync server"})
    assert youtube_api.batch_fetch_video_stats([f"vid{i:08d}" for i in range(120)]) == {}
    assert len(asked) == 1


def test_no_token_and_no_sync_server_asks_nobody(no_token, server, monkeypatch):
    asked, _ = server
    monkeypatch.setattr(sync, "configured", lambda: None)
    assert youtube_api.batch_fetch_video_stats(["vid00000000"]) == {}
    assert asked == []


async def test_old_videos_that_never_got_counts_get_them(no_token, server, db):
    """The regular refresh leaves anything past six months alone, so a back
    catalogue listed before counts could be asked for stayed at 0 views."""
    db.add(Channel(youtube_id="UC1", title="c"))
    old = datetime.now(timezone.utc) - timedelta(days=900)
    db.add_all([
        Video(youtube_id="oldnocount1", channel_id="UC1", title="a", published_at=old, view_count=0, like_count=0),
        Video(youtube_id="hascounts01", channel_id="UC1", title="b", published_at=old, view_count=5, like_count=1),
    ])
    await db.commit()
    assert await fill_missing_counts() == 1
    asked, _ = server
    assert [r.url.params["id"] for r in asked] == ["oldnocount1"]
    db.expire_all()
    got = (await db.execute(select(Video).where(Video.youtube_id == "oldnocount1"))).scalar_one()
    assert got.view_count == 1000 and got.like_count == 10
