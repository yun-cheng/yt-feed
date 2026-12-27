# Backend — YT Feed

FastAPI service that scrapes your subscribed channels, stores videos in SQLite,
ranks them, and serves a JSON API to the frontend. A background scheduler keeps
the data fresh; a small Meilisearch companion powers search.

---

## Stack

| Concern | Choice |
|---|---|
| Web framework | **FastAPI** (async) on **uvicorn** |
| DB | **SQLite** via **SQLAlchemy 2.0 async** + **aiosqlite** (WAL mode) |
| Config | **pydantic-settings** (`app/config.py`, `.env`) |
| YouTube scraping | **yt-dlp** (flat mode for listings, full extract for storyboards/captions, `getcomments` for comments) |
| YouTube stats | **YouTube Data API v3** (optional OAuth token) with a yt-dlp fallback |
| Search | **Meilisearch** (separate process on `:7700`) |

Dependencies: [`requirements.txt`](requirements.txt).

---

## Run

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --timeout-graceful-shutdown 5 --port 8000
```

`--timeout-graceful-shutdown 5` keeps `--reload` from hanging: the old worker
waits for open connections to close before the new one starts, and the page
holds one open indefinitely, so without a limit the app sits loading after
any code change.

The DB and downloads live under `../data/` (created on first run — see
`bootstrap.py`, and `DATA_DIR` to move it). Search is optional — if Meilisearch isn't running, search just returns nothing and the
rest of the app is unaffected. To enable it:

```bash
meilisearch --db-path ../data/meili --http-addr 127.0.0.1:7700 --no-analytics
```

All three services (frontend, backend, meilisearch) are also defined in
[`../.claude/launch.json`](../.claude/launch.json).

For a deployment rather than a checkout, `docker compose up -d` runs one
container that serves both the API and the built frontend — see
[`../docs/deploying.md`](../docs/deploying.md) and "Deploying it" below.

---

## Layout

```
app/
  main.py          FastAPI app, lifespan, the scan SCHEDULER, /api/refresh,
                   and the static mount that serves the built frontend
  config.py        Settings (paths, OAuth, Meili, OpenRouter) via pydantic-settings
  bootstrap.py     what has to be true before serving: the data dir, the generated
                   session key, the setup token (see "Deploying it")
  runtime_config.py  keys as the code reads them: stored value, else .env
  ytdl.py          the shared yt-dlp options (cookies, proxy) + extraction health
  backup.py        daily copies of the library, and putting one back at startup
  problems.py      what has stopped working, for the notice at the top of the app
  logstamp.py      the time on every line of the Mac app's log
  database.py      Async engine + session factory, schema create, tiny migrations
  models.py        SQLAlchemy tables (see "Data model")

  cron_update.py   run_update(): the actual channel-scan job (Phases 1–5)
  app_settings.py  preferences (DB-backed; per-user or per-deployment by scope)
  languages.py     the caption languages the watch page offers, and the app's own
  archive.py       deep per-channel history, under a daily quota budget
  channel_lookup.py  a pasted link/@handle/id → a channel (see "Adding a channel by hand")
  quota.py         Data API units spent per quota-day (midnight US/Pacific)
  fetcher.py       yt-dlp wrappers (channel listings, video details)
  youtube_api.py   YouTube Data API v3 batch stats (+ token handling)
  ranking.py       score = views / hours-since-published; age-range resolving
  categorizer.py   legacy keyword → feed-category rules (config/categories.yaml)
  llm.py           OpenRouter chat client, shared by AI features
  dictionary.py    a word looked up in the Mac's own dictionaries (see "Dictionary look-ups")
  video_labels.py  LLM per-video topic labeling (see "Video topics")
  search_index.py  Meilisearch push + query (best-effort)
  auth_google.py   Google sign-in: the OAuth flow, /auth/me, /auth/logout
  auth.py          reading the caller back: session cookie or extension API key
  receipts.py      what a deletion hands back, so the UI can offer an Undo
    routers/people.py  the household: adding people, and the links that let them in
  users.py         accounts: seeding, the channel backfill, adoption (see "Accounts")

  routers/         one file per resource, all mounted under /api
    feed.py        the main feed, storyboards, captions + AI translation, comments
    channels.py    channel pages + video-topic chips/filtering (see "Video topics")
    search.py      proxies to search_index
    tags.py        LLM channel tagging + taxonomy, tag editor (see "Channel tagging")
    history.py     watch positions — resume, the card's progress bar, History
    imported.py    videos added by pasting a YouTube link (metadata via yt-dlp)
    local.py       local folders: scan a directory, serve its files, remember positions
    settings.py    app settings, served with the spec the UI renders from
    notes.py       what you write about a video: labels, fields, a note
    dictionary.py  a hovered caption word's entries, one per dictionary
    ask.py         questions about a video, answered from its transcript (streamed)
    summaries.py   the same answer, written in the background from a card
    notifications.py  the bell: what finished while you were on another page
    presets.py     named sidebar filter selections, saved and re-applied
    setup.py       claiming a deployment nobody owns yet
    watch_later.py / playlists.py / downloads.py / subscriptions.py

$DATA_DIR/         everything the app WRITES, under one directory so a container
                   needs one volume: youtube_feed.db, config/ (oauth token,
                   subscriptions.yaml, categories.yaml, youtube_cookies.txt),
                   downloads/, local_thumbs/, secret_key, setup-token
.env               deployment wiring: ports, paths, service addresses. API keys
                   may be here too, but only as bootstrap defaults — the live
                   values are stored settings (app_settings.py, runtime_config.py)
scripts/           one-off maintenance scripts (backfills, fixes)
```

Everything is wired together in `main.py`, which mounts each router under
`/api` and starts the scheduler in the app **lifespan**.

---

## How data flows

```
                 (every 15 min, backend-driven)
  scheduler ──► run_update() ──► yt-dlp scrape ──► upsert into SQLite
                                                        │
  browser ──► GET /api/feed ──► rank_videos() ◄─────────┘
                    │
                    └─► group by category → JSON → frontend
```

1. **Scan** (`cron_update.run_update`) runs on the scheduler (below) and writes
   fresh videos/stats into SQLite. It does **not** happen on request.
2. **Serve** (`routers/feed.py`) reads videos from SQLite, ranks them with
   `ranking.rank_videos`, groups them into categories, and returns JSON. Reads
   are cheap and never trigger a scrape.

Reads never trigger a scrape — see "Concurrency notes."

---

## Ranking & feed shaping (`ranking.py`)

This is the heart of the project. The feed answers *"what's worth watching from
my subs right now,"* which is more than reverse-chronological. `rank_videos()`
does three things: filter to a time window, score, and sort.

### A time window is a pair of ticks on a ladder

Requests carry `age`, a publish-age range in days: `age=0-3` is "the last three
days", `age=3-14` is "published 3 to 14 days ago". Both edges must land on the
ladder of boundaries in `TICK_DAYS`:

```
days:    0     1     3     7    14    30    90   180   365    ∞
label:  now   1d    3d    1w    2w    1m    3m    6m    1y   all
```

`resolve_range()` turns the request into the `(newer, older)` offsets from now
that `filter_by_range()` compares against. Off-ladder days snap to the nearest
tick (a dead tie goes to the tighter window), a reversed pair is read in the
order it meant, and a zero-width range is a 422 rather than a silently empty
feed.

**The older edge can be unbounded.** `age=0-all` is everything held, `age=30-all`
is everything older than a month — which is how a channel's deep archive is
reachable at all, since the finite ladder stops at a year. It resolves to an
older offset of `None`, and a query with `None` there omits its lower bound
rather than inventing a floor (`range_cutoffs()` returns the pair a `WHERE`
wants). Only the older edge may be unbounded; `all-30` is a 422. The token
spells itself rather than standing in for a big number, because a sentinel that
looks like a day count reads as data everywhere it travels — and it means
`nearestTick` can never land on it, so `age=0-99999` still means "the past
year".

The preset row this replaced could only reach ranges anchored at 0 or exactly
one notch wide: 15 of the 36 pairs the ladder allows. A window like `3-14` —
starting away from now *and* several buckets wide — had no spelling at all.
Naming both edges is what the UI's two-handled slider needed, and it makes the
old narrow/wide mode flag redundant: "wide" is just a range whose newer edge
sits at 0. A request that names no `age` gets `DEFAULT_AGE` ("0-3").

**A window is fetched, not trimmed to.** Both feed and channel queries put the
range in the SQL `WHERE` and cap at `WINDOW_FETCH_CAP` (10,000) purely as a
safety net. The channel page used to take the newest 2,000 rows and filter
afterwards, which meant that on a channel posting faster than that the older
half of the ladder could never match anything — the rows were in the table, the
query just never saw them. The cap that remains says so in the log when it bites,
because a silently short list reads as "nothing there".

### Hot score, with a burn-in

```
score = views / (hours_since_published + 12)
```

The **12-hour burn-in** (`HOT_HOUR_OFFSET`) is the key trick. Without it, a video
posted minutes ago divides by ~0.1h, so a handful of views explodes to the top.
Adding 12h to the denominator suppresses that early-velocity noise until enough
time (and views) accrue to trust the rate.

### Sort modes

`score` (hot, above), `views`, `likes`, `newest` / `oldest`, and `like%`.

`like%` (engagement rate) is **not** a raw `likes/views` — that would let a video
with 3 views and 2 likes claim "66%". Instead each ratio is pulled toward the
feed's average rate via Bayesian shrinkage, weighted by 1500 "pseudo-views"
(`LIKE_PCT_PSEUDO_VIEWS`):

```
(likes + prior·C) / (views + C)      # C = 1500, prior = feed's avg like rate
```

Small-sample videos sit near the prior; only videos with views ≫ 1500 are
trusted at their raw ratio.

### Other shaping

- **Member-only videos are dropped** — a row with 0 views but non-zero likes is
  gated content, filtered out of every window.
- **Categories** — the feed is grouped into topic sections; a channel's category
  comes from keyword rules in `config/categories.yaml` (`categorizer.py`).
- **Stats freshness** — the scanner refreshes view/like counts on an age-based
  schedule (newer videos more often), so a hot score reflects recent velocity
  rather than a stale snapshot.

---

## The background scanner

`main.py`'s lifespan starts two loops. `_scheduler_loop()` scans for new videos:
once ~30s after startup, then every `SCAN_INTERVAL_SECONDS` (default **15 min**,
env-overridable). A `_refreshing` flag means scheduler ticks and manual
`POST /api/refresh` calls never overlap. `_resync_loop()` is the daily
subscription reconcile (below).

`run_update()` has four phases:

1. **Scan** — for each channel, yt-dlp *flat mode* over `/videos`, `/shorts`
   and `/streams` to collect video IDs and upsert rows (fast, no JS challenges).
   Each kind of upload is on its own tab and on no other, so a tab left out is a
   kind of video the feed never has — live streams were, until the third was
   added. A stream that's only scheduled is skipped until it goes live; one on
   air comes in with no length, which the stats refresh fills in once it ends.
   A channel without a Shorts or Live tab makes yt-dlp report an error, which
   the extraction status ignores rather than counting a failure per channel per
   pass. None of this costs API quota, and it runs for every channel every pass,
   which is why no channel is ever left with nothing however the archive fill
   below is ordered.
2. **New-video stats** — batch-fetch real view/like counts for newly-seen
   videos via the YouTube Data API (yt-dlp fallback if the token is dead).
3. **Stale-video refresh** — re-fetch stats for recent videos on an age-based
   schedule (newer videos refresh more often).
4. **Archive fill** — deep per-channel history, under a quota budget. Off unless
   `ARCHIVE_FILL_ENABLED` (see below).
5. **Reindex** — push the videos this run added or refreshed (by
   `last_updated`) into Meilisearch, with every channel. Not the whole corpus:
   at ~180k videos that's 67 MB a push.

Meilisearch keeps each push as a file until it's indexed, so nothing is pushed
onto a queue already holding `MAX_WAITING` (3) of them: a Meilisearch that has
stopped working through its queue would otherwise fill the disk, as one did with
1,000 full pushes (33 GB) in ten days. A restart of Meilisearch unsticks it. The
full reindex runs on startup only when an index's count differs from the
database's, and also takes out what the database no longer has.

Phases 2–4 all spend Data API quota and all record it in the persisted ledger.
A `quotaExceeded` refusal stops the rest of the run rather than being retried.

yt-dlp is configured to **fail fast** (`fetcher.py`: `socket_timeout` 10,
`retries` 1) — its default ~10× retries over 130+ channels used to exhaust the
process's sockets.

The scanner only ever walks channels **already in the DB** — it never re-reads
your YouTube subscription list. That's a separate, much slower loop:

### The daily subscription resync

`_resync_loop()` runs `POST /api/subscriptions/resync`'s logic **once a day per
person** (`RESYNC_INTERVAL_SECONDS`), so subscribes and unsubscribes land on
their own. It's daily rather than per-scan because it costs an OAuth round-trip
and its prune is destructive — the last holder unsubscribing takes the channel's
videos with it.

One list per person means one clock per person: `_due_users()` reads every
`User.last_resync_at` and reconciles whoever is overdue. A resync only ever sees
what **that** person holds, so it can't reach another account's channels.

Four things make it safe to run unattended:

- **The clock is `User.last_resync_at`**, stamped by a successful resync — not a
  sleep timer. A sleep timer would either re-run the prune minutes after every
  restart, or push the next resync a full day out on a machine that reboots
  daily. (It was `subscriptions.yaml`'s mtime, back when one file could stand for
  one person's list.)
- **It never raises.** A dead token or an API hiccup logs and backs off
  (`RESYNC_RETRY_SECONDS`, default 1h) instead of killing the task; if there's
  no OAuth token at all it skips without even calling YouTube.
- **It holds the scan guard** (`_refreshing`) for the whole reconcile, so a
  scheduler tick can't start a scan halfway through the prune — and it won't
  start while a scan is already running.
- **It dry-runs first and refuses a big prune.** More than `RESYNC_MAX_PRUNE`
  (default 5) channels going at once is likelier a truncated response from
  YouTube than a real unsubscribe spree, and each one can take a year of videos
  with it. It aborts loudly and leaves the call to the manual endpoint.
- **Unfollowing is not deleting.** The membership always goes; the channel and
  its videos only follow it when nobody else here holds them
  (`users.orphaned_channel_ids`).

**Its failures are quiet, so know the one that bit.** `auth_google._get_token()`
loads the saved token with the scopes *recorded in the file*, never today's
`SCOPES`. The file says what Google actually granted, and a refresh asks for
exactly that; stamping the wider list onto a token granted before the identity
scopes existed makes the refresh ask for more than the grant covers, and Google
answers `invalid_scope` — a live token that reads as a dead one. It went a month
unnoticed (2026-08-09 to 2026-09-11): the scan refreshes through `youtube_api.py`,
which asks for the one scope it uses, so new videos kept arriving while new
subscriptions never did. If channels you followed on YouTube aren't showing up,
check `last_resync_at` first. Re-authenticating is the only thing that should
widen a token's scopes.

What it deliberately does **not** touch: `last_video_fetched`, `llm_labels`,
`video_label_vocab`, or the tags of channels you're still subscribed to.
`import_subscriptions` updates existing rows field-by-field rather than
replacing them, so the daily run never re-triggers a channel's 1-year backfill
and never re-spends LLM tokens — only genuinely new channels get scanned from
scratch and auto-tagged.

The endpoint remains for forcing one by hand, and `?dry_run=true` still previews.

### Adding a channel by hand (`channel_lookup.py`, `routers/channels.py`)

A subscription is one way for a channel to reach the `channels` table, not the
only one. `POST /api/channels/add` takes whatever you had — a channel URL of any
vintage, an `@handle`, or the bare id — and writes the same row a subscription
import would have. From there it's an ordinary channel: the scan picks it up
(`run_update` reads the table, not `subscriptions.yaml`), it's auto-tagged, it
ranks in the feed, and the archive fill will eventually walk its back catalogue.

**`Channel.source` is the whole reason this is more than one INSERT.** Resync
deletes every channel that isn't in your live subscription list, and a
hand-added one never will be — so it's marked `"manual"` and the prune skips it
(`_prune_channels`' caller). Subscribing to it on YouTube later flips it back to
`"subscription"`, because then the live list really does own it — and only
the resync does that flip, from the live list (`live_ids & manual_ids`).

The metadata refresh that follows every resync (`sync_all_from_subscriptions`,
also `POST /api/subscriptions/sync-all`) touches titles, pictures, counts and
topics and nothing else. It used to hand everything you follow to the
subscription import, which marked each channel a subscription — hand-added ones
included — so the next resync found a "subscription" YouTube didn't list and
pruned it. Every hand-added channel went that way within two days. What it
fetches is `_fetch_channel_details`, which the tests stub to run the refresh
for real.

Resolving is two-tier, cheapest first:

- **The Data API** answers an id or an `@handle` for one quota unit and brings
  `topicDetails` with it, which is what the auto-tagger reads.
- **yt-dlp** answers anything, including the legacy `/c/` and `/user/` vanity
  URLs the API has no field for, and needs no credentials — so it's also the
  fallback for an expired token or a spent allowance.

`GET /api/channels/lookup?q=` runs the same resolver and writes nothing: it's
what the add dialog and the you-don't-hold-this-channel page show you *before*
offering to add anything.

`GET /api/channels/{id}/browse` is the rest of that page (`channel_browse.py`):
one page of the channel's videos, Shorts, streams or playlists (`tab`, `sort`),
a search inside it (`q`), what one playlist holds (`playlist`), or the next page
of any of them (`continuation`). It reads YouTube's own web page, the way
`youtube_search.py` does, so it spends no quota and writes nothing. The lists
round their view counts and ages and carry no likes, so its videos go out marked
`rough`. A tab the channel hasn't got comes back empty: YouTube answers with the
Home tab, which is told apart by its title. An answer it can't read is a 502,
never an empty list.

**The first scan is a background task, and must stay one.** `scan_channel_videos`
calls yt-dlp straight from async code, so for the twenty-odd seconds it runs the
event loop stops dead. Awaited inside the request handler, that freeze lands
between the response being built and its being written — the browser sits on a
request the server has already finished. So the endpoint returns as soon as the
row exists, with `scanning: true`; the channel page polls the same flag on
`GET /channels/{id}/videos` and fills itself in. Stats, the search index, the
Shorts flag and the LLM tagging all ride along behind the scan.

`DELETE /api/channels/{id}` removes a hand-added channel and its videos (reusing
`_prune_channels`, so your downloads, playlists and Watch Later survive). It
refuses a subscribed channel on purpose: deleting one would last exactly until
the next resync put it back. Unsubscribe on YouTube, then resync.

### The archive fill (`archive.py`) — deep history, on a budget

The flat scan is **count-bounded** (newest ~50/tab), which for a firehose channel
is a few days. Depth comes from paging the channel's uploads playlist through the
Data API instead, which is quota-priced — so unlike everything else in the scan,
it has to be budgeted rather than simply run.

**Measured cost:** 1 unit lists 50 videos, 1 unit stats 50, so **~40 units and
~12s per 1,000 videos**, plus ~0.4 MB of SQLite. Against a 10,000/day allowance,
a whole library of ~194,000 videos is ~7,000 units — affordable, but spread over
days rather than taken in one bite.

Four things make that work:

- **A cursor per channel** (`channels.archive_cursor`). A `nextPageToken` is a
  self-contained cursor: stored, it resumes the walk in a different process days
  later with identical results. Without it, deepening a channel that already
  holds 8,000 videos would mean re-walking 160 pages of known IDs every time.
- **A daily budget** (`quota.archive_budget()`). At most 25% of the day's units,
  and never into the reserve the stale-refresh needs. The sweep stops when it's
  gone and resumes after the midnight-Pacific reset.
- **Ascending remaining.** Channels owing the least go first — shortest-job-first.
  It can't finish the sweep sooner, but on this library it turns "8 of 133
  channels complete after day one" into "120 of 133". A channel never walked
  sorts ahead of one already in progress, so a new subscription doesn't queue
  behind a three-day firehose.
- **The budget is counted in pages, not in what the meter reports.** One page is
  exactly one unit, so the two agree — but a stopping condition that is a
  measurement can be argued out of stopping by a bad measurement, and "walks
  YouTube forever" is not a failure worth leaving open.

**It is off by default**, and the switch is **Settings → Library**, not an env
var. Turning it on commits the quota and the disk for every channel's back
catalogue, so it should be a decision rather than a side effect of a deploy —
but turning it *off* has to take effect immediately, and "edit .env, restart
uvicorn" is the wrong shape for a kill switch on an unattended job that spends a
metered resource. The runner re-reads the setting **between channels**, so a
sweep already in flight stops rather than finishing its budget.
(`ARCHIVE_FILL_ENABLED` in `.env` survives only as the *bootstrap* default: it
seeds the first read and is ignored once the setting has been stored.)
What is *not* gated: the
per-channel `POST /api/channels/{id}/archive`, which is a thing you asked for by
name while looking at the channel; and the lifetime-count lookup that gives the
UI its denominator (~1 unit per 50 channels, charged to the day but not to the
archive's share, so opening a channel page can't eat the fetching budget).

**Two ceilings, both real.** The uploads playlist stops at 20,000 items whatever
the channel's true `videoCount` says (`ARCHIVE_CEILING`) — a 40,097-video channel
can only ever give up half of itself, so progress is shown against what's
*reachable* and the shortfall is stated rather than left as a bar that never
fills. And Shorts labelling is a fixed ~4s yt-dlp call against the `/shorts` tab,
so it runs **once, when a channel's walk finishes** — never per page. A channel
mid-fill has its newest Shorts labelled and its older ones provisionally filed as
long-form until the walk completes.

No retention prune: older videos are kept once fetched.

---

## On-demand yt-dlp data (`routers/feed.py`)

Three per-video extras are scraped when asked for rather than stored, all served
through the bounded/de-duplicated/negatively-cached pool (see Concurrency notes):

- **Storyboards** (`/api/feed/storyboard/{id}`) — YouTube's sprite-sheet preview
  thumbnails, so the scrub bar can show a frame at the hovered timestamp.
- **Captions** (`/api/feed/captions/{id}`) — the timed transcript, which the
  frontend renders itself (the hover preview and the watch page both style their
  own captions). With no `lang`, `_fetch_captions` serves the video's **native
  language**: it prefers human-uploaded subtitles, then the original ASR track,
  and skips machine-*translated* tracks (which carry `tlang=` in their URL) —
  even under the video's own language code: a video YouTube has dubbed carries an
  ASR track per dub, and its plain `en` key can be another dub's ASR translated
  into English while the English actually spoken sits under `en-orig`. YouTube
  answers those translations with a 429, so taking the plain key left the default
  track (and the AI translation built on it) empty.
  Which uploaded subtitle is "native" is the video's own language when YouTube
  reports one, and otherwise the **first track the creator uploaded** — English
  is only the guess among auto-captions, where ASR is all there is. Guessing it
  over uploaded subs opened Chinese videos in English on the strength of their
  carrying an English translation too. Pass
  `?lang=en|zh|ja|ko` and it honors that choice instead — uploaded sub → original
  ASR → auto-*translated* track — and reports the resolved base code back as
  `lang`. Each cue returns the joined `text` plus a `words` array — per-segment
  text with `tOffsetMs`-derived absolute times — so the watch page can reveal auto
  captions word-by-word (manual subs have one word = the whole line). One yt-dlp
  extraction (`_caption_tracks`, cached) backs both this and the language list.
- **Caption languages** (`/api/feed/caption-langs/{id}`) — which of English /
  中文 / 日本語 / 한국어 / ไทย / Tiếng Việt the video genuinely **provides**
  (uploaded subs or the original ASR track — *not* YouTube's auto-translations,
  which would list all of them on nearly every video), plus the `native` track
  code, for the watch page's caption-language switcher. **Persisted** in the `caption_langs` table after the
  first extraction, since deriving it costs a yt-dlp call the caption menu waits
  on — but only for `_CL_TTL` (14 days): a creator can upload a subtitle track
  months after publishing, and a row kept forever hid it forever. An older row is
  derived again on the next visit, and a refresh that fails to extract keeps the
  list it had rather than emptying the menu. Stores the derived codes, not the raw
  track info — that blob is ~512KB with ~7h-signed URLs, so it would be both fat
  and stale.
- **Generated captions** (`/api/feed/captions-generate/{id}`, POST to start, GET
  for progress) — for the videos YouTube has no track for **at all**, not even its
  own ASR. Whisper runs locally (`app/asr.py`) over audio yt-dlp fetches, and the
  cues it writes are the **same shape `_parse_json3` returns**, so a generated
  track is served, rendered, translated, grouped into sentences and read by the
  model through the code that already existed. On a video with no track,
  `_fetch_captions` falls back to a finished generated one — which is the single
  line that lights up the transcript panel, Ask and the summaries.

  **A job, not the position-chasing the translation uses.** Translation is
  position-based because each request costs tokens; transcription is free once the
  weights are resident and runs at ~8.6x realtime, so it simply runs forward from
  the start and outpaces the viewer. It also *has* to: a window boundary must fall
  where Whisper says a segment ended, or it cuts a word in half, and a seek can't
  promise that.

  **The windows ramp** — 30s, then 60s, then 120s. Measured on an M4 with
  `large-v3-turbo`: throughput barely moves with window length (10.6x at 60s,
  11.9x at 300s) but the wait for the FIRST caption is all window, so long windows
  cost a good half-minute of blank screen to buy nothing. The ramp puts the first
  line up in about seven seconds and costs ~8% over a two-hour video. A real
  end-to-end job on the 12-minute test video, audio download included, held 8.3x.

  **Explicit, never implicit.** It spends the GPU and pulls ~10MB, so a person
  asks for it. Everything that READS a finished track gets it free; nothing may
  start one. Only `done` is served — a half-transcript would let a summary be
  confidently wrong about a video it has heard four minutes of.

  **Optional.** `mlx-whisper` is Apple-Silicon only and deliberately NOT in
  requirements.txt; `asr.available()` gates the offer, and the watch page hides it
  on a server that answers False. `pip install mlx-whisper
  opencc-python-reimplemented` turns it on. Note it pulls torch — about 500MB
  installed, on top of ~1.5GB of model weights. The weights download on first use
  into `.cache/huggingface/` at the project root, so they move with the folder;
  an `HF_HOME` already set wins. Without OpenCC the feature still
  runs; the Chinese is just mostly-Traditional rather than reliably so.

  **Always Traditional Chinese.** Whisper writes Simplified for Mandarin whatever
  the speaker's own script would have been. A Traditional `initial_prompt` shifts
  most of it — and, more usefully, shifts the vocabulary toward Taiwan usage — but
  only most: a measured 60-second run still mixed 17 Simplified-only characters in
  among the Traditional, and a transcript in two scripts at once is worse than one
  consistently in the wrong script. So the prompt sets the register and **OpenCC
  (`s2twp`) guarantees the script**. Measured over the whole 12-minute video after:
  0 Simplified-only characters, 266 Traditional-only.

  **Segments are cut into caption lines.** Whisper segments on breath and pause,
  not on what you can read at a glance — the measured tail on a real video was 92
  characters over 15.9 seconds, five clauses in one block. `split_line` breaks at
  punctuation (sentence marks first, then clause marks, a blind width cut only for
  speech that offers no punctuation at all) against a budget of `MAX_LINE_COLUMNS`
  = 40, counting CJK as two columns so a Chinese line and an English one can be
  compared honestly. A clause up to 25% over is left whole: one slightly wide line
  reads better than a clean-looking cut through the middle of a phrase followed by
  an orphan. Only the tail is affected — median cue length is unchanged at 12
  characters, while the maximum went 92 → 25 and 15.9s → 4.4s.

  This is what `word_timestamps=True` is for (~28%, 11.0x → 8.6x): each line
  appears when its own first word is spoken rather than at a guessed fraction of
  the segment. Without a word stream it apportions the span by character count,
  which is wrong by a fraction of a second and still far better than one 16-second
  cue.

  Two Whisper failure modes are handled rather than hoped about: language is
  detected once and then **pinned** (per-window detection on a stretch of music
  can return the wrong script), and its **repetition loop** — where it latches
  onto a token and emits it until the window ends — is defused with
  `condition_on_previous_text=False` plus an immediate-repeat filter. The loop is
  not hypothetical: an unguarded run produced 44 consecutive cues of 有什么事. Note
  the ordering: the script conversion runs **before** the repeat check, or the
  comparison is between a converted cue and a raw segment and every repeat walks
  straight past it.

- **AI-translated captions**
  (`/api/feed/captions-translate/{id}?lang=<source>&at=<seconds>&count=<n>`) — a run
  of **whole sentences** around playback position `at`, translated into
  **Traditional Chinese**. Returns `{lang, sentences: [{start, end, until, text}]}`,
  ready to render as-is: `end` is where the next sentence starts, so a
  translated stretch has no holes for the watch page's read-ahead to stop at,
  and `until` is where the sentence's own lines leave the screen. A line
  followed by silence goes with it, rather than standing through the silence
  out of step: `[Chovy] J4` stayed up 40 seconds after the comms went quiet.

  **Sentences, not cues** — this is the whole trick. A cue is an arbitrary
  mid-clause fragment, and its split point does *not* survive translation: English
  trails its modifiers where Chinese leads them, so `…create time and space / for
  her own exploration` has to come out as `為她自己的探索/創造時間和空間` — the halves
  swap. Demanding a 1:1 mapping over fragments forces the model to choose between
  natural Chinese and the line count, and it silently merges lines: measured
  30/40, 36/40, 23/28 returned. Feeding it whole sentences (`_to_sentences`)
  removes the conflict — the same models then return 10/10 every time, and the
  Chinese reads properly instead of being chopped mid-clause. That holds only
  while each line really is a sentence: a stop after a title or abbreviation
  (`Mr.`, `Dr.`, `vs.`, `e.g.`) doesn't end one (`_ABBREVIATION`), because
  `…channels like Mr. / Beast and Fireship came in…` sent as two lines came
  back as one.

  Stops alone can also glue too much. A hand-made track is one line per cue,
  and one that writes dialogue without stops (`Gnar` / `[Ruler] NT, it's
  over` / `Comp felt kinda rough too`, on `6LFBpAXyego`) went in as sentences
  of up to 2,767 characters and two and a half minutes, each translation then
  shared out across its span by character count, far out of step with what
  was said. So on a hand-made track (`_line_breaks`) a line opening with a
  speaker or sound tag (`[`, `(`, `♪`, `-`, `>>`) starts a sentence, and so
  does a line opening with a capital on a track that seldom puts a stop
  before one: about one in six on that video, against 97% on one that marks
  its stops, where a capital after an unfinished line is a name (`between
  the / Whoop and the other two`). A word-timed track's cue edges fall
  anywhere and break nothing. Past `_MAX_SENTENCE` (400 characters, 160 CJK)
  a sentence ends at the next cue whatever the track. Of 41 tracks with
  translations stored, the auto-caption ones split exactly as before.

  Requests are position-based so the watch page can translate **as playback
  approaches**, like video buffering: a long video is never translated past where
  it's watched (a 37-min podcast used to mean ~2min of waiting), and a seek
  translates where you *landed* rather than restarting from 0:00. Results merge
  into the sparse `caption_translations` map, so they survive a restart and a
  re-watch is free. The map is keyed by the **source sentence**
  (`by_source`), not its position, so a change to where sentences split can't
  hand a translation to its neighbour. Grouping also shrinks the job — 158 cues become
  49 sentences.

  The video's **channel and title go in as context** so the model picks
  domain-appropriate terminology instead of guessing from a few stray lines.
  Lines go out numbered and come back numbered — *not* JSON: the model reliably
  drops a quote or comma somewhere in a 40-element array, killing the whole batch,
  whereas a numbered list is addressable per line, so a mangled or skipped line
  leaves a hole and everything else stays aligned to its timing. A hole is
  shown as its source text and not stored, so the next request asks again.

  A reply missing its **last** line is rejected outright, though, however much
  else came back (`_parse_numbered`). That's what a model that joined two lines
  and renumbered the rest sends: every line after the join answers the number
  before its own, so each translation shows one sentence late, and the
  numbering looks fine. A batch gets two retries.

  Rows from before `by_source` are keyed by position and are converted on the
  first read, against the sentence split they were numbered by
  (`_to_sentences(legacy=True)`). A row with any line equal to its own source
  is dropped instead: that was how a short reply got stored, and the shift it
  usually came with starts somewhere the row doesn't say. Six of 36 rows were
  like this, `_5p1_TNSWqQ` among them, one sentence late from 0:34 on.

  Results merge into `caption_translations` keyed by the **resolved** source
  track, not the requested code, so `""` (native) and `"en"` on an English video
  don't translate — and pay — twice.

  With no source asked for, it translates from the **language spoken**
  (`_spoken_track`) when the uploaded subtitles are all in other languages
  and YouTube has its own captions in the spoken one, though the display's
  default stays the uploaded track. A Korean team's English subtitles are
  themselves a translation, and Chinese made from them a translation of a
  translation. The Korean speech recognition gets ordinary talk closer to
  what was said and game terms worse (`NT` heard as 카밀, Camille). A track
  asked for by name is still the source, so English as the main track with
  the translation under it still translates the English.

  Things that make it fast, in descending order of impact:
  1. Model: `llm_translate_model` is `google/gemini-3.1-flash-lite`. Read while
     the video plays, so it's picked for speed: on the same 10-sentence batch
     it held a 1.7s median against 3-6s for every other cheap model tried, at
     about $0.001/batch. If it fails, `llm_translate_fallback_model`
     (`deepseek/deepseek-v4.1-flash`, 3.0s) gets the batch and the backend log
     says why. (Tagging stays on deepseek, where background latency doesn't
     matter.)
  2. `provider_sort="latency"`, not `"throughput"` — a batch is ~170 output
     tokens, so time-to-first-token dominates and tokens/sec barely matters.
     Over 5 calls, throughput ran a 10.2s median / 20.5s max vs latency's 4.4s /
     9.5s. (OpenRouter's default spread is the biggest source of variance at all:
     5s on Baidu vs **212s** on Ambient.)
  3. `reasoning=False` — a reasoning model otherwise spends 4-6x its output
     budget thinking (2,769 reasoning tokens to produce 480 of translation).
  4. Batches run **concurrently** on their own pool (`_translate_pool`), so a long
     video can't hog `_preview_pool` and starve hover previews.

  Batch size is *not* a latency lever: it's set by provider choice, not payload —
  12 lines measured a 7.3s median against 5.7s for 40.
- **Descriptions** (`/api/feed/description/{id}`) — the watch page's description
  box, and the video's **chapters** as `[{start, end, title}]` in seconds. Kept
  out of the DB deliberately: they run a few KB each and only one page ever
  wants one, so a TTL cache is the whole storage story. The chapters are
  yt-dlp's own `chapters` field — its reading of the description's timestamp
  list by YouTube's rules (first at 0:00, at least three, each 10s or longer) —
  so there's no parser of ours to drift from YouTube's. `_chapters_from_info`
  only drops malformed entries.

The storyboard fetch is a full extraction that already carries the description
and chapters, so it stashes them in the description cache on the way past (`_fetch_storyboard`
shares `_extract_info` with `_fetch_description`). Hovering a card is nearly
always how you reach the watch page, so by the time the description is asked for
it's usually warm — ~9ms, instead of another ~1s extraction on a cold open.

> Some videos genuinely have no description (3 of a 50-video sample), and the
> negative cache keeps those from being re-fetched on every open. An empty box is
> real data rather than a failed fetch — worth knowing before you debug one.

### Comments (`/api/feed/comments/{id}`)

**The Data API cannot serve these.** `commentThreads.list` costs a single quota
unit and would be the obvious choice, but it requires the `youtube.force-ssl`
scope and the app's token is `youtube.readonly` — asking for it returns 403
`ACCESS_TOKEN_SCOPE_INSUFFICIENT`. Opening that path means widening `SCOPES` in
`auth_google.py` and re-consenting the Google flow.

So comments come from yt-dlp's `getcomments`, which walks the same innertube
pages the YouTube watch page walks: **no key, no token, and nothing charged
against the quota ledger** — the same footing as descriptions and captions.

What it costs instead is time, and the shape of the feature follows from where
that time goes:

| walk | what it brings back | measured |
| --- | --- | --- |
| `?sort=top` | 40 top-level comments | ~2.2s |
| `?sort=top&replies=1` | the same 40, plus up to 10 replies each | ~14.5s |

Replies are several times the wait because YouTube hands them over **one thread
at a time** — a request per thread, not per comment. That's why it's two walks:
the watch page shows the comments as soon as the first lands and folds the
replies in when the second does, so nobody waits on the slow one to read the
fast one (see `Comments.tsx`). Both are still gated on opening the panel —
there's no hover prefetch and no remembered open state. Three workers on
`_comment_pool` bound how hard this can page from one address, which is what
earns a bot check.

`_thread_comments` nests the flat list yt-dlp returns, and corrects two of its
field names on the way out:

- **`comment_count` is not the video's comment count.** After a successful walk
  yt-dlp overwrites it with the number extracted — our own cap. The payload
  calls it `fetched`, and sets `capped` so the panel can say "40+" rather than
  letting a truncated list read as a quiet comment section.
- **A disabled section is distinguishable from an empty one**, but only by a
  `None`: `CommentsDisabled` yields `comments: None, comment_count: None`, where
  a video nobody has commented on yields `[]` and `0`. That's the `disabled`
  flag, and it's why the panel can say "comments are turned off" honestly.

`is_favorited` — yt-dlp's name for the *creator's* heart, which reads like
something the viewer did — goes out as `hearted`.

**Replies chain.** A reply's `parent` can be another reply, not just the thread
root, and four levels deep is ordinary — so `_thread_comments` nests by parent
id generally rather than assuming two levels. That's also why the per-thread
reply cap is 10 rather than 3: the cap is a whole conversation's budget, and one
long argument would otherwise consume it and cut every other reply in the
thread. The frontend draws that tree as a tree (see `Comments.tsx`), which is
what YouTube itself does — each level a step further in, with a rule down the
left saying what answers what.

**Translating one** (`POST /api/feed/comments-translate`, body `{text, target,
video_id}`). One comment into `en`, `zh-Hant`, `ja`, `ko`, `th` or `vi` — your
`translate_lang` setting, or the app language when that's `""` (the frontend
resolves it) — asked for when someone presses Translate under it. It goes to `llm.chat` on the caption
translator's model and thread pool, with the video's title as context for
ambiguous words; the prompt keeps timestamps, @mentions, links and emoji as
written and returns a comment already in the target unchanged (Simplified
Chinese is converted). Answers are cached in memory by (target, hash of the
text), capped at 2,000: comments are themselves refetched on a TTL, and a
translation costs a fraction of a cent, so persisting them would be care spent
on nothing. An unknown target, an empty comment or one over 10,000 characters
(YouTube's own cap) is a 400; a model failure is a 502 and isn't cached.

## Chat replays (`live_chat.py`, `routers/chat.py`)

A finished live stream keeps its chat, each message stamped with how far into
the stream it was sent, and the watch page's Chat tab plays it back against the
video. yt-dlp reaches it as a "subtitle" track named `live_chat`: JSON lines, a
page of chat each, walked from the start of the stream to the end. No Data API,
so no quota, but not quick — a 3-hour broadcast with 10,500 messages was 13 MB
over about 30 seconds — so it's fetched once, when someone first opens the tab,
and **kept**: `$DATA_DIR/live_chat/<id>.json`, shared by everyone, since a
replay never changes once the stream has aired.

- **Offered only where there is one.** The description's extraction already
  says (`chat` in `/api/feed/description/{id}`): `live_status == "was_live"` and
  a `live_chat` track. A stream still on air lists the track too, but yt-dlp
  would follow it until the broadcast ended, so live chat is a different job.
- **A job, not a request.** `POST /api/chat/{id}` starts it on a pool of two
  (each is a long walk of requests from this address) and is idempotent;
  `GET` reports `none`, `running` with `covered` — the seconds of stream fetched,
  read off the last whole page of the growing `.part` file — `done` with the
  messages, or `error` with why. Asking again after an error retries. Jobs and
  errors are in memory: a restart ends a job, and a failure is worth reporting
  until the next try.
- **Kept trimmed** (`live_chat.parse`): each message is `{t, a, r}` — ms into
  the stream, author, and runs of text, a standard emoji being its own character
  and a channel's custom one `{e: picture, n: name}` — plus `b` for the role that
  changes how a name is drawn (owner, moderator, member; Verified changes
  nothing), `p` for a Super Chat's amount and `m` for a new member's welcome.
  Placeholders for removed messages, banners and the "replay is on" notice go.
  That 13 MB stream keeps 786 KB. Written aside and moved into place, so a
  reader never meets half a file, and the raw download is deleted.
- **Only an id reaches the filesystem**: anything but YouTube's 11-character
  form is a 404 before a path is built from it.

## Dictionary look-ups (`dictionary.py`, `routers/dictionary.py`)

Rest the pointer on a word in a paused caption and the watch page asks
`GET /api/dictionary?text=…&at=…` for it. The answer comes from **macOS's own
Dictionary** — the one Look Up (force click) uses — through Dictionary Services,
a C API in CoreServices reached with `ctypes`, so it costs no dependency.

- **The whole line, not a word.** The page sends the caption line and the
  UTF-16 index under the pointer, and Dictionary Services finds the term
  (`DCSGetTermRangeInString`): "ice cream" comes back whole from either half,
  "ran" opens the entry for "run", and Chinese, which has no spaces to split on,
  is cut into words by the dictionaries that define them. Its offset is a caret
  that belongs to the word before it, so it's asked at `at + 1`; a term that
  then doesn't cover `at` (a space, a comma) is no entry.
- **UTF-16 at both ends**, which is what a JavaScript string indexes in and what
  a CFString counts in — the index goes straight through, and the range that
  comes back is the one the page highlights, emoji or not.
- **Every ticked dictionary, in Dictionary.app's order.** Like Look Up, the
  answer has one section per dictionary that has the term, read from the list
  ticked in Dictionary.app on every call, so reordering it there shows on the
  next word. The first dictionary to find a term decides what the term is; the
  rest are asked for that same range, so every section is about what's
  highlighted. Wikipedia is left out: it answers over the network, slowly, and
  as a page's text, styles and all.
- **Private calls, with a public floor.** Reading that list
  (`DCSCopyActiveDictionaries`) and asking one dictionary by reference aren't
  public API — stable since 10.5, and what every third-party lookup tool uses.
  If a macOS release drops them, the lookup falls back to the public
  `DCSCopyTextDefinition` alone: one unnamed section from Dictionary.app's first
  choice.
- **Null, not 404, for no entry.** The page asks on every word the pointer
  crosses, and most of what it crosses (a name, a number) has none. **503**
  means no dictionary on this server at all — anything that isn't a Mac, the
  Linux container included — and the page stops asking for the visit.
- Calls take a couple of milliseconds once warm (the first after a start opens
  the dictionaries, ~¼s), run in the thread pool off the event loop, and one at a
  time under a lock.
- **Only the ticked ones are asked.** Asking a dictionary that isn't downloaded
  makes macOS download it to answer, so walking the whole catalogue would
  quietly fetch a gigabyte of dictionaries nobody chose.

## Offline downloads (`routers/downloads.py`)

The Downloads library fetches videos to disk with yt-dlp and serves the file
back via `FileResponse`. The frontend then plays the **local file** in the
preview card (a `<video>` element behind the same player interface) instead of
the YouTube embed — so downloaded videos preview and play fully offline.

---

## How loud a file is (`loudness.py`)

Balanced volume gives a whole video one level, so it has to know how loud the video
is overall. YouTube says so of its own; for a file, `/loudness` on a download or a
local video reads all of its sound once through ffmpeg's `ebur128` and answers in
LUFS. The first play asks for it, and the player learns the level by ear until the
answer comes.

The figure is kept on the row (`loudness`) and cleared when the file is replaced. A
file with no sound is stored as −70, the meter's floor, and answered as null; a
failure isn't stored, so the next play asks again. Two files are read at a time, and
asking twice for one shares the reading.

---

## Watch history (`routers/history.py`)

One row per video ever played, upserted every ten seconds by whatever is playing
it — the app's watch page, or the extension on youtube.com — and once more on the
way out. Three things read it: the watch page (resume), every video card (the red
bar drawn before you hover), and the History page.

The `watch=` filter on `/api/tags/feed` and `/api/channels/{id}/videos` reads
the same table: `unwatched`
is the absence of a row, `in_progress` a row, `watched` a row with the flag. It's
applied **before ranking and paging**, so `total` and the offsets stay honest —
filtering a page client-side would leave the count promising videos it then drops.

`summarised=true` on the same two endpoints narrows a list to videos with a
finished summary, filtered in the same place and for the same reason.
`routers/summaries.py` owns the one definition (`summarised_video_ids`): jobs
with status `done` and nobody else's, since a job still running has nothing to
read yet and one that errored has nothing at all.

`length=` on the same two endpoints keeps the videos whose runtime falls in one
of four buckets — `under5`, `5to10`, `10to20`, `over20` — half-open, so 5:00
begins `5to10` rather than ending `under5`. `LENGTH_BUCKETS` in
`routers/tags.py` is the table, and the sidebar has a matching one
(`VIDEO_LENGTHS` in `App.tsx`) because the loaded lists filter there. Naming
nothing — or naming all four — is *no filter*, the same rule `watch=` follows,
and a name we don't know is dropped rather than 422'd: a stale link is worth
less than an error page. That drop is also what a **moved boundary** looks
like, which is why the bounds are in the names: retiring `10to20` loses a saved
preset's filter out loud, where a stable name like `medium` would quietly come
to mean a range nobody chose. Unlike the two filters above it this one goes in
the **WHERE**, the runtime being a column, so the window cap is spent on videos
you asked for. A video whose duration was never probed is stored as `0` and is in
**no** bucket — 0 is "we don't know", not "under five minutes" — so it returns
only once you stop filtering.

**Watched** is decided in one place, server-side, so nothing downstream has to
re-derive it: at 90% of the duration — past that it's credits and end cards — or
within the last minute, which covers long videos where 90% still leaves a
quarter of an hour. It's **sticky**: reaching the end once is enough, so a
rewatch that stops halfway doesn't mark the video unfinished again.

`watched` is the record that you finished it once; `position_seconds` is where
you are *now*. They diverge during a rewatch, and everything that shows progress
follows the position — so a rewatch resumes, and its card bar tracks the rewatch
rather than staying pinned full from the first time round.

Two guards keep the data honest:

- Nothing is recorded below `MIN_POSITION_SECONDS` (5s), so a misclick or a card
  you bounced off never lands in history.
- A progress ping that carries no title doesn't overwrite the metadata snapshot.
  The watch page can report a position before its metadata resolves, and without
  this that ping would blank a row that already had one.

A **live broadcast** is stored like anything else — its position means the same
thing, this far in from the start of the stream, whether you come back an hour
later or after it has ended and become a recording. The one rule that can't apply
is `watched`: at the live edge the play head is at the "end" by definition, so the
90% test would mark a stream finished ten seconds after you joined it. A ping with
`live: true` therefore writes position and duration and leaves the flag alone. The
client decides that flag, because it can see the player and because liveness is a
property of the moment rather than of the video; once the stream has aired, the
same id reports without it and `watched` is decided normally.

### Removing one, and taking it back

`DELETE /api/history/{id}` answers with the row it deleted, under `removed` —
the whole row, in the shape the History page was already rendering. That receipt
is what the UI's Undo toast holds (see the frontend's `lib/undo.ts`), and
`POST /api/history/restore` takes it back.

A restore is **verbatim**, and none of `report_progress`'s judgement applies to
it: no `MIN_POSITION_SECONDS` floor (the row cleared it once already), `watched`
taken rather than recomputed, and `updated_at` set from the receipt so the row
returns to its place in the list instead of to the top of it. That's the reason
restore exists at all rather than Undo simply re-reporting the position — a
position doesn't imply the badge, and a video finished when its duration was
unknown would come back unfinished.

The one thing it won't do is overwrite. If the row exists again — you opened the
video in the seconds between the removal and the undo — the newer position is
the true one, and the restore answers `restored: false` rather than rewinding
you. The same shape covers the other three undoable removals: a playlist item
(`removed` carries its `created_at`, which `POST /api/playlists/{id}/items`
honours, so it goes back to its place), an imported video
(`POST /api/imported/restore`), and a deleted download, whose receipt is
everything `POST /api/downloads` needs to fetch the file again.

### Reporting with nothing but an id

`POST /api/history/by-id/{id}` takes a play head and a duration and works the
rest out. It's what the extension posts while you watch on youtube.com, so that
watching there and watching here write the same history — one row per video,
latest position wins, `watched` still sticky. Resuming in one place therefore
follows the other.

The caller is on YouTube's page rather than in the app: it has a `<video>`
element and an id. Rather than have it scrape a title and channel out of markup
that changes, the metadata is resolved here by `feed.get_video` — the same
lookup `POST /api/watch-later/by-id/{id}` uses, and for the same reason. (There
is a second reason here: YouTube's watch page exposes no dependable channel id to
a content script at all. See `extension/README.md`.)

The lookup runs **only while the row still has no title**. This endpoint fires
every ten seconds for as long as a video plays, and the answer can't change —
resolving each time would put a YouTube fetch on a path that repeats forever. The
5-second floor is checked first, so a misclick or an ad costs nothing either.

The player's duration wins over the resolved one when both exist: the player is
watching the actual video, and `is_watched` turns on that number.

This endpoint — and only this one — is gated on the `youtube_history_sync`
setting. The extension reads the same flag and stops sampling when it's off, so
the check here is the backstop for the up-to-a-minute window where the
extension's copy is stale. It's checked **before** the metadata lookup, or
turning the feature off would still cost a YouTube fetch. Reporting from the
app's own watch page (`POST /api/history`) is untouched by it: the switch is
about the extension, and a shared gate would turn off more than was asked.

---

## Bookmarks (`routers/bookmarks.py`)

Moments in a video, marked with `b` while it plays. Server-side for the same
reason as history: the mark is about the video, not the browser that made it.

Deliberately thinner than history — add, list, write a note, delete, no upsert.
Two decisions carry all of it:

- **Many rows per video**, ordered by position. A bookmark is an event, not a
  state, and keeping several is the whole point.
- **One untyped `video_id`.** The watch page plays a YouTube video, a downloaded
  copy of one, or a file from a local folder; the first two share the YouTube id
  and the third uses the `local_videos` hash. All three are opaque strings here,
  so one table covers every source with no per-source column and no join that
  differs by source.

"Press `b` again at the same spot to remove it" is the **client's** rule (±2s),
not this router's: the page already holds the list, so it can answer instantly
instead of asking. Delete is `/api/bookmarks/id/{n}` — the `/id/` segment keeps
it from reading as the video id that the GET takes in the same slot.

**A note says why you marked it.** `PATCH /api/bookmarks/id/{n}` with `{note}`
writes it — trimmed, line breaks kept, cut at 2,000 characters (`MAX_NOTE`,
bounded only so a paste can't make every listing heavy); empty clears it. The
moment itself never moves: a bookmark somewhere else is a new bookmark.
Someone else's bookmark is a 404 here too.

**Saved loops live here too** — `/api/bookmarks/{video_id}/loops`, rows in
`video_loops`. They share the file because they share the key: one video id,
marks on its timeline, drawn by the same page. A loop is work on a passage — the
bar of music, the sentence in the other language — and that work is about the
video, not about the sitting that pinned it, so coming back to the video comes
back to it.

Four things about the shape:

- **Many per video**, like bookmarks and unlike watch history: a video you're
  working through has several passages in it, and the point is keeping them.
- **`active` is what a bookmark doesn't need.** A bookmark is a POINT, so marks
  simply coexist; a loop is a MODE, so only one passage repeats at a time — and
  which one is worth remembering, since that's the passage you were on. Setting
  it on one row clears it on that video's others, enforced in `_deactivate_siblings`
  rather than by a partial unique index SQLite would make a chore.
- **Either end may be null**, and that's a state worth storing rather than a
  half-finished one to reject: one end pinned already repeats — from the start of
  the video, or to the end of it. Where "the end of it" is, is the *client's*
  business: it has the player, and the player has the duration.
- **Stopping and deleting are different verbs.** `PATCH {active: false}` stops
  the repeat and keeps the passage — that's what `\` does — and `DELETE` is the
  menu's ×. Deleting promotes nothing in its place: which passage runs next is
  the page's call, and usually the answer is none.

`PATCH` rather than `PUT` because moving an end, switching passages and writing
a passage's `note` are independent edits: `[` on the running loop shouldn't have
to restate that it's running, and picking one out of the menu shouldn't have to
restate where its ends are. Only the fields sent are touched, so an explicit
null still unpins an end, and moving one keeps the note. The note is a
bookmark's, cleaned the same way (`_clean_note`).

---

## Filter presets (`routers/presets.py`)

A named sidebar selection, saved to be put back on later. `GET` lists them
oldest first, `POST` saves one, `DELETE` drops one.

Deliberately opaque: the filters travel as one JSON blob this side never looks
inside. What a filter *means* is the sidebar's business, and nothing here
queries by them — so a new filter in the sidebar costs the backend nothing. Two
things it does own:

- **The shape.** An unknown key is a 422 rather than a typo stored forever. A
  `watch` of `null` is kept distinct from `[]`: null means the preset says
  nothing about the watch statuses, `[]` means "no watch filter" — the same
  distinction the URL spells as `?watch=none`.
- **The name**, unique per user, which turns a second save under one name into
  an overwrite rather than two chips you can't tell apart.

A preset carries no page, no sort and no window — see the frontend README for
why, and for what happens to a filter the page you're on doesn't offer.

---

## Notes (`routers/notes.py`)

What a person writes about a video in the watch page's Notes tab: **labels**, a
list; **fields**, each a name holding several values (`[{"name": "Actors",
"values": ["Ann", "Bo"]}]`, in the order they were added); and a **note**, free
text. One `video_notes` row per (user, video), `video_id` opaque like a
bookmark's, so a local file can carry notes too.

- **Saved whole.** `PUT /api/notes/video/{id}` replaces the row with what was
  sent and answers with what was kept. The tab already holds all of it, and a
  save that restates everything can't leave the row half-written by a request
  that arrived out of order. Emptied of everything, the row goes.
- **Tidied here**, so suggestions are built from clean rows: values trimmed and
  inner whitespace collapsed, blanks dropped, and the first spelling of each
  kept where another case repeats it. Two fields of one name become one, their
  values joined. A field with no values is kept — it was made on purpose.
- **Suggestions** (`GET /api/notes/suggestions`) read every row of yours:
  labels and field names most used first, each under the spelling used most,
  and for each field the values it has held, most used first. One request for
  the tab, not one per keystroke.
- **The cards' map** (`GET /api/notes`): every video's labels and fields,
  keyed by video id, for each card's badges — one request for the
  library. The note stays out (it's the watch page's, and can be long), and so
  does a field with no values yet.
- **Per person**, like bookmarks, and removed with the person.

`/video/` sits in the path so a video id can never be read as `suggestions`.

## Ask (`routers/ask.py`)

A conversation about a video, answered from **its own transcript** — the same
cues the caption and translation features already parse, handed to the model with
their timestamps still attached. That last part is what makes the feature work at
all: it is why an answer can cite `[14:32]`, and why it can say "that isn't in
this video" instead of answering about the subject in general.

Four decisions carry it:

- **The whole transcript goes in the prompt.** An hour of speech is ~12k tokens,
  which the flash-tier models this app already pays for take without complaint,
  and a model that has seen the whole video beats any chunking scheme at the one
  thing that matters here — knowing what was *not* said. Retrieval is the fallback
  for the rare three-hour video, not the design.
- **When it doesn't fit, the window follows the play head.** Same call the
  translation endpoint makes: on a video long enough to overflow the budget, the
  question is nearly always about where you are. `transcript_window` grows
  outward from the sentence being played, alternating forward and back, and
  reports the span it actually read so the panel can say so rather than quietly
  answering short. The budget is in **characters**, not tokens — the tokenizer
  differs per model, and a character count is one the code can check.
- **Length is the question's to set, and the prompt says so at length.** The
  first version said "be brief" full stop, and a request to summarise a
  36-minute tier list came back as four sentences: three of the thirteen models
  named, the rest silently dropped. The transcript was not the limit — all
  thirteen were in it, some seventeen times over, and the same model on the same
  bytes produced full coverage the moment the rule changed. That failure is the
  dangerous kind, because **what is missing from a summary is invisible to
  whoever reads it**, so the prompt names it explicitly. Answers are asked for in
  Markdown for the same reason: a tier list is a list.
- **The system turn is rebuilt every request, never stored.** A transcript can
  improve underneath a conversation (a better track, a fixed parse); a stored
  copy would freeze it at whatever it looked like on the day it started.
- **The first token is pulled before the response starts.** Once a
  `StreamingResponse` has begun, the status is committed and a failure can only
  end the stream — so a missing key or a dead provider is caught while it can
  still be a 503. The user's turn is saved at that same moment and not before: a
  question sitting in the thread with no answer under it is worse than one that
  never landed.

The wire format is server-sent events: `{"delta": "..."}` per token, then one
`{"done": true, ...}` carrying the span read and whether it was trimmed. Whatever
arrived is saved even when the stream dies — including when the reader closes the
tab, which is why that write happens in the generator's `finally` and the closing
frame is yielded *after* it. Yielding inside that block is a `RuntimeError` during
teardown, and would lose the very partial it exists to keep.

A reply stopped by the token cap counts as a stream that died. A clipped
summary ends mid-sentence and would otherwise read as finished. So
`llm.chat_stream` raises after the last delta when the provider reports
`finish_reason: length`, and the panel shows *The answer stopped early* under
the text. The cap itself (`MAX_ANSWER_TOKENS`, 16,000) sits above what the
context budget lets in. Its first value, 2,500, cut off six of seven full
summaries of 30–40 minute videos about halfway through.

A video with no captions is a **422** rather than an empty answer. The watch page
hides the entry point in that case, so anything reaching here asked directly and
deserves the real reason.

---

## Long summaries in the background (`routers/summaries.py`)

The Ask panel already answers "summarise this video" in two lengths — they are
its two openers. What it cannot do is answer while you are somewhere else, and
that is the whole feature: a forty-minute video takes twenty to thirty seconds
to walk through, which is a long time to sit on a watch page you only opened to
start the job. So the same prompt runs detached, asked for from a card's `…`
menu.

- **The answer lands in the Ask thread**, not in a table of its own. It *is* an
  Ask answer — storing it anywhere else would give you a panel that couldn't see
  the summary and a summary that couldn't be followed up. Both turns are written,
  so the thread reads as the conversation it is. `SUMMARY_QUESTIONS` is kept
  character-identical to the panel's two openers: the same request reaching the
  same model by two routes has to produce the same answer, and a drift there
  would be a bug nobody could see.
- **Both lengths, because they are two requests and not one throttled.** A card
  is exactly where the short one is wanted — *is this worth forty minutes?* — and
  it is also the one where running in the background matters least, which is
  precisely why leaving it out would have been the wrong simplification. The job
  row keeps which was asked for, so the menu can put its spinner on the entry
  that is running rather than on both. A `length` that is neither is a **400**,
  not a fallback: silently reading a typo as "long" bills a full summary
  for a three-sentence ask.
- **The job row is the only thing that can report progress.** Nobody is holding a
  stream, so "Summarising" has to be state the server wrote down *before* the
  work started, or a refreshed card has nothing to label itself with. One row per
  (user, video): re-summarising replaces the attempt, because what you want is
  the current summary, not a history of them.
- **A failure fails the job, not the request.** The click happened on a page you
  have probably already left — a 4xx would put the reason in a toast nobody is
  looking at. A video with no transcript, a dead provider and an empty reply all
  end the same way: `status: "error"`, the reason on the row, and a notification
  saying so. (An empty reply is a failure and not a summary on purpose: a blank
  assistant turn reads as *it had nothing to say about this video*, which is a
  different claim from *it didn't answer*.)
- **It gets its own thread pool.** Not `asyncio.to_thread`, and not the default
  executor — the channel scanner runs yt-dlp there, many at a time and for
  minutes each. Measured: a summary that takes 13 seconds alone sat unfinished
  for 95 behind a running scan, with no error and no progress. `routers/local.py`
  and `routers/imported.py` keep their own pools for the same reason.
- **A job still running after `STALE_AFTER` is treated as dead.** Nothing here
  survives a restart, and uvicorn's `--reload` does one most days; without this
  an orphaned row labels its card *Summarising* forever. Decided at read time in
  `_serialize` rather than by a sweeper, since the row is only ever seen through
  there — which also means a stale job never blocks a fresh attempt.

---

## The bell (`routers/notifications.py`)

Background work has a reporting problem: it ends somewhere nobody is looking. The
app already had one surface for saying something and it is the wrong one — a
toast belongs to the request that raised it, vanishes in fifteen seconds, and
only exists in the tab that made the call. A summary started before lunch has to
still be there after it, in whichever tab you open.

So: rows, per user, with a `read` flag rather than a per-user cursor — the badge
shows a count, and a count has to survive the tab closing. The count is computed
over all of them, not just the page returned, because a badge that said 50 when
there were 90 would be a lie in the one number people actually read.

Rows about a video carry a **cover**, copied off the video at write time rather
than looked up on read: the notification has to still render after the video is
unsubscribed, hidden or dropped from the library, and the thumbnail is the
fastest way to recognise which video a row is about — faster than the title
beside it. A row written before the column existed, or about nothing in
particular, has none, and the bell falls back to the kind's icon.

The table is deliberately generic (`kind`, `title`, `body`, optional `video_id`)
even though summaries are the only thing producing rows today. Downloads, imports
and a resync all end the same way and should end up here too.

Opening the bell marks everything read: reading the list *is* reading them, and
there is nothing else to do with a row. A row with a `video_id` opens that video;
a summary row opens it with the Ask panel already showing the answer.

---

## Imported videos (`routers/imported.py`)

The feed only ever shows videos from channels you're subscribed to, so a link
someone sends you has nowhere to live. `POST /api/imported` takes the pasted
text verbatim, pulls every video id out of it (watch / `youtu.be` / shorts /
live / embed URLs, or a bare 11-char id), and fetches each one's metadata with
yt-dlp on a small bounded pool.

Partial success is the normal case — one dead link among five — so nothing here
raises: every input lands in exactly one of `added` / `skipped` (already
imported) / `failed`, and the UI reports the tally and keeps the failures in
the box for a retry. Duplicates inside one paste collapse to the first.

`is_short` isn't something yt-dlp reports, so it's inferred the way the format
is defined: portrait and at most 180s.

### Two kinds of row: `source`

The table holds more than the things you pasted. Opening a video the app has no
row for — which is what the browser extension's *open in YT Feed* button does —
needs the same metadata, because the watch page and the history reporter both
read their title, channel and stats from it. So `GET /api/feed/video/{id}`
resolves an unknown video from YouTube and keeps the result here.

`source` separates the two: `"import"` is something you pasted and meant to
keep, `"youtube"` is a cache of something you opened. `GET /api/imported` lists
only the former — listing the latter would turn a page of things you chose to
keep into a log of everything you clicked.

Pasting the link of a video you'd already opened **promotes** its row to
`"import"` and restamps `created_at`, rather than reporting "already imported"
about something absent from the page.

`POST /api/watch-later/by-id/{id}` — the extension's *save to Watch Later*
button — goes through the same door. It's given an id and nothing else, on
purpose: the alternative is the extension scraping a title and channel name out
of YouTube's markup, which changes. So it calls `get_video` and copies the
snapshot fields off the result, which means a subscribed channel's video costs a
row read and an unknown one is fetched and cached exactly as above. A video that
resolves to nothing — private, deleted, region-blocked — is **not** saved: it
answers `saved: false` rather than putting a blank card on the page.

`POST /api/playlists/{id}/items/by-id/{video_id}` — the extension's *save to a
playlist* menu — is the same route into the same door, one list along. It checks
ownership first (`_owned`, so somebody else's playlist is a 404 before anything
is read), then resolves and copies the snapshot exactly as above. The two exist
separately rather than as one generic endpoint because what they write differs:
one is a `watch_later` row keyed by `(user, video)`, the other a `playlist_items`
row that inherits its owner from the playlist it lands in.

### The uploader's picture

A video extraction carries no avatar. yt-dlp's `thumbnails` on a video are that
video's own frames — ids `"0"`..`"41"`, no `avatar_uncropped` among them — so
every row written before this had a blank one and drew the fallback initial.

`fill_channel_avatars()` fixes that from the channel instead, cheapest source
first: a channel you're subscribed to already has its picture in `channels` and
costs nothing, and only what's left reaches `channels.list?part=snippet` at one
unit per 50. A whole paste is a single unit. It takes anything carrying
`channel_id` and `channel_thumbnail`, so the same function serves every snapshot
table and the repair script.

**All five snapshot tables carry the column**, and every write path runs it. The
feed pages get the picture joined live from `channels`, so the same `VideoCard`
drew an avatar there and an initial on Watch Later, Downloads and Playlists —
those three had no column to snapshot it into until this. The filler is a no-op
when the caller already sent one, which the app always does; it only reaches for
a channel when the caller couldn't, as the extension's id-only save can't.

Each of the routers imports the **module** (`from app.routers import imported`)
rather than the function, so a test that replaces `fill_channel_avatars` on
`imported` reaches the copy they call.

The 88px (`default`) size is deliberate: it's what all the subscribed channels'
avatars already use, and what these are drawn at. `high` is 800px — an
800-pixel image for a 40-pixel circle.

Best-effort throughout. No credentials, spent quota or a deleted channel leaves
the field blank and the card falls back to its initial. The spend is recorded
against the day but **not** against the archive's share (`archive=False`), so
opening videos can't eat the fetching budget.

### The uploader's subscribers

The watch page shows the channel's subscriber count under its name, and
`get_video` hands it over as `channel_subscribers`. A channel in the catalog
answers from `channels`, kept fresh by the subscription resync — for an imported
video of that channel too. Any other answers from the row's own
`channel_subscribers`, which a video extraction carries for free
(`channel_follower_count`), so every row written since has it.

Rows from before the column are NULL, "never learned", and so is an extraction
that lacked it. The page then asks `GET /api/feed/channel-subscribers/{id}`,
which looks the channel up as adding one does (`resolve_channel`: the Data API,
else yt-dlp) and writes the count to **every** row of that channel, so it's
asked once per channel rather than once per video. A failed lookup writes
nothing and the next visit asks again. It takes a channel id only: anything else
would reach the lookup as a handle.

---

## Local folders (`routers/local.py`)

Not everything worth watching came from YouTube. Point `POST /api/local/folders`
at a directory on the machine running the backend and its videos become a feed:
the files are listed, served with range support (so seeking and the scrub
preview work), given a poster frame, and remembered where you stopped.

Each folder stays its own page. Folders are added and removed whole, and merging
two unrelated directories into one list would throw away the only grouping the
user gave us.

**Nothing here writes to the user's directory.** Files are read, probed and
served; removing a folder deletes our rows and the thumbnails we generated,
never the videos.

**Scanning is split in two, because reading a file is expensive.** The walk is
stat-only and returns immediately; durations come from `ffprobe`, which has to
read the file — on a cloud-synced drive (Google Drive, iCloud) that streams the
whole thing down. Measuring 32 such files took **three minutes** in testing, so
a listing never waits on it: new files land with `probed = false`, a background
pass measures them a few at a time and commits each batch, and the response
carries `scanning: true` so the page can poll and fill durations in as they
arrive. `_start_probe` registers the folder **synchronously** — a flag set inside
the task would leave the very response that scheduled the pass reporting
`scanning: false`, and the UI would never poll.

`probed` is its own column rather than `duration_seconds == 0`: probing can
legitimately come back with nothing (an unreadable file), and retrying that on
every page view would re-stream it forever.

Poster frames are extracted by `ffmpeg` on first request and cached under
`data/local_thumbs/`, a tenth of the way in so they aren't a black fade-in.
A file whose size or mtime changed is re-probed and its thumbnail dropped —
both describe a file that no longer exists.

Resume lives here (`position_seconds`, `watched`) rather than in `watch_history`:
that table is keyed by `youtube_id` and its page renders YouTube cards, and a
file on disk is neither.

---

## LLM client (`llm.py`)

A thin wrapper over OpenRouter's chat-completions API, shared by every AI
feature (channel tagging, video topics, caption translation). Model, key and
base URL come from `settings`; `llm_tagging_model` and `llm_translate_model`
are separate knobs so translation can diverge from tagging.

Three behaviours here are not obvious and were each paid for in debugging:

- **`chat_json` repairs trailing commas.** Models emit `[... ,]` often enough to
  matter, and strict `json.loads` rejects it — one stray comma used to kill a
  whole 40-line batch. The repair only runs *after* a strict parse fails, so it
  can't corrupt an otherwise-valid reply. If you need stricter output than this
  can rescue, prefer a numbered-line format over JSON (see caption translation).

- **`reasoning=False` skips chain-of-thought.** Worth setting for mechanical work
  (translation, extraction). Reasoning models otherwise spend 4-6x their output
  budget thinking first — measured **2,769 reasoning tokens to produce 480
  tokens** of translation — which is both the dominant cost and the dominant
  latency. Whether it fires is provider-dependent, so leaving it on also makes
  timings unpredictable.

- **`provider_sort` pins one provider.** OpenRouter's default spread across
  providers is the single biggest source of latency variance: the *same* 40-line
  request measured **5s on Baidu and 212s on Ambient**. Prefer `"latency"` over
  `"throughput"` for short bursts like a caption batch (~170 output tokens), where
  time-to-first-token dominates: over 5 calls, throughput ran a 10.2s median /
  20.5s max while latency held 4.4s / 9.5s. Which provider each lands on drifts
  day to day.

- **`chat_stream` is a sibling, not a mode.** Async and yielding, where `chat`
  blocks and returns whole. The two are used at opposite ends: a machine caller
  (tagging, translation) can't start until the reply is parsed, so blocking in a
  thread pool is exactly right; a person watching an answer appear cares when the
  first word lands. It defaults `reasoning` **off** for the same reason — thinking
  is invisible to someone staring at an empty panel.

Callers that skip these get correct-but-slow-and-erratic behaviour, which is
easy to misread as a model or network problem.

---

## Channel tagging (`routers/tags.py`, `llm.py`)

Channels are tagged by an **LLM**, not keyword rules. Tags drive the sidebar
filters and the per-channel label editor.

**Selecting against a tag.** An entry in `tags=` prefixed `-` means "everything
BUT this" — `tags=piano,-chinese` is piano channels that aren't Chinese. Only the
first character is the marker, since real tag names contain hyphens (`film-tv`,
`real-estate`) and none of them start with one. Both endpoints that take `tags=`
(`/api/tags/feed` and `/api/channels`) read the same spelling, so one sidebar
selection serves both.

An exclusion is a **flat veto**, applied after the include rule rather than
inside it: a channel carrying an excluded tag is out whatever else it carries
and whichever group the tag sits in. Folding exclusions into the OR-within-a-group
rule would make a second crossed-out language mean "not Chinese OR not Japanese",
which is true of every channel there is. Excluding without including anything is
a filter in its own right — "all of it except these" — not an empty result.

- **Seed taxonomy** (`SEED_TAXONOMY`) — 9 fixed groups (Language, Entertainment,
  Music, Gaming, Sports, Lifestyle, Tech, Knowledge, Society), each with broad
  **main** labels (auto-applied) and specific **sub** labels (offered as
  suggestions). Groups are the sidebar's navigation frame; empty ones are hidden
  per user, so the same universal taxonomy shows a different slice for everyone.
- **Labeling** (`llm_label_channel`) — the model gets the channel's name,
  description, and YouTube topic hints (`channels.topics`, fetched during resync)
  and returns `{main, suggested}`. Only seed main/language labels can be
  *applied*; anything else it returns — a misplaced label, or a new sub it
  invents when a topic isn't covered — is demoted to a **suggestion**. It never
  invents new main labels or groups. Language falls back to the deterministic
  video-title script detector when the model omits one.
- **Caching** — each verdict is stored on `channels.llm_labels` so suggestions
  and re-runs don't re-hit the API. `POST /api/tags/auto-assign` re-tags every
  channel and runs in a **background thread** (one API call per channel takes
  minutes); poll `/api/tags/auto-assign/status`. Resync tags only newly-added
  channels, inline.
- **Editing** — `POST/DELETE /api/tags/{channel_id}/tag/{tag}` apply/remove a
  label on one channel. Accepting a suggestion stores it as **manual**
  (`auto_assigned=0`) so re-tagging never clobbers it. Removing an auto label
  writes a **rejection** (`channel_tag_rejections`) so re-tagging doesn't
  resurrect it, and demotes it back to a suggestion. Machine does the bulk; the
  user makes the per-channel calls only they can judge.

> Why LLM over keywords: keyword matching couldn't tell "a channel *about* X"
> from one that merely *mentions* X — a bio "I used to work at Intel" read as
> tech; descriptions that enumerate topics matched everything — and it leaned on
> per-channel name hardcodes that rotted silently.

Uses OpenRouter (`llm.py`, model `settings.llm_tagging_model`). If
`OPENROUTER_API_KEY` is unset the call degrades to language-only, so tagging
never hard-fails.

---

## Video topics (`video_labels.py`, `routers/channels.py`)

Separate from the channel tags above: each **video** is labeled by topic from
its title, with a **vocabulary tailored per channel** (not the shared taxonomy).
A sports channel gets `baseball` / `MLB` / `football` / `FIFA世界盃`; a travel
vlog gets `travel` / `紐西蘭`. These are the **TOPICS** chips the sidebar shows
in place of the global taxonomy while you're on a channel page; clicking one
filters that channel's videos.

- **Build** (`build_channel_vocab`) — labels the whole channel and derives the
  vocabulary (labels landing on ≥2 videos). Two passes for recall: an
  open-ended pass discovers labels, then a **constrained** pass re-labels only
  the videos that came back empty against the now-known vocab (the model just
  matches a list, which the free model does far more reliably than inventing).
  The model also gets the **channel name + taxonomy themes** as grounding, and a
  **denylist** strips language / whole-channel words (`chinese`, `vlog`,
  `entertainment`) it tends to echo back. Runs in a background thread, 8 batches
  at a time, with progress; poll `.../labels/status`.
- **Full per-video labels** — each video stores *all* its labels (not just the
  vocab ones), so a specific one-off like `紐西蘭` survives on the video (and its
  watch page) even though it's too rare to be a channel-wide chip.
- **Chips** are tallied from the videos actually in view, scoped to the current
  **window + videos/shorts mode**, so a chip's count equals what filtering by it
  shows. Adaptive declutter: single-video topics are dropped only once ≥30
  topics have 2+ videos in view (big channels stay tidy, sparse ones keep
  everything). `?label=` filters server-side, before pagination.
- **Versioning** — `LABEL_VERSION` stamps each build; bump it and every channel
  re-labels itself on its next visit. A stale channel reads as unbuilt, so the
  channel page rebuilds it automatically.
- **New uploads** — `assign_labels` labels videos added after the build, lazily,
  as the channel page renders them.
- **Up to `MAX_LABELS` (6) per video, capped LAST.** Six is the shape these
  titles actually have — game + esports + league + both teams + a player. The
  cap is applied *after* non-vocab labels are dropped, so a 5th label that is a
  real chip can't lose its place to a 3rd that gets discarded a step later.
  Filtering is a server-side query on `title_labels`, so a truncated label
  doesn't just shorten a chip row — it removes the video from that chip's
  results.

**The channel's own subject is not a topic.** An LoL channel labeling every
video `League of Legends` produces a chip that returns the whole channel and
spends one of six label slots saying what you already knew. Each channel carries
a `label_stop_words` list, decided BEFORE labeling and fed to the model as
"never output these", then enforced deterministically (asking nicely is not a
filter). It's seeded from two stable sources: the channel's own taxonomy tags,
and **one cheap call per build** — name, themes and 40 sample titles in, "what
would be true of every video here?" out. That call answered `League of Legends`,
`海賊王`, `art`+`drawing`, `real-estate` on the four channels it was tried on.

An earlier version *measured* coverage instead and dropped labels found on ≥75%
of videos. It doesn't work: the labeler's recall wobbles, so the same universal
label measured **81% on one build and 67% on the next** over the same 1049
videos. Deriving beats measuring when the thing you'd measure is the noise.

**Verbatim backstop.** After the model answers, any vocabulary term written
literally in the title is added to that video's labels. `DK vs G2 …` and
`2026 LCK常規賽` carry the answer in the text, and the model's recall is the
weak link — the identical batch at `temperature=0` returned the teams 5/5, 5/5,
then 1/5. Matching costs no tokens and never varies. ASCII terms need word
boundaries (`AL` must not fire inside `GAL`); CJK matches as a substring. It took
"both teams labeled" on `A vs B` titles from patchy to **94% (751/796)**.

**Labels match space- and punctuation-insensitively** (`_key`), so
`League of Legends` / `leagueoflegends` are one label rather than two chips.

**A failed batch is not an answer.** `_label_batch` degrades to `{}` on any
failure (dead key, rate limit, JSON truncated by `max_tokens`), and a video
missing from the reply is indistinguishable from one the model deliberately gave
no labels. So `assign_labels` persists **only** the videos the batch answered
for: anything else stays `NULL` and is retried on the next render. Writing `[]`
there made a transient failure permanent — `[]` is never re-labeled, only `NULL`
is — and quietly stranded whole pages of videos with no topics.

**Nor is a build with no videos to read.** A channel page opened in the seconds
after subscribing asked for a build before the first scan had stored anything,
and `build_channel_vocab` recorded the empty result as a finished vocabulary:
`[]` at the current version, which reads as "this channel has no topics" and is
never rebuilt. The videos arrived moments later and stayed `NULL`. Now a build
over zero videos stores nothing, and the channel page waits out
`channel.scanning` before asking. Channels already caught that way have one
signature, an empty vocabulary over videos that are **all** `NULL` (a real
build writes every video it read, `[]` for none), and `init_db` clears it
(`_unstick_empty_label_builds`), so their next visit builds them.

**`reasoning=False` is load-bearing here**, not a tuning knob. Matching 50 titles
against a fixed list is mechanical, and with reasoning on the model spent its
whole budget thinking and returned empty content (`finish_reason=length`) — most
batches failed, which stranded videos with no labels and left the channel page
saying "finding topics" for minutes. With it off: 50/50 titles answered in 19.6s
on 1,047 completion tokens, against 8,192 burned for nothing.

Same OpenRouter client/model as tagging; unset key ⇒ no topics, never a crash.
Note that a 200 from OpenRouter doesn't guarantee a completion: `llm.chat`
raises `LLMError` on null content (model emitted only reasoning tokens, or was
cut off) rather than returning `None` for a caller to trip over.

---

## Searching inside a channel (`search_index.py`, `routers/channels.py`)

The search box can be confined to one channel, and when it is, it filters **that
channel's own page** rather than opening a results page of its own. That's the
whole design decision: a channel page already knows how to window, rank, filter
by topic and watch status, and page — a second ranking beside it would have to
learn all of it again, and would answer the same question differently.

So `GET /api/channels/{id}/videos` takes a `q`, and Meilisearch is asked for the
one thing only it can do well: **which of that channel's titles match**, typos
and Chinese segmentation included. `search_index.matching_video_ids` returns ids
only, in relevance order, and they become one more `WHERE` clause beside the
window and the mode. Everything downstream is untouched — including the ranking,
which reorders them by whatever the bar says unless that's relevance (below).

**Relevance is a sort, and only while searching.** Meilisearch's order for the
hits is the one ordering the DB can't produce — it's about the words, not the
numbers — so `sort=relevance` re-applies it *after* the ranking pass, once the
window, the mode and the filters have had their say. Without a `q` there is
nothing to be relevant to, so it falls back to the page's default rather than
reaching `rank_videos` as an unknown name and quietly becoming "hot".

Two consequences worth stating:

- **No match is an empty page, never an unfiltered one.** A Meilisearch that
  isn't running looks exactly like a query nothing matched, which is the safe way
  round: search degrades to "no results", not to "here is everything".
- **The other filters still apply**, which is the point — but it means a Short
  won't appear while the page is in Videos mode, and a match outside the window
  won't appear until you widen it. The empty state says "in this time range" for
  that reason.

### Searching the Channels page

The same shape, one level up: `GET /api/channels` takes a `q`, and what comes
back is the page filtered. The list is small enough to hold whole, so
`match_channels` does the matching in Python and ranks it — a name that STARTS
with the query, then one that HOLDS it, then one holding all its words, then
Meilisearch's hits (`search_index.matching_channel_ids`, which is what makes it
typo-tolerant and segment-aware), and last the channels a TOPIC matched, since
"piano" is as likely to be how you think of a channel as its name is. Ties keep
the order the rows arrived in, so the bigger channel still leads inside a rank,
and `sort=relevance` is what asks to keep this order at all — any other sort
just drops the rows that didn't match.

Unlike the channel page above, a Meilisearch that isn't running does **not**
empty this list: `matching_channel_ids` answers `None` for "couldn't ask", as
against `[]` for "nothing matched", and the plain substring matching stands on
its own. The difference is what the query is for — there, one search among a
channel's thousands of videos; here, the only way to find one of 150 channels.

`GET /api/search` is untouched by this: it stays the library-wide search across
every channel you follow.

## Accounts (`users.py`)

The app was single-user by construction — one OAuth token in a file, one
`subscriptions.yaml`, and every table keyed by a YouTube id with no room for a
second opinion. `users` and `user_channels` are the seam being opened, for a
handful of trusted people sharing one box.

**Nothing reads them yet.** They are populated and correct; the sign-in flow and
the per-user queries come next, and the app behaves exactly as it did until they
land.

### What is shared and what is yours

The split is between a **fact about YouTube** and an **opinion of yours**.
`channels`, `videos`, `imported_videos`, the caption caches and the quota ledger
are catalog and stay global; `watch_history`, `watch_later`, `bookmarks`,
`video_loops`, `hidden_channels`, playlists, channel tags and app settings are
personal and grow a `user_id` as they move across. `downloads`, `local_folders` and `local_videos`
are this machine's disk and stay shared on purpose — the group is trusted, the
files are in one place, and per-user isolation there would be ceremony with no
reader.

Sharing the catalog is the whole reason this beats running the app twice: three
people subscribed to the same channel cost one row, one fetch and one tagging
bill, so **API quota is spent per distinct channel rather than per person**. The
scan loop needs no change at all, because it already walks the catalog rather
than a person.

### `user_channels` replaces two things

`subscriptions.yaml`, which was one person's list living in a global file; and
`Channel.source`, which recorded "I added this one by hand" — always a fact about
a person rather than about the channel, and unanswerable once two people
disagree. Both move onto the membership row.

`config/subscriptions.yaml` is still written, as a mirror — it's the file you'd
look at to see what the app thinks you follow, and a hand-editable copy has
rescued more than one bad resync. Nothing reads it back except the migration.
`Channel.source` is likewise still written, because the channel pages read it to
draw their badge; `user_channels.source` is the one the resync prune trusts, and
the one `DELETE /api/channels/{id}` checks — the same channel can be a
subscription to one person and a hand-add to another.

### Every personal row has an owner

`watch_history`, `watch_later`, `bookmarks`, `video_loops`, `hidden_channels`,
playlists and channel tags are keyed by `user_id` — so two people watching the same video hold
two rows, resume at two positions, and finish it independently. Tags are the
case worth stating out loud: a tag is an *opinion* about a channel, so two
people can file the same one differently and each sidebar is built from its
owner's answer.

`playlist_items` has no owner of its own. An item belongs to whoever owns the
playlist it's in, and a second copy of that could disagree with it — so every
route naming a playlist id passes through `_owned()` first, and item access is
decided once, in one place. Somebody else's playlist is **404, not 403**: a
refusal would confirm the id exists, which is more than the asker should learn.
The same applies to a bookmark id.

### Playlist order

Playlists list **most recently edited first** — `GET /api/playlists`, and each
video's playlists in `/memberships` — so the one you're filling sits at the top
of the save menu. `playlists.edited_at` is stamped when a video joins or leaves
(an add of one already there, a removal of one that isn't, and a rename don't
count), on creation, and by an import or re-sync that brought anything new.
It's a column rather than the newest item's `added_at`: an undone removal puts
the item back with its old `added_at`, and a removal leaves no item to read.
Playlists from before the column were backfilled at startup
(`_backfill_playlist_edits`) from their newest item, or their creation when
that's later.

### Importing playlists

A playlist can be copied here from YouTube. `playlists.youtube_id` remembers
which one it came from and `synced_at` when it last pulled; both are empty for a
playlist made here, which is what the Re-sync button keys off.

**The merge is add-only, and that's the whole design.** A video that leaves the
YouTube playlist stays in your copy. This is an import, not a mirror — a sync
that quietly deleted things you'd kept would be a worse tool than one that
occasionally leaves something behind. Because nothing is ever removed, re-syncing
is always safe, which is what lets it be a button rather than a dialog. Importing
a playlist you've already imported re-syncs that copy instead of making a second.

Playlist order survives the copy. There's no position column, and the detail page
sorts newest-first, so the importer spaces `added_at` a second apart descending —
which reproduces YouTube's order exactly. A later re-sync anchors at a later
"now", so videos found afterwards sit above the original import.

**Three ways in, because they reach different things.**

*Listing* (`/youtube`) is bulk and one click, and belongs to the owner alone —
this machine holds a single YouTube token, so listing "my playlists" for anyone
else would hand them the owner's. It costs about one quota unit per fifty videos.
Its limit is narrower than it first looks: `playlists.list?mine=true` returns
playlists that account **created**, and YouTube exposes no endpoint whatsoever
for the playlists you *saved* from other people. That library isn't in the Data
API.

*Naming* (`/youtube/lookup`, then `/import`) is what fills that hole. Both
`playlists.list?id=` and `playlistItems.list` work on **any public playlist**,
owner or not — so a playlist that can't be enumerated can still be pasted. The
lookup is a deliberate two-step, like adding a channel: a link is easy to paste
wrong, and a title plus an owner answers "is this the one I meant?" before
anything is written. `playlist_ref()` takes a playlist URL, a watch URL carrying
`list=`, or a bare id.

*Carrying* (`/import-external`) is the extension's: the videos travel in the
request body, already read off the page as whoever is signed in there. That makes
it the only route to Watch Later, to Liked Videos (YouTube withdrew API access to
both in 2016), and to anyone's **private** playlist — none of which the two paths
above can touch at any price. It's also the only route at all for a household
member with no Google connection. Whose playlist it becomes is decided by the API
key on the request, so nobody can import into someone else's list.

Both paths run the result through `_enrich`, which fills in what the source
didn't carry — durations, view counts, publish dates, uploader avatars. It reads
the local `videos` table **first**, then tops up the rest from the API at a unit
per fifty.

Local-first is not just an optimisation. `batch_fetch_video_stats` keeps an
hour-long cache and returns *nothing* for an id it fetched recently — harmless
for the feed, whose rows already carry their numbers, but an extension import
arrives with none (a playlist page gives up no view count and no publish date),
so a video the scan happened to touch would keep a blank view count for good.

It only ever fills a gap, never overwrites, because a stats answer can come back
partial and replacing a real duration with a zero would be worse than leaving it.

**The title is the one field that overrides rather than fills**, and the reason
is not the obvious one. A playlist page truncates every title to 100 characters,
which is reason enough on its own — but the app asks YouTube for `hl=zh-TW` and
stores the *localized* title, while the page gives whatever language the browser
was in. The two aren't a long and a short version of one string; they're
different strings. "Keep the longer" would put a 100-character English title on
a card sitting beside the Chinese one the feed shows for the very same video.

What the LLM decides about a channel stays shared: `Channel.llm_labels` is a
reading of the channel's own description and topics, the same for everyone, and
re-deriving it per person would spend tokens to reach the same answer. What that
verdict *turns into* — the applied tags, the rejections that suppress them, the
hand-added ones — is per person.

### The feed is your library, not the machine's

`videos` and `channels` are shared catalog — one row however many people follow
the channel — so every read of them has to ask who wants to know. `user_channels`
is that join, and it bounds `GET /api/feed`, `/api/tags/feed`, `/api/channels`
and `/api/feed/statistics`. Following nothing returns an empty feed, not
everything: "no filter" and "no channels" must not collapse into the same answer.

**Search is the same catalog reached a different way.** The Meilisearch indexes
stay shared (a copy per person would be the same documents N times); instead
`channel_id` and `youtube_id` are `filterableAttributes`, and every query carries
`IN [...]` for the asker's channels. An empty set short-circuits to no results
rather than an unfiltered query — that slip would hand somebody the whole
catalog. Searching *inside* one channel doesn't go through here at all — see
"Searching inside a channel".

A **channel page** is still reachable by id whether or not you follow it. That's
deliberate: it's the preview you land on before deciding to add it, and adding it
would show you the same videos anyway.

### Imported videos: a cache and a list

`imported_videos` was doing two jobs. It's the metadata snapshot for a video the
feed doesn't hold — a **cache**, shared, so the same video costs one yt-dlp fetch
however many people paste its link — and it was also the list of what you
imported, which is **personal**. The list moved to `user_imports`.

A membership table rather than a `user_id` on the snapshot, for the reason the
snapshot's own primary key makes plain: a video is one row, and two people
importing it would otherwise fight over who owns it, the second quietly taking it
off the first's page. So pasting a link somebody already pasted takes the
membership and skips the fetch, and removing an import drops your claim while the
snapshot stays for the watch page and history to read.

### Settings split in two

`app_settings` holds what belongs to the **deployment**; `user_settings` holds
what belongs to a **person**. Each `Spec` declares its `scope`, and `described()`
reports it so the page can mark the switches that change things for everyone.

`archive_fill_enabled` is the case that forced the split: one unattended sweep
spends a daily API quota billed to a single Cloud project, so a per-person copy
would let whoever flipped it last commit everybody's allowance. It stays
`scope="app"`. `youtube_history_sync` is `scope="user"` — one person turning off
the extension's recording must not turn off another's.

### Unfollowing is not deleting

The hinge of the whole thing. Unsubscribing used to delete the channel, its
videos, its tags and its search documents outright: correct with one person in
the app, and one person deleting somebody else's feed once there are two.

So `_prune_channels` does two steps that used to be one. The membership always
goes. The catalog follows only when `users.orphaned_channel_ids` says nobody
holds it any more — which keeps the reclaim (a channel nobody follows is dead
weight) without the collateral. Either way your own saved data survives:
downloads, watch-later and playlist items are snapshots keyed by video id.

Adding a channel someone else already follows costs no fetch at all — the catalog
row exists, so only the membership is taken.

### Adoption: the first sign-in claims the seeded user

There is exactly one person before any of this, and they have no Google `sub`,
because nothing ever asked for one — the old token file carries YouTube access
without saying whose account it is. So `adopt_or_create` claims that unclaimed
row on the first Google sign-in rather than creating a second one beside it,
which is the difference between logging in and finding your history where you
left it, or finding an empty app and a duplicate.

Adoption is guarded on being the **only** user, not merely on the row being
unclaimed: among several people an unclaimed row is ambiguous, and guessing hands
somebody else's watch history to whoever signs in next.

### Signing in (`auth.py`, `auth_google.py`)

`auth_google.py` already did PKCE, consent and the token exchange; it now also
asks **who** that was. Three scopes were added — `openid`, `userinfo.email`,
`userinfo.profile` — and the callback reads Google's userinfo endpoint for the
`sub` claim every personal row will be keyed by. Preferred over decoding the
id_token ourselves: same authority, one less piece of signature-and-clock-skew
handling to get wrong.

**Google sign-in reaches the server and nothing else.** Google accepts an `http`
OAuth callback only on `localhost`/`127.0.0.1`, and a home server answers at
`192.168.something` — an address the Cloud console will not register. So Google
is how *you* sign in, and the rest of the household needs another way; see
"Login links" below.

`ALLOWED_EMAILS` is empty by default, which means **anyone who can reach the app
may have an account**. On a LAN-only deployment the network is the perimeter, and
a list of emails would not be protecting anything the bind address doesn't
already cover — it would just be a list to maintain. Set it only if the app is
reachable more widely than you'd like; someone who already has an account keeps
it even if they later fall off the list, so trimming it can't lock a person out
mid-session.

Two credentials read the caller back, because there are two kinds:

| | carries | who |
|---|---|---|
| `ytfeed_session` cookie | a user id, signed with `SECRET_KEY`, `SameSite=Lax` | the app in a browser |
| `Authorization: Bearer <api_key>` | `users.api_key` | the browser extension |

`GET /api/auth/api-key` returns the caller's own key and has no route to anyone
else's. The extension normally fetches it for itself: its `marker.js` content
script runs on the app's own pages, where the request is same-origin and carries
the session, so opening the app is all it takes. **Settings → Extension** shows
the same key for the cases that can't reach — an app served from an address the
extension has no host permission for.

`Lax` rather than `Strict` because a strict cookie is withheld on the redirect
back from Google's consent screen, which reads as the login silently failing.
The extension can't use the cookie at all: its worker posts from a `youtube.com`
page context, so the cookie would need `SameSite=None` and therefore HTTPS.
Signing out of the browser leaves the API key working — separate credentials for
separate callers.

### One YouTube connection, and whose it is

There are no roles here, deliberately — but one question still needs an answer.
YouTube access is a **single token** in `config/youtube_oauth_token.json`, read
by the scan, the archive fill, the stats fetcher and every resync. Exactly one
account can own it, and the only non-arbitrary choice is the first row
(`users.owner_id`): the person the app belonged to before it could belong to
anyone.

Three things follow, and each of them was a bug first:

- **Signing in writes that file only for the owner.** Otherwise the last person
  to sign in silently repoints the background scan, the archive fill and
  everyone's resync at their YouTube account — and their quota.
- **Only the owner can resync.** The live subscription list comes from that one
  token, so reconciling anyone else's channels against it would prune everything
  they hold that the owner doesn't and hand them the owner's list in exchange.
  `POST /api/subscriptions/resync` refuses with a 400, and the scheduler doesn't
  queue it in the first place — a new account has no `last_resync_at`, so it
  reads as due immediately and an unattended run would have reached it within
  the hour.
- **Adoption listens to the session.** A browser already signed in as a row with
  no Google identity is that row saying "this is me". Without it, the
  only-one-account guard stranded the owner: adding a single family member takes
  the count past one, so the owner's own first Google sign-in would mint a
  third, empty account and leave their library on user 1.

The resync loop is already per-person; per-user resync is waiting on per-user
tokens, not on the loop. Both refusal sites say so.

### Login links (`routers/people.py`)

How everyone else gets in. You add a person under **Settings → People** and send
them a link; opening it signs them in on that device and keeps them signed in.
No password to choose, nothing to configure — which matters, because the people
using this didn't ask for an identity system, they asked to watch videos.

The link **is** the credential, so it is durable rather than single-use (the same
one has to work on a phone, a laptop, and again after a cleared cookie jar) and
regenerable, which is the revocation. Removing the account is the other lever,
and it takes that person's history, playlists, tags and saved videos with it —
the shared catalog and the downloads on disk are untouched.

Two details worth knowing:

- **The API returns the token, not a finished URL.** Requests reach the backend
  through the frontend's dev-server proxy, which doesn't forward the browser's
  `Host` — so anything built here says `localhost:8000`, an address only the
  server can open. The page composes the link from `window.location.origin`,
  which is the address the household actually uses.
- **Adding the first extra person signs the owner in properly**, mid-request.
  Until then they were resolved by the sole-account fallback, and creating a
  second account is the exact moment that fallback stops applying — without it,
  adding a family member would log you out of your own app on the click.

### Who the app answers as

`GET /api/auth/me` answers with two flags rather than one, and never 401s:
`signed_in` means a session cookie or API key named this person; `resolved` means
the app will serve their data, which is also true when nobody is signed in and
the machine has exactly one account (`auth.user_or_sole`). The frontend gates on
`resolved` — that's what decides between showing the app and showing the way in.

### Running the migrations

Two, in order. The first is additive and the second rewrites tables, which is
why they're separate — and why the second is a script you run deliberately
rather than something startup does behind you.

```bash
cp data/youtube_feed.db data/youtube_feed.db.bak
python -m scripts.migrate_multiuser --dry-run
python -m scripts.migrate_multiuser
python -m scripts.migrate_personal_tables --dry-run
python -m scripts.migrate_personal_tables
```

`init_db` refuses to serve a database that has had the first but not the second,
naming the command that fixes it. The migration scripts pass
`init_db(assert_migrated=False)`, because the database they exist to migrate is
exactly the shape that check rejects — with it on, neither script could go first
and an existing install would have no path forward at all — otherwise every personal query would filter on
a column that isn't there, giving a hundred identical `OperationalError`s and no
sign of the one thing that resolves them.

#### 1. `migrate_multiuser` — additive

```bash
python -m scripts.migrate_multiuser --dry-run   # what it would do
python -m scripts.migrate_multiuser             # seed, backfill, move the token
```

**Run it before starting the app** on a database that predates accounts:
`user_channels` is now what the app believes you follow, and an empty one means
an empty feed.

Additive — no existing table is altered and no row is deleted. It seeds you as
user 1, gives you every channel the app already holds (carrying `source` across,
so a hand-added channel stays exempt from the resync prune), moves the refresh
token out of `config/youtube_oauth_token.json` onto your row, and carries the
resync schedule over from `subscriptions.yaml`'s mtime — without that last step
the migrated user reads as "never reconciled" and the destructive prune would run
minutes after the next restart.

Safe to run again: each step is idempotent, so a re-run after subscribing to
something new picks up just that, and the resync clock is only ever set when it's
unset.

#### 2. `migrate_personal_tables` — destructive

Five tables identify a row by a YouTube id alone, which stopped being enough the
moment two people could watch the same video. SQLite has no
`ALTER TABLE ... ALTER PRIMARY KEY`, so each is rebuilt the only way there is:
create the new shape, copy every row, drop the old, rename — all inside one
transaction, so a failure rolls back rather than leaving half a schema.

| table | key before | key after |
|---|---|---|
| `watch_history` | `youtube_id` | `(user_id, youtube_id)` |
| `watch_later` | `youtube_id` | `(user_id, youtube_id)` |
| `hidden_channels` | `channel_id` | `(user_id, channel_id)` |
| `channel_tags` | `(channel_id, tag_name)` | `(user_id, channel_id, tag_name)` |
| `channel_tag_rejections` | `(channel_id, tag_name)` | `(user_id, channel_id, tag_name)` |

`bookmarks` and `playlists` have autoincrement ids, so they only need a column
and are handled by the additive list in `database.py`. (`video_loops` was born
with its `user_id` and needs nothing here — `create_all` makes it whole.) Every existing row is
assigned to **user 1**.

Two things ride along with it. Any `scope="user"` preference is moved out of
`app_settings` into `user_settings` — left where it was it would read as unset,
so a switch someone deliberately turned OFF would silently come back on. And
every `source="import"` row in `imported_videos` gets a `user_imports` claim, so
your Imported page still has its contents; the `source="youtube"` rows are cache
and stay unclaimed.

The target shapes are spelled out in the script rather than derived from the
models: a rebuild that read its target from the same place the app does would
happily "migrate" a database into whatever shape today's code wants, which is
how a bad deploy eats data.

Safe to run twice — a table that already has `user_id` is skipped.

The first migration prints your **API key**. That is what the browser extension will
authenticate with — a session cookie can't do that job, because the extension's
worker posts from a `youtube.com` page context and a cookie would need
`SameSite=None` and therefore HTTPS.

> Once the migration has run, `data/youtube_feed.db` holds a Google refresh
> token. It didn't before. If that file lives in a synced folder, that's now a
> credential leaving the machine.

---

## Data model (`models.py`)

| Table | Purpose |
|---|---|
| `users` | one person: their Google `sub`, profile, API key, OAuth refresh token, and when their subscriptions were last reconciled. `google_sub` is empty on the seeded local user until the first sign-in adopts it |
| `user_channels` | who follows which channel, with the `source` (`subscription` / `manual`) that used to sit on `channels` |
| `user_settings` | one person's preferences; `app_settings` keeps the ones that govern shared resources |
| `user_imports` | who pasted which video in — the Imported page's list, with `imported_videos` as the shared metadata behind it |
| `channels` | the channels the feed is built from (id, title, `source`, `last_video_fetched`, `topics`, `llm_labels`, `video_label_vocab` + `video_label_version`, `label_stop_words`). `source` is `subscription` or `manual` — see "Adding a channel by hand", which is the only thing that reads it |
| `videos` | scraped videos (stats, `published_at`, `is_short`, `title_labels`, `last_updated`) |
| `channel_tags` | channel↔tag assignments per user (`auto_assigned`: 1 = LLM, 0 = manual) |
| `channel_tag_rejections` | auto tags a user removed, so their re-tagging won't re-add them |
| `watch_later` | saved-for-later videos, per user (server-side, syncs across devices) |
| `playlists` / `playlist_items` | playlists, owned by a user; items inherit that owner through `playlist_id`. `playlists.youtube_id` + `synced_at` mark one imported from YouTube — see "Importing playlists" |
| `downloads` | videos downloaded to disk for offline viewing |
| `hidden_channels` | channels one user hid from their home feed |
| `imported_videos` | metadata for videos the feed doesn't hold: ones added by URL, plus (under `source="youtube"`) ones opened via the extension's button. A shared cache — `user_imports` says whose page each appears on |
| `watch_history` | how far **each user** got in each video, and whether they finished it |
| `bookmarks` | moments one user marked with `b` while watching, each with an optional note — many rows per video, one untyped `video_id` covering YouTube ids and local ones alike |
| `filter_presets` | one user's named sidebar selections — the filters as an opaque JSON blob, the name unique per user so a re-save overwrites |
| `video_notes` | what one user wrote about a video — labels and fields as JSON, and a note; one row per (user, video), gone once emptied. See "Notes" |
| `video_loops` | the passages of a video one user marked to repeat, each with an optional note — many per video, at most one `active`, either end nullable (one end pinned still repeats) |
| `local_folders` | directories browsed as feeds (absolute path + display name) |
| `local_videos` | one video file inside a local folder — cached duration/size/mtime, its own resume position |
| `caption_translations` | AI caption translations, keyed by (video, source lang, target lang), each line by its source sentence — the one cache worth persisting, since rebuilding costs tokens and minutes |

`watch_later`, `playlist_items`, `downloads`, `imported_videos` and
`watch_history` each store a
**metadata snapshot** of the video so a card still renders even after the video
ages out of the feed window — including `channel_thumbnail`, since the feed's
live join to `channels` isn't available on a page built from a snapshot.
`imported_videos` is deliberately NOT `videos`:
every feed query joins `videos` to the SUBSCRIBED channel set, and an imported
video's channel has no `channels` row, so a row there would be invisible anyway
while polluting the scan and ranking paths. Schema is created by `Base.metadata.create_all`; new columns
are added by the tiny additive-migration list in `database.py`.

---

## Config (`$DATA_DIR/config/`)

- **`subscriptions.yaml`** — a written-only mirror of what you follow.
  `user_channels` is the list itself (see "Accounts"); this is kept because it's
  the file you'd look at to check, and a hand-editable copy has rescued more than
  one bad resync. `POST /api/subscriptions/resync` reconciles your memberships
  against your live YouTube subscriptions: it drops the ones you've unsubscribed
  from, **deleting** a channel's videos, tags, hidden/category entries and search
  docs only if nobody else here follows it, and adds any new ones. Your saved
  data — downloads, watch-later, playlists — is snapshot-keyed by video id and
  left untouched. Preview first with `?dry_run=true`; an empty subscription
  response aborts the prune rather than wiping the DB.
- **`categories.yaml`** — legacy keyword rules that sort each channel into **one**
  feed category (`categorizer.py`). Superseded by the LLM tag system for the
  sidebar; still read by the resync prune when cleaning up removed channels.
- **`youtube_oauth_token.json`** — the Data API token refreshed by the in-app
  "Re-authenticate" link. Stats fall back to yt-dlp if it's missing/expired, so
  OAuth is **optional**. Sign-in now writes the refresh token to the user's row
  **as well as** here; the file stays the source the scanner and stats fetcher
  read, so accounts arrived without touching the scan path.
- **`.env`** (in `backend/`, gitignored) — secrets and switches.
  `OPENROUTER_API_KEY` powers LLM channel tagging; without it, tagging degrades
  to language-only. See "Channel tagging". The tag taxonomy itself lives in code
  (`SEED_TAXONOMY`), not a config file.
  `ARCHIVE_FILL_ENABLED` is only the **bootstrap default** for the archive-fill
  switch; the switch itself lives in Settings → Library and is stored in the DB
  (see "App settings"). Leave it off until you've watched one channel fill from
  its own page and checked the ledger — a library-wide sweep is the first thing
  to exercise the quota-day boundary and cursor resumption against the live API.
  `SECRET_KEY` signs the sign-in cookie — changing it signs everybody out, which
  is also the only revocation this app has. `ALLOWED_EMAILS` is who may sign in
  (see "Accounts"), and `APP_ORIGIN` is where the browser lands afterwards.

### App settings (`app_settings.py`)

Two config systems, split by who the setting belongs to:

- **`.env` / `config.py`** — secrets and environment wiring: API keys, ports,
  paths. Properties of *where the app runs*. Read once at import; changing one
  means restarting.
- **`app_settings.py`** — preferences about *how the app behaves*, stored in the
  database and changeable from the Settings page with no restart. Split by
  `scope`: `user` keys live in `user_settings`, one row per person; `app` keys
  live in `app_settings`, one row for the machine.

Adding a setting is one entry in `SPEC` (key, type, default, label, description,
group, scope, and `options` for a `choice`). `GET /api/settings` serves the spec alongside the values and the page
renders its controls from it, so a new setting needs no endpoint, no form field,
and no frontend change. Defaults are lazy callables, which is what lets an
`.env` value act as a bootstrap default without becoming a second source of
truth: it seeds the first read and is ignored once a value is stored.

`page_defaults` is **`user`** too: what each page opens on (window, sort,
watch filter), as a JSON object of only the fields you changed. The frontend
owns that vocabulary, which pages exist and which sorts each one offers, so the
backend checks only the shape (an object of objects, else a 400) and stores the
object as JSON text. Its `type` is its own name, because the page renders a
purpose-built editor for it rather than a generic control.

`playback_speeds` and `shortcuts` are the player's two, both **`user`** and
both JSON. The speeds are the list the speed menu offers *and* the steps the
slower/faster keys take — one list, because a menu that couldn't reach the speed
the keyboard just set would be lying about where you are. The bounds are checked
here (`MIN_SPEED` 0.1, `MAX_SPEED` 5, at most `MAX_SPEEDS` = 12 of them, and 1
must be among them, since that's where every video starts and the one rate you
must be able to get back to); the frontend applies the same rules as you type.
`shortcuts` is a map of action → key holding only what you **rebound**, so a
default that moves later moves for everyone who never touched it. `""` is an
action with **no key** — a shortcut taken away rather than moved, which is a
different intention from either — so it stores, and any number of actions may
hold it while every real key stays one action's. Which actions
exist is the frontend's vocabulary (`lib/shortcuts.ts`), exactly as with
`page_defaults`, so this side checks only that it's a map of names to single
keys with no two actions on one key.

The `theme` setting is a **`user`** `choice` of `dark` (the default), `light` or `system`; the frontend applies it (see its README, *Theme*).

The language settings are five `choice`s, all **`user`**: `app_language`
(`auto`, `en`, `zh-Hant`, `ja`, `ko`, `th`, `vi`; `auto` follows the browser),
`caption_lang` / `caption_lang2`, the caption languages every video opens with (`""` for the
video's own track, or no second track), `caption_memory`, whether captions are
remembered per channel (`last_video`, the default; `channel_on`; `channel_tracks` —
what each channel keeps lives in the browser, see the frontend README), and `translate_lang`, what a comment's
Translate button translates into (`""` follows the app language;
`languages.TRANSLATE_LANG_OPTIONS`). A `choice` serves its `options` in menu
order, refuses anything else with a 400, and reads a stored value that is no
longer an option as the default. The caption options come from
`languages.CAPTION_LANG_OPTIONS`, the list the caption endpoints use, so a
default can only name a language the watch page's picker knows. Labels and
descriptions stay English here; the frontend translates them for display (see
the frontend README, "Language").

`video_panel_tab` is a **`user`** `choice` too: which tab the panel over the
video opens on (`info`, `comments`, `transcript`, `ask` — the frontend's own tab
names — defaulting to `comments`).

The two switches are one of each scope. `archive_fill_enabled` (the nightly
history fill) is **`app`**: one sweep spends a daily API quota billed to a single
Cloud project, so a per-person copy would let whoever flipped it last commit
everybody's allowance. `youtube_history_sync` (whether the extension records what
you watch on youtube.com) is **`user`** — one person turning it off must not turn
off another's — and has no `.env` twin, since it governs an optional browser
extension that's nothing to do with how the server is deployed.

### Keys are settings too (`runtime_config.py`)

The `Services` group — the OpenRouter key, the Google OAuth client, YouTube
cookies, a proxy, a Meilisearch key — is `type="secret"`, `scope="app"`, and it is
the one place the `.env`-vs-settings division moved.

A key is genuinely a property of the deployment, so by the rule above it belongs
in `.env`. But requiring a file *before the app will start* is the step a person
deploying this gets wrong, and it is a bad one to get wrong quietly: the app comes
up, and the half that needs the key is missing with nothing to say so. So the app
comes up and asks.

**Precedence: stored wins, else `.env`.** Same shape as `archive_fill_enabled`'s
bootstrap default, and the fallback is load-bearing in one direction people hit —
an emptied field **removes the row** rather than storing `""`. A `""` would shadow
the environment variable, so clearing a key in the UI would turn off a feature the
file still configures, and the page would report it unset while `.env` said
otherwise. `from_env` in the served value is the other half of not lying about it.

**A secret is never read back out.** `all_values` replaces the value with
`{set, hint, from_env}`; `hint` is the last four characters, because every
OpenRouter key ever issued begins `sk-or-v1-` and the head distinguishes nothing.
The endpoint holds every credential the deployment has and `GET /api/settings` is
called on every visit to the settings page, so "authenticated" was not a strong
enough answer — it is simply not returned. `POST /api/settings/test/{key}` reports
whether a key *works* without echoing it, for the two that can be checked by one
cheap round trip.

**Why `runtime_config` reads SQLite directly, synchronously.** Every consumer is
sync — `llm.chat` posts with `httpx.post`, `search_index._headers` builds a dict,
`ytdl.opts` is called from a worker thread — and none can await. A cache primed by
the lifespan would be empty in the test suite (which doesn't run one) and in the
scan thread (its own loop). So it is one read-only `sqlite3` query, cached until a
write invalidates it. Read-only URI mode matters: a plain `connect` would CREATE
the database file, and an empty file where SQLAlchemy expects to set up WAL is a
worse problem than a missing value.

---

## Deploying it

Three things a deployment needs that a checkout didn't.

**One writable directory** (`bootstrap.py`). `DATA_DIR` holds the database,
`config/`, the downloads, the generated session key and the setup token — one
directory, because a container needs exactly one volume to survive a rebuild and
"what do I back up" should have a one-line answer. `prepare()` runs at *import*
time from `main.py`, because the session middleware is built at import and needs
the key. Config that still lives in `backend/config/` is **copied** forward once,
never moved, so an older build still starts and this step can't be the one that
loses a subscription list.

`SKIP_CONFIG_ADOPTION` exists because the first version of that guard inferred
whether to adopt, and inferred wrong in the worst available way: the test harness
sets both `DATA_DIR` and `CONFIG_DIR`, which made its temp directory look like the
derived default, so a test run copied the developer's live OAuth token into itself
and began making real YouTube API calls with it. An explicit flag, and
`tests/test_bootstrap.py` pins it.

**Nobody owns a fresh deployment** (`routers/setup.py`). An empty database means
`auth.user_or_sole` resolves nobody, and "nobody" used to mean "go ahead" — so
before this, whoever loaded a new deployment's URL first could write every key it
has and then sign in as its owner. Now `PUT /api/settings` requires a signed-in
user **or** the setup token, which `bootstrap` writes to the volume and prints to
the log: the log reaches the person who ran the container and the open port reaches
everybody. Claiming creates the owner row — `users.ensure_local_user`, the same row
the migration made — and signs that browser in, with no Google involved; a later
Google sign-in ADOPTS it, which is precisely the case `adopt_or_create` exists
for. The token stops being accepted the moment an account exists, so a long-lived
file is not a long-lived way in.

**Admission closed by default** (`auth.may_sign_in`). It used to admit anyone,
on the reasoning that *the network is the perimeter* — sound for a box on a home
LAN, where an email allowlist protects nothing a private address doesn't and only
stands between a family member and the app they were told to use. That reasoning
holds exactly as far as the perimeter does. `OPEN_SIGNUP=true` restores it for
that case; `ALLOWED_EMAILS` names people outright; otherwise new people arrive
through the invite links `routers/people.py` already had. One carve-out keeps it
survivable: a Google sign-in from a browser **already holding an account** is
linking, not joining, which is how the owner connects Google after claiming.

And `SECRET_KEY` no longer has a default value. A published default signs
forgeable cookies — anyone who read the source could mint a session saying "I am
user 1" — so it is generated into the volume on first boot and kept, which also
means a rebuild doesn't sign everybody out.

### When YouTube refuses (`ytdl.py`)

yt-dlp is reached from nine places, and none of them is the right place to decide
how to get past a bot check. `ytdl.opts(**extra)` is the shared floor — `quiet`,
`no_warnings`, a logger, and the cookie jar and proxy when they're set — with each
call site's own options layered on top. Deliberately NOT a unification of those
nine dicts: the scan's retry caps exist because of a socket leak that once
exhausted the machine's ephemeral ports, and the comments call has its own
`extractor_args` a shared one would clobber. Only the floor is shared, and
`tests/test_ytdl_opts.py` reads the app to check that nobody builds their own.

The logger is why failures are recorded without nine call sites remembering to.
`status()` reports them, and singles out *"Sign in to confirm you're not a bot"* by
its wording — the one failure with a known remedy, which reported as "extraction
failed" sends people to look at their network, their disk, anywhere but the
setting that fixes it. It is served at `/api/youtube/extraction-status` and
rendered by the generic `StatusLine` the settings page already had, wired up by
one `status=` on the cookies `Spec`. Success is recorded **only** by the scan: it
runs unattended every 15 minutes across every channel, so "the last scan worked"
says something about the deployment, where "a hover preview worked" is one video
one person pointed at.

### What has stopped working (`problems.py`)

The scan, sync and the backups run unattended and retry by themselves, so a
failure used to reach only the log. `GET /api/problems` lists the ones that
last, for the owner, with since when; the page words them and offers the fix
(`ProblemNotice.tsx`).

| id | when |
|---|---|
| `library` / `backup` | the last backup failed: the library is damaged / anything else |
| `recovered` | a damaged library was put back from a backup at startup |
| `sync_key` | the sync server refuses the key: said at once |
| `sync` | sync has failed for five minutes |
| `scan_blocked` / `scan` | two scans in a row got nothing through: a bot check / anything else |
| `youtube` | the YouTube sign-in has expired |
| `subscriptions` | with sync on and no YouTube sign-in here: subscriptions brought in over two weeks ago |

### Backups (`backup.py`)

One zip per copy in `$DATA_DIR/backups/`: the database, taken with SQLite's
backup call and `quick_check`ed, and `categories.yaml`. A day's copy is made when
the newest is 24 hours old; the Mac app also makes one before a new version first
opens the library (`YTFEED_VERSION`), and Settings makes one on request. Kept:
seven daily ones, then one a week for a month, three from before updates, three
from before restores, five made by hand.

**A restore goes in at the next start**, before anything opens the database:
`restore()` unpacks and checks the copy, `at_startup()` swaps it in. The library
that was there is saved as a backup first. The keys (`app_settings`) stay today's.
The Mac app restarts its backend by itself; on a server, restart it to finish.

**With sync on**, a restore marks every synced row as changed now
(`sync.send_restored`), so it wins over the server, deletions made since
included, and your other Macs follow. Rows added since come back from the server.

**A library that can't be opened at all** is put back from the newest good copy
at startup, and the damaged file is kept beside it as `youtube_feed.db.damaged-…`.

---

## Concurrency notes (the non-obvious bits)

These are the design decisions most likely to bite if you touch them:

- **The scan runs in its own thread + event loop** (`threading.Thread` →
  `asyncio.run(run_update())`) so its blocking yt-dlp work never stalls the
  request-serving loop.
- **The DB engine uses `NullPool`** (`database.py`). An async SQLAlchemy/aiosqlite
  connection is bound to the loop that created it; sharing a pooled connection
  across the main loop and the scan thread's loop hangs forever (a Future the
  wrong loop resolves) and wedges the server. NullPool gives every session its
  own connection on its own loop. **WAL mode** lets the scan's writes and the
  feed's reads proceed concurrently. A 30s busy timeout absorbs brief write-locks.
- **Storyboard/caption fetches use a bounded pool** (`routers/feed.py`,
  `_preview_pool`, 6 workers) with in-flight de-duplication and negative caching,
  so a burst of hover-previews can't saturate the executor, re-fetch the same
  video N times, or re-hit caption-less videos on every hover. A caption
  track's download is retried twice (after 1s, then 3s) before it counts as a
  failure: it fails now and then where the same URL works a second later, and
  a cached failure would hide the captions, and the translation built on them,
  for five minutes.

- **Caption translation gets its OWN pool** (`_translate_pool`, 6 workers), not
  `_preview_pool`. A long video is dozens of LLM batches, each occupying a worker
  for seconds, so sharing would let one translation hog every worker and stall
  hover previews and storyboards. The worker count doubles as the per-request
  concurrency limit: batches run in parallel (wall time is the slowest batch, not
  the sum) but queue rather than hitting the API all at once. A per-video
  `asyncio.Lock` serialises the read-modify-write of the stored sentence map, so
  two overlapping block requests can't clobber each other's merge.

- **Comments get a third pool** (`_comment_pool`, 3 workers). A comment walk is
  seconds where a storyboard is a fraction of one, so sharing `_preview_pool`
  would leave hovers queued behind work nobody is looking at. Three is also a
  deliberate ceiling on concurrent paging against YouTube from one address.

- **Every `yt_dlp.YoutubeDL` must be context-managed** — `with ... as ydl:`, not
  `ydl = ...`. Closing it is what returns its connections. The four
  request-scoped call sites (`imported`, `downloads`, `feed` ×2) would survive
  getting this wrong, because the process outlives a request by a lot; the two in
  `fetcher.py` would not, and did not. See below.

### The scan can take the whole machine's network down

Worth knowing by name, because the symptom points nowhere near the cause.

`fetcher.py` ran the scan's yt-dlp without closing it. Each connection to
YouTube stayed in `CLOSE_WAIT` — one per channel, 141 channels, every 15
minutes. After ~17 hours it held **16,350 sockets against an ephemeral range of
16,384** (`net.inet.ip.portrange`, 49152–65535). Once that range is gone, no
process on the machine can open an outbound connection, because there is no
source port left to bind. That includes `curl`, the browser fetching `/api`, and
the backend itself — whose logs filled with

```
[Errno 49] Can't assign requested address
```

against youtube.com, the leak having taken the ports it needed to keep working.

What makes it confusing to diagnose:

- **The servers look fine.** All three processes are alive, and `lsof`/`netstat`
  still show them LISTENing. Nothing crashed. They simply can't be reached.
- **The frontend may still answer** while the backend appears dead — Vite binds
  `host: true` and gets reached over IPv6 (`::1`), which draws from a separate
  pool. That asymmetry is a red herring, not a clue about the backend.
- **`ulimit`/`maxfiles` look healthy.** The exhausted resource is ports, not file
  descriptors, so every limit you'd normally check is well under.

One line tells you whether this is what you're looking at:

```bash
netstat -an -p tcp | grep -c CLOSE_WAIT
```

A handful is normal; thousands means ports are being exhausted. Restarting the
offending process frees them instantly (16,350 → 4). `lsof -nP -iTCP
-sTCP:CLOSE_WAIT` names the culprit if it's something other than the scan.

---

## Key endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/auth/login` | start Google sign-in (redirects to consent) |
| GET | `/api/auth/callback` | exchange the code, admit or refuse the account, set the session, land back at `APP_ORIGIN` |
| GET | `/api/auth/me` | who's signed in — `{"signed_in": false}` when nobody is, never a 401 |
| POST | `/api/auth/logout` | end the session (the extension's API key keeps working) |
| GET | `/api/auth/api-key` | the caller's own bearer token, to paste into the extension's options |
| GET | `/api/users` | everyone with an account here |
| POST | `/api/users` | add a person; returns their `login_token` (the page builds the link) |
| POST | `/api/users/{id}/link` | mint a fresh login token, retiring the old one |
| DELETE | `/api/users/{id}` | remove an account and everything personal in it. Refuses yourself, and the last account |
| GET | `/api/users/join/{token}` | follow a login link — become that person on this device |
| GET | `/api/feed` | ranked feed grouped by category (query: age, sort, tags…) |
| GET | `/api/feed/storyboard/{id}` | hover-scrubbing storyboard frames |
| GET | `/api/feed/captions/{id}` | timed caption cues with per-word segments (query: `lang`; rendered by the frontend) |
| GET | `/api/feed/caption-langs/{id}` | caption languages the video offers (English/中文/日本語/한국어/ไทย/Tiếng Việt) |
| POST | `/api/feed/captions-generate/{id}` | Transcribe a video with no captions locally (Whisper). Idempotent; resumes a job a restart killed. 501 where the model isn't installed |
| GET | `/api/feed/captions-generate/{id}` | Progress of that job and the cues so far: `{status, covered, duration, lang, cues, supported}` |
| GET | `/api/feed/captions-translate/{id}` | AI-translate captions to Traditional Chinese — returns whole sentences around a play position (query: `lang` = source track, `at` = seconds, `count` = sentences) |
| GET | `/api/feed/video/{id}` | one video's metadata + `title_labels` and `channel_subscribers` (for the in-app watch page / deep links); falls back to the `imported_videos` snapshot, then to resolving it from YouTube and caching it |
| GET | `/api/feed/channel-subscribers/{channel_id}` | a channel's subscriber count when `get_video` had none (`null`): looked up once and kept on every imported row of the channel |
| GET | `/api/feed/next/{id}` | the same channel's next video FORWARD IN TIME — what the watch page offers when this one ends; `null` on the channel's newest. Shorts and long-form stay separate. Takes the channel page's filters (`age`, `label`, `watch`) so the suggestion comes from the list you were browsing |
| GET | `/api/feed/description/{id}` | one video's description and chapters, fetched on demand (never stored) |
| GET | `/api/feed/comments/{id}` | the comment section, fetched only when the panel is opened (query: `sort` = `top`\|`new`, `replies=1` for the slower walk that also brings each thread's replies) |
| GET \| POST | `/api/chat/{id}` | a finished stream's chat replay: GET → `{status: none \| running \| done \| error}`, with `covered` (seconds fetched) while running and `messages` when done; POST starts the fetch, idempotent, and retries after an error |
| POST | `/api/feed/comments-translate` | one comment translated into `target` (`en` \| `zh-Hant` \| `ja` \| `ko` \| `th` \| `vi`) → `{text}`; cached in memory |
| GET | `/api/channels` | the channels you follow, with their topics (`?tags=` filters, `-tag` excludes; `?q=` filters by name — typo-tolerant, via Meilisearch — or by topic, and `sort=relevance` keeps that match's order) |
| GET | `/api/channels/{id}/videos` | a channel's ranked videos + topic chips (`?label=` filters by topic, `?q=` by title text; `sort=relevance` keeps Meilisearch's order for a `?q=`). The channel block carries `source` and `scanning` |
| GET | `/api/channels/lookup?q=` | resolve a channel URL / `@handle` / id and say whether we already hold it. Writes nothing |
| POST | `/api/channels/add` | add that channel by hand, marked `source="manual"` so resync won't prune it. Returns `scanning: true` while its first batch of videos is fetched |
| DELETE | `/api/channels/{id}` | stop following a hand-added channel; its videos go too if nobody else here follows it. 400 for a subscribed one — unsubscribe on YouTube instead |
| GET | `/api/search?q=` | typo-tolerant search (channels + videos), narrowed to the channels you follow |
| GET | `/api/subscriptions` | the channel ids you follow, from `user_channels` |
| POST | `/api/subscriptions/resync` | reconcile your list against live YouTube subscriptions (`?dry_run=true` previews the prune). Owner only — see "One YouTube connection" |
| POST | `/api/channels/{id}/labels/build` | build this channel's video-topic vocabulary (background; `?force=1` rebuilds) |
| GET | `/api/channels/{id}/labels/status` | `{building, built, progress}` for the topic build |
| POST | `/api/channels/{id}/labels/assign` | label the given (rendered) videos against the vocab |
| GET | `/api/tags` | tags in use with per-tag counts (`?include_empty=1` = full taxonomy, for the picker) |
| POST | `/api/tags/auto-assign` | background LLM re-tag of every channel; poll `/api/tags/auto-assign/status` |
| POST/DELETE | `/api/tags/{channel_id}/tag/{tag}` | apply / remove one label on a channel (accept a suggestion / reject an auto tag) |
| GET/POST | `/api/watch-later`, `/api/playlists`, `/api/downloads` | resource CRUD. All three list most-recently-added first and report `created_at` — the date the Watch Later and Downloads pages order *and* window by, since a video's publish date says nothing about when it became yours |
| GET | `/api/playlists/memberships` | every saved video's playlists, `{youtube_id: [{id, name}]}`, newest playlist first — one map for the cards' playlist badge rather than a question per card |
| GET | `/api/playlists/youtube` | the connected account's YouTube playlists, each with the local copy it already has (`linked_id`). Owner only — see "One YouTube connection" |
| GET | `/api/playlists/youtube/lookup?ref=` | preview any **public** playlist by link or id, including one you don't own — what covers the playlists YouTube won't enumerate. Accepts a playlist URL, a watch URL carrying `list=`, or a bare id. Owner only |
| POST | `/api/playlists/import` | copy one YouTube playlist here and remember where it came from. Importing one already imported re-syncs that copy rather than making a second. Owner only |
| POST | `/api/playlists/{id}/resync` | pull anything new from the YouTube playlist this one came from. Add-only |
| POST | `/api/playlists/import-external` | take a playlist the browser read for us — the whole list travels in the body, so no YouTube token is involved. What the extension posts, and the only route to Watch Later, private playlists, and playlists you follow but didn't make |
| POST | `/api/watch-later/by-id/{id}` | save a video we're given nothing but the id of — the extension's button. Metadata is resolved here |
| POST | `/api/playlists/{id}/items/by-id/{video_id}` | add a video to a playlist given nothing but the id — the extension's save-to-playlist menu. Metadata is resolved here; someone else's playlist is a 404 |
| GET/POST/DELETE | `/api/imported` | imported videos: list / import a paste of links / remove one. The removal answers with a `removed` receipt |
| POST | `/api/imported/restore` | take a removal back, keeping the moment you first kept it — so the page doesn't reshuffle. Never fetches the video; the snapshot outlived the removal or there is nothing to restore |
| GET/POST/DELETE | `/api/history` | watch history: list / report a position / forget one. `GET /api/history/{id}` is the resume lookup. The removal answers with a `removed` receipt |
| POST | `/api/history/restore` | put a removed row back verbatim — its position, its `watched` flag and its place in the list. A row that exists again is left alone: where you are now is the truth |
| POST | `/api/history/by-id/{id}` | report a position for a video we're given nothing but the id of — what the extension posts while you watch on youtube.com. Metadata is resolved here |
| GET/POST/DELETE | `/api/hidden-channels` | list / hide / un-hide channels from home |
| GET/POST/DELETE | `/api/presets` | saved filter presets: list / save (re-using a name overwrites) / `DELETE /api/presets/{id}` |
| GET/POST | `/api/bookmarks` | `GET /api/bookmarks/{video_id}` = one video's marked moments, in playback order; POST adds one. `PATCH /api/bookmarks/id/{n}` writes its note; `DELETE` removes it |
| GET/PUT | `/api/notes/video/{video_id}` | one video's notes, `{labels, fields: [{name, values}], note, updated_at}` — empty when nothing's written; PUT replaces them whole and answers with what was kept |
| GET | `/api/notes` | every video's labels and filled fields, `{video_id: {labels, fields}}` — the cards' badges; the note itself isn't included |
| GET | `/api/notes/suggestions` | labels, field names and each field's values from all your notes, most used first |
| GET/POST | `/api/bookmarks/{video_id}/loops` | that video's saved passages, as `{id, a, b, active, note}`; POST marks a new one, which becomes the running one. `PATCH`/`DELETE .../loops/id/{n}` move an end, switch to it or write its note / drop it |
| GET/POST | `/api/local/folders` | list local folders / add one by path (scans it) |
| GET | `/api/local/folders/{id}/videos` | that folder's videos (`?rescan=false` = cached listing, used by the scanning poll) |
| DELETE | `/api/local/folders/{id}` | forget a folder — our rows and thumbnails only, never the files |
| GET | `/api/local/videos/{id}/file` \| `/thumb` | the file itself (range requests) / its poster frame |
| GET | `/api/local/videos/{id}/loudness`, `/api/downloads/{id}/loudness` | how loud the file is overall, `{lufs}`, measured on the first ask |
| POST/DELETE | `/api/local/videos/{id}/progress` | record / clear where playback got to |
| POST | `/api/subscriptions/resync` | sync DB to live YouTube subs — prune unsubscribed, add new (`?dry_run=true` to preview). Also runs daily on its own |
| GET | `/api/settings` | every app setting, with the spec the settings page renders itself from |
| PUT | `/api/settings` | partial update: `{"values": {key: value}}`; an unknown key is a 400 |
| GET | `/api/channels/{id}/archive` | how much of this channel's history is held: `held`, `reachable`, `remaining`, `oldest_held`, `exhausted`, `filling` |
| POST | `/api/channels/{id}/archive` | fetch this channel's remaining history in the background (`?units=N` to bound the spend); poll the GET for progress |
| POST | `/api/refresh` | manually trigger a scan (normally the scheduler handles it) |
| GET | `/api/refresh/status` | `{running: bool}` |
| GET | `/api/health` | liveness |
| GET | `/api/problems` | what has stopped working, for the owner (`?fresh=1` asks about the YouTube sign-in again) |
| GET / POST | `/api/backups` | the library's backups / make one now |
| POST | `/api/backups/restore` | go back to one (`{name}`), at the next start |

Interactive docs at `http://localhost:8000/docs` when the server is running.

---

## Tests & maintenance

```bash
pip install -r requirements.txt -r requirements-dev.txt
pytest
```

Tests live in `tests/`, under pytest + pytest-asyncio (`asyncio_mode = auto`, so
no per-test decorator). What's covered:

| File | Covers |
|------|--------|
| `test_caption_langs.py` | the stored caption-language list and when it stops being trusted: a fresh row served without an extraction, a row past `_CL_TTL` derived again (the creator added English subtitles after we wrote down "中文 only"), the refreshed row replacing the old one and then being trusted again, an undated row counting as old, and a failed refresh keeping the list we had. Plus which track is `native` with nothing asked for: the first uploaded subtitle when YouTube reports no language, the reported language over upload order when it does, a track with no json3 skipped, and English still the guess among auto-captions |
| `test_generated_captions.py` | local transcription as a JOB: the ramping windows, the seam taken from Whisper rather than the window we asked for, a silent window still advancing, resuming a job a restart killed, the repetition-loop filter, and that a finished track reaches every reader of captions while a half-finished one reaches none. Plus the line treatment: Simplified converted to Traditional (and idempotent, and a no-op on English), long segments cut at punctuation against the column budget, short ones left exactly as they are, and the fallback that shares a span out by length when there is no word timing |
| `test_app_settings.py` | the settings store: bootstrap defaults, unknown keys, `page_defaults` round-tripping as an object and refusing the wrong shape, the player's `playback_speeds` (bounds, length, a list with no way back to 1×) and `shortcuts` (an action left with no key at all, a key that is no key, two actions on one key), the language and theme `choice`s (options in order, a value outside them a 400, a retired one read as the default), and that turning the fill off stops a sweep mid-flight |
| `test_archive.py` | the archive fill: queue order, cursor resumption, budget stops, the 20k ceiling |
| `test_quota.py` | the quota-day boundary (incl. DST), the ledger, and telling an exhausted allowance from a stale token |
| `test_ranking.py` | age ranges, the sort modes, the hot-score burn-in, like% shrinkage |
| `test_history.py` | `is_watched` at both rules' boundaries, upsert, the sticky `watched` flag, the snapshot, reporting from an id alone (resolved once rather than every ten seconds, one row shared with the app), and undo: the receipt a removal hands back, a restore that is verbatim and keeps its place, and one that leaves a row you have since watched alone |
| `test_bookmarks.py` | ordering, per-video scoping, the toggle's clamp, `/id/` not shadowing the video lookup, a note written later (trimmed, cleared by empty, bounded) — and saved loops: several per video, only one active at a time, a half-set one kept as it is, stopping keeping the passage where deleting drops it, a note that touches nothing else and survives moving an end |
| `test_next_video.py` | the up-next walk: the immediate successor rather than the newest, nothing ahead of the channel's latest, shorts and long-form as separate sequences, videos sharing a timestamp staying reachable — and the channel page's filters narrowing which videos are eligible without touching the order |
| `test_loudness.py` | reading ffmpeg's report, measuring a file once until it changes, and remembering silence |
| `test_local.py` | the directory walk, path-escape refusal, rescan reconcile, resume |
| `test_playlists.py` | counts, covers, item ordering, cascade on delete, adding by id alone (the extension's menu), and a removed item restored to its position rather than to the top |
| `test_downloads.py` | what a deletion hands back — enough to fetch the file again, since undoing one is a re-download |
| `test_playlist_import.py` | the link that makes re-importing a re-sync, playlist order surviving the copy, add-only merge (a video pulled on YouTube stays in your copy), the owner-only guard, every shape `playlist_ref` accepts and rejects, looking up a playlist someone else owns, nothing written before YouTube answers (the write-lock deadlock), and the extension's path: no token, right owner, gaps filled without clobbering what the page already read |
| `test_watch_later.py`, `test_hidden_channels.py` | idempotence, ordering, the bulk import, saving from an id alone, the saved-at stamp, the avatar filled in on save |
| `test_add_channel.py` | every accepted channel reference (id, handle, vanity URL), lookup vs add, idempotence, removal — and that a resync leaves a hand-added channel alone |
| `test_video_labels.py` | match keys, stop words, the verbatim backstop, canonicalization; a build over no videos stays unbuilt, and startup unsticks only the channels caught that way |
| `test_tags.py` | the derived taxonomy maps, language detection |
| `test_video_length.py` | the runtime buckets: each boundary second belonging to the longer one, an unprobed duration belonging to none, both ways of meaning "any length", an unknown name dropped rather than refused, `total` counting what you'll be shown, and a channel page filtering the same way |
| `test_search.py` | searching inside one channel: which rows survive the text filter, the window and the sort still applying over them, relevance keeping Meilisearch's order through the ranking pass (and falling back to the default with no query to be relevant to), and nothing matching being an empty page rather than an unfiltered one — plus `matching_video_ids` itself against a stubbed index: a blank query asking it nothing, the request confined to the one channel with the cap as its limit, a hit with no id dropped before it reaches a `WHERE`, and an index that is down answering with no results rather than a 500 |
| `test_search_sync.py` | keeping Meilisearch in step without flooding it: a scan pushing only the videos it touched, with their channel's name; nothing pushed onto a queue of waiting pushes, settings tasks not counting as one; startup leaving an index in step alone and rebuilding one that isn't; a full reindex taking out what the database no longer has, page by page |
| `test_channel_browse.py` | a channel's lists off YouTube's web page: a video, a stream, a Short, a playlist and another channel's video each read, a tab the channel hasn't got told apart from its Home, an order asked for by the tab's own token, and a page that stopped making sense reported as a failure |
| `test_channel_search.py` | filtering the Channels page by `?q=`: names and topics both matching, relevance leading with the name that starts with the query while any other sort keeps the page's own order, a typo reaching a channel only through the stubbed index, and a dead index still matching what it plainly can rather than emptying the page |
| `test_caption_translation.py` | the source a translation starts from (the language spoken, when the uploaded subtitles are all in another; a track asked for by name), and the AI translation's store: each line kept against its source sentence, a line the model didn't return shown as its source but not kept (so it's asked for again), and a row from before `by_source` read by the split it was numbered against — or dropped when a line in it is its own source |
| `test_captions.py` | sentence grouping (a title like "Mr." ends no sentence; a hand-made track that writes no stops breaks at its speaker tags and capitals, one that does reads a capital as a name; a sentence that never stops ends past the cap; each is up only until its own lines end), numbered-reply parsing (a reply short at the end is a shifted one), and a track download that fails once being retried rather than cached as no captions |
| `test_live_chat.py` | trimming a chat replay: time, author and text with standard emoji inline and custom ones as pictures, the roles that change a name (Verified doesn't), Super Chats and new members kept and the rest dropped, stream order whatever order the pages came in; progress read off the last whole page of a download under way; the tab offered only for a finished stream with chat. Then the endpoint with the download faked: fetched once and served after, the raw file gone, a failure saying why and retried on asking, and anything but a video id refused |
| `test_dictionary.py` | a hovered letter bringing back its whole term ("ice cream" from inside "cream"), an inflected word finding its headword, a comma, a space and a full stop being no entry, positions counted in UTF-16 units as the page counts them, one section per ticked dictionary in Dictionary.app's order, the public call still answering when the private ones are gone, and a server with no dictionary saying so (503). The look-ups themselves are skipped off a Mac |
| `test_summaries.py` | the summary nobody is watching: the job row written before the work starts, the answer landing in the Ask thread under the panel's own question, each length asking its own question and a third one refused, every failure mode ending as an error on the row plus a notification rather than a 4xx, and a job orphaned by a restart giving up its claim to be running |
| `test_notifications.py` | the bell: newest first, unread until looked at, opening it reading all of them, a row about no video carrying no cover, and one account never seeing or dismissing another's |
| `test_notes.py` | notes saved whole and read back, each video its own, a save replacing rather than adding, tidying (trim, blanks, case, one field per name), an unfilled field kept, an emptied row gone, suggestions most used first under the commonest spelling, non-Latin text intact, and the cards' map holding labels and filled fields only |
| `test_ask.py` | what the model is allowed to see: the timestamped lines, the window that follows the play head on an overlong transcript and admits it was trimmed — plus the streamed reply, a failure that stays an HTTP status, a partial that is kept, and one person's conversation staying theirs |
| `test_llm_stream.py` | how a streamed reply ends: whole when the model stops, and as an error after the text when the token cap cuts it off |
| `test_comments.py` | nesting yt-dlp's flat list into threads, the two field names it gets wrong (`comment_count` is our cap, not the video's total; disabled vs empty), the sort allow-list, and one cache entry per (video, sort, depth) so the replies walk can't be served the shallow answer; translating one comment (the target in the prompt, the title as context, one model call per text and target, what's refused, a failure not cached) |
| `test_categorizer.py` | keyword matching and the `categories.yaml` round-trip |
| `test_imported.py` | every accepted link shape, the Shorts heuristic, publish-date fallbacks, the `source` split (and promotion), resolving an unknown video, avatar lookup, and a restore that keeps its place on the page and never fetches |
| `test_users.py` | seeding the person already here, the one-time channel backfill (incl. carrying `source` across), which row a Google account lands on (adoption, its guard, the session claim that keeps the owner from being stranded), the old token file, and the startup migration guard in both directions |
| `test_auth.py` | who is admitted: closed by default, `OPEN_SIGNUP` putting the LAN behaviour back, the allowlist as the whole answer where it's set, an account surviving being trimmed off that list, and the owner linking Google to the row they claimed with. Plus reading the caller from a cookie or an API key, the whole sign-in end to end against a stubbed Google, and a saved YouTube token keeping the scopes it was granted rather than today's wider list (plus no token file being nobody, not a crash) |
| `test_isolation.py` | two accounts through the real API, one question per personal table: history, watch-later, bookmarks, hidden channels, playlists, tags, settings, imports and the extension's endpoint — plus 404-not-403 on someone else's playlist, bookmark or passage (deleting one or writing its note), the feed/channels/statistics narrowing, and the search filter (including that following nothing searches nothing rather than everything) |
| `test_people.py` | adding a person, the link that signs them in (again, and on another device), retiring one, and that adding the first extra account doesn't log the owner out — plus removal taking their data, refusing the last account, and the three guards around the single YouTube token |
| `test_memberships.py` | following and unfollowing, and the prune's new hinge: a channel someone else still holds survives, the last holder letting go still reclaims it, and one person's list is out of the other's scope |
| `test_presets.py` | saved sidebar selections: a preset coming back whole, the defaults filling in what wasn't sent, a re-used name overwriting rather than doubling, a name trimmed (blank refused, overlong cut) and an unknown key refused, the order they were made in, a blob that won't parse filtering nothing instead of 500ing the list, and one account's presets staying theirs |
| `test_subscription_resync.py` | the prune's refusals — the one endpoint that deletes what you never named. An empty live list refused rather than obeyed (a 200 with nothing in it reads as "you subscribe to nothing", and the prune would take every channel and every video with it), expired auth refused the same way, a hand-added channel exempt because it will never be in the live list — and still hand-added after two resyncs with the metadata refresh running for real, while one YouTube starts listing becomes a subscription and goes when it's dropped — the dry run reporting the damage without doing any of it — and, so the tests above can't pass by the prune having simply stopped working, a dropped subscription still going with its videos |
| `test_youtube_parsing.py` | the pure transforms on the ingest boundary, where a wrong answer is stored as fact rather than raised: ISO 8601 durations including the **day** component (`P1DT2H` — anything past 24 hours, which a time-only pattern read as zero and so filed under "under 5 minutes"), unparseable input costing one video its length instead of the batch, the thumbnail ladder, telling a spent quota from a dead token across a 403, and a yt-dlp entry with no date reading as now rather than 1970 |
| `test_api_contract.py` | that every `/api/…` the frontend calls is a route this app serves. The two suites meet nowhere — the frontend stubs `fetch`, so it answers whatever URL it's handed — and a renamed route leaves both green while the feature is dead in the browser. Reads the call sites out of `frontend/src` and resolves each against the real route table |
| `test_backup.py` | backups and problems: a copy holds what was still in the WAL, a damaged library is never kept as one, what's pruned, a restore whole or finished at the next start, a restore winning over later deletions on two synced Macs, and when each problem is said |
| `test_bootstrap.py` | the first boot on an empty volume: the directories made, a session key generated (and stable across restarts, and different between two deployments, and left alone when one is configured), the setup token written and read back — and that `SKIP_CONFIG_ADOPTION` stops a test run inheriting the developer's live OAuth token, which is not hypothetical: the guard it replaced inferred wrong and a suite ran against real credentials |
| `test_setup.py` | claiming a deployment nobody owns, which is mostly refusals: a stranger can't configure an unclaimed one (before this, an empty database meant nobody was signed in and nobody was turned away), a wrong token is refused, a claimed one asks you to sign in instead, and the second claim is a 409 — the token stays on disk, but the window it opens shuts the first time anybody walks through it |
| `test_settings_secrets.py` | that a key never comes back out of the API it went in through, for every secret and not just the one; the tail-shaped hint; a stored value beating `.env` while an emptied field *removes* the row so the environment shows through again rather than the feature going quiet; a trailing newline stripped but a newline in the middle of a one-line credential refused; and the cookie jar reaching disk as a file yt-dlp can be handed |
| `test_scan_tabs.py` | the scan asks every channel for all three tabs (Videos, Shorts, Live); a scheduled stream is left out while one on air and a recording are kept; and a channel with no Shorts or Live tab isn't counted as an extraction failure, while a real error on the same call is |
| `test_ytdl_opts.py` | the shared yt-dlp floor: cookies and proxy passed only when set, a call site's own options surviving the merge — and, read across `app/`, that no call site builds its own option dict, because one that did would ignore both and fail while everything around it worked. Plus the extraction status: a bot check reported as itself rather than as "extraction failed", recorded by the logger without nine call sites remembering to |
| `test_spa_fallback.py` | serving the built frontend from this process without swallowing the API: a client-side route answered with the app, and an unknown `/api` path still a 404 — which is what keeps `test_api_contract.py` above meaning anything, since a catch-all that answered it would make every call site match |

`conftest.py` redirects `DATA_DIR`, `DB_PATH` and `CONFIG_DIR` at a temp directory **before
importing anything under `app`** — `database.py` builds its engine at import
time, so a fixture would be too late and the suite would run against the real
feed. Each test gets an empty schema; the app is driven through httpx's
`ASGITransport`, which doesn't run the lifespan, so the scan scheduler, the
resync loop and the Meilisearch reindex stay out of the way. Nothing reaches the
network: `OPENROUTER_API_KEY` is blanked, and every LLM caller degrades rather
than failing.

Two tests pin behaviour that is currently **wrong**, so a fix is a deliberate
change rather than a surprise — `test_a_mixed_script_japanese_name_is_currently_read_as_chinese`
(with a strict `xfail` next to it stating the intent), and
`test_the_two_rules_cross_over_at_ten_minutes` (whose comment in `history.py`
has the two rules backwards).

**What isn't covered, on purpose.** `coverage` is in `requirements-dev.txt`:

```bash
python -m coverage run --source=app -m pytest
python -m coverage report --skip-covered --sort=miss
```

That reports about 71% of `app/` by line, and the missing third is mostly one
thing: the HTTP boundary. `youtube_api.py`, `fetcher.py`, `llm.py` and
`auth_google.py` are wrappers around somebody else's API, and a test of one is a
test of the mock — so what's pinned instead is the pure part inside them
(`test_youtube_parsing.py`), and the callers, which are stubbed at the seam and
tested for how they degrade. `cron_update.py` is the same shape one level up:
the scan is orchestration over those wrappers.

So the number is a map of where the network is, not a to-do list. Read it that
way — a module dropping from covered to uncovered is the signal, not the total.

`scripts/` holds one-off maintenance scripts (stat backfills, date/count fixes,
subscription import) — run ad hoc, not part of the app. Two of them repair rows
written before the fix that made them unnecessary, and both take `--dry-run`:

```bash
python -m scripts.fix_blank_history    # nameless history rows, via get_video
python -m scripts.fix_channel_avatars  # missing uploader pictures across all five snapshot tables, ~1 unit / 50 channels
```

`scripts/migrate_multiuser.py` and `scripts/migrate_personal_tables.py` are a
different kind of one-off — schema migrations rather than repairs, run once when
accounts arrive, in that order. The second rewrites tables: back the database up
first. See [Accounts](#accounts-userspy).
