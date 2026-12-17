# YT Feed sync

Keeps your own YT Feed data the same on each of your Macs: channels and their
groups and tags, watch history and positions, Watch Later, playlists, bookmarks,
notes, loops, presets, settings (window settings like captions, danmaku and
volume included), imported videos, Ask answers (summaries included), caption
translations and finished Whisper transcripts. The feed itself (every video of every
channel) and the search index stay out: each Mac scans YouTube on its own and
keeps working offline.

**Channel packs.** A channel's video list is the same for everyone, so the
server also keeps one compressed copy per channel, shared by every account on
it. A new Mac takes each channel's whole history from there on its first scan,
instead of only the recent videos a scan sees, and a Mac holding more of a
channel's videos than its pack sends a new one, once a day. About 160 channels
with 186,000 videos come to 13 MB.

**Connect YouTube.** A Mac reads its person's own subscriptions and playlists
through the server's Google client (the one friends sign in with), asking
for `youtube.readonly` only. The access token comes back through the same
callback, waits in `youtube_links` until that account's Mac collects it, and
is deleted then. It lasts an hour and no refresh token is asked for. In the
Google Cloud console, the YouTube Data API v3 must be enabled in the client's
project. Until Google verifies the app, it shows an "unverified app" page,
and while the app's publishing status is Testing, only its test users (up to
100, listed on the OAuth consent screen) can connect.

It's a Cloudflare Worker with a D1 database, which the free plan covers many
times over (two Macs make about 9,000 requests a day; the limit is 100,000).
One deployment serves anyone you make an account for, each with their own
data.

## How it works

- **The server** (`src/worker.js`) knows nothing about the app. It keeps the
  newest version of each row it's sent, per account, and hands each Mac what
  arrived after the last change that Mac saw. When two Macs changed the same
  row, the later change wins.
- **Each Mac** (`backend/app/sync.py`) records every change to the synced
  tables with SQLite triggers, sends them about every 20 seconds and when the
  app quits, and takes in what the other Macs sent. Rows the database numbers
  (playlists, bookmarks, Ask messages) travel under an id that's the same on
  every Mac, so two Macs' "bookmark 120" don't collide.
- **What the server can read:** everything it stores, in plain text. That means
  Cloudflare, and anyone who gets into your Cloudflare account. The sync key
  is all a Mac needs to read and change an account's data, so treat it like a
  password.

## Setting it up (once)

You need a free Cloudflare account. Then, from this folder:

1. Install and sign in (this opens Cloudflare in your browser):

   ```bash
   npm install
   npx wrangler login
   ```

2. Make the database, then copy `wrangler.example.toml` to `wrangler.toml` and
   put in the `database_id` it prints (`wrangler.toml` stays out of git):

   ```bash
   npx wrangler d1 create ytfeed-sync
   cp wrangler.example.toml wrangler.toml
   ```

3. Create the tables, and put the Worker online:

   ```bash
   npx wrangler d1 execute ytfeed-sync --remote --file schema.sql
   npm run deploy
   ```

   `deploy` prints the address, like `https://ytfeed-sync.<you>.workers.dev`.

4. Make an account for yourself. It prints a sync key, once. (Friends sign in
   with Google instead; see Sharing with friends, below.)

   ```bash
   npm run account -- "Zeke"
   ```

5. On each Mac, enter the address as **Sync server** and the key as **Sync
   key**: on the Mac app's welcome screen (**Running your own server? Use its
   sync key**), or later in **Settings → Sync**. **Test** says whose account the
   key is; the line under it says how syncing is going.

Turn on the Mac with the data first and let it sync, then the other one. A Mac
that already holds the same data (copied with the import script) is fine too:
rows that are the same on both arrive once, not twice.

## Sharing with friends

Add a friend's Google email on your app's **Admin** page. They then sign in
with Google from their own YT Feed and get two things:

- **Sync of their own data** between their Macs, kept apart from yours. It's
  stored on your server, so you could read it, as you can read your own.
- **Your AI key**, if **Share AI** is on: the app's AI features (translation,
  summaries, Ask, tagging) work for them with your OpenRouter key, up to the
  monthly limit you set for each person, billed to you.

They never receive your OpenRouter key. It lives on the server as a secret.
Their app sends its AI requests to the server, which checks that you share AI
with them and how much of their monthly limit is left. It then passes the
request to OpenRouter and adds OpenRouter's price for it to their month. Only
the models the app uses (`AI_MODELS` in `wrangler.toml`) get through. A Mac with
its own OpenRouter key always uses that. On one without, the sync status line
in Settings shows how much is left this month. At the limit, AI features stop
for them until the next month (UTC) or until you raise it.

**How a friend signs in.** Only emails you added get in, and only once Google
confirms the person owns that email. Their app starts the sign-in holding a
secret and gives the server only its hash. The server hands out a key for that
Mac only to whoever shows the secret, so someone who sees the sign-in link gets
nothing. Each Mac gets its own key. Removing a friend signs out every one of
their Macs and deletes what they synced.

**Setting it up (once):**

1. In the Google Cloud console, under APIs & Services → Credentials, create an
   OAuth client ID of type **Web application**. Its authorized redirect URI is
   your Worker's address plus `/v1/auth/google/callback`, e.g.
   `https://ytfeed-sync.<you>.workers.dev/v1/auth/google/callback`. Then, on
   the OAuth consent screen, **publish the app**. It asks only for an email
   address, so Google needs no review. Left in Testing, only the test users
   you list can sign in.
2. Then:

   ```bash
   npx wrangler d1 execute ytfeed-sync --remote --file schema.sql   # the new tables
   npx wrangler secret put OPENROUTER_API_KEY                       # paste your key when asked
   npx wrangler secret put ADMIN_KEY                                # a long random string
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npm run deploy
   ```

3. In your own app, enter the same admin key under **Settings → Sync →
   Sync server admin key**. An **Admin** page appears in the sidebar, only for
   the app's owner. It shows the address to send friends and who has access.
   There you can turn **Share AI** on or off, set each person's **monthly
   limit**, and see what each spent this month. The admin key never reaches
   the page: the app's backend adds it to each request.

**Sharing view and like counts.** A Mac with no YouTube sign-in of its own
(every friend's, and yours too once the Mac app has its own data) gets its
counts from the server, which asks YouTube with an API key of yours. The key
reads only public video data and stays on the server. YouTube allows 10,000
units a day for free; each request covers 50 videos and costs one unit, so a
new Mac's whole library is a few hundred. To turn it on:

1. In the same Google Cloud project, under APIs & Services → Library, enable
   **YouTube Data API v3**.
2. Under Credentials, **Create credentials → API key**. Edit it: under API
   restrictions choose **Restrict key** and tick only YouTube Data API v3.
3. Then:

   ```bash
   npx wrangler secret put YOUTUBE_API_KEY   # paste the key when asked
   ```

Any account on the server can ask. The worst one could do is use up the
day's allowance, which stops counts updating until midnight Pacific.

**For the friend:** install YT Feed from the
[latest release](https://github.com/yun-cheng/yt-feed/releases/latest). It
opens on a welcome screen with this project's server already filled in; they
press **Sign in with Google**. Until you've added their email, the screen says
they're waiting to be added, and signing in again after you have lets them in.
Friends of a server other than the default one change the address on that
screen first.

**The default server** is `DEFAULT_SYNC_URL` in `backend/app/config.py`. If you
run your own and build the app from this repository, change it there, or set
`SYNC_URL` in `backend/.env` (`SYNC_URL=` for none).

## Developing

```bash
npm test                                                    # the Worker, over SQLite standing in for D1
npx wrangler d1 execute ytfeed-sync --local --file schema.sql
npm run dev                                                 # the Worker in Cloudflare's runtime, on this Mac
npm run account -- "Test" --local
```

`npm run dev` serves on port 8787 (`-- --port N` for another). Point a backend at
it with `SYNC_URL` and `SYNC_KEY`, or the two settings. The backend's own tests
(`backend/tests/test_sync.py`) run two Macs' databases against a stand-in server
with the same rules.
