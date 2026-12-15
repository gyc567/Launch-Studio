CREATE TABLE IF NOT EXISTS starter_marketing_waitlist (
  email_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'waitlist',
  locale TEXT NOT NULL DEFAULT 'en',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_marketing_waitlist_created
  ON starter_marketing_waitlist (created_at DESC);
