-- Recreate ledger triggers so pre-existing databases also receive the cross-batch refund fix
-- and support traceable admin credit adjustments.
DROP TRIGGER IF EXISTS starter_finish_task;
CREATE TRIGGER IF NOT EXISTS starter_finish_task
AFTER UPDATE OF state ON starter_tasks WHEN OLD.state = 'held' AND NEW.state <> 'held'
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, task_id, action, units, created)
  SELECT h.batch_id, h.task_id,
    CASE
      WHEN NEW.state = 'spent' AND NEW.task_key LIKE 'admin-adjust-%' THEN 'admin_adjust'
      WHEN NEW.state = 'spent' THEN 'spend'
      ELSE 'release'
    END,
    h.units, NEW.completed
    FROM starter_holds h
    JOIN starter_credit_batches b ON b.id = h.batch_id
   WHERE h.task_id = NEW.id AND (NEW.state = 'spent' OR b.revoked = 0);
END;

DROP TRIGGER IF EXISTS starter_grant_batch;
CREATE TRIGGER IF NOT EXISTS starter_grant_batch
AFTER INSERT ON starter_credit_batches
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, action, units, created)
  SELECT NEW.id,
    CASE WHEN EXISTS (SELECT 1 FROM starter_charges c WHERE c.id = NEW.id AND c.provider = 'admin')
      THEN 'admin_adjust' ELSE 'grant' END,
    NEW.units, unixepoch();
END;

-- Optional email + password credentials (PBKDF2-SHA256 with random per-user salt).
CREATE TABLE IF NOT EXISTS starter_password_credentials (
  user_id TEXT PRIMARY KEY REFERENCES starter_users(id) ON DELETE CASCADE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  iterations INTEGER NOT NULL CHECK (iterations >= 100000),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS starter_password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES starter_users(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL,
  consumed_by TEXT
);
CREATE INDEX IF NOT EXISTS starter_password_resets_expiry ON starter_password_resets(expires);

-- Verified external OAuth identity links (never auto-merged without verified ownership).
CREATE TABLE IF NOT EXISTS starter_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  subject_hash TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES starter_users(id) ON DELETE CASCADE,
  email_hash TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject_hash),
  UNIQUE (provider, user_id)
);

CREATE TABLE IF NOT EXISTS starter_email_verifications (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES starter_users(id) ON DELETE CASCADE,
  email_hash TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('bind_google', 'verify_email')),
  expires INTEGER NOT NULL,
  consumed_by TEXT
);
CREATE INDEX IF NOT EXISTS starter_email_verifications_expiry ON starter_email_verifications(expires);

-- Account suspension and self-service deletion status (keeps starter_users schema backward-compatible).
CREATE TABLE IF NOT EXISTS starter_user_status (
  user_id TEXT PRIMARY KEY REFERENCES starter_users(id) ON DELETE CASCADE,
  banned_at INTEGER,
  banned_until INTEGER,
  ban_reason TEXT,
  deleted_at INTEGER
);

-- Immutable owner audit trail and review resolution records.
CREATE TABLE IF NOT EXISTS starter_admin_audit (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  detail TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS starter_admin_audit_created ON starter_admin_audit(created DESC);

CREATE TABLE IF NOT EXISTS starter_admin_credit_adjustments (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  action TEXT NOT NULL DEFAULT 'admin_adjust' CHECK (action = 'admin_adjust'),
  delta INTEGER NOT NULL CHECK (delta <> 0),
  balance_before INTEGER NOT NULL CHECK (balance_before >= 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS starter_admin_adjustments_account ON starter_admin_credit_adjustments(account_id, created DESC);

CREATE TABLE IF NOT EXISTS starter_review_resolutions (
  kind TEXT NOT NULL CHECK (kind IN ('refund', 'exception')),
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  ref TEXT NOT NULL,
  resolved_by TEXT NOT NULL,
  note TEXT NOT NULL,
  resolved_at INTEGER NOT NULL,
  PRIMARY KEY (kind, provider, environment, ref)
);
