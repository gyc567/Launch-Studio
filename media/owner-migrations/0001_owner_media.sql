CREATE TABLE IF NOT EXISTS starter_media_owner_sessions (
  login_hash TEXT PRIMARY KEY,
  session_hash TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS starter_media_owner_run (
  task_id TEXT NOT NULL UNIQUE,
  task_key TEXT PRIMARY KEY,
  input_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('held', 'spent', 'released'))
);

CREATE UNIQUE INDEX IF NOT EXISTS starter_media_owner_one_held
  ON starter_media_owner_run(state) WHERE state = 'held';
