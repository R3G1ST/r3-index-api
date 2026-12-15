CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  login TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS states (
  state TEXT PRIMARY KEY,
  redirect TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS queue (
  repo TEXT PRIMARY KEY,
  queued_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions (created_at);
CREATE INDEX IF NOT EXISTS idx_queue_queued ON queue (queued_at);

CREATE TABLE IF NOT EXISTS translations (
  hash TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  translated TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
