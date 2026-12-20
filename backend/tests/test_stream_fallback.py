"""Tests for direct stream fallback endpoints (embed-disabled YouTube videos)."""

import pytest
from httpx import ASGITransport, AsyncClient

from app.main import app
from app.routers import feed as feed_router


def test_select_stream_formats_prefers_direct_https_video_plus_audio():
    info = {
        "duration": 213,
        "formats": [
            # HLS should be ignored
            {"format_id": "625", "url": "https://hls.example/m.m3u8", "protocol": "m3u8_native",
             "ext": "mp4", "height": 2160, "vcodec": "vp09.00.50", "acodec": "none", "tbr": 9000},
            # Direct video tracks
            {"format_id": "136", "url": "https://v.example/720", "protocol": "https",
             "ext": "mp4", "height": 720, "vcodec": "avc1.4D401F", "acodec": "none", "tbr": 1500},
            {"format_id": "137", "url": "https://v.example/1080-avc", "protocol": "https",
             "ext": "mp4", "height": 1080, "vcodec": "avc1.640028", "acodec": "none", "tbr": 3000},
            {"format_id": "399", "url": "https://v.example/1080-av1", "protocol": "https",
             "ext": "mp4", "height": 1080, "vcodec": "av01.0.08M", "acodec": "none", "tbr": 2000},
            {"format_id": "401", "url": "https://v.example/2160-av1", "protocol": "https",
             "ext": "mp4", "height": 2160, "vcodec": "av01.0.12M", "acodec": "none", "tbr": 12000},
            # Direct audio tracks
            {"format_id": "139", "url": "https://a.example/low", "protocol": "https",
             "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.5", "abr": 48},
            {"format_id": "140", "url": "https://a.example/hi", "protocol": "https",
             "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2", "abr": 128},
        ],
    }
    res = feed_router._select_stream_formats("dQw4w9WgXcQ", info)
    assert res is not None
    pub = res["public"]
    assert pub["progressive"] is False
    assert [t["height"] for t in pub["tracks"]] == [2160, 1080, 720]
    # 1080p prefers avc1 (137) over av01 (399)
    assert pub["tracks"][1]["id"] == "137"
    assert pub["audio"] == {"id": "140", "mime": "audio/mp4"}
    # Raw upstream URLs stay in media map, never in public metadata
    assert "url" not in pub["tracks"][0]
    assert "140" in res["media"]
    assert len(pub["audio_tracks"]) == 1
    assert pub["audio_tracks"][0]["isOriginal"] is True


def test_select_stream_formats_keeps_all_audio_languages_with_original_first():
    info = {
        "duration": 104,
        "formats": [
            {"format_id": "137", "url": "https://v.example/1080", "protocol": "https",
             "ext": "mp4", "height": 1080, "vcodec": "avc1.640028", "acodec": "none", "tbr": 3000},
            {"format_id": "140-0", "url": "https://a.example/en", "protocol": "https",
             "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2", "abr": 129.534,
             "language": "en-US", "format_note": "English (US), medium", "language_preference": -1},
            {"format_id": "140-1", "url": "https://a.example/zh", "protocol": "https",
             "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2", "abr": 129.533,
             "language": "zh-Hant", "format_note": "Chinese (Traditional) original (default), medium",
             "language_preference": 10},
        ],
    }
    res = feed_router._select_stream_formats("AgVfSb4ImDQ", info)
    assert res is not None
    pub = res["public"]
    assert pub["audio"]["id"] == "140-1"
    assert [t["id"] for t in pub["audio_tracks"]] == ["140-1", "140-0"]
    assert pub["audio_tracks"][0]["isOriginal"] is True
    assert pub["audio_tracks"][0]["name"] == "Chinese (Traditional) original"
    assert pub["audio_tracks"][1]["isOriginal"] is False
    assert pub["audio_tracks"][1]["name"] == "English (US)"


def test_select_stream_formats_falls_back_to_progressive():
    info = {
        "duration": 60,
        "formats": [
            {"format_id": "18", "url": "https://p.example/360", "protocol": "https",
             "ext": "mp4", "height": 360, "vcodec": "avc1.42001E", "acodec": "mp4a.40.2", "tbr": 500},
        ],
    }
    res = feed_router._select_stream_formats("dQw4w9WgXcQ", info)
    assert res is not None
    assert res["public"]["progressive"] is True
    assert res["public"]["audio"] is None
    assert res["public"]["tracks"] == [{"id": "18", "height": 360, "label": "360p", "mime": "video/mp4"}]


@pytest.mark.asyncio
async def test_stream_endpoints_validate_ids_and_proxy_ranges(monkeypatch):
    feed_router._stream_cache.clear()
    sample = {
        "public": {
            "video_id": "dQw4w9WgXcQ",
            "duration": 213,
            "tracks": [{"id": "137", "height": 1080, "label": "1080p", "mime": "video/mp4"}],
            "audio": {"id": "140", "mime": "audio/mp4"},
            "progressive": False,
        },
        "media": {
            "137": {"url": "https://upstream.example/v137", "headers": {"User-Agent": "TestUA"}, "mime": "video/mp4"},
            "140": {"url": "https://upstream.example/a140", "headers": {}, "mime": "audio/mp4"},
        },
    }
    monkeypatch.setattr(feed_router, "_extract_stream_sync", lambda vid: sample if vid == "dQw4w9WgXcQ" else None)

    seen_headers = {}

    class FakeResp:
        status_code = 206
        headers = {
            "content-type": "video/mp4",
            "content-length": "4",
            "content-range": "bytes 0-3/100",
            "accept-ranges": "bytes",
        }

        async def aiter_bytes(self, _size=65536):
            yield b"MOOV"

        async def aclose(self):
            pass

    class FakeClient:
        def __init__(self, *a, **kw):
            pass

        def build_request(self, method, url, headers=None):
            seen_headers.clear()
            seen_headers.update(headers or {})
            return (method, url, headers)

        async def send(self, req, stream=True):
            return FakeResp()

        async def aclose(self):
            pass

    monkeypatch.setattr(feed_router.httpx, "AsyncClient", FakeClient)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Invalid video_id rejected
        bad = await client.get("/api/feed/stream/..bad")
        assert bad.status_code == 400

        # Metadata succeeds
        meta = await client.get("/api/feed/stream/dQw4w9WgXcQ")
        assert meta.status_code == 200
        assert meta.json()["tracks"][0]["id"] == "137"

        # Invalid format_id rejected
        bad_fmt = await client.get("/api/feed/stream/dQw4w9WgXcQ/media/bad$id")
        assert bad_fmt.status_code == 400

        # Media proxy forwards Range and returns 206
        media = await client.get(
            "/api/feed/stream/dQw4w9WgXcQ/media/137",
            headers={"Range": "bytes=0-3"},
        )
        assert media.status_code == 206
        assert media.content == b"MOOV"
        assert media.headers["content-range"] == "bytes 0-3/100"
        assert seen_headers.get("Range") == "bytes=0-3"
