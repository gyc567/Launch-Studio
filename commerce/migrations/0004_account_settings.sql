-- Keep the original identity/session rows compatible with existing installations.
CREATE TABLE IF NOT EXISTS starter_preferences (
  user_id TEXT PRIMARY KEY REFERENCES starter_users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL CHECK(length(display_name) <= 60),
  low_balance INTEGER NOT NULL CHECK(low_balance IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS starter_session_details (
  token_hash TEXT PRIMARY KEY REFERENCES starter_sessions(token_hash) ON DELETE CASCADE,
  public_id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
  started INTEGER,
  browser TEXT
);
CREATE INDEX IF NOT EXISTS starter_session_expiry ON starter_sessions(expires);
CREATE INDEX IF NOT EXISTS starter_active_sessions ON starter_sessions(user_id, expires);
CREATE TRIGGER IF NOT EXISTS starter_session_created AFTER INSERT ON starter_sessions
BEGIN
  INSERT INTO starter_session_details(token_hash, started) VALUES(NEW.token_hash, unixepoch());
END;
INSERT OR IGNORE INTO starter_session_details(token_hash) SELECT token_hash FROM starter_sessions;

CREATE TABLE IF NOT EXISTS starter_oauth_requests (
  state_hash TEXT PRIMARY KEY,
  binding_hash TEXT NOT NULL,
  expires INTEGER NOT NULL,
  language TEXT NOT NULL,
  destination TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS starter_oauth_expiry ON starter_oauth_requests(expires);
CREATE INDEX IF NOT EXISTS starter_order_history ON starter_orders(account_id, environment, created DESC);
