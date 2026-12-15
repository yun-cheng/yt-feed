# YT Feed sync

Keeps your own YT Feed data the same on each of your Macs: channels and their
groups and tags, watch history and positions, Watch Later, playlists, bookmarks,
notes, loops, presets, settings, imported videos, Ask answers (summaries
included) and caption translations. The feed itself (every video of every
channel) and the search index stay out: each Mac scans YouTube on its own and
keeps working offline.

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

4. Make an account for each person (you included). Each prints a sync key,
   once:

   ```bash
   npm run account -- "Zeke"
   ```

5. On each Mac, in YT Feed's **Settings → Connections**, enter the address as
   **Sync server** and the key as **Sync key**. **Test** says whose account the
   key is; the line under it says how syncing is going.

Turn on the Mac with the data first and let it sync, then the other one. A Mac
that already holds the same data (copied with the import script) is fine too:
rows that are the same on both arrive once, not twice.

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
