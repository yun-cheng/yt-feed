# YT Feed for Mac

The app as a Mac app: one window, with the app's own backend and Meilisearch
running behind it on this Mac. Each person runs their own copy with their own
feed, so there is no server to keep online, YouTube sees a home connection, and
Google sign-in works (Google allows an `http` sign-in only on `localhost`).

Work in progress, in stages:

1. **App shell**: the window, the services behind it, a data folder of its
   own, the menu-bar icon. Runs from the repository.
2. **The player**: YouTube's overlays hidden and the volume boost, built in
   rather than from the extension; sound without a click.
3. **The extension**: its youtube.com buttons reach the app, and "open in YT
   Feed" opens videos in it through `ytfeed://` links.
4. Packaging: a `.dmg` with Python, Meilisearch and the built frontend inside.

## Running it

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
- **Closing the window** keeps the app in the menu bar, so scans carry on and
  the window comes back at once. **Quit** stops both services first. A process a
  crashed run left behind is stopped on the next launch (its pid is in `run/`).
- **The player** gets what the extension's player half does in a browser,
  built in (`player.js`): at launch the app makes a small extension of its own
  from `extension/embed.css` and `extension/embed-boost.js` (one copy of each,
  shared with the browser extension) plus the flag that tells the app they're
  there, and loads it into the window. Electron runs its content scripts as
  Chrome would, at document start in YouTube's frames. The window also lets a
  video start with sound without a click, which a browser allows only after
  one, so a video opened from YouTube doesn't start muted.
- **`ytfeed://` links** are how the browser extension opens a video here
  (`links.js`): `ytfeed://watch/<id>?t=<seconds>` brings the window forward on
  that video, and one that starts the app waits for it. A link can only name a
  watch page. macOS routes the scheme only to an app whose Info.plist declares
  it, so from the browser this works once the app is packaged (stage 4); the
  smoke run sends the same event directly. The backend runs with
  `YTFEED_DESKTOP=1`, which its `/api/health` reports, and that is how the
  extension tells the Mac app from the app in a browser tab.
- **Links off the app** (YouTube, a channel's site, Google's sign-in page) open in
  your usual browser.

## Where it keeps things

`~/Library/Application Support/YT Feed/`, or `YTFEED_HOME` if set:

| Folder | Holds |
|---|---|
| `data/` | the backend's data folder: the database, downloads, keys, the search index |
| `logs/` | `backend.log` and `meili.log`, with the previous run's beside each as `.1` |
| `run/` | pid files while it runs, and the player extension made at launch |
| `browser/` | the window's own cookies and caches |

It reads no `.env` and adopts nothing from the repository's `backend/config/`,
so a copy run from the repository starts as clean as an installed one.

## Tests

```bash
npm test          # the services and the built-in player extension
npm run smoke     # the real app, in a temp folder on port 47850, hidden and muted
```

The smoke run checks a first launch (opens on the feed, set up and signed in), a
watch page (plays with sound without a click, under the app's own bar with
YouTube's overlays hidden, and the volume boost answers), that closing the
window keeps it serving, that Quit stops both services, that a second launch
opens onto the same install, and that a `ytfeed://` link opens its video while
one naming none goes nowhere.
