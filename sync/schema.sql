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
