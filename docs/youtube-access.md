# How the app gets things from YouTube

Two ways, and every feature uses one of them (or tries one, then the other).

**yt-dlp** reads YouTube's own web pages, the way a browser does. It needs no
token and spends no quota. It is slower than the API, YouTube can throttle a
Mac that loads too many pages, and some answers come without exact dates.

**The YouTube Data API** is YouTube's official API. It is fast and exact, and
every call is paid for from a daily allowance (10,000 units per Google Cloud
project; most calls cost 1 unit per 50 items). It needs a credential, one of:

- **Your YouTube sign-in token**, `backend/config/youtube_oauth_token.json`,
  written when you connect YouTube in the app. It reads your account (your
  subscriptions, your playlists) as well as public data. Only a copy you
  signed in to YouTube on has one; the Mac app and friends' Macs don't.
- **The sync server's API key** (`YOUTUBE_API_KEY`, a Worker secret, see
  `sync/README.md`). It reads public data only, and stays on the server: a Mac
  sends it the video ids and gets the answer back.
- **An hour's permission from Connect YouTube** (Settings → Sync, or the
  playlist importer). A Mac with no Google client of its own asks the sync
  server's: Google asks the person, and the access token it gives lasts an
  hour, with no refresh token. The Mac holds it in memory only
  (`youtube_api.lend_token`) and uses it like a token file while it lasts.

## Which feature uses which

| Feature | How | Without your token |
|---|---|---|
| Scanning channels for new videos: Videos, Shorts and Live tabs, the latest 50 of each (`cron_update.scan_channel_videos`) | yt-dlp | Works |
| A channel's older videos: the archive fill and **Fetch older videos** (`archive.py`, playlistItems.list) | API, your token | Doesn't work: taken from the channel's pack instead (below) |
| View and like counts, exact dates, lengths (`youtube_api.batch_fetch_video_stats`, videos.list) | API, your token; else the sync server's key | Works through the server's key; for brand-new videos, yt-dlp as a last resort |
| Each channel's total upload count (channels.list) | API, your token | Not shown |
| Your subscriptions, the daily resync (`auth_google`, subscriptions.list) | API, your token | Connect YouTube brings them in, once per press |
| Your YouTube playlists (playlists.list) | API, your token | Connect YouTube: listed and importable for that hour |
| Importing a playlist by link (playlists.list, playlistItems.list) | API, your token | Doesn't work yet |
| Adding a channel by link or handle (`channel_lookup.py`) | API, your token (brings the topics the auto-tagger reads); else yt-dlp | Works through yt-dlp, without topics |
| Channel pictures for imported videos from channels you don't follow (channels.list) | API, your token | No picture (channels you follow have theirs, by sync) |
| Importing a video by link (`routers/imported.py`) | yt-dlp | Works |
| The watch page: storyboard, caption tracks (`routers/feed.py`) | yt-dlp | Works |
| Downloads (`routers/downloads.py`) | yt-dlp | Works |
| Chat replay for a finished stream (`live_chat.py`) | yt-dlp | Works |

## Channel packs: history without asking YouTube

A channel's video list is the same for everyone, so the sync server keeps one
copy per channel (`app/channel_packs.py`, `/v1/packs` in `sync/src/worker.js`).
Whichever Mac holds the most of a channel's videos sends its pack; every other
Mac, yours or a friend's, takes the history from there. That is how a Mac with
no token still reaches back years: your copy with a token fetched the history
once, with the archive fill, and everyone else downloads it.

A channel nobody with a token follows has only its recent videos in its pack,
because a scan reads 50 a tab.
