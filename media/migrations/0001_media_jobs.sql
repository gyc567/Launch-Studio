CREATE TABLE IF NOT EXISTS starter_media_jobs (
  id TEXT PRIMARY KEY,
  task_id TEXT UNIQUE,
  account_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  units INTEGER NOT NULL CHECK (units > 0),
  details TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, task_key)
);
CREATE INDEX IF NOT EXISTS starter_media_due ON starter_media_jobs (next_at)
  WHERE status IN ('reserving', 'queued', 'processing', 'needs_review', 'settling', 'releasing');
CREATE INDEX IF NOT EXISTS starter_media_history ON starter_media_jobs (account_id, created_at DESC, id DESC);
