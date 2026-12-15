-- Shared atomic fixed-window rate-limit counter table for D1 (`RATE_LIMIT_DB`).
-- Apply with:
--   pnpm exec cf d1 migrations apply "$STARTER_RATE_LIMIT_DB_ID" --dir migrations --table starter_rate_limit_migrations

CREATE TABLE IF NOT EXISTS starter_rate_limits (
  rate_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (rate_key, window_start)
);

CREATE INDEX IF NOT EXISTS idx_starter_rate_limits_expires
  ON starter_rate_limits (expires_at);
