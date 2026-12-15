-- Forward migration 0007 (Cloudflare D1 foreign_keys=ON safe):
-- 1) Adds persistent starter_users.email_verified via ALTER TABLE (zero touch on starter_users or its ON DELETE CASCADE children).
-- 2) Adds starter_admin_credit_adjustments.request_id via ALTER TABLE + partial UNIQUE index (preserves all existing rows).
-- 3) Keeps starter_payment_events strictly 4-column for backward compatibility with legacy 748c0d2 / 3f4ed4d code
--    (structured event details live in starter_payment_event_details added in 0008).
-- 4) Rebuilds starter_orders, starter_tasks, starter_credit_ledger and their direct/indirect child tables
--    strictly in topological leaf-to-parent DROP order and parent-to-leaf CREATE/INSERT order so PRAGMA foreign_keys = ON
--    holds at every single statement on Cloudflare D1.
-- 5) Reclassifies legacy colliding-prefix ledger rows (action='admin_adjust' without matching adjustment ref_id)
--    back to 'spend' with an immutable audit record in starter_admin_audit.
-- 6) Installs atomic DB-level concurrency guards (further hardened and converged in 0008).
-- Note: Temporary snapshot tables intentionally omit the "starter_" prefix so deployment schema verification
-- only tracks production tables.

-- 1. Add email_verified to starter_users without dropping or recreating starter_users.
-- Default is strictly 0 across all fresh and upgraded paths (A/B/C/D); legacy pre-0007 verified accounts are backfilled to 1 below.
ALTER TABLE starter_users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1));

UPDATE starter_users
   SET email_verified = 1
 WHERE login_hash NOT LIKE 'deleted:%'
   AND login_hash NOT LIKE 'merged:%'
   AND NOT (
     login_hash <> 'starter-local-preview-user'
     AND login_hash NOT LIKE 'google:%'
     AND EXISTS (SELECT 1 FROM starter_password_credentials p WHERE p.user_id = starter_users.id)
     AND NOT EXISTS (SELECT 1 FROM starter_identities i WHERE i.user_id = starter_users.id)
     AND NOT EXISTS (SELECT 1 FROM starter_email_verifications v WHERE v.user_id = starter_users.id AND v.consumed_by IS NOT NULL)
   );

-- 2. Add idempotent request_id to starter_admin_credit_adjustments without dropping existing rows.
ALTER TABLE starter_admin_credit_adjustments ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS starter_admin_adjust_request_uidx
  ON starter_admin_credit_adjustments(request_id) WHERE request_id IS NOT NULL;

-- 3. Drop dependent views and triggers before topological rebuild of billing/ledger/task tables.
DROP VIEW IF EXISTS starter_batch_balance;
DROP TRIGGER IF EXISTS starter_allocate_task;
DROP TRIGGER IF EXISTS starter_finish_task;
DROP TRIGGER IF EXISTS starter_grant_batch;
DROP TRIGGER IF EXISTS starter_reclaim_batch;
DROP TRIGGER IF EXISTS starter_guard_user_delete_insert;
DROP TRIGGER IF EXISTS starter_guard_user_delete_update;
DROP TRIGGER IF EXISTS starter_guard_deleted_charge;
DROP TRIGGER IF EXISTS starter_guard_deleted_batch;
DROP TRIGGER IF EXISTS starter_guard_deleted_order_activation;
DROP TRIGGER IF EXISTS starter_guard_overlapping_charge_period;
DROP TRIGGER IF EXISTS starter_guard_overlapping_sub_period;

-- 5. Copy all 9 billing/ledger/task tables into unconstrained staging snapshots.
CREATE TABLE _mig0007_orders AS
SELECT
  id, account_id, buyer_id, request_key, provider, environment, sku, product_ref,
  kind, units, feature, minor_amount, currency, allow_discount, status, created,
  checkout_ref, checkout_lock, checkout_locked_until, checkout_url, customer_ref,
  subscription_ref, subscription_status, subscription_checked
FROM starter_orders;

CREATE TABLE _mig0007_tasks AS
SELECT
  id, account_id, actor, task_key, input_hash, units, state, created,
  completed, lease_token, lease_until
FROM starter_tasks;

CREATE TABLE _mig0007_charges AS
SELECT
  id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount,
  currency, period_start, period_end, feature, units, subscription_ref, refunded
FROM starter_charges;

CREATE TABLE _mig0007_billing_reviews AS
SELECT provider, environment, event_ref, order_id, reason, created
FROM starter_billing_reviews;

CREATE TABLE _mig0007_subscription_periods AS
SELECT order_id, subscription_ref, cycle_ref, starts, expires
FROM starter_subscription_periods;

CREATE TABLE _mig0007_dodo_portal AS
SELECT order_id
FROM starter_dodo_portal_authorizations;

CREATE TABLE _mig0007_credit_batches AS
SELECT id, account_id, units, starts, expires, revoked
FROM starter_credit_batches;

CREATE TABLE _mig0007_holds AS
SELECT task_id, batch_id, units
FROM starter_holds;

CREATE TABLE _mig0007_credit_ledger AS
SELECT batch_id, task_id, action, units, created
FROM starter_credit_ledger;

-- 6. Drop tables strictly in topological leaf-to-parent order (100% legal under PRAGMA foreign_keys = ON).
DROP TABLE starter_credit_ledger;
DROP TABLE starter_holds;
DROP TABLE starter_credit_batches;
DROP TABLE starter_dodo_portal_authorizations;
DROP TABLE starter_subscription_periods;
DROP TABLE starter_billing_reviews;
DROP TABLE starter_charges;
DROP TABLE starter_tasks;
DROP TABLE starter_orders;

-- 7. Recreate tables strictly in topological parent-to-leaf order with relaxed CHECKs and structured task_kind.
CREATE TABLE IF NOT EXISTS starter_orders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  buyer_id TEXT NOT NULL REFERENCES starter_users(id),
  request_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 2 AND 32),
  environment TEXT NOT NULL CHECK (environment IN ('test', 'live')),
  sku TEXT NOT NULL,
  product_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pack', 'feature', 'subscription')),
  units INTEGER NOT NULL CHECK (units >= 0),
  feature TEXT,
  minor_amount INTEGER NOT NULL CHECK (minor_amount >= 0),
  currency TEXT NOT NULL,
  allow_discount INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'failed', 'refunded')),
  created INTEGER NOT NULL,
  checkout_ref TEXT,
  checkout_lock TEXT,
  checkout_locked_until INTEGER,
  checkout_url TEXT,
  customer_ref TEXT,
  subscription_ref TEXT,
  subscription_status TEXT,
  subscription_checked INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account_id, request_key),
  UNIQUE (provider, environment, checkout_ref),
  UNIQUE (provider, environment, subscription_ref)
);

CREATE TABLE IF NOT EXISTS starter_tasks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  actor TEXT NOT NULL REFERENCES starter_users(id),
  task_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  units INTEGER NOT NULL CHECK (units >= 0),
  state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'spent', 'released')),
  created INTEGER NOT NULL,
  completed INTEGER,
  lease_token TEXT,
  lease_until INTEGER,
  task_kind TEXT NOT NULL DEFAULT 'usage' CHECK (task_kind IN ('usage', 'admin_adjust')),
  UNIQUE (account_id, task_key)
);

CREATE TABLE IF NOT EXISTS starter_charges (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES starter_orders(id),
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  payment_ref TEXT NOT NULL,
  cycle_ref TEXT NOT NULL,
  minor_amount INTEGER NOT NULL CHECK (minor_amount >= 0),
  currency TEXT NOT NULL,
  period_start INTEGER,
  period_end INTEGER,
  feature TEXT,
  units INTEGER NOT NULL CHECK (units >= 0),
  subscription_ref TEXT,
  refunded INTEGER NOT NULL DEFAULT 0 CHECK (refunded IN (0, 1)),
  UNIQUE (provider, environment, payment_ref),
  UNIQUE (order_id, cycle_ref)
);

CREATE TABLE IF NOT EXISTS starter_billing_reviews (
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  event_ref TEXT NOT NULL,
  order_id TEXT REFERENCES starter_orders(id),
  reason TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (provider, environment, event_ref)
);

CREATE TABLE IF NOT EXISTS starter_subscription_periods (
  order_id TEXT NOT NULL REFERENCES starter_orders(id),
  subscription_ref TEXT NOT NULL,
  cycle_ref TEXT NOT NULL,
  starts INTEGER NOT NULL,
  expires INTEGER NOT NULL CHECK (expires > starts),
  PRIMARY KEY (order_id, subscription_ref, cycle_ref)
);

CREATE TABLE IF NOT EXISTS starter_dodo_portal_authorizations (
  order_id TEXT PRIMARY KEY REFERENCES starter_orders(id)
);

CREATE TABLE IF NOT EXISTS starter_credit_batches (
  id TEXT PRIMARY KEY REFERENCES starter_charges(id),
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  units INTEGER NOT NULL CHECK (units > 0),
  starts INTEGER NOT NULL,
  expires INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);

CREATE TABLE IF NOT EXISTS starter_holds (
  task_id TEXT NOT NULL REFERENCES starter_tasks(id),
  batch_id TEXT NOT NULL REFERENCES starter_credit_batches(id),
  units INTEGER NOT NULL CHECK (units > 0),
  PRIMARY KEY (task_id, batch_id)
);

CREATE TABLE IF NOT EXISTS starter_credit_ledger (
  batch_id TEXT NOT NULL REFERENCES starter_credit_batches(id),
  task_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (action IN ('grant', 'hold', 'spend', 'release', 'reclaim', 'admin_adjust')),
  units INTEGER NOT NULL CHECK (units >= 0),
  created INTEGER NOT NULL,
  PRIMARY KEY (batch_id, task_id, action)
);

-- 8. Restore all rows strictly in topological parent-to-leaf order (triggers are still dropped so no duplicate side effects occur).
INSERT INTO starter_orders(
  id, account_id, buyer_id, request_key, provider, environment, sku, product_ref,
  kind, units, feature, minor_amount, currency, allow_discount, status, created,
  checkout_ref, checkout_lock, checkout_locked_until, checkout_url, customer_ref,
  subscription_ref, subscription_status, subscription_checked
)
SELECT
  id, account_id, buyer_id, request_key, provider, environment, sku, product_ref,
  kind, units, feature, minor_amount, currency, allow_discount, status, created,
  checkout_ref, checkout_lock, checkout_locked_until, checkout_url, customer_ref,
  subscription_ref, subscription_status, subscription_checked
FROM _mig0007_orders;

INSERT INTO starter_tasks(
  id, account_id, actor, task_key, input_hash, units, state, created,
  completed, lease_token, lease_until, task_kind
)
SELECT
  t.id, t.account_id, t.actor, t.task_key, t.input_hash, t.units, t.state, t.created,
  t.completed, t.lease_token, t.lease_until,
  CASE
    WHEN t.task_key LIKE 'admin-adjust-%'
      AND EXISTS (SELECT 1 FROM starter_admin_credit_adjustments a WHERE a.ref_id = t.id)
    THEN 'admin_adjust'
    ELSE 'usage'
  END
FROM _mig0007_tasks t;

INSERT INTO starter_charges(
  id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount,
  currency, period_start, period_end, feature, units, subscription_ref, refunded
)
SELECT
  id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount,
  currency, period_start, period_end, feature, units, subscription_ref, refunded
FROM _mig0007_charges;

INSERT INTO starter_billing_reviews(provider, environment, event_ref, order_id, reason, created)
SELECT provider, environment, event_ref, order_id, reason, created
FROM _mig0007_billing_reviews;

INSERT INTO starter_subscription_periods(order_id, subscription_ref, cycle_ref, starts, expires)
SELECT order_id, subscription_ref, cycle_ref, starts, expires
FROM _mig0007_subscription_periods;

INSERT INTO starter_dodo_portal_authorizations(order_id)
SELECT order_id
FROM _mig0007_dodo_portal;

INSERT INTO starter_credit_batches(id, account_id, units, starts, expires, revoked)
SELECT id, account_id, units, starts, expires, revoked
FROM _mig0007_credit_batches;

INSERT INTO starter_holds(task_id, batch_id, units)
SELECT task_id, batch_id, units
FROM _mig0007_holds;

-- Reclassify legacy colliding-prefix task ledger entries (action='admin_adjust' with no adjustment record) to 'spend' (I5),
-- and record an immutable audit trail entry for every reclassified row.
INSERT OR IGNORE INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
SELECT
  'mig0007-reclassify-' || l.batch_id || '-' || l.task_id,
  'system:migration-0007',
  'ledger_reclassify',
  'task',
  l.task_id,
  json_object('batchId', l.batch_id, 'fromAction', 'admin_adjust', 'toAction', 'spend', 'units', l.units),
  unixepoch()
FROM _mig0007_credit_ledger l
WHERE l.action = 'admin_adjust'
  AND l.task_id <> ''
  AND NOT EXISTS (SELECT 1 FROM starter_admin_credit_adjustments a WHERE a.ref_id = l.task_id);

INSERT INTO starter_credit_ledger(batch_id, task_id, action, units, created)
SELECT
  l.batch_id,
  l.task_id,
  CASE
    WHEN l.action = 'admin_adjust'
      AND l.task_id <> ''
      AND NOT EXISTS (SELECT 1 FROM starter_admin_credit_adjustments a WHERE a.ref_id = l.task_id)
    THEN 'spend'
    ELSE l.action
  END,
  l.units,
  l.created
FROM _mig0007_credit_ledger l;

-- 9. Clean up staging snapshot tables.
DROP TABLE _mig0007_credit_ledger;
DROP TABLE _mig0007_holds;
DROP TABLE _mig0007_credit_batches;
DROP TABLE _mig0007_dodo_portal;
DROP TABLE _mig0007_subscription_periods;
DROP TABLE _mig0007_billing_reviews;
DROP TABLE _mig0007_charges;
DROP TABLE _mig0007_tasks;
DROP TABLE _mig0007_orders;

-- 10. Recreate all indexes on rebuilt tables plus single-owner uniqueness guard (NI2).
CREATE INDEX IF NOT EXISTS starter_credit_account ON starter_credit_batches(account_id, starts, expires);
CREATE INDEX IF NOT EXISTS starter_holds_batch ON starter_holds(batch_id);
CREATE INDEX IF NOT EXISTS starter_order_history ON starter_orders(account_id, environment, created DESC);
CREATE INDEX IF NOT EXISTS starter_orders_buyer ON starter_orders(buyer_id, created DESC);
CREATE INDEX IF NOT EXISTS starter_tasks_actor ON starter_tasks(actor, created DESC);
CREATE UNIQUE INDEX IF NOT EXISTS starter_account_single_owner
  ON starter_members(account_id) WHERE role = 'owner';

-- 11. Recreate ledger view and triggers to guarantee identical schema across upgraded and fresh databases.
CREATE VIEW IF NOT EXISTS starter_batch_balance AS
  SELECT b.*,
    b.units - COALESCE(SUM(CASE WHEN t.state IN ('spent', 'held') THEN h.units ELSE 0 END), 0) AS available,
    COALESCE(SUM(CASE WHEN t.state = 'spent' THEN h.units ELSE 0 END), 0) AS spent,
    COALESCE(SUM(CASE WHEN t.state = 'held' THEN h.units ELSE 0 END), 0) AS held
  FROM starter_credit_batches b
  LEFT JOIN starter_holds h ON h.batch_id = b.id
  LEFT JOIN starter_tasks t ON t.id = h.task_id
  GROUP BY b.id;

CREATE TRIGGER IF NOT EXISTS starter_allocate_task
AFTER INSERT ON starter_tasks WHEN NEW.units > 0
BEGIN
  INSERT INTO starter_holds(task_id, batch_id, units)
  SELECT NEW.id, id, MIN(available, NEW.units - prior) FROM (
    SELECT id, available, COALESCE(SUM(available) OVER (
      ORDER BY expires IS NULL, expires, starts, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ), 0) AS prior
    FROM starter_batch_balance
    WHERE account_id = NEW.account_id AND revoked = 0 AND starts <= NEW.created
      AND (expires IS NULL OR expires > NEW.created) AND available > 0
      AND NOT EXISTS (SELECT 1 FROM starter_charges c JOIN starter_orders o ON o.id = c.order_id
        WHERE c.id = starter_batch_balance.id AND (o.subscription_status IN ('paused', 'ended')
          OR (o.kind = 'subscription' AND c.subscription_ref IS NOT o.subscription_ref)))
  ) WHERE prior < NEW.units;
  SELECT CASE WHEN COALESCE((SELECT SUM(units) FROM starter_holds WHERE task_id = NEW.id), 0) <> NEW.units
    THEN RAISE(ABORT, 'starter_insufficient_credits') END;
  INSERT INTO starter_credit_ledger(batch_id, task_id, action, units, created)
  SELECT batch_id, task_id, 'hold', units, NEW.created FROM starter_holds WHERE task_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS starter_finish_task
AFTER UPDATE OF state ON starter_tasks WHEN OLD.state = 'held' AND NEW.state <> 'held'
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, task_id, action, units, created)
  SELECT h.batch_id, h.task_id,
    CASE
      WHEN NEW.state = 'spent' AND NEW.task_kind = 'admin_adjust' THEN 'admin_adjust'
      WHEN NEW.state = 'spent' THEN 'spend'
      ELSE 'release'
    END,
    h.units, NEW.completed
    FROM starter_holds h
    JOIN starter_credit_batches b ON b.id = h.batch_id
   WHERE h.task_id = NEW.id AND (NEW.state = 'spent' OR b.revoked = 0);
END;

CREATE TRIGGER IF NOT EXISTS starter_grant_batch
AFTER INSERT ON starter_credit_batches
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, action, units, created)
  SELECT NEW.id,
    CASE WHEN EXISTS (SELECT 1 FROM starter_charges c WHERE c.id = NEW.id AND c.provider = 'admin')
      THEN 'admin_adjust' ELSE 'grant' END,
    NEW.units, unixepoch();
END;

CREATE TRIGGER IF NOT EXISTS starter_reclaim_batch
AFTER UPDATE OF refunded ON starter_charges WHEN NEW.refunded = 1 AND OLD.refunded = 0
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, action, units, created)
  SELECT id, 'reclaim', available + held, unixepoch() FROM starter_batch_balance WHERE id = NEW.id;
  UPDATE starter_credit_batches SET revoked = 1 WHERE id = NEW.id;
  -- Release tasks still waiting on this batch. A settled task remains auditable.
  UPDATE starter_tasks SET state = 'released', completed = unixepoch()
   WHERE state = 'held' AND id IN (SELECT task_id FROM starter_holds WHERE batch_id = NEW.id);
END;

-- 12. Atomic DB-level guards for B2 (deletion vs payment/subscription race) and NI3 (overlapping subscription periods).
CREATE TRIGGER IF NOT EXISTS starter_guard_user_delete_insert
BEFORE INSERT ON starter_user_status WHEN NEW.deleted_at IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_members m
    JOIN starter_accounts a ON a.id = m.account_id
    WHERE m.user_id = NEW.user_id AND a.kind = 'team'
  ) THEN RAISE(ABORT, 'team_membership_active') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_orders o
    JOIN starter_accounts a ON a.id = o.account_id
    WHERE a.personal_user = NEW.user_id AND o.kind = 'subscription'
      AND (
        o.subscription_status IN ('active', 'past_due', 'paused', 'trialing', 'canceling', 'pending_cancel')
        OR (o.subscription_status IS NULL AND (o.status = 'paid' OR o.subscription_ref IS NOT NULL))
        OR (o.subscription_status IS NOT NULL AND o.subscription_status <> 'ended')
      )
  ) THEN RAISE(ABORT, 'active_subscription_exists') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_user_delete_update
BEFORE UPDATE OF deleted_at ON starter_user_status WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_members m
    JOIN starter_accounts a ON a.id = m.account_id
    WHERE m.user_id = NEW.user_id AND a.kind = 'team'
  ) THEN RAISE(ABORT, 'team_membership_active') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_orders o
    JOIN starter_accounts a ON a.id = o.account_id
    WHERE a.personal_user = NEW.user_id AND o.kind = 'subscription'
      AND (
        o.subscription_status IN ('active', 'past_due', 'paused', 'trialing', 'canceling', 'pending_cancel')
        OR (o.subscription_status IS NULL AND (o.status = 'paid' OR o.subscription_ref IS NOT NULL))
        OR (o.subscription_status IS NOT NULL AND o.subscription_status <> 'ended')
      )
  ) THEN RAISE(ABORT, 'active_subscription_exists') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_deleted_charge
BEFORE INSERT ON starter_charges
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_orders o
      JOIN starter_accounts a ON a.id = o.account_id
      LEFT JOIN starter_users u ON u.id = a.personal_user
      LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
     WHERE o.id = NEW.order_id
       AND a.kind = 'personal'
       AND (st.deleted_at IS NOT NULL OR u.id IS NULL OR u.login_hash LIKE 'deleted:%')
  ) THEN RAISE(ABORT, 'deleted_account_payment') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_deleted_batch
BEFORE INSERT ON starter_credit_batches
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_accounts a
      LEFT JOIN starter_users u ON u.id = a.personal_user
      LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
     WHERE a.id = NEW.account_id
       AND a.kind = 'personal'
       AND (st.deleted_at IS NOT NULL OR u.id IS NULL OR u.login_hash LIKE 'deleted:%')
  ) THEN RAISE(ABORT, 'deleted_account_payment') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_deleted_order_activation
BEFORE UPDATE ON starter_orders
WHEN (NEW.status = 'paid' AND OLD.status <> 'paid')
  OR (NEW.kind = 'subscription' AND NEW.subscription_status IS NOT NULL AND NEW.subscription_status <> 'ended'
      AND (OLD.subscription_status IS NULL OR OLD.subscription_status <> NEW.subscription_status))
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_accounts a
      LEFT JOIN starter_users u ON u.id = a.personal_user
      LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
     WHERE a.id = NEW.account_id
       AND a.kind = 'personal'
       AND (st.deleted_at IS NOT NULL OR u.id IS NULL OR u.login_hash LIKE 'deleted:%')
  ) THEN RAISE(ABORT, 'deleted_account_payment') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_overlapping_charge_period
BEFORE INSERT ON starter_charges
WHEN NEW.subscription_ref IS NOT NULL AND NEW.period_start IS NOT NULL AND NEW.period_end IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_charges c
    LEFT JOIN starter_subscription_periods p
      ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
    WHERE c.order_id = NEW.order_id
      AND c.subscription_ref = NEW.subscription_ref
      AND c.refunded = 0
      AND c.payment_ref <> NEW.payment_ref
      AND COALESCE(c.period_start, p.starts) IS NOT NULL
      AND COALESCE(c.period_end, p.expires) IS NOT NULL
      AND COALESCE(c.period_start, p.starts) < NEW.period_end
      AND COALESCE(c.period_end, p.expires) > NEW.period_start
  ) THEN RAISE(ABORT, 'overlapping_subscription_period') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_overlapping_sub_period
BEFORE INSERT ON starter_subscription_periods
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_subscription_periods p
    LEFT JOIN starter_charges c
      ON c.order_id = p.order_id AND c.subscription_ref = p.subscription_ref AND c.cycle_ref = p.cycle_ref
    WHERE p.order_id = NEW.order_id
      AND p.subscription_ref = NEW.subscription_ref
      AND p.cycle_ref <> NEW.cycle_ref
      AND COALESCE(c.refunded, 0) = 0
      AND p.starts < NEW.expires
      AND p.expires > NEW.starts
  ) THEN RAISE(ABORT, 'overlapping_subscription_period') END;
END;
