-- Per-caller memory. id is HMAC-SHA256(HASH_SALT, caller number); the number is never stored.
CREATE TABLE IF NOT EXISTS callers (
  id TEXT PRIMARY KEY,
  name TEXT,
  chapter INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  facts TEXT NOT NULL DEFAULT '[]',
  keepsakes TEXT NOT NULL DEFAULT '[]',
  last_summary TEXT,
  last_call_at INTEGER,
  created_at INTEGER NOT NULL
);

-- Daily counters for caps: calls, calls:<caller>, neurons (tenths).
CREATE TABLE IF NOT EXISTS usage (
  day TEXT NOT NULL,
  key TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);
