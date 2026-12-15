-- The existing four-column token table stays authoritative for authentication.
-- Separate random IDs avoid using even a fragment of a credential as a handle.
CREATE TABLE IF NOT EXISTS starter_key_history (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  token_hash TEXT UNIQUE,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  label TEXT,
  permission TEXT NOT NULL DEFAULT 'media' CHECK (permission IN ('read','media')),
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  last_used INTEGER,
  revoked INTEGER
);
CREATE INDEX IF NOT EXISTS starter_key_owner ON starter_key_history(account_id, user_id, created DESC, id DESC);

-- Previously issued tokens have a fixed seven-day lifetime.
INSERT OR IGNORE INTO starter_key_history(token_hash, user_id, account_id, created, expires)
  SELECT token_hash, user_id, account_id, expires - 604800, expires FROM starter_agent_tokens;

CREATE TRIGGER IF NOT EXISTS starter_key_created AFTER INSERT ON starter_agent_tokens
BEGIN
  INSERT INTO starter_key_history(token_hash, user_id, account_id, created, expires)
    VALUES (NEW.token_hash, NEW.user_id, NEW.account_id, unixepoch(), NEW.expires);
END;
CREATE TRIGGER IF NOT EXISTS starter_key_revoked AFTER DELETE ON starter_agent_tokens
BEGIN
  UPDATE starter_key_history SET token_hash = NULL, revoked = unixepoch() WHERE token_hash = OLD.token_hash;
END;

-- Removing the file reference and recording a pending purge happen together.
-- No media table or bucket is required at installation time.
CREATE TABLE IF NOT EXISTS starter_file_purges (
  account_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  asset TEXT NOT NULL,
  object_key TEXT NOT NULL,
  PRIMARY KEY(account_id, task_id, asset)
);
CREATE INDEX IF NOT EXISTS starter_orders_buyer ON starter_orders(buyer_id, created DESC);
CREATE INDEX IF NOT EXISTS starter_tasks_actor ON starter_tasks(actor, created DESC);
CREATE INDEX IF NOT EXISTS starter_members_user ON starter_members(user_id, account_id);
