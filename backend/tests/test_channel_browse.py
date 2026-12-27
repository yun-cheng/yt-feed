"""Reading a channel's lists off YouTube's web page (app/channel_browse.py).

The samples are cut down from real answers. What matters: each kind of entry is
read, a tab the channel hasn't got isn't mistaken for its Home tab, the next
page's token is the grid's own, and a page that stopped making sense is an
error rather than a channel with nothing on it.
"""

from datetime import datetime, timezone

import httpx
import pytest

from app import channel_browse
from app.channel_browse import BrowseUnavailable, browse, parse_list

CH = "UCBR8-60-B28hp2BmDPdntcQ"
OTHER = "UC4QobU6STFB0P71PMvOGN5A"
NOW = datetime(2026, 12, 27, 12, tzinfo=timezone.utc)


def _token(tok):
    return {"continuationEndpoint": {"continuationCommand": {"token": tok}}}


def _lockup(vid, title, *parts, badge="18:36", owner=None):
    texts = [{"text": {"content": p}} for p in parts]
    if owner:
        texts.insert(0, {"text": {"content": owner[1], "commandRuns": [
            {"onTap": {"innertubeCommand": {"browseEndpoint": {"browseId": owner[0]}}}}]}})
    return {"richItemRenderer": {"content": {"lockupViewModel": {
        "contentId": vid,
        "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
        "contentImage": {"thumbnailViewModel": {
            "image": {"sources": [{"url": f"https://i.ytimg.com/vi/{vid}/s.jpg"}, {"url": f"https://i.ytimg.com/vi/{vid}/l.jpg"}]},
            "overlays": [{"thumbnailBottomOverlayViewModel": {"badges": [{"thumbnailBadgeViewModel": {"text": badge}}]}}],
        }},
        "metadata": {"lockupMetadataViewModel": {
            "title": {"content": title},
            "metadata": {"contentMetadataViewModel": {"metadataRows": [{"metadataParts": texts}]}},
        }},
    }}}}


def _short(vid, title, views):
    return {"richItemRenderer": {"content": {"shortsLockupViewModel": {
        "onTap": {"innertubeCommand": {"reelWatchEndpoint": {"videoId": vid}}},
        "overlayMetadata": {"primaryText": {"content": title},
                            "secondRow": {"metadataParts": [{"text": {"content": views}}]}},
        "thumbnailViewModel": {"thumbnailViewModel": {"image": {"sources": [{"url": "https://i.ytimg.com/vi/x/oar.jpg"}]}}},
    }}}}


def _playlist(pid, title, count):
    return {"lockupViewModel": {
        "contentId": pid,
        "contentType": "LOCKUP_CONTENT_TYPE_PLAYLIST",
        "contentImage": {"collectionThumbnailViewModel": {"primaryThumbnail": {"thumbnailViewModel": {
            "image": {"sources": [{"url": "https://i.ytimg.com/vi/x/hq.jpg"}]},
            "overlays": [{"thumbnailOverlayBadgeViewModel": {"thumbnailBadges": [{"thumbnailBadgeViewModel": {"text": count}}]}}],
        }}}},
        "metadata": {"lockupMetadataViewModel": {"title": {"content": title}}},
    }}


def _page(selected, content, tabs=("Home", "Videos", "Shorts", "Playlists")):
    return {"contents": {"twoColumnBrowseResultsRenderer": {"tabs": [
        {"tabRenderer": {"title": t, **({"selected": True, "content": content} if t == selected else {})}}
        for t in tabs
    ]}}}


def _grid(*items, chips=(), more=None):
    return {"richGridRenderer": {
        "header": {"chipBarViewModel": {"chips": [
            {"chipViewModel": {"text": c, "tapCommand": {"innertubeCommand": {"continuationCommand": {"token": f"sort-{c}"}}}}}
            for c in chips]}},
        "contents": [*items, *([{"continuationItemRenderer": _token(more)}] if more else [])],
    }}


@pytest.fixture
def youtube(monkeypatch):
    """Answer browse requests from `replies`, keeping what was asked."""
    asked, replies = [], []

    async def _ask(client, body):
        asked.append(body)
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(channel_browse, "_ask", _ask)
    return asked, replies


def test_a_video_is_read_with_what_the_list_says():
    got = parse_list(_grid(_lockup("aaaaaaaaaaa", "A video", "1.8M views", "9 days ago"), more="next"),
                     channel_id=CH, now=NOW)
    (v,) = got["videos"]
    assert (v["youtube_id"], v["title"], v["view_count"], v["duration_seconds"]) == ("aaaaaaaaaaa", "A video", 1_800_000, 1116)
    assert v["published_at"] == "2026-12-18T12:00:00+00:00"
    assert v["thumbnail_url"].endswith("/l.jpg")
    assert v["channel_id"] == CH
    assert v["rough"] is True
    assert got["continuation"] == "next"


def test_a_stream_a_short_and_somebody_elses_video():
    got = parse_list(_grid(
        _lockup("bbbbbbbbbbb", "A stream", "Streamed 9 months ago", badge="4:36:46"),
        _short("ccccccccccc", "A Short", "10K views"),
        _lockup("ddddddddddd", "Theirs", "5 views", "1 day ago", owner=(OTHER, "Other")),
        _lockup("bbbbbbbbbbb", "A stream", "Streamed 9 months ago"),
    ), channel_id=CH, now=NOW)
    stream, short, theirs = got["videos"]
    assert (stream["duration_seconds"], stream["view_count"]) == (16606, 0)
    assert (short["is_short"], short["view_count"], short["published_at"]) == (True, 10_000, "")
    assert (theirs["channel_id"], theirs["channel_name"]) == (OTHER, "Other")
    assert got["continuation"] is None


def test_playlists_carry_their_count():
    got = parse_list({"items": [_playlist("PLabc", "Best of", "1,204 videos"), _playlist("PLdef", "Odd", "Mix")]})
    assert [(p["youtube_id"], p["video_count"]) for p in got["playlists"]] == [("PLabc", 1204), ("PLdef", None)]


def test_a_list_that_cant_be_read_is_an_error_not_an_empty_channel():
    with pytest.raises(BrowseUnavailable):
        parse_list({"contents": [{"richItemRenderer": {"content": {"somethingNew": {"id": 1}}}}]})
    assert parse_list({"contents": []})["videos"] == []


async def test_a_first_page_says_which_tabs_and_orders_there_are(youtube):
    asked, replies = youtube
    replies.append(_page("Videos", _grid(_lockup("aaaaaaaaaaa", "A", "1 view"), chips=("Latest", "Popular", "Oldest"))))
    got = await browse(CH)
    assert got["tabs"] == ["videos", "shorts", "playlists"]
    assert got["sorts"] == ["latest", "popular", "oldest"]
    assert len(asked) == 1


async def test_an_order_is_asked_for_by_the_tabs_own_token(youtube):
    asked, replies = youtube
    replies += [
        _page("Videos", _grid(_lockup("aaaaaaaaaaa", "New", "1 view"), chips=("Latest", "Popular"))),
        {"onResponseReceivedActions": [{"reloadContinuationItemsCommand": {"continuationItems": [
            _lockup("bbbbbbbbbbb", "Big", "9M views")]}}]},
    ]
    got = await browse(CH, sort="popular")
    assert asked[1] == {"continuation": "sort-Popular"}
    assert [v["title"] for v in got["videos"]] == ["Big"]
    assert got["sorts"] == ["latest", "popular"]


async def test_a_tab_it_hasnt_got_is_empty_rather_than_its_home(youtube):
    _, replies = youtube
    replies.append(_page("Home", _grid(_lockup("aaaaaaaaaaa", "On Home", "1 view"))))
    got = await browse(CH, tab="live")
    assert got["videos"] == [] and "live" not in got["tabs"]


async def test_search_and_playlist_and_next_page_ask_for_themselves(youtube):
    asked, replies = youtube
    replies += [
        _page("Search", _grid(_lockup("aaaaaaaaaaa", "Hit", "1 view")), tabs=("Videos", "Search")),
        {**_page("", None, tabs=()), "contents": {"twoColumnBrowseResultsRenderer": {"tabs": [
            {"tabRenderer": {"selected": True, "content": _grid(_lockup("bbbbbbbbbbb", "Held", "1 view"))}}]}},
         "metadata": {"playlistMetadataRenderer": {"title": "Best of"}}},
        {"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [
            _lockup("ccccccccccc", "Later", "1 view"), {"continuationItemRenderer": _token("t3")}]}}]},
    ]
    assert (await browse(CH, q="soup"))["videos"][0]["title"] == "Hit"
    assert (asked[0]["browseId"], asked[0]["query"]) == (CH, "soup")
    assert (await browse(CH, playlist="PLabc"))["title"] == "Best of"
    assert asked[1] == {"browseId": "VLPLabc"}
    assert (await browse(CH, continuation="t2"))["continuation"] == "t3"
    assert asked[2] == {"continuation": "t2"}


async def test_the_route_reports_failure_and_refuses_what_isnt_an_id(client, youtube):
    _, replies = youtube
    replies.append(BrowseUnavailable("down"))
    assert (await client.get(f"/api/channels/{CH}/browse")).status_code == 502
    assert (await client.get("/api/channels/nope/browse")).status_code == 400
    assert (await client.get(f"/api/channels/{CH}/browse", params={"playlist": "a/b"})).status_code == 400
    assert (await client.get(f"/api/channels/{CH}/browse", params={"tab": "home"})).status_code == 422
    assert replies == []


async def test_a_dead_network_is_unavailable(monkeypatch):
    async def _post(self, *a, **k):
        raise httpx.ConnectError("no")

    monkeypatch.setattr(httpx.AsyncClient, "post", _post)
    with pytest.raises(BrowseUnavailable):
        await browse(CH)
