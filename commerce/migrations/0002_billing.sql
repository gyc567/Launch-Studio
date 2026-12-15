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
CREATE TABLE IF NOT EXISTS starter_payment_events (
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  event_ref TEXT NOT NULL,
  received INTEGER NOT NULL,
  PRIMARY KEY (provider, environment, event_ref)
);
CREATE TABLE IF NOT EXISTS starter_refunds (
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  refund_ref TEXT NOT NULL,
  payment_ref TEXT NOT NULL,
  amount INTEGER,
  currency TEXT,
  full_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (full_confirmed IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('review', 'applied')),
  created INTEGER NOT NULL,
  PRIMARY KEY (provider, environment, refund_ref)
);
CREATE INDEX IF NOT EXISTS starter_refunds_payment ON starter_refunds(provider, environment, payment_ref);
CREATE TABLE IF NOT EXISTS starter_billing_reviews (
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  event_ref TEXT NOT NULL,
  order_id TEXT REFERENCES starter_orders(id),
  reason TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (provider, environment, event_ref)
);

CREATE TABLE IF NOT EXISTS starter_credit_batches (
  id TEXT PRIMARY KEY REFERENCES starter_charges(id),
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  units INTEGER NOT NULL CHECK (units > 0),
  starts INTEGER NOT NULL,
  expires INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);
CREATE INDEX IF NOT EXISTS starter_credit_account ON starter_credit_batches(account_id, starts, expires);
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
CREATE TABLE IF NOT EXISTS starter_holds (
  task_id TEXT NOT NULL REFERENCES starter_tasks(id),
  batch_id TEXT NOT NULL REFERENCES starter_credit_batches(id),
  units INTEGER NOT NULL CHECK (units > 0),
  PRIMARY KEY (task_id, batch_id)
);
CREATE INDEX IF NOT EXISTS starter_holds_batch ON starter_holds(batch_id);
CREATE TABLE IF NOT EXISTS starter_credit_ledger (
  batch_id TEXT NOT NULL REFERENCES starter_credit_batches(id),
  task_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (action IN ('grant', 'hold', 'spend', 'release', 'reclaim', 'admin_adjust')),
  units INTEGER NOT NULL CHECK (units >= 0),
  created INTEGER NOT NULL,
  PRIMARY KEY (batch_id, task_id, action)
);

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

CREATE TABLE IF NOT EXISTS starter_subscription_periods (
  order_id TEXT NOT NULL REFERENCES starter_orders(id),
  subscription_ref TEXT NOT NULL,
  cycle_ref TEXT NOT NULL,
  starts INTEGER NOT NULL,
  expires INTEGER NOT NULL CHECK (expires > starts),
  PRIMARY KEY (order_id, subscription_ref, cycle_ref)
);
