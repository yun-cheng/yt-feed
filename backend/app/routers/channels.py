"""
Channel management endpoints — list channels with tags, manage groups.
"""

import asyncio
import json
import unicodedata
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession
from app import auth, search_index, users
from app.database import async_session
from app.models import Channel, ChannelTag, User, UserChannel, Video, WatchHistory
from app.categorizer import get_categories, get_channel_groups, set_channel_group
from app.youtube_api import ARCHIVE_CEILING

router = APIRouter(prefix="/channels")

# A safety net on how much of one window we will hold in memory to rank. Ranking
# needs the whole windowed set (score and like% are relative to it), so this can
# not be a page size — it is the point at which we would rather truncate loudly
# than exhaust the process.
WINDOW_FETCH_CAP = 10_000

# What this page orders by when nothing says otherwise — also where a
# "relevance" with no query to be relevant to lands.
DEFAULT_SORT = "likes"


async def get_db():
    async with async_session() as session:
        yield session


def _labels_json(raw: str | None) -> list[str] | None:
    """Parse a stored JSON label list; None when unbuilt/empty."""
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return None


def _fold(text: str) -> str:
    """Case- and width-folded, so a full-width or capitalised query still matches."""
    return unicodedata.normalize("NFKC", text).casefold()


def match_channels(
    rows: list[dict], q: str, fuzzy_order: list[str] | None
) -> list[dict]:
    """Narrow and rank a page of channels by what was typed.

    Two things are being answered at once. The NAME is matched here, plainly:
    starts with the query, holds it whole, or holds every word of it — three
    ranks, in that order, because a channel called what you typed is the one you
    meant. Topics are matched here too, last, since "piano" is as likely to be
    how you think of a channel as its name is.

    `fuzzy_order` is Meilisearch's answer to the same query (see
    `search_index.matching_channel_ids`) and is what makes the search
    typo-tolerant and segment-aware — it lands between the two, above topics and
    below any plain name match, keeping Meili's own order among its hits. `None`
    means the index couldn't answer, and the plain matching above stands alone.

    Ties keep the order they arrived in, which is the page's sort — so within a
    rank the bigger channel still leads.
    """
    query = _fold(q.strip())
    if not query:
        return rows
    words = query.split()
    fuzzy = {cid: i for i, cid in enumerate(fuzzy_order or [])}
    ranked = []
    for i, ch in enumerate(rows):
        name = _fold(ch["title"])
        if name.startswith(query):
            rank = 0
        elif query in name:
            rank = 1
        elif all(w in name for w in words):
            rank = 2
        elif ch["youtube_id"] in fuzzy:
            rank = 3
        elif all(w in _fold(" ".join(ch["tags"])) for w in words):
            rank = 4
        else:
            continue
        ranked.append(((rank, fuzzy.get(ch["youtube_id"], 0) if rank == 3 else 0, i), ch))
    ranked.sort(key=lambda pair: pair[0])
    return [ch for _, ch in ranked]


@router.get("")
async def list_channels(
    tags: str = Query(default="", description="Comma-separated tag filter (AND logic)"),
    sort: str = Query(default="subs", description="subs | alpha | relevance"),
    q: str = Query(default="", description="Filter by channel name or topic"),
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """List the channels YOU follow, with tags and subscriber info.

    When `tags` is provided, only returns channels that have ALL specified tags.
    `q` filters by name or topic (see match_channels), and `sort=relevance`
    keeps that filter's own order instead of the page's.

    Bounded by `user_channels` rather than by the `channels` table, which holds
    everyone's — the catalog is shared so a channel two people follow costs one
    row, and that only works if reading it asks who wants to know.
    """
    # `-name` means "everything but this tag" — see routers/tags.py's feed, which
    # uses the same spelling so one sidebar selection serves both.
    tag_list = [t.strip() for t in tags.split(",") if t.strip()]
    excluded_tags = [t[1:] for t in tag_list if t.startswith("-") and len(t) > 1]
    tag_list = [t for t in tag_list if not t.startswith("-")]
    held = await users.held_channel_ids(db, user)
    if not held:
        return []

    # Sort order
    if sort == "alpha":
        order_col = Channel.title
    else:  # subs (default)
        order_col = Channel.subscriber_count.desc()

    # Base query
    stmt = select(Channel).where(Channel.youtube_id.in_(held)).order_by(order_col)

    # If tag filtering, restrict to channels that match all tags
    if tag_list:
        # Subquery: channel_ids that have ALL requested tags
        subq = (
            select(ChannelTag.channel_id)
            .where(ChannelTag.user_id == user.id, ChannelTag.tag_name.in_(tag_list))
            .group_by(ChannelTag.channel_id)
            .having(func.count(ChannelTag.tag_name) == len(tag_list))
            .subquery()
        )
        stmt = stmt.where(Channel.youtube_id.in_(select(subq.c.channel_id)))

    # …and drop the ones carrying a tag you crossed out, whatever else they have.
    if excluded_tags:
        banned = (
            select(ChannelTag.channel_id)
            .where(ChannelTag.user_id == user.id, ChannelTag.tag_name.in_(excluded_tags))
            .distinct()
        )
        stmt = stmt.where(Channel.youtube_id.not_in(banned))

    result = await db.execute(stmt)
    channels = result.scalars().all()

    # Fetch all channel→tag mappings in one query
    tag_result = await db.execute(
        select(ChannelTag).where(ChannelTag.user_id == user.id)
    )
    tags_map: dict[str, list[str]] = {}
    for ct in tag_result.scalars().all():
        tags_map.setdefault(ct.channel_id, []).append(ct.tag_name)

    rows = [
        {
            "youtube_id": ch.youtube_id,
            "title": ch.title,
            "description": ch.description or "",
            "thumbnail_url": ch.thumbnail_url,
            "subscriber_count": ch.subscriber_count,
            "tags": tags_map.get(ch.youtube_id, []),
            "source": ch.source or "subscription",
            "last_video_fetched": ch.last_video_fetched.isoformat() if ch.last_video_fetched else None,
        }
        for ch in channels
    ]
    if not q.strip():
        return rows
    matched = match_channels(
        rows, q, await search_index.matching_channel_ids(q, held)
    )
    # Relevance is the filter's own order; every other sort is the page's, so
    # the matches go back into the order they came out of the database in.
    if sort == "relevance":
        return matched
    keep = {ch["youtube_id"] for ch in matched}
    return [ch for ch in rows if ch["youtube_id"] in keep]


# ── Adding a channel by hand ──────────────────────────────────
#
# The feed is the videos of the channels in this table, and a subscription is
# only one way for a channel to get here. These three endpoints are the other
# way: look one up, add it, and (only for the ones added this way) remove it.


class AddChannelRequest(BaseModel):
    # Whatever the user had: a channel URL of any vintage, an @handle, or the
    # bare id. See app/channel_lookup.parse_channel_query.
    query: str


async def _channel_summary(db: AsyncSession, info: dict) -> dict:
    """A resolved channel, plus whether this app already holds it."""
    row = (
        await db.execute(select(Channel).where(Channel.youtube_id == info["youtube_id"]))
    ).scalar_one_or_none()
    return {
        **info,
        "known": row is not None,
        "source": (row.source or "subscription") if row else "",
    }


@router.get("/lookup")
async def lookup_channel(
    q: str = Query(description="channel URL, @handle, or id"),
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Who is this channel, and do we already have it? Writes nothing.

    Declared before the `/{channel_id}/...` routes so "lookup" is never read as
    a channel id. Both the add dialog and the page you land on after clicking a
    channel we don't hold call this before offering to add anything — being
    shown the avatar and title is what makes "Add" a decision rather than a bet.
    """
    from app.channel_lookup import resolve_channel

    info = await resolve_channel(q)
    if not info:
        raise HTTPException(404, "No YouTube channel found for that link.")
    return await _channel_summary(db, info)


@router.get("/{channel_id}/browse")
async def browse_channel(
    channel_id: str,
    tab: str = Query(default="videos", pattern="^(videos|shorts|live|playlists)$"),
    sort: str = Query(default="latest", pattern="^(latest|popular|oldest)$"),
    q: str = Query(default="", max_length=200, description="search inside the channel"),
    playlist: str = Query(default="", max_length=64, description="open one of its playlists"),
    continuation: str = Query(default="", max_length=8000),
    _user: User = Depends(auth.account),
):
    """What a channel you don't follow has, straight off YouTube.

    Costs no quota and writes nothing (see app/channel_browse.py). `/videos`
    below is the page for a channel in the catalog.
    """
    from app import channel_browse
    from app.channel_lookup import _ID_RE

    if not _ID_RE.match(channel_id):
        raise HTTPException(400, "Not a channel id")
    if playlist and not channel_browse.PLAYLIST_ID_RE.match(playlist):
        raise HTTPException(400, "Not a playlist id")
    try:
        return await channel_browse.browse(
            channel_id, tab=tab, sort=sort, q=q.strip(), playlist=playlist, continuation=continuation,
        )
    except channel_browse.BrowseUnavailable as e:
        print(f"[channels] browsing {channel_id}: {e}")
        raise HTTPException(502, "YouTube's list for this channel couldn't be read.")


# One first-scan per channel at a time, so a double-click doesn't run two.
_scan_jobs: dict[str, asyncio.Task] = {}


def _scanning(channel_id: str) -> bool:
    """Is this channel's first scan still running? Forgets finished ones."""
    job = _scan_jobs.get(channel_id)
    if job is not None and job.done():
        _scan_jobs.pop(channel_id, None)
        return False
    return job is not None


def _first_scan(channel_id: str, user_id: int) -> None:
    """Fetch a newly-added channel's recent uploads, in the background.

    Not awaited by the request: the scan, stats lookup, search indexing, Shorts
    labelling, and LLM auto-tagging run off the request lifecycle while yt-dlp
    and Data API calls execute in worker threads via `asyncio.to_thread`. The
    page polls `scanning` and fills in when they're done.
    """
    from app.cron_update import batch_update_stats, label_channel_shorts, scan_channel_videos

    async def _run():
        async with async_session() as session:
            channel = await session.get(Channel, channel_id)
        if channel is None:
            return

        new_ids = await scan_channel_videos(channel)
        if new_ids:
            try:
                await batch_update_stats(new_ids, ytdlp_fallback=True)
            except Exception as e:
                print(f"[channels] stats for {channel_id} incomplete: {e}")
            try:
                from app import search_index
                await search_index.index_videos(new_ids)
            except Exception:
                pass
        await label_channel_shorts(channel_id)

        # Tags come from the channel's own description and topics, so this could
        # have run first — it's last because it's an LLM call, and nothing on the
        # page is waiting for it the way the video grid waits for the scan.
        from app.routers.tags import assign_auto_tags

        try:
            async with async_session() as session:
                chan = await session.get(Channel, channel_id)
                if chan is not None:
                    await assign_auto_tags(session, [chan], user_id)
                    await session.commit()
        except Exception as e:
            # An unreachable LLM costs the channel its tags, not its place in the
            # feed — the tags page can re-run this later.
            print(f"[channels] auto-tagging {channel_id} failed: {e}")

        print(f"[channels] first scan of {channel_id}: +{len(new_ids)} videos")

    _scan_jobs[channel_id] = asyncio.create_task(_run())


@router.post("/add")
async def add_channel(
    req: AddChannelRequest,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Add a channel to the feed by hand.

    Marked `source="manual"`, which is what stops the next subscription resync
    deleting it again (see routers/subscriptions.py). Idempotent: a channel
    that's already here comes back with `already: true` and is left alone,
    including its source — re-adding something you're subscribed to must not
    quietly exempt it from resync.

    "Already here" means the *catalog* holds it, which somebody else following it
    is enough for. The membership is taken either way, so adding a channel your
    housemate already follows costs no fetch and still puts it in your feed.

    Returns as soon as the channel exists, with `scanning: true` — its videos
    arrive over the following seconds and the channel page polls for them.
    """
    from app.channel_lookup import resolve_channel

    info = await resolve_channel(req.query)
    if not info:
        raise HTTPException(404, "No YouTube channel found for that link.")

    existing = (
        await db.execute(select(Channel).where(Channel.youtube_id == info["youtube_id"]))
    ).scalar_one_or_none()
    if existing is not None:
        held = await users.held_channel_ids(db, user)
        if info["youtube_id"] not in held:
            await users.hold(db, user, info["youtube_id"],
                             source=existing.source or "subscription")
            await db.commit()
        return {"status": "ok", "already": True, "scanning": False,
                **await _channel_summary(db, info)}

    db.add(Channel(
        youtube_id=info["youtube_id"],
        title=info["title"],
        description=info["description"],
        thumbnail_url=info["thumbnail_url"],
        subscriber_count=info["subscriber_count"],
        topics=json.dumps(info["topics"]) if info["topics"] else "",
        source="manual",
    ))
    await users.hold(db, user, info["youtube_id"], source="manual")
    await db.commit()

    _first_scan(info["youtube_id"], user.id)

    return {"status": "ok", "already": False, "scanning": True,
            **await _channel_summary(db, info)}


@router.delete("/{channel_id}")
async def remove_channel(
    channel_id: str,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Stop following a hand-added channel, and delete what the feed built from
    it if nobody else follows it.

    Only the hand-added ones: a subscribed channel is here because YouTube says
    you're subscribed, so dropping it here would last exactly until the next
    resync put it back. Unsubscribe on YouTube instead, and resync.

    Your own saved data survives — see _prune_channels, which this reuses.
    """
    from app.routers.subscriptions import _prune_channels

    channel = (
        await db.execute(select(Channel).where(Channel.youtube_id == channel_id))
    ).scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Channel not found")

    membership = await db.get(UserChannel, (user.id, channel_id))
    # The membership's own `source` decides, not the channel's: the same channel
    # can be a subscription to one person and a hand-add to another, and it's
    # your relationship with it that's being ended here.
    source = (membership.source if membership else channel.source) or "subscription"
    if source != "manual":
        raise HTTPException(
            400, "That channel came from your YouTube subscriptions. "
                 "Unsubscribe on YouTube, then resync."
        )

    pruned = await _prune_channels(db, user, [channel_id])
    return {"status": "ok", "deleted_videos": pruned["videos"]}


@router.get("/{channel_id}/videos")
async def channel_videos(
    channel_id: str,
    age: str = Query(default="", description="publish-age range in days, e.g. 0-30 or 3-14"),
    sort: str = Query(default=DEFAULT_SORT, description="score | views | likes | like% | newest | oldest | relevance (with ?q= only)"),
    shorts: bool = Query(default=False, description="show Shorts instead of long-form videos"),
    label: str = Query(default="", description="filter to videos carrying this title-label"),
    watch: str = Query(default="", description="watch statuses to KEEP: unwatched,in_progress,watched (empty = all)"),
    summarised: bool = Query(default=False, description="keep only videos with a finished summary"),
    length: str = Query(default="", description="runtime buckets to KEEP: under5,5to10,10to20,over20 (empty = all)"),
    q: str = Query(default="", description="keep only videos whose title matches this text"),
    offset: int = Query(default=0, description="pagination: index into the ranked list"),
    limit: int = Query(default=60, description="pagination: page size"),
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Get ranked videos for a single channel, same as feed."""
    from app.ranking import format_range, range_cutoffs, rank_videos, resolve_range

    # Get channel info
    chan_result = await db.execute(
        select(Channel).where(Channel.youtube_id == channel_id)
    )
    channel = chan_result.scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Channel not found")

    # Get channel tags
    tag_result = await db.execute(
        select(ChannelTag.tag_name).where(
            ChannelTag.user_id == user.id, ChannelTag.channel_id == channel_id
        )
    )
    tags = [r[0] for r in tag_result]

    try:
        date_range = resolve_range(age)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None

    # Fetch the window itself, not the newest N and hope the window is inside it.
    # A flat cap trimmed to the most recent videos before the date filter ran, so
    # on a channel with more than the cap the older half of the ladder could
    # never match anything — the rows were there, the query just never saw them.
    # Ranking (score / like%) is computed over the whole windowed set, so we take
    # all of it and paginate after; the cap that remains is a safety net, not the
    # thing that decides how far back you can look.
    # published_at is stored as naive UTC, so compare against a naive now.
    older, newer = range_cutoffs(date_range, datetime.utcnow())
    conds = [Video.channel_id == channel_id, Video.is_short == shorts, Video.published_at < newer]
    if older is not None:
        conds.append(Video.published_at >= older)
    # Runtime buckets, in the WHERE for the same reason the window is: the cap
    # below should be spent on videos that could actually be shown.
    from app.routers.tags import length_condition, wanted_lengths

    length_where = length_condition(wanted_lengths(length))
    if length_where is not None:
        conds.append(length_where)
    # Searching inside the channel. Meilisearch says which titles match — the
    # one part of this it can do better than SQL — and the rest of the page goes
    # on working as it does: same window, same sort, same filters, same paging.
    # No match (or no Meilisearch) is an empty page, not an unfiltered one.
    matches: list[str] = []
    if q.strip():
        matches = await search_index.matching_video_ids(q, channel_id)
        conds.append(Video.youtube_id.in_(matches))
    elif sort == "relevance":
        # Relevance is Meilisearch's ordering of a query's hits, so it means
        # nothing without a query — the page's ordinary default does instead.
        # (rank_videos would otherwise read the unknown name as "score".)
        sort = DEFAULT_SORT
    vid_result = await db.execute(
        select(Video).where(*conds).order_by(Video.published_at.desc()).limit(WINDOW_FETCH_CAP)
    )
    videos = list(vid_result.scalars().all())
    if len(videos) == WINDOW_FETCH_CAP:
        print(f"[channels] {channel_id} hit the {WINDOW_FETCH_CAP}-video window cap; list is truncated")

    ranked = rank_videos(videos, {channel_id: channel.title}, sort=sort, channel_thumbnails={channel_id: channel.thumbnail_url}, date_range=date_range)

    # Sorting by relevance means keeping the order Meilisearch handed back — the
    # one ordering the DB can't produce, since it's about the words rather than
    # the numbers. Everything else about the page (window, mode, topic, watch
    # status) has already had its say; this only decides what comes first.
    if sort == "relevance":
        rank_of = {vid: i for i, vid in enumerate(matches)}
        ranked.sort(key=lambda item: rank_of.get(item["youtube_id"], len(rank_of)))

    # Attach each video's title-derived labels (null = not labeled yet).
    labels_by_id = {v.youtube_id: v.title_labels for v in videos}
    for item in ranked:
        item["title_labels"] = _labels_json(labels_by_id.get(item["youtube_id"]))

    # Topic chips with counts scoped to THIS view (same window + videos/shorts
    # mode as the list), so a chip's count equals what clicking it shows. Counted
    # over the full windowed set, before the label filter below, so every chip
    # keeps its count while one is selected. A stale-version vocab reads as null,
    # so the page rebuilds it (see the channel-page build trigger).
    from app import video_labels
    built = video_labels.is_current(channel)
    label_vocab = _vocab_counts(built, ranked)
    # Whether this mode has any labeled videos at all, independent of the window —
    # lets the UI say "none in this window" instead of "none for this channel"
    # when the window simply has no matches. Its own query, because `videos` is
    # the window now: asking it would only ever say "labels in this window",
    # which is what label_vocab above already answers.
    has_topics = built and bool((await db.execute(
        select(Video.youtube_id).where(
            Video.channel_id == channel_id,
            Video.is_short == shorts,
            Video.title_labels.isnot(None),
            Video.title_labels.notin_(("", "[]")),
        ).limit(1)
    )).first())

    # Server-side label filter, applied before pagination so a selected topic
    # returns all its videos in the window regardless of sort or scroll position.
    if label:
        ranked = [item for item in ranked if label in (item["title_labels"] or [])]

    # Watch-status filter, likewise before pagination so `total` stays honest.
    # Same three states as the feed's — see WATCH_STATUSES in routers/tags.py.
    from app.routers.tags import WATCH_STATUSES

    wanted = {w.strip() for w in watch.split(",") if w.strip()}
    if wanted and not wanted.issuperset(WATCH_STATUSES):
        hist = {
            r[0]: ("watched" if r[1] else "in_progress")
            for r in await db.execute(
                select(WatchHistory.youtube_id, WatchHistory.watched)
                .where(WatchHistory.user_id == user.id)
            )
        }
        ranked = [
            item for item in ranked
            if hist.get(item["youtube_id"], "unwatched") in wanted
        ]

    # Summarised-only, likewise before pagination. Same definition as the feed's
    # — see summarised_video_ids.
    if summarised:
        from app.routers.summaries import summarised_video_ids

        have = await summarised_video_ids(db, user.id)
        ranked = [item for item in ranked if item["youtube_id"] in have]

    from app.routers.tags import channel_suggestions

    return {
        "channel": {
            "youtube_id": channel.youtube_id,
            "title": channel.title,
            "description": channel.description or "",
            "thumbnail_url": channel.thumbnail_url,
            "subscriber_count": channel.subscriber_count,
            "source": channel.source or "subscription",
            # A just-added channel's first scan is still running, so the grid is
            # empty for reasons that have nothing to do with your filters. The
            # page polls on this rather than guessing from an empty result.
            "scanning": _scanning(channel_id),
            "tags": tags,
            "suggested_tags": await channel_suggestions(db, channel, user.id),
            "label_vocab": label_vocab,
            "has_topics": has_topics,
        },
        "age": format_range(date_range),
        "sort": sort,
        "videos": ranked[offset:offset + limit],
        "total": len(ranked),
        "offset": offset,
    }


# Once a channel has at least this many topics with 2+ videos in view, the chip
# list is rich enough that single-video topics are just noise, so drop them.
# Below it, the list is sparse and singletons are worth keeping.
CHIP_DECLUTTER_AT = 30


def _vocab_counts(built: bool, ranked: list[dict]):
    """Chips as [{name, count}] over `ranked` — the current window + videos/shorts
    view — so each chip's count matches what filtering by it yields.

    Chips are tallied from the videos' actual labels (not the pruned vocabulary),
    so a specific one-off topic (e.g. 紐西蘭 on the only NZ video) can still be a
    chip on a small channel. Adaptive decluttering: only once >=CHIP_DECLUTTER_AT
    topics have 2+ videos in view do we drop the single-video ones; below that the
    list is sparse, so keep everything. Returns None when labels aren't built yet.
    """
    if not built:
        return None
    counts: dict[str, int] = {}
    for item in ranked:
        for lbl in (item.get("title_labels") or []):
            counts[lbl] = counts.get(lbl, 0) + 1
    multi = sum(1 for c in counts.values() if c > 1)
    floor = 2 if multi >= CHIP_DECLUTTER_AT else 1
    return sorted(
        ({"name": name, "count": c} for name, c in counts.items() if c >= floor),
        key=lambda x: (-x["count"], x["name"]),
    )


@router.post("/{channel_id}/labels/build")
async def build_video_labels(
    channel_id: str,
    force: bool = False,
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Kick off (in the background) building this channel's video-label vocabulary.

    No-ops if it's already built (unless `force`) or already running. The channel
    page calls this on first view; poll `.../labels/status` for completion.
    """
    from app import video_labels

    channel = (await db.execute(select(Channel).where(Channel.youtube_id == channel_id))).scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Channel not found")
    if not force and video_labels.is_current(channel):
        return {"status": "ready"}
    return video_labels.start_build(channel_id, force=force)


@router.get("/{channel_id}/labels/status")
async def video_labels_status(
    channel_id: str,
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    from app import video_labels

    channel = (await db.execute(select(Channel).where(Channel.youtube_id == channel_id))).scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Channel not found")
    return {
        "building": video_labels.is_building(channel_id),
        "built": video_labels.is_current(channel),
    }


class AssignLabelsBody(BaseModel):
    video_ids: list[str] = []


@router.post("/{channel_id}/labels/assign")
async def assign_video_labels(
    channel_id: str,
    body: AssignLabelsBody,
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Label the given (rendered) videos against the fixed vocabulary.

    Returns {video_id: [labels]} for those it labeled. No-ops until the
    vocabulary exists, so the page builds it first.
    """
    from app import video_labels

    labeled = await video_labels.assign_labels(db, channel_id, body.video_ids[:200])
    return {"labels": labeled}


# One archive fill at a time per channel, so a double-click doesn't run two
# walks against the same cursor. Maps channel_id → the running task.
_archive_jobs: dict[str, asyncio.Task] = {}


@router.get("/archive/summary")
async def archive_summary(_user: User = Depends(auth.account)):
    """One line on how much of the library is still unfetched.

    Declared before the `/{channel_id}/...` routes so "archive" is never read as
    a channel id. Shown against the archive-fill setting, because the size of
    what you're committing to belongs next to the switch that commits it.
    """
    from app.archive import library_summary
    from app.statusline import line, part

    s = await library_summary()
    if s["channels_total"] == 0:
        return {**s, **line(part("No channels yet."))}
    if s["channels_pending"] == 0:
        return {**s, **line(part("Complete: all {n} channels fully fetched.", n=s["channels_total"]))}

    parts = [
        part("{done} of {total} channels complete",
             done=s["channels_complete"], total=s["channels_total"]),
        part("{n} videos left to fetch", n=s["videos_remaining"]),
    ]
    if s["channels_unsized"]:
        # Saying "N not yet sized" beats folding them into a total that would
        # then be quietly wrong.
        parts.append(part("{n} channels not yet sized", n=s["channels_unsized"]))
    parts.append(part("about a day at the daily budget") if s["days_estimate"] <= 1
                 else part("about {n} days at the daily budget", n=s["days_estimate"]))
    return {**s, **line(*parts, sep=" · ")}


@router.get("/{channel_id}/archive")
async def archive_status(
    channel_id: str,
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """How much of this channel's history we hold, and whether a fill is running.

    The UI polls this while a fill runs, the same shape the label build uses.
    """
    from app.archive import channel_progress, refresh_lifetime_counts

    channel = (
        await db.execute(select(Channel).where(Channel.youtube_id == channel_id))
    ).scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Channel not found")

    # One quota unit, once per channel ever — and without it there's no
    # denominator to show. Cheap enough to do on demand rather than make the
    # readout wait for the next cron pass.
    if channel.lifetime_count is None:
        try:
            await refresh_lifetime_counts([channel_id])
            await db.refresh(channel)
        except Exception as e:
            print(f"[archive] lifetime count for {channel_id} unavailable: {e}")

    job = _archive_jobs.get(channel_id)
    if job is not None and job.done():
        _archive_jobs.pop(channel_id, None)
        job = None
    progress = await channel_progress(db, channel)
    return {**progress, "filling": job is not None}


@router.post("/{channel_id}/archive")
async def archive_fill(
    channel_id: str,
    units: int = Query(default=0, description="quota units to spend; 0 = as many as it takes"),
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Fetch this channel's remaining history, in the background.

    Runs whether or not the unattended sweep is enabled: this one you asked for,
    by name, while looking at the channel. Idempotent — it resumes from the
    stored cursor and inserts only what's missing, so pressing it again after it
    finishes adds nothing.

    Returns immediately; poll GET /archive for progress. A whole-history walk on
    a large channel is minutes, which is not a request to hold open.
    """
    from app.archive import channel_progress, fill_channel
    from app.cron_update import batch_update_stats, label_channel_shorts

    channel = (
        await db.execute(select(Channel).where(Channel.youtube_id == channel_id))
    ).scalar_one_or_none()
    if not channel:
        raise HTTPException(404, "Channel not found")
    if channel.archive_exhausted:
        return {"status": "complete", **await channel_progress(db, channel)}

    existing = _archive_jobs.get(channel_id)
    if existing is not None and not existing.done():
        return {"status": "running", **await channel_progress(db, channel)}

    # ARCHIVE_CEILING pages at 50 each is the most any single channel can ever
    # cost, so an unbounded request is still bounded.
    budget = units if units > 0 else ARCHIVE_CEILING // 50 + 1

    async def _run():
        result = await fill_channel(channel_id, budget)
        new_ids = result.get("new_ids") or []
        if new_ids:
            try:
                await batch_update_stats(new_ids, ytdlp_fallback=True)
            except Exception as e:
                print(f"[archive] stats for {channel_id} incomplete: {e}")
            try:
                from app import search_index
                await search_index.index_videos(new_ids)
            except Exception:
                pass
        if result.get("exhausted") or new_ids:
            await label_channel_shorts(channel_id)
        print(f"[archive] {channel_id}: +{result['added']} videos, "
              f"~{result['spent']} units ({result['stopped']})")

    _archive_jobs[channel_id] = asyncio.create_task(_run())
    return {"status": "started", **await channel_progress(db, channel)}


@router.post("/{channel_id}/group")
async def set_group(
    channel_id: str,
    group_name: str,
    _user: User = Depends(auth.account),
):
    """Manually assign a channel to a group."""
    all_groups = get_categories()
    valid_names = {c["name"] for c in all_groups}
    if group_name not in valid_names:
        raise HTTPException(400, f"Invalid group. Valid: {', '.join(valid_names)}")

    await asyncio.to_thread(set_channel_group, channel_id, group_name, auto=False)
    return {"status": "ok", "channel_id": channel_id, "group": group_name}


@router.post("/auto-categorize")
async def auto_categorize(
    _user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Run auto-categorization on all channels."""
    from app.categorizer import auto_categorize as _auto_cat

    result = await db.execute(select(Channel))
    channels_data = result.scalars().all()
    channels_list = [
        {"youtube_id": ch.youtube_id, "title": ch.title, "description": ""}
        for ch in channels_data
    ]
    groups = await asyncio.to_thread(_auto_cat, channels_list)
    return {"status": "ok", "groups": {k: len(v) for k, v in groups.items()}}