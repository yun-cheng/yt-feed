-- YT Feed sync: the newest version of each synced row, per account.
--
-- An account is one person, whichever Macs they use. `key_hash` is the SHA-256
-- of their sync key; the key itself is never stored.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

-- One row per (account, table, row key). `data` is the row as JSON, `updated_at`
-- when a Mac changed it (ms; the newer change wins), `deleted` a tombstone, and
-- `seq` the order changes reached the server in, which is what a Mac pulls by.
CREATE TABLE IF NOT EXISTS rows (
  account TEXT NOT NULL,
  tbl TEXT NOT NULL,
  row_key TEXT NOT NULL,
  data TEXT,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account, tbl, row_key)
);
CREATE INDEX IF NOT EXISTS rows_by_seq ON rows (account, seq);

-- Sharing your AI key (OpenRouter, a Worker secret) with an account: whether it
-- may, and how much it may spend a month, in US dollars.
CREATE TABLE IF NOT EXISTS ai_access (
  account TEXT PRIMARY KEY,
  allowed INTEGER NOT NULL DEFAULT 0,
  cap_usd REAL NOT NULL DEFAULT 0
);

-- What each account spent, by month (UTC, 'YYYY-MM'), as OpenRouter priced it.
CREATE TABLE IF NOT EXISTS ai_usage (
  account TEXT NOT NULL,
  month TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account, month)
);

-- The people you've shared with by email: signing in with Google as one of
-- these is what lets a friend's app in (no key to send them). Lowercase.
CREATE TABLE IF NOT EXISTS emails (
  email TEXT PRIMARY KEY,
  account TEXT NOT NULL UNIQUE
);

-- A key per Mac that signed in with Google, so a second Mac doesn't sign the
-- first one out. SHA-256 only, like accounts.key_hash.
CREATE TABLE IF NOT EXISTS keys (
  hash TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS keys_by_account ON keys (account);

-- A Google sign-in under way, for ten minutes at most. `challenge` is the
-- SHA-256 of a secret only the app that started it holds, which it must show
-- to collect the key: someone who only saw the sign-in link gets nothing.
CREATE TABLE IF NOT EXISTS logins (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL UNIQUE,
  challenge TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  account TEXT,
  email TEXT,
  refused INTEGER NOT NULL DEFAULT 0
);

-- Channel packs: each channel's video list, compressed, shared by every
-- account on this server (a channel's videos are the same for everyone, and
-- public). A new Mac takes a channel's history from here instead of fetching
-- it from YouTube. `videos` is how many the uploading Mac held; a pack is
-- replaced only by one at least as large. The pack itself is in parts of at
-- most 1MB (a D1 row holds 2MB).
CREATE TABLE IF NOT EXISTS packs (
  channel_id TEXT PRIMARY KEY,
  videos INTEGER NOT NULL,
  parts INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  account TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pack_parts (
  channel_id TEXT NOT NULL,
  part INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (channel_id, part)
);

-- A Mac connecting its person's YouTube account (Connect YouTube). The same
-- Google page and callback as signing in, asking instead to read YouTube; the
-- one-hour access token Google sends back waits here until that account's Mac
-- collects it, then is deleted. No refresh token is asked for or kept.
CREATE TABLE IF NOT EXISTS youtube_links (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL UNIQUE,
  account TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  token TEXT,
  expires_at INTEGER,
  refused TEXT
);
