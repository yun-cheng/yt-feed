"""Tests for global YouTube search and live keyword autocomplete."""

from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

import pytest

from app import youtube_search


def test_parse_duration():
    assert youtube_search.parse_duration("4:05") == 245
    assert youtube_search.parse_duration("1:02:03") == 3723
    assert youtube_search.parse_duration("0:30") == 30
    assert youtube_search.parse_duration("") == 0
    assert youtube_search.parse_duration("LIVE") == 0


def test_parse_view_count():
    assert youtube_search.parse_view_count("1,234,567 views") == 1_234_567
    assert youtube_search.parse_view_count("10,015 watching") == 10_015
    assert youtube_search.parse_view_count("1.2M views") == 1_200_000
    assert youtube_search.parse_view_count("45K views") == 45_000
    assert youtube_search.parse_view_count("No views") == 0


def test_parse_published_time():
    now = datetime(2026, 12, 18, 12, 0, 0, tzinfo=timezone.utc)
    assert youtube_search.parse_published_time("2 days ago", now=now) == "2026-12-16T12:00:00+00:00"
    assert youtube_search.parse_published_time("Streamed 3 hours ago", now=now) == "2026-12-18T09:00:00+00:00"
    assert youtube_search.parse_published_time("1 year ago", now=now) == "2025-12-18T12:00:00+00:00"
    assert youtube_search.parse_published_time("", now=now) == ""


def test_parse_innertube_search_initial_and_continuation():
    now = datetime(2026, 12, 18, 12, 0, 0, tzinfo=timezone.utc)
    sample = {
        "contents": {
            "twoColumnSearchResultsRenderer": {
                "primaryContents": {
                    "sectionListRenderer": {
                        "contents": [
                            {
                                "itemSectionRenderer": {
                                    "contents": [
                                        {
                                            "channelRenderer": {
                                                "channelId": "UCSJ4gkVC6NrvII8umztf0Ow",
                                                "title": {"simpleText": "Lofi Girl"},
                                                "thumbnail": {"thumbnails": [{"url": "//yt3.ggpht.com/avatar.jpg"}]},
                                                "subscriberCountText": {"simpleText": "@LofiGirl"},
                                                "videoCountText": {"simpleText": "14.5M subscribers"},
                                            }
                                        },
                                        {
                                            "videoRenderer": {
                                                "videoId": "jNQXAC9IVRw",
                                                "title": {"runs": [{"text": "Me at the zoo"}]},
                                                "lengthText": {"simpleText": "0:19"},
                                                "viewCountText": {"simpleText": "345,000,000 views"},
                                                "publishedTimeText": {"simpleText": "2 days ago"},
                                                "ownerText": {
                                                    "runs": [{
                                                        "text": "jawed",
                                                        "navigationEndpoint": {
                                                            "browseEndpoint": {"browseId": "UC4QobU6STFB0P71PMvOGN5A"}
                                                        },
                                                    }]
                                                },
                                                "channelThumbnailSupportedRenderers": {
                                                    "channelThumbnailWithLinkRenderer": {
                                                        "thumbnail": {"thumbnails": [{"url": "https://yt3.ggpht.com/j.jpg"}]}
                                                    }
                                                },
                                                "thumbnail": {"thumbnails": [{"url": "https://i.ytimg.com/vi/jNQXAC9IVRw/hq720.jpg"}]},
                                            }
                                        },
                                    ]
                                }
                            },
                            {
                                "continuationItemRenderer": {
                                    "continuationEndpoint": {
                                        "continuationCommand": {"token": "NEXT_PAGE_TOKEN"}
                                    }
                                }
                            },
                        ]
                    }
                }
            }
        }
    }
    parsed = youtube_search.parse_innertube_search(sample, now=now)
    assert len(parsed["channels"]) == 1
    assert parsed["channels"][0] == {
        "youtube_id": "UCSJ4gkVC6NrvII8umztf0Ow",
        "title": "Lofi Girl",
        "thumbnail_url": "https://yt3.ggpht.com/avatar.jpg",
        "handle": "@LofiGirl",
        "subscriber_text": "14.5M subscribers",
    }
    assert len(parsed["videos"]) == 1
    assert parsed["videos"][0]["youtube_id"] == "jNQXAC9IVRw"
    assert parsed["videos"][0]["duration_seconds"] == 19
    assert parsed["videos"][0]["view_count"] == 345_000_000
    assert parsed["videos"][0]["published_at"] == "2026-12-16T12:00:00+00:00"
    assert parsed["videos"][0]["channel_id"] == "UC4QobU6STFB0P71PMvOGN5A"
    assert parsed["videos"][0]["channel_thumbnail"] == "https://yt3.ggpht.com/j.jpg"
    assert parsed["continuation"] == "NEXT_PAGE_TOKEN"

    cont_payload = {
        "onResponseReceivedCommands": [
            {
                "appendContinuationItemsAction": {
                    "continuationItems": [
                        {
                            "itemSectionRenderer": {
                                "contents": [
                                    {
                                        "videoRenderer": {
                                            "videoId": "dQw4w9WgXcQ",
                                            "title": {"runs": [{"text": "Second page video"}]},
                                            "lengthText": {"simpleText": "3:33"},
                                            "viewCountText": {"simpleText": "1.5B views"},
                                        }
                                    }
                                ]
                            }
                        }
                    ]
                }
            }
        ]
    }
    page2 = youtube_search.parse_innertube_search(cont_payload, now=now)
    assert [v["youtube_id"] for v in page2["videos"]] == ["dQw4w9WgXcQ"]
    assert page2["videos"][0]["duration_seconds"] == 213
    assert page2["continuation"] is None


@pytest.mark.asyncio
async def test_search_suggest_and_youtube_endpoints(client, db, seeded_user):
    from app import users
    from app.models import Channel

    db.add(Channel(youtube_id="UCSJ4gkVC6NrvII8umztf0Ow", title="Lofi Girl"))
    await db.flush()
    await users.hold(db, seeded_user, "UCSJ4gkVC6NrvII8umztf0Ow")
    await db.commit()

    with patch.object(youtube_search, "suggest", new=AsyncMock(return_value=["lofi girl", "lofi music"])):
        r = await client.get("/api/search/suggest?q=lofi")
        assert r.status_code == 200
        assert r.json() == {"query": "lofi", "suggestions": ["lofi girl", "lofi music"]}

    fake = {
        "channels": [
            {"youtube_id": "UCSJ4gkVC6NrvII8umztf0Ow", "title": "Lofi Girl", "thumbnail_url": "", "handle": "@LofiGirl", "subscriber_text": ""},
            {"youtube_id": "UC_x5XG1OV2P6uZZ5FSM9Ttw", "title": "Other Channel", "thumbnail_url": "", "handle": "", "subscriber_text": ""},
        ],
        "videos": [
            {"youtube_id": "jNQXAC9IVRw", "title": "Me at the zoo", "channel_id": "UCSJ4gkVC6NrvII8umztf0Ow", "channel_name": "Lofi Girl", "channel_thumbnail": "", "thumbnail_url": "", "published_at": "", "view_count": 100, "like_count": 0, "duration_seconds": 19, "is_short": False, "score": 0}
        ],
        "continuation": "TOK1",
    }
    with patch.object(youtube_search, "search_youtube", new=AsyncMock(return_value=fake)), \
         patch("app.youtube_api.batch_fetch_video_stats", return_value={
             "jNQXAC9IVRw": {
                 "view_count": 345_000_000,
                 "like_count": 17_000_000,
                 "published_at": datetime(2005, 4, 24, 3, 31, 52, tzinfo=timezone.utc),
                 "duration_seconds": 19,
             }
         }):
        r = await client.get("/api/search/youtube?q=lofi")
        assert r.status_code == 200
        body = r.json()
        assert body["continuation"] == "TOK1"
        assert len(body["videos"]) == 1
        assert body["videos"][0]["like_count"] == 17_000_000
        assert body["videos"][0]["view_count"] == 345_000_000
        assert body["videos"][0]["published_at"] == "2005-04-24T03:31:52+00:00"
        assert body["videos"][0]["score"] > 0
        assert [(c["youtube_id"], c["in_feed"]) for c in body["channels"]] == [
            ("UCSJ4gkVC6NrvII8umztf0Ow", True),
            ("UC_x5XG1OV2P6uZZ5FSM9Ttw", False),
        ]

    from app.youtube_api import QuotaExceeded

    with patch.object(youtube_search, "search_youtube", new=AsyncMock(return_value=fake)), \
         patch("app.youtube_api.batch_fetch_video_stats", side_effect=QuotaExceeded("quota")):
        r = await client.get("/api/search/youtube?q=lofi")
        assert r.status_code == 200
        body = r.json()
        assert body["videos"][0]["view_count"] == 100
        assert body["videos"][0]["like_count"] == 0
