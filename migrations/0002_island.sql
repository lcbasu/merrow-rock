-- The shared island: anonymous world events that callers cause and the NEXT callers hear about.
-- Only a fixed set of event kinds and a count are stored: never a name, number, caller key or
-- anything a caller said.
CREATE TABLE IF NOT EXISTS island_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS island_events_at ON island_events (at);
