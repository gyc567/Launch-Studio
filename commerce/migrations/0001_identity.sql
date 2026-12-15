CREATE TABLE IF NOT EXISTS starter_users (
  id TEXT PRIMARY KEY,
  login_hash TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS starter_accounts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'team')),
  personal_user TEXT UNIQUE REFERENCES starter_users(id),
  CHECK ((kind = 'personal') = (personal_user IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS starter_members (
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  user_id TEXT NOT NULL REFERENCES starter_users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  PRIMARY KEY (account_id, user_id)
);
CREATE TABLE IF NOT EXISTS starter_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES starter_users(id),
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  revision INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS starter_agent_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES starter_users(id),
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS starter_login_links (
  token_hash TEXT PRIMARY KEY,
  login_hash TEXT NOT NULL,
  expires INTEGER NOT NULL,
  consumed_by TEXT
);
CREATE TABLE IF NOT EXISTS starter_login_rate (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS starter_team_invites (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  login_hash TEXT NOT NULL,
  expires INTEGER NOT NULL,
  consumed_by TEXT
);
CREATE TABLE IF NOT EXISTS starter_environment (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  origin TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('test', 'live'))
);

CREATE TRIGGER IF NOT EXISTS starter_member_removed
AFTER DELETE ON starter_members
BEGIN
  UPDATE starter_sessions
     SET account_id = (SELECT id FROM starter_accounts WHERE personal_user = OLD.user_id),
         revision = revision + 1
   WHERE user_id = OLD.user_id AND account_id = OLD.account_id;
  DELETE FROM starter_agent_tokens WHERE user_id = OLD.user_id AND account_id = OLD.account_id;
END;
