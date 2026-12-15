-- Forward migration 0008 (Cloudflare D1 foreign_keys=ON safe, zero PRAGMA foreign_keys = OFF):
-- Converges all upgrade paths (fresh 0001..0008, legacy f711fd3 0001..0002 -> 0008,
-- legacy 748c0d2 0001..0006 -> 0007..0008, and legacy 3f4ed4d 0001..0007 -> 0008):
-- 1) Keeps starter_payment_events strictly 4-column and adds starter_payment_event_details.
-- 2) Adds starter_pending_renewals for atomic ended-subscription payment vs deletion exclusivity (B2).
-- 3) Adds starter_active_service_windows as the single authoritative overlapping-period guard (NI3/I1).
-- 4) Rebuilds starter_charges (+ dependent batch/hold/ledger tables in topological leaf-to-parent order)
--    to replace static UNIQUE(order_id, cycle_ref) with partial UNIQUE WHERE refunded = 0 AND cycle_ref IS NOT NULL,
--    enabling same-window post-refund recharge while preserving refund history & payment_ref idempotency.
-- 5) Idempotently reclassifies any remaining legacy colliding-prefix ledger rows (from 3f4ed4d 0007 databases).
-- 6) Ensures starter_account_single_owner unique index exists on all paths.
-- 7) Installs atomic concurrency triggers (deletion/pending renewals, active service windows, deleted task settle)
--    and DB-enforced audit log immutability triggers on starter_admin_audit & starter_admin_credit_adjustments (I5).

-- 1. Drop dependent views and triggers before topological rebuild.
DROP VIEW IF EXISTS starter_batch_balance;
DROP TRIGGER IF EXISTS starter_allocate_task;
DROP TRIGGER IF EXISTS starter_finish_task;
DROP TRIGGER IF EXISTS starter_grant_batch;
DROP TRIGGER IF EXISTS starter_reclaim_batch;
DROP TRIGGER IF EXISTS starter_guard_batch_revise_in_use;
DROP TRIGGER IF EXISTS starter_guard_user_delete_insert;
DROP TRIGGER IF EXISTS starter_guard_user_delete_update;
DROP TRIGGER IF EXISTS starter_guard_deleted_charge;
DROP TRIGGER IF EXISTS starter_guard_order_cas;
DROP TRIGGER IF EXISTS starter_guard_charge_on_ended_order;
DROP TRIGGER IF EXISTS starter_guard_deleted_batch;
DROP TRIGGER IF EXISTS starter_guard_deleted_order_activation;
DROP TRIGGER IF EXISTS starter_guard_activate_unconsumed_pending;
DROP TRIGGER IF EXISTS starter_guard_deleted_pending_renewal;
DROP TRIGGER IF EXISTS starter_guard_early_refund_pending_arrived;
DROP TRIGGER IF EXISTS starter_guard_overlapping_charge_period;
DROP TRIGGER IF EXISTS starter_guard_overlapping_sub_period;
DROP TRIGGER IF EXISTS starter_guard_active_window_insert;
DROP TRIGGER IF EXISTS starter_guard_active_window_update;
DROP TRIGGER IF EXISTS starter_guard_deleted_task_settle;
DROP TRIGGER IF EXISTS starter_guard_admin_audit_no_update;
DROP TRIGGER IF EXISTS starter_guard_admin_audit_no_delete;
DROP TRIGGER IF EXISTS starter_guard_credit_adjust_no_update;
DROP TRIGGER IF EXISTS starter_guard_credit_adjust_no_delete;

-- 2. Idempotently fix any legacy task_kind rows from 3f4ed4d 0007 databases,
--    track the exact event_ref that last advanced starter_orders.subscription_checked,
--    add monotonic per-order optimistic-lock revision for serializable CAS updates,
--    and track business-time observed_at (Unix ms) on starter_subscription_periods for LWW monotonicity.
ALTER TABLE starter_orders ADD COLUMN subscription_checked_event_ref TEXT;
ALTER TABLE starter_orders ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE starter_subscription_periods ADD COLUMN observed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE starter_subscription_periods ADD COLUMN source_event_ref TEXT;
ALTER TABLE starter_subscription_periods ADD COLUMN conflict_event_ref TEXT;
ALTER TABLE starter_subscription_periods ADD COLUMN conflict_details TEXT;

UPDATE starter_tasks
   SET task_kind = 'usage'
 WHERE task_kind = 'admin_adjust'
   AND NOT EXISTS (SELECT 1 FROM starter_admin_credit_adjustments a WHERE a.ref_id = starter_tasks.id);

-- 3. Snapshot starter_charges and its dependent tables into unconstrained temporary tables.
CREATE TABLE _mig0008_charges AS
SELECT
  id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount,
  currency, period_start, period_end, feature, units, subscription_ref, refunded
FROM starter_charges;

CREATE TABLE _mig0008_credit_batches AS
SELECT id, account_id, units, starts, expires, revoked
FROM starter_credit_batches;

CREATE TABLE _mig0008_holds AS
SELECT task_id, batch_id, units
FROM starter_holds;

CREATE TABLE _mig0008_credit_ledger AS
SELECT batch_id, task_id, action, units, created
FROM starter_credit_ledger;

-- 4. Drop in strict leaf-to-parent order (legal under PRAGMA foreign_keys = ON).
DROP TABLE IF EXISTS starter_active_service_windows;
DROP TABLE starter_credit_ledger;
DROP TABLE starter_holds;
DROP TABLE starter_credit_batches;
DROP TABLE starter_charges;

-- 5. Recreate in strict parent-to-leaf order: starter_charges keeps UNIQUE(provider, environment, payment_ref)
--    and replaces static UNIQUE(order_id, cycle_ref) with partial unique index WHERE refunded = 0.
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
  UNIQUE (provider, environment, payment_ref)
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

-- 6. Restore rows parent-to-leaf and idempotently reclassify any remaining legacy admin_adjust rows.
INSERT INTO starter_charges(
  id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount,
  currency, period_start, period_end, feature, units, subscription_ref, refunded
)
SELECT
  id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount,
  currency, period_start, period_end, feature, units, subscription_ref, refunded
FROM _mig0008_charges;

INSERT INTO starter_credit_batches(id, account_id, units, starts, expires, revoked)
SELECT id, account_id, units, starts, expires, revoked
FROM _mig0008_credit_batches;

INSERT INTO starter_holds(task_id, batch_id, units)
SELECT task_id, batch_id, units
FROM _mig0008_holds;

INSERT OR IGNORE INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
SELECT
  'mig0007-reclassify-' || l.batch_id || '-' || l.task_id,
  'system:migration-0008',
  'ledger_reclassify',
  'task',
  l.task_id,
  json_object('batchId', l.batch_id, 'fromAction', 'admin_adjust', 'toAction', 'spend', 'units', l.units),
  unixepoch()
FROM _mig0008_credit_ledger l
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
FROM _mig0008_credit_ledger l;

-- 7. Drop temporary snapshots.
DROP TABLE _mig0008_credit_ledger;
DROP TABLE _mig0008_holds;
DROP TABLE _mig0008_credit_batches;
DROP TABLE _mig0008_charges;

-- 8. Indexes including active-only cycle uniqueness, request_id idempotency, and single-owner enforcement.
CREATE INDEX IF NOT EXISTS starter_credit_account ON starter_credit_batches(account_id, starts, expires);
CREATE INDEX IF NOT EXISTS starter_holds_batch ON starter_holds(batch_id);
CREATE UNIQUE INDEX IF NOT EXISTS starter_admin_adjust_request_uidx
  ON starter_admin_credit_adjustments(request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS starter_account_single_owner
  ON starter_members(account_id) WHERE role = 'owner';
CREATE UNIQUE INDEX IF NOT EXISTS starter_charges_active_cycle_unique
  ON starter_charges(order_id, cycle_ref) WHERE refunded = 0 AND cycle_ref IS NOT NULL;

-- 9. New production tables: event details, pending renewals, and unified active service windows.
CREATE TABLE IF NOT EXISTS starter_payment_event_details (
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  event_ref TEXT NOT NULL,
  details TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (provider, environment, event_ref),
  FOREIGN KEY (provider, environment, event_ref) REFERENCES starter_payment_events(provider, environment, event_ref) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS starter_pending_renewals (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES starter_orders(id),
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  payment_ref TEXT NOT NULL,
  event_ref TEXT NOT NULL,
  cycle_ref TEXT NOT NULL,
  starts_at INTEGER,
  expires_at INTEGER,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits >= 0),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'resolved', 'review')),
  claimed_event_ref TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE (provider, environment, payment_ref),
  FOREIGN KEY (provider, environment, event_ref) REFERENCES starter_payment_events(provider, environment, event_ref) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS starter_pending_renewals_order_status
  ON starter_pending_renewals(order_id, status);

CREATE TABLE IF NOT EXISTS starter_early_refunds (
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  payment_ref TEXT NOT NULL,
  refund_ref TEXT NOT NULL,
  order_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL,
  event_ref TEXT NOT NULL,
  matched_at INTEGER,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (provider, environment, payment_ref)
);

CREATE TABLE IF NOT EXISTS starter_active_service_windows (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES starter_orders(id),
  charge_id TEXT NOT NULL UNIQUE REFERENCES starter_charges(id),
  cycle_ref TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > starts_at),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'refunded', 'disputed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS starter_active_service_windows_order_status
  ON starter_active_service_windows(order_id, status, starts_at, expires_at);

-- Install active-window overlap guards BEFORE backfilling legacy subscription charges so even
-- direct raw migration execution refuses overlapping unrefunded legacy periods atomically.
CREATE TRIGGER IF NOT EXISTS starter_guard_active_window_insert
BEFORE INSERT ON starter_active_service_windows WHEN NEW.status = 'active'
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_active_service_windows w
     WHERE w.order_id = NEW.order_id
       AND w.status = 'active'
       AND w.id <> NEW.id
       AND NEW.starts_at < w.expires_at
       AND w.starts_at < NEW.expires_at
  ) THEN RAISE(ABORT, 'overlapping_service_period') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_active_window_update
BEFORE UPDATE ON starter_active_service_windows WHEN NEW.status = 'active'
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_active_service_windows w
     WHERE w.order_id = NEW.order_id
       AND w.status = 'active'
       AND w.id <> NEW.id
       AND NEW.starts_at < w.expires_at
       AND w.starts_at < NEW.expires_at
  ) THEN RAISE(ABORT, 'overlapping_service_period') END;
END;

-- Backfill existing subscription charges into starter_active_service_windows idempotently.
INSERT OR IGNORE INTO starter_active_service_windows(
  id, order_id, charge_id, cycle_ref, starts_at, expires_at, status, created_at
)
SELECT
  c.id,
  c.order_id,
  c.id,
  c.cycle_ref,
  COALESCE(c.period_start, p.starts),
  COALESCE(c.period_end, p.expires),
  CASE WHEN c.refunded = 1 THEN 'refunded' ELSE 'active' END,
  unixepoch()
FROM starter_charges c
JOIN starter_orders o ON o.id = c.order_id
LEFT JOIN starter_subscription_periods p
  ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
WHERE o.kind = 'subscription'
  AND COALESCE(c.period_start, p.starts) IS NOT NULL
  AND COALESCE(c.period_end, p.expires) IS NOT NULL
  AND COALESCE(c.period_end, p.expires) > COALESCE(c.period_start, p.starts);

-- 10. Recreate ledger view and core triggers (including active-window refund sync, disputed-window freeze,
--     and atomic batch revision guard against concurrent reservation/settlement).
CREATE VIEW IF NOT EXISTS starter_batch_balance AS
  SELECT b.*,
    CASE
      WHEN EXISTS (
        SELECT 1
          FROM starter_active_service_windows w
         WHERE w.charge_id = b.id
           AND w.status = 'disputed'
      ) OR EXISTS (
        SELECT 1
          FROM starter_charges c
          JOIN starter_subscription_periods p
            ON p.order_id = c.order_id
           AND p.subscription_ref = c.subscription_ref
           AND p.cycle_ref = c.cycle_ref
         WHERE c.id = b.id
           AND p.conflict_event_ref IS NOT NULL
      ) THEN 0
      ELSE b.units - COALESCE(SUM(CASE WHEN t.state IN ('spent', 'held') THEN h.units ELSE 0 END), 0)
    END AS available,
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
      AND NOT EXISTS (SELECT 1 FROM starter_active_service_windows w
        WHERE w.charge_id = starter_batch_balance.id AND w.status = 'disputed')
      AND NOT EXISTS (SELECT 1 FROM starter_charges c JOIN starter_subscription_periods p
        ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
        WHERE c.id = starter_batch_balance.id AND p.conflict_event_ref IS NOT NULL)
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
  SELECT id, 'reclaim', units - spent, unixepoch() FROM starter_batch_balance WHERE id = NEW.id;
  UPDATE starter_credit_batches SET revoked = 1 WHERE id = NEW.id;
  UPDATE starter_active_service_windows SET status = 'refunded'
   WHERE charge_id = NEW.id AND status IN ('active', 'disputed');
  UPDATE starter_tasks SET state = 'released', completed = unixepoch()
   WHERE state = 'held' AND id IN (SELECT task_id FROM starter_holds WHERE batch_id = NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_batch_revise_in_use
BEFORE UPDATE OF starts, expires ON starter_credit_batches
BEGIN
  SELECT CASE WHEN OLD.revoked <> 0
    OR EXISTS (
      SELECT 1
        FROM starter_holds h
        JOIN starter_tasks t ON t.id = h.task_id
       WHERE h.batch_id = OLD.id
         AND t.state IN ('spent', 'held')
    )
  THEN RAISE(ABORT, 'batch_in_use_cannot_revise') END;
END;

-- 11. Atomic DB-level guards:
--     a) B2: Self-deletion blocked by active/non-ended subscriptions OR pending renewals OR team membership.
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
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_pending_renewals pr
    JOIN starter_orders o ON o.id = pr.order_id
    JOIN starter_accounts a ON a.id = o.account_id
    WHERE a.personal_user = NEW.user_id AND pr.status = 'pending'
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
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM starter_pending_renewals pr
    JOIN starter_orders o ON o.id = pr.order_id
    JOIN starter_accounts a ON a.id = o.account_id
    WHERE a.personal_user = NEW.user_id AND pr.status = 'pending'
  ) THEN RAISE(ABORT, 'active_subscription_exists') END;
END;

--     b) B2 / R6-1: Per-order optimistic lock CAS and deleted-personal-account guards.
CREATE TRIGGER IF NOT EXISTS starter_guard_order_cas
BEFORE UPDATE OF revision ON starter_orders
WHEN NEW.revision != OLD.revision + 1
BEGIN
  SELECT RAISE(ABORT, 'order_revision_conflict');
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

CREATE TRIGGER IF NOT EXISTS starter_guard_charge_on_ended_order
BEFORE INSERT ON starter_charges
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_orders o
     WHERE o.id = NEW.order_id
       AND o.kind = 'subscription'
       AND o.subscription_status = 'ended'
  ) AND NOT EXISTS (
    SELECT 1
      FROM starter_charges c
     WHERE c.provider = NEW.provider
       AND c.environment = NEW.environment
       AND c.payment_ref = NEW.payment_ref
  ) THEN RAISE(ABORT, 'order_ended_during_payment') END;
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

CREATE TRIGGER IF NOT EXISTS starter_guard_activate_unconsumed_pending
BEFORE UPDATE ON starter_orders
WHEN NEW.kind = 'subscription' AND NEW.subscription_status = 'active'
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_pending_renewals pr
     WHERE pr.order_id = NEW.id
       AND pr.status = 'pending'
  ) THEN RAISE(ABORT, 'pending_renewal_unconsumed') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_deleted_pending_renewal
BEFORE INSERT ON starter_pending_renewals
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
  SELECT CASE WHEN NEW.status = 'pending' AND EXISTS (
    SELECT 1
      FROM starter_orders o
     WHERE o.id = NEW.order_id
       AND COALESCE(o.subscription_status, '') <> 'ended'
  ) THEN RAISE(ABORT, 'order_not_ended') END;
  SELECT CASE WHEN NEW.status = 'pending' AND EXISTS (
    SELECT 1
      FROM starter_early_refunds er
     WHERE er.provider = NEW.provider
       AND er.environment = NEW.environment
       AND er.payment_ref = NEW.payment_ref
       AND er.amount_minor = NEW.amount_minor
       AND er.currency = NEW.currency
       AND er.matched_at IS NULL
  ) THEN RAISE(ABORT, 'early_refund_exists') END;
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_early_refund_pending_arrived
BEFORE INSERT ON starter_early_refunds
WHEN NEW.matched_at IS NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_pending_renewals pr
     WHERE pr.provider = NEW.provider
       AND pr.environment = NEW.environment
       AND pr.payment_ref = NEW.payment_ref
       AND pr.status = 'pending'
  ) THEN RAISE(ABORT, 'pending_renewal_arrived') END;
END;

--     c) NI3 / I1: Active service window overlap guards are installed in section 9 prior to backfill.

--     d) I6: Atomic DB guard refusing usage task credit settlement for deleted personal accounts.
CREATE TRIGGER IF NOT EXISTS starter_guard_deleted_task_settle
BEFORE UPDATE OF state ON starter_tasks
WHEN OLD.state = 'held' AND NEW.state = 'spent' AND NEW.task_kind = 'usage'
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM starter_accounts a
      LEFT JOIN starter_users u ON u.id = a.personal_user
      LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
     WHERE a.id = NEW.account_id
       AND a.kind = 'personal'
       AND (st.deleted_at IS NOT NULL OR u.id IS NULL OR u.login_hash LIKE 'deleted:%')
  ) THEN RAISE(ABORT, 'account_deleted') END;
END;

-- 12. I5: DB-enforced immutability triggers on append-only audit tables (installed strictly AFTER data migrations).
CREATE TRIGGER IF NOT EXISTS starter_guard_admin_audit_no_update
BEFORE UPDATE ON starter_admin_audit
BEGIN
  SELECT RAISE(ABORT, 'audit_log_immutable');
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_admin_audit_no_delete
BEFORE DELETE ON starter_admin_audit
BEGIN
  SELECT RAISE(ABORT, 'audit_log_immutable');
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_credit_adjust_no_update
BEFORE UPDATE ON starter_admin_credit_adjustments
BEGIN
  SELECT RAISE(ABORT, 'audit_log_immutable');
END;

CREATE TRIGGER IF NOT EXISTS starter_guard_credit_adjust_no_delete
BEFORE DELETE ON starter_admin_credit_adjustments
BEGIN
  SELECT RAISE(ABORT, 'audit_log_immutable');
END;
