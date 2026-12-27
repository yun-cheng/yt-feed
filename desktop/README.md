# YT Feed for Mac

The app as a Mac app: windows and tabs, with the app's own backend and Meilisearch
running behind it on this Mac. Each person runs their own copy with their own
feed, so there is no server to keep online, YouTube sees a home connection, and
Google sign-in works (Google allows an `http` sign-in only on `localhost`).

Built in stages, all four done:

1. **App shell**: the window, the services behind it, a data folder of its
   own, the menu-bar icon. Runs from the repository.
2. **The player**: YouTube's overlays hidden and balanced volume, built in
   rather than from the extension; sound without a click.
3. **The extension**: its youtube.com buttons reach the app, and "open in YT
   Feed" opens videos in it through `ytfeed://` links.
4. **Packaging**: `YT Feed.app` in a `.dmg`, with its own Python, Meilisearch
   and frontend inside; nothing to install first.

## Building the app

```bash
cd desktop && npm install
npm run dist
```

That leaves `dist/YT-Feed-<version>-arm64.dmg` (about 270MB, Apple Silicon only)
and the app itself in `dist/mac-arm64/`. `scripts/build-resources.mjs` gathers
what goes inside, into `build/resources/`:

- **Python**: a standalone build from `python-build-standalone`, with the
  backend's `requirements.txt` installed, less `google-api-python-client`, which
  only a maintenance script in `backend/scripts/` uses. Speech-to-text (mlx,
  torch) isn't part of `requirements.txt`, so the app doesn't transcribe.
- **Meilisearch**, the official release.
- **The backend** (`backend/app`), **the frontend** (built fresh), and the
  player half of the extension.

Python and Meilisearch are downloaded once into `build/cache/`, pinned to a
version, and refused if their checksum isn't the one their GitHub release
publishes. To move to newer ones, change `PYTHON` / `MEILI` at the top of the
script.

## Releasing it

`.github/workflows/release.yml` builds the app on GitHub's Apple Silicon
runners and publishes it as a release whenever what goes inside the app
(`desktop/`, `backend/app`, `frontend/`, the player half of `extension/`)
changes on `main`; run it from the Actions tab to release by hand. Releases are
named by the day, `mac-v2026.12.17`, then `mac-v2026.12.17.2` for a second
that day.

Nothing is published until every test has passed: the backend, frontend, sync
and browser suites on Linux (`ci.yml`), then the desktop tests and the smoke run
against the app as built, on the Mac that built it. Run by hand on a branch, the
workflow does all of that and stops before publishing.

GitHub sometimes has no Mac free and gives the job up after 15 minutes.
`retry-release.yml` then runs it again until one is, for up to 12 tries; a
release that failed for any other reason is left alone.
`bash .github/retry-release.sh <run id> --check` says which it was.

The release gets `yt-feed-<day>.dmg`, the install steps in `.github/release-notes.md`, and
the commits since the last release.

## Updates

The app updates itself from these releases (`updates.js`). Half a minute after
it opens, and every six hours, it reads the newest release's `latest-mac.json`.
If that's newer and signed with the release key, it downloads the zipped app
beside it, checks it against the signed size and SHA-256 and with `codesign`,
and says it's ready: a notification, and **Restart to Update** in the menu-bar
menu. Otherwise it installs when you quit. The menu also has **Check for
Updates…**. A copy that can't replace itself (still in the disk image, or in a
folder you can't write to) offers the download instead.

**Going back.** The version an update replaces is kept in `updates/previous`,
and **Settings → Go back to …** restarts as it; if a new version can't start,
the app offers the same. The library stays as it is, so an older version has to
be able to open what a newer one leaves: schema changes only add columns, with a
default (`backend/app/database.py`). The version you went back from isn't
installed again unless you ask for it. The next one is.

The release key is made once, by the repository's owner:

```bash
node desktop/scripts/update-key.mjs
```

That saves its private half as the `MAC_UPDATE_KEY` secret, straight through
`gh secret set`, and its public half as `desktop/update-key.pem`, which is
committed and built into the app. A release made without the secret has no
`latest-mac.json`, and installed copies stay where they are. Replacing the key
strands every installed copy: they trust only the key they were built with.

Apple's own updater (Squirrel, behind `electron-updater`) only installs apps
signed with a paid Developer ID, which this one isn't. An update the app
downloads itself isn't quarantined, so it opens without **Open Anyway**.

## Installing it

Download the `.dmg` from the
[latest release](https://github.com/yun-cheng/yt-feed/releases/latest), or build
it as above. Open the `.dmg` and drag **YT Feed** to Applications. Then install the browser
extension as `extension/README.md` describes. With the app running, its buttons
on youtube.com reach the app with nothing to set up, and "open in YT Feed"
opens videos in it. Chrome asks once whether youtube.com may open YT Feed.

**The first time it opens**, macOS says it can't check the app for malicious
software. That's because the app is signed only *ad hoc*, not with an Apple
Developer ID, and isn't notarized; that needs a paid Apple Developer account. On
your own Mac, an app you built yourself opens without the warning. A copy
someone downloads needs **System Settings → Privacy & Security → Open Anyway**,
once.

**Optional, from Homebrew:** `ffmpeg` (`brew install ffmpeg`). Downloads need it
to join YouTube's separate video and audio into one file (without it, a download
falls back to the best single file, usually lower quality), and local folders
use it for poster frames. The app finds Homebrew's copy itself. YouTube's
player challenge needs a JavaScript runtime, and the app provides its own: it
runs its own binary as Node, so Homebrew's `deno` isn't needed.

**Keys.** The app reads no `.env`. The OpenRouter key (translation) and a
Google OAuth client (importing subscriptions) go in **Settings → Services**.

## Bringing your data over

To move from the app run from the repository (or another Mac's data folder)
into the Mac app:

```bash
cd desktop
node scripts/import-data.mjs            # the repository's data/
node scripts/import-data.mjs /path/to/data
```

Quit the Mac app first. The import refuses to run while the app is running, or
to overwrite data the app already has. It copies and never moves: the database
(through SQLite's backup, so the old app may still be running), the session key,
`config/` (the YouTube sign-in is in there), downloads, chat replays and poster
frames. It doesn't copy the search index, because the app rebuilds that from the
database on its next start (about 10 seconds for 190,000 videos). It also lists
the key names your `backend/.env` sets, as a reminder of what to enter in
Settings. With one account, the window is that account without signing in.

## Running it from the repository

```bash
cd frontend && npm run build      # the window shows the built frontend
cd ../desktop && npm install
npm start
```

It runs the repository's backend (`backend/.venv`) and `bin/meilisearch`, or a
`meilisearch` on your PATH. Without Meilisearch, search returns nothing and
everything else works.

## How it fits together

- **The window** loads `http://localhost:47800`, which the backend serves,
  frontend included. Not a `file://` page: YouTube's player won't load in a page
  without a real web origin.
- **The services** (`services.js`) listen on `127.0.0.1` only: the backend on
  47800 and Meilisearch on 47801. The port is fixed so the extension can find
  the app; `YTFEED_PORT` moves both.
- **First launch** makes whoever opened the app its owner. A fresh backend is
  unclaimed until someone presents the setup token it writes into its data
  folder. Nobody else can reach a backend on `127.0.0.1`, so the app presents
  the token itself, from inside the window, so the window is signed in too.
- **Then the welcome screen**, until the app is connected to a sync server:
  the address (this project's own server by default), **Sign in with Google**,
  or a sync key for someone running their own. The server lets in only the
  emails its owner added on the Admin page. Once connected it never shows
  again. `SYNC_REQUIRED=0` skips it, as the smoke run does.
- **Windows and tabs** are the app's own, in the title bar as in Chrome
  (`main.js`, the strip in `tabstrip.*`, its rules in `tabs.js`). **⌘T** or
  the strip's **+** opens a tab, **⌘N** a window, **⌘W** closes the tab,
  **⇧⌘T** reopens the last tab or window closed, **⌘1–8** pick a tab and
  **⌘9** the last, **⇧⌘[** and **⇧⌘]** (or **⌃⇥**) step through them, and
  **⌘[** and **⌘]** go back and forward. Drag a tab along the strip to move
  it, onto another window's strip to move it there, or off any strip into a
  window of its own; its page goes with it, video and all. A middle click
  closes a tab, a right-click has its menu (Duplicate, Mute, Move Tab to New
  Window, Close Other Tabs). A link to a page of the app opened anew
  (⌘-click, a middle click, shift-click, or the right-click menu's Open Link
  in New Tab / Window) gets a tab beside the page it came from, or a window.
  **All tabs at a glance:** the strip's grid button, **⇧⌘\\**, or holding
  **⌘** on its own for a moment shows every window's tabs as cards over the
  page (the frontend's `/tab-overview`, asking through `ytfeedApp.tabOverview`;
  only that page gets answers). A video's tab is its feed card, any other a
  picture of the page as last seen. Click a card to go to that tab, in
  whichever window, or press the key on its corner (1, 2… for the window
  you're in, q, w… for the next, then a, s… and z, x…); close one from its ×; drag one along its window, into
  another window's section, or onto New window. Esc, a click beside the
  cards, or ⌘ held again goes back.
  As in Chrome, a tab remembers the tab it was opened from: links opened
  behind line up after their page in the order opened, and closing one shows
  the next of them, then the page it came from (⌘T's tab goes back to the
  tab you were in). Going to an unrelated tab forgets this.
  So does a link to a YouTube video or channel, such as a card's: it opens
  the app's own page for it (`links.js`), and the right-click menu still has
  Open Link in Browser. Any other link off the app opens in your browser. A tab opened behind the one
  you're in loads its page but holds its video until you come to it (the page
  asks through `ytfeedApp.whenShown`). The windows and tabs come back on the
  next launch (`browser/tabs.json`), each window's shown tab loaded and the
  rest when you come to them.
- **Closing the last window** keeps the app in the menu bar, so scans carry on
  and the window comes back at once, as it was. **Quit** stops both services first. A process a
  crashed run left behind is stopped on the next launch (its pid is in `run/`).
- **A service that stops by itself is started again** (`keepRunning` in
  `services.js`), waiting longer each time; the pages stay as they were and say
  they're reconnecting. Five stops in ten minutes and the window says so
  instead, naming the log. A page whose own process dies is loaded again. This is
  also how a restored backup goes in: the backend stops, and starts on it.
- **The player** gets what the extension's player half does in a browser,
  built in (`player.js`): at launch the app makes a small extension of its own
  from `extension/embed.css`, `embed-boost.js` and `embed-quality.js` (one copy of
  each, shared with the browser extension) plus the flag that tells the app they're
  there, and loads it into the window. Electron runs its content scripts as
  Chrome would, at document start in YouTube's frames. The window also lets a
  video start with sound without a click, which a browser allows only after
  one, so a video opened from YouTube doesn't start muted.
- **`ytfeed://` links and `/api/desktop/open`** are how the browser extension
  opens a video here (`links.js`): `ytfeed://watch/<id>?t=<seconds>` opens that
  video in a new tab and brings the app forward, and one that starts the app
  waits for it. When the app is already running, the backend also serves
  `POST /api/desktop/open` on `127.0.0.1` (forwarding with a per-launch token to
  the Electron process), letting the extension open YouTube video links from any
  website directly. Links opened in the browser from inside the app (*Open on
  YouTube*, *Open Link in Browser*) are tagged `#ytfeed-web` so they stay in
  Chrome. The backend runs with `YTFEED_DESKTOP=1`, which its `/api/health`
  reports, and that is how the extension recognises the Mac app.
- **YouTube's player challenge** needs yt-dlp to run a script, which needs a
  JavaScript runtime. The app writes `run/node`, a shim that runs the app's own
  binary as Node (`ELECTRON_RUN_AS_NODE`), and hands it to the backend as
  `YTDLP_NODE_PATH`. Homebrew's `deno` is still tried first if it's there.
- **The packaged Python** runs with `-I -B`: nothing from this Mac's own Python
  setup reaches it, and it writes no bytecode into the app, which would break
  the signature. The build compiled everything already.
- **Links off the app** (YouTube, a channel's site, Google's sign-in page) open in
  your usual browser.

## Where it keeps things

`~/Library/Application Support/YT Feed/`, or `YTFEED_HOME` if set:

| Folder | Holds |
|---|---|
| `data/` | the backend's data folder: the database, its backups, downloads, keys, the search index |
| `logs/` | `backend.log` and `meili.log`, each line with its time, and the last five runs' beside each (`.1` is the latest) |
| `run/` | pid files while it runs, and the player extension made at launch |
| `updates/` | an update waiting to install, and the version before this one |
| `browser/` | the windows' own cookies and caches, and the tabs to bring back (`tabs.json`) |

It reads no `.env` and adopts nothing from the repository's `backend/config/`,
so a copy run from the repository starts as clean as an installed one.

## Tests

```bash
npm test          # the services and the built-in player extension
npm run smoke     # the real app, in a temp folder on port 47850, hidden and muted
npm run smoke:packaged   # the same, against dist/mac-arm64/YT Feed.app (npm run dist first)
npm run smoke -- --no-youtube   # without playing a YouTube video, as the release does
```

The smoke run checks a first launch (opens on the feed, set up and signed in;
it skips the welcome screen), a
watch page (plays with sound without a click, under the app's own bar with
YouTube's overlays hidden, and the volume script answers), that closing the
window keeps it serving, that Quit stops both services, that a second launch
opens onto the same install, that a `ytfeed://` link opens its video in a new
tab while one naming none goes nowhere, that New Tab, New Window, a link opened
anew and Reopen Closed Tab each give a tab of the app's where they should, that
⌘1–9 and the next and previous tab pick the right one, that a tab moves between
windows and into its own with its page as it was (and, by the pointer on the
strip, along it and off it), that closing the last window puts it away and the
next tab brings it back, that the next launch brings back the windows and tabs,
and that yt-dlp's Node shim
runs. Its windows stay hidden, so dropping a tab on another window's strip was checked by hand. Against the packaged
app it also checks that the backend and search are the app's own copies, and
sends a `ytfeed://` link through macOS itself (`open`), the way Chrome does.
