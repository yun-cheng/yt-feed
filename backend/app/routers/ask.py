"""Ask — a conversation about the video you're watching, grounded in its transcript.

The app already holds the thing that makes this answerable: a timed transcript,
parsed and grouped into whole sentences for the caption/translation features.
Handing that to a model with its timestamps still attached is what separates an
answer about THIS video from an answer about the subject in general — and it's
what lets the reply cite `[14:32]`, which the watch page already knows how to
turn into a seek (`linkify`).

Three decisions worth keeping:

- **The whole transcript goes in the prompt.** An hour of speech is ~12k tokens,
  which the flash-tier models this app already pays for take without complaint,
  and a model that has seen the whole video beats any chunk-retrieval scheme at
  the only thing that matters here — knowing what was and wasn't said. Retrieval
  is the fallback for the rare three-hour video, not the design.
- **When it doesn't fit, the window follows the play head.** Same reasoning as
  the translation endpoint: on a video long enough to overflow the budget, the
  question is nearly always about where you are. Which span was actually read is
  reported back, so the panel can say so rather than quietly answering short.
- **The system turn is rebuilt every request**, never stored. The transcript can
  improve underneath a conversation; a stored copy would freeze it.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import app_settings, auth, llm
from app.config import settings
from app.database import async_session
from app.models import ChatMessage, Channel, ImportedVideo, User, Video
from app.routers import feed as feed_router
from app.routers.feed import _captions_cached, _to_sentences

router = APIRouter(prefix="/ask")


async def get_db():
    async with async_session() as session:
        yield session


# How much transcript may go into one prompt, in CHARACTERS rather than tokens:
# the tokenizer differs per model and a character count is one the code can
# actually check. ~60k chars is roughly 15k tokens of English, or three hours of
# speech — past which the window below starts following the play head.
CONTEXT_CHAR_BUDGET = 60_000

# Turns of history carried into each request (a turn being one exchange). Enough
# for "and what about the second point?" to resolve, short enough that the
# transcript stays the bulk of the prompt.
HISTORY_TURNS = 6

# What a question may cost. A guard against a runaway reply, not a size for the
# answer. A cap that trims an honest answer is worse than a slow one: it cuts
# the summary off partway. The first cap here, 2,500, was sized from a
# measured 1,400-token summary. Once answers took on headings and bold
# figures, a full summary of a 40-minute video ran past it about 16 minutes in.
# Six of seven long summaries were cut off. Now it sits above the context
# budget: at ~15k tokens of transcript in, a summary of it can't honestly need
# more out. At this model's price, a reply that uses it all costs a quarter of
# a cent. A reply that still hits it says so (llm.chat_stream).
MAX_ANSWER_TOKENS = 16_000


class AskRequest(BaseModel):
    question: str
    # Where the player is, used only to centre the transcript window on a video
    # too long to send whole. Harmless everywhere else.
    at: float = 0.0
    # Ground the reply in the transcript (default) or in the top comments.
    source: Literal["transcript", "comments"] = "transcript"
    # Optional preferred reply language (e.g. "zh-Hant", "en", "ja").
    lang: str = ""
    # Conversation thread within this video; empty string is the initial thread.
    thread_id: str = ""
    # Ask the model to append 3 clickable follow-up questions (used for Short summary).
    suggest_followups: bool = False


COMMENTS_CHAR_BUDGET = 30_000

_LANG_NAMES = {
    "en": "English",
    "zh-Hant": "Traditional Chinese (繁體中文)",
    "ja": "Japanese",
    "ko": "Korean",
    "th": "Thai",
    "vi": "Vietnamese",
}


def clock(seconds: float) -> str:
    """Seconds as the timestamp the watch page already linkifies: m:ss / h:mm:ss."""
    s = max(0, int(seconds))
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m}:{sec:02d}"


def transcript_window(
    sents: list[dict], at: float, budget: int = CONTEXT_CHAR_BUDGET
) -> tuple[str, float, float, bool]:
    """The transcript as timestamped lines, trimmed to `budget` chars around `at`.

    Returns `(text, covered_start, covered_end, truncated)`. Growth alternates
    forward and back from the sentence being played, so a trimmed window is
    centred on the question rather than starting from a beginning nobody asked
    about. A transcript that fits is returned whole and `truncated` is False.
    """
    if not sents:
        return "", 0.0, 0.0, False

    lines = [f"[{clock(s['start'])}] {s['text']}" for s in sents]
    total = sum(len(x) + 1 for x in lines)
    if total <= budget:
        return "\n".join(lines), sents[0]["start"], sents[-1]["start"], False

    # The sentence being played — the one whose span contains `at`, or the last.
    here = next((i for i, s in enumerate(sents) if at < s.get("end", s["start"])), len(sents) - 1)
    lo = hi = here
    used = len(lines[here]) + 1
    # Alternate outward so the window sits around the play head rather than
    # running to one edge first.
    while True:
        grew = False
        if hi + 1 < len(sents) and used + len(lines[hi + 1]) + 1 <= budget:
            hi += 1
            used += len(lines[hi]) + 1
            grew = True
        if lo - 1 >= 0 and used + len(lines[lo - 1]) + 1 <= budget:
            lo -= 1
            used += len(lines[lo]) + 1
            grew = True
        if not grew:
            break
    return "\n".join(lines[lo:hi + 1]), sents[lo]["start"], sents[hi]["start"], True


async def resolve_reply_lang(user_id: int, request_lang: str = "") -> str:
    """Resolve the reply language for Ask AI and summaries ('' = match question)."""
    pref = str(await app_settings.get("ask_lang", user_id) or "")
    if pref == "match":
        return ""
    if pref in _LANG_NAMES:
        return pref
    if request_lang in _LANG_NAMES:
        return request_lang
    app_pref = str(await app_settings.get("app_language", user_id) or "")
    if app_pref in _LANG_NAMES:
        return app_pref
    return ""


_SUGGESTIONS_RE = re.compile(r"\n?\s*-{2,}\s*SUGGESTIONS\s*-{2,}\s*(?:\n[\s\S]*)?$", re.IGNORECASE)


def _strip_suggestions(text: str) -> str:
    """Remove the trailing follow-up suggestions block before feeding history back."""
    return _SUGGESTIONS_RE.sub("", text or "").rstrip()


def build_system(
    *, title: str, channel: str, topics: list[str], duration: int,
    transcript: str, covered: tuple[float, float], truncated: bool,
    lang: str = "", suggest_followups: bool = False,
) -> str:
    """The system turn: who's speaking, and the rules for answering about them."""
    head = []
    if channel:
        head.append(f"Channel: {channel}")
    if title:
        head.append(f"Title: {title}")
    if duration:
        head.append(f"Length: {clock(duration)}")
    if topics:
        head.append(f"Topics: {', '.join(topics)}")
    if truncated:
        head.append(
            f"NOTE: this video is too long to include whole. The transcript below "
            f"covers {clock(covered[0])}–{clock(covered[1])} only."
        )

    lang_name = _LANG_NAMES.get(lang, "")
    lang_rule = (
        f"- Always reply in {lang_name}. Write your entire response, including all follow-up suggestions, strictly in {lang_name} regardless of the transcript's language.\n"
        if lang_name
        else "- Reply in the language the question is asked in. Write all follow-up suggestions in that same language too, regardless of the transcript's language.\n"
    )
    followup_lang = (
        f"MUST be written in {lang_name}, even if the transcript is in another language"
        if lang_name
        else "MUST be written in the same language as your reply, even if the transcript is in another language"
    )
    followup_rule = (
        "\n- REQUIRED on EVERY reply: after your answer, add a blank line, then a "
        "line containing ONLY `---SUGGESTIONS---`, then 3 short, specific follow-up "
        "questions the viewer might want to ask next about this video, one per line "
        f"starting with `- ` ({followup_lang}; no numbering or extra commentary)."
        if suggest_followups
        else ""
    )

    return (
        "You are helping someone understand a video they are watching. Below is "
        "its transcript, one line per sentence, each prefixed with the timestamp "
        "it is spoken at.\n\n"
        + "\n".join(head)
        + "\n\nTranscript:\n"
        + transcript
        + "\n\nRules:\n"
        "- Answer from the transcript. It is the only thing you know about this "
        "video.\n"
        "- If the transcript does not cover what was asked, say so plainly. Do "
        "not fill the gap from general knowledge, and do not guess at what a "
        "video with this title probably said.\n"
        "- Cite timestamps in square brackets, exactly as they appear above — "
        "[12:34] — for anything specific. They become links the reader can click "
        "to jump there.\n"
        + lang_rule
        + "- Use Markdown: headings, bullets, **bold** for the things being named. "
        "A structured answer is read at a glance; a paragraph of the same words "
        "is not.\n"
        "- Let the question set the length. Something specific — a fact, a name, "
        "a moment — gets a sentence or two, because this is read beside a playing "
        "video. But a request to summarise, or for the key points, is a request "
        "for COVERAGE: walk the whole video and account for every section and "
        "every item it discusses. If it ranks or lists things, name all of them. "
        "Leaving items out of a summary is the one failure that looks like "
        "success, because what's missing is invisible to whoever is reading."
        + followup_rule
    )


class NoTranscript(Exception):
    """This video has no captions, so there is nothing to answer from."""


class NoComments(Exception):
    """This video has no comments available to summarise."""


def format_comments_for_prompt(
    threads: list[dict], budget: int = COMMENTS_CHAR_BUDGET
) -> tuple[str, int]:
    """Flatten top comments (and any loaded replies) into a compact prompt block."""
    lines: list[str] = []
    used = 0
    included = 0
    for c in threads:
        text = " ".join((c.get("text") or "").split())
        if not text:
            continue
        author = (c.get("author") or "Viewer").strip()
        tags = []
        if c.get("is_pinned"):
            tags.append("pinned")
        if c.get("author_is_uploader"):
            tags.append("creator")
        if c.get("hearted"):
            tags.append("hearted")
        likes = int(c.get("like_count") or 0)
        if likes > 0:
            tags.append(f"{likes} likes")
        meta = f" ({', '.join(tags)})" if tags else ""
        entry = f"- {author}{meta}: {text}"
        if len(entry) > 1200:
            entry = entry[:1200] + "…"
        if used + len(entry) + 1 > budget and lines:
            break
        lines.append(entry)
        used += len(entry) + 1
        included += 1

        for rep in (c.get("replies") or [])[:3]:
            rtext = " ".join((rep.get("text") or "").split())
            if not rtext:
                continue
            rauthor = (rep.get("author") or "Viewer").strip()
            rmeta = " (creator)" if rep.get("author_is_uploader") else ""
            rentry = f"  ↳ {rauthor}{rmeta}: {rtext}"
            if len(rentry) > 500:
                rentry = rentry[:500] + "…"
            if used + len(rentry) + 1 > budget:
                break
            lines.append(rentry)
            used += len(rentry) + 1

    return "\n".join(lines), included


def build_comments_system(
    *, title: str, channel: str, comments_text: str, count: int,
    lang: str = "", suggest_followups: bool = False,
) -> str:
    head = []
    if channel:
        head.append(f"Channel: {channel}")
    if title:
        head.append(f"Title: {title}")
    head.append(f"Comments included: {count} top comments")

    lang_name = _LANG_NAMES.get(lang, "")
    lang_rule = (
        f"- Always reply in {lang_name}. Write your entire response, including all follow-up suggestions, strictly in {lang_name} regardless of the comments' language."
        if lang_name
        else "- Reply in the language the question is asked in. Write all follow-up suggestions in that same language too, regardless of the comments' language."
    )
    followup_lang = (
        f"MUST be written in {lang_name}, even if the comments are in another language"
        if lang_name
        else "MUST be written in the same language as your reply, even if the comments are in another language"
    )
    followup_rule = (
        "\n- REQUIRED on EVERY reply: after your answer, add a blank line, then a "
        "line containing ONLY `---SUGGESTIONS---`, then 3 short, specific follow-up "
        "questions the viewer might want to ask next, one per line starting with "
        f"`- ` ({followup_lang}; no numbering or extra commentary)."
        if suggest_followups
        else ""
    )

    return (
        "You are helping someone quickly understand what viewers are saying in "
        "the comment section of a YouTube video. Below are the top comments "
        "(and any loaded replies).\n\n"
        + "\n".join(head)
        + "\n\nComments:\n"
        + comments_text
        + "\n\nRules:\n"
        "- Base your summary strictly on the comments above. Do not invent "
        "opinions or details that viewers did not write.\n"
        "- Capture the overall viewer sentiment, recurring themes, standout "
        "praise or criticism, helpful tips/corrections, and any pinned or "
        "creator remarks.\n"
        "- Preserve timestamps viewers mention in square brackets — [12:34] — "
        "so they become clickable links.\n"
        + lang_rule
        + "\n- Use concise Markdown: short headings, bullets, and **bold** "
        "labels so the summary is easy to scan while watching."
        + followup_rule
    )


async def build_comments_context(
    db: AsyncSession, video_id: str, lang: str = "", suggest_followups: bool = False
) -> str:
    """Build the system prompt from cached/fetched top comments."""
    # Prefer already-cached replies pass if present; otherwise use the fast
    # top-40 pass (typically already hot from WatchPage background prefetch).
    deep_key = f"{video_id}::top::1"
    cached_deep = feed_router._cm_cache.get(deep_key)
    if cached_deep and cached_deep[1] and (cached_deep[1].get("threads") or []):
        data = cached_deep[1]
    else:
        data = await feed_router.get_comments(video_id, sort="top", replies=False)

    if data.get("disabled") or not data.get("threads"):
        raise NoComments(video_id)

    comments_text, count = format_comments_for_prompt(data["threads"])
    if not comments_text:
        raise NoComments(video_id)

    video = await db.get(Video, video_id)
    channel = await db.get(Channel, video.channel_id) if video else None
    title = video.title if video else ""
    channel_name = channel.title if channel else ""
    if not title:
        imp = await db.get(ImportedVideo, video_id)
        if imp:
            title = imp.title or ""
            channel_name = channel_name or imp.channel_name or ""

    return build_comments_system(
        title=title,
        channel=channel_name,
        comments_text=comments_text,
        count=count,
        lang=lang,
        suggest_followups=suggest_followups,
    )


async def build_context(
    db: AsyncSession, video_id: str, at: float = 0.0, lang: str = "",
    suggest_followups: bool = False,
) -> tuple[str, float, float, bool]:
    """The system turn for one video, and the transcript span it ended up covering.

    Shared with the background summariser, which needs exactly this prompt and
    none of the conversation around it. Raises `NoTranscript` rather than an
    HTTP error, because one of its two callers is not answering a request.
    """
    captions = await _captions_cached(video_id, "")
    sents = _to_sentences((captions or {}).get("cues") or [])
    if not sents:
        raise NoTranscript(video_id)

    video = await db.get(Video, video_id)
    channel = await db.get(Channel, video.channel_id) if video else None
    try:
        topics = json.loads(video.title_labels) if video and video.title_labels else []
    except ValueError:
        topics = []

    text, lo, hi, truncated = transcript_window(sents, at)
    system = build_system(
        title=video.title if video else "",
        channel=channel.title if channel else "",
        topics=topics if isinstance(topics, list) else [],
        duration=(video.duration_seconds or 0) if video else 0,
        transcript=text, covered=(lo, hi), truncated=truncated,
        lang=lang, suggest_followups=suggest_followups,
    )
    return system, lo, hi, truncated


def _serialize(m: ChatMessage) -> dict:
    return {
        "id": m.id,
        "thread_id": m.thread_id or "",
        "role": m.role,
        "content": m.content or "",
        "created_at": m.created_at.isoformat() if m.created_at else None,
    }


async def _all_messages(db: AsyncSession, user_id: int, video_id: str) -> list[ChatMessage]:
    return list((await db.execute(
        select(ChatMessage)
        .where(ChatMessage.user_id == user_id, ChatMessage.video_id == video_id)
        .order_by(ChatMessage.id)
    )).scalars().all())


async def _thread(
    db: AsyncSession, user_id: int, video_id: str, thread_id: str = ""
) -> list[ChatMessage]:
    return list((await db.execute(
        select(ChatMessage)
        .where(
            ChatMessage.user_id == user_id,
            ChatMessage.video_id == video_id,
            ChatMessage.thread_id == thread_id,
        )
        .order_by(ChatMessage.id)
    )).scalars().all())


def _summarize_threads(rows: list[ChatMessage]) -> tuple[list[dict], dict[str, list[ChatMessage]]]:
    """Group messages by thread_id and return (newest-first summaries, by_id)."""
    by_id: dict[str, list[ChatMessage]] = {}
    for m in rows:
        tid = m.thread_id or ""
        by_id.setdefault(tid, []).append(m)

    summaries: list[tuple[int, dict]] = []
    for tid, msgs in by_id.items():
        first_user = next((m.content for m in msgs if m.role == "user" and m.content), "")
        title = (first_user or msgs[0].content or "").strip()
        last = msgs[-1]
        summaries.append((
            last.id or 0,
            {
                "id": tid,
                "title": title,
                "count": len(msgs),
                "updated_at": last.created_at.isoformat() if last.created_at else None,
            },
        ))
    summaries.sort(key=lambda item: item[0], reverse=True)
    return [item[1] for item in summaries], by_id


@router.get("/{video_id}")
async def get_thread(
    video_id: str,
    thread_id: str | None = None,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """The active conversation (oldest first) and the list of saved threads."""
    rows = await _all_messages(db, user.id, video_id)
    threads, by_id = _summarize_threads(rows)
    if thread_id is not None:
        active_id = thread_id
    elif threads:
        active_id = threads[0]["id"]
    else:
        active_id = ""
    active_msgs = by_id.get(active_id, [])
    return {
        "thread_id": active_id,
        "messages": [_serialize(m) for m in active_msgs],
        "threads": threads,
    }


@router.delete("/{video_id}")
async def clear_thread(
    video_id: str,
    thread_id: str | None = None,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Delete one thread (when `thread_id` is given) or all threads for the video."""
    conds = [ChatMessage.user_id == user.id, ChatMessage.video_id == video_id]
    if thread_id is not None:
        conds.append(ChatMessage.thread_id == thread_id)
    await db.execute(delete(ChatMessage).where(*conds))
    await db.commit()
    return {"ok": True}


@router.post("/{video_id}")
async def ask(
    video_id: str,
    p: AskRequest,
    user: User = Depends(auth.account),
    db: AsyncSession = Depends(get_db),
):
    """Answer a question about the video, streaming the reply as it is written.

    Server-sent events, one JSON object per `data:` line: `{"delta": "..."}` for
    text and a final `{"done": true, ...}` carrying the span actually read and
    the ids of the two rows saved. The panel appends deltas as they land.

    The first token is pulled BEFORE the response starts, so a missing API key or
    a provider error is still an HTTP status the client can act on. After that
    the status is committed and a failure can only end the stream — which is why
    the user's turn is saved at that point and not before: a question with no
    answer in the thread is worse than a question that never landed.
    """
    question = p.question.strip()
    if not question:
        raise HTTPException(400, "Ask something first")

    reply_lang = await resolve_reply_lang(user.id, p.lang)

    if p.source == "comments":
        try:
            system = await build_comments_context(
                db, video_id, reply_lang, suggest_followups=p.suggest_followups
            )
        except NoComments:
            raise HTTPException(422, "This video has no comments to summarise")
        lo, hi, truncated = 0.0, 0.0, False
    else:
        try:
            system, lo, hi, truncated = await build_context(
                db, video_id, p.at, lang=reply_lang, suggest_followups=p.suggest_followups
            )
        except NoTranscript:
            # The watch page hides the transcript tab when a video has no captions,
            # so this deserves the real reason rather than an empty answer.
            raise HTTPException(422, "This video has no transcript to read")

    thread_id = (p.thread_id or "").strip()
    history = await _thread(db, user.id, video_id, thread_id)
    # Keep previous ---SUGGESTIONS--- blocks when follow-ups are requested so
    # earlier turns reinforce the exact output format; strip them otherwise.
    turns = [
        {
            "role": m.role,
            "content": (
                m.content
                if p.suggest_followups or m.role != "assistant"
                else _strip_suggestions(m.content)
            ),
        }
        for m in history[-HISTORY_TURNS * 2:]
    ]
    user_turn = question
    if p.suggest_followups and history:
        lang_name = _LANG_NAMES.get(reply_lang, "")
        lang_note = f"in {lang_name}" if lang_name else "in the same language as your reply"
        user_turn = (
            f"{question}\n\n"
            "(Remember: end your reply with a blank line, then `---SUGGESTIONS---`, "
            f"then 3 short follow-up questions starting with `- ` {lang_note}.)"
        )
    turns.append({"role": "user", "content": user_turn})

    stream = llm.chat_stream(
        system, turns, model=settings.llm_ask_model, max_tokens=MAX_ANSWER_TOKENS, feature="ask"
    )
    try:
        first = await anext(stream)
    except llm.LLMError as e:
        await stream.aclose()
        raise HTTPException(503, str(e))
    except StopAsyncIteration:
        raise HTTPException(503, "empty reply")

    asked = ChatMessage(
        user_id=user.id, video_id=video_id, thread_id=thread_id, role="user",
        content=question, created_at=datetime.utcnow(),
    )
    db.add(asked)
    await db.commit()
    asked_id = asked.id

    async def body():
        parts: list[str] = []
        answered = ChatMessage(
            user_id=user.id, video_id=video_id, thread_id=thread_id, role="assistant",
            content="", created_at=datetime.utcnow(),
        )
        try:
            parts.append(first)
            yield f"data: {json.dumps({'delta': first})}\n\n"
            async for delta in stream:
                parts.append(delta)
                yield f"data: {json.dumps({'delta': delta})}\n\n"
        except llm.LLMError as e:
            yield f"data: {json.dumps({'error': str(e)})}\n\n"
        finally:
            # Whatever arrived is saved, including a half answer cut off by a
            # closed tab or a dead provider: a visible partial beats a hole in
            # the thread, and the reader can always ask again.
            #
            # Awaiting here is fine while yielding is NOT: a client that
            # disconnects mid-answer has this generator closed underneath it,
            # and a `yield` during that teardown is a RuntimeError that would
            # lose the very partial this block exists to keep. So the closing
            # frame is sent after the block, on the path that still has a reader.
            answered.content = "".join(parts)
            async with async_session() as session:
                session.add(answered)
                await session.commit()

        yield "data: " + json.dumps({
            "done": True, "thread_id": thread_id, "asked_id": asked_id, "answered_id": answered.id,
            "covered": [lo, hi], "truncated": truncated,
        }) + "\n\n"

    return StreamingResponse(body(), media_type="text/event-stream", headers={
        # Nothing between here and the browser should hold this back waiting for
        # a complete body — the whole point is the first word arriving early.
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    })
