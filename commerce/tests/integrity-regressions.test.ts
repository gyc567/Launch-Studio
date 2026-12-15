import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { adminRoute } from '../../src/admin/route.ts'
import * as accounts from '../../src/commerce/accounts.ts'
import {
  applyEvent,
  deriveDisplayNewerCandidate,
  entitlements,
  extractQueuedPeriodEvents,
  paymentProof,
  resolvePeriodConflict,
  shouldQueueDuringPeriodConflict,
  type Order,
  type PaymentAdapter,
  type PaymentEvent,
} from '../../src/commerce/billing.ts'
import { CommerceError, now, token, type Database, type SqlValue } from '../../src/commerce/db.ts'
import { directory, MAX_NOTE_LENGTH } from '../../src/commerce/directory.ts'
import { resolveRequestedSku } from '../../src/commerce/offer-selection.ts'
import { chargeHistory } from '../../src/commerce/order-history.ts'
import { enforceRateLimit } from '../../src/commerce/rate-limit.ts'
import { availableCredits, creditUsageSummary, releaseTask, reserveTask, settleTask } from '../../src/commerce/tasks.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { serializeD1Batch, serializeD1Param } from '../local.mjs'
import { fixture, origin, request, seedIdentity, setting } from './fixture.ts'

const { createTeam, emailFingerprint, resolveAccount, switchAccount } = accounts

// Exact historical 0002_billing.sql snapshot from commit f711fd3 (strict provider/minor_amount/action CHECKs).
const LEGACY_F711FD3_0002_SQL = `
CREATE TABLE IF NOT EXISTS starter_orders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES starter_accounts(id),
  buyer_id TEXT NOT NULL REFERENCES starter_users(id),
  request_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('stripe', 'dodo', 'waffo')),
  environment TEXT NOT NULL CHECK (environment IN ('test', 'live')),
  sku TEXT NOT NULL,
  product_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pack', 'feature', 'subscription')),
  units INTEGER NOT NULL CHECK (units >= 0),
  feature TEXT,
  minor_amount INTEGER NOT NULL CHECK (minor_amount > 0),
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
  action TEXT NOT NULL CHECK (action IN ('grant', 'hold', 'spend', 'release', 'reclaim')),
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
  SELECT batch_id, task_id, CASE NEW.state WHEN 'spent' THEN 'spend' ELSE 'release' END, units, NEW.completed
    FROM starter_holds WHERE task_id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS starter_grant_batch
AFTER INSERT ON starter_credit_batches
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, action, units, created)
  VALUES (NEW.id, 'grant', NEW.units, unixepoch());
END;
CREATE TRIGGER IF NOT EXISTS starter_reclaim_batch
AFTER UPDATE OF refunded ON starter_charges WHEN NEW.refunded = 1 AND OLD.refunded = 0
BEGIN
  INSERT INTO starter_credit_ledger(batch_id, action, units, created)
  SELECT id, 'reclaim', available + held, unixepoch() FROM starter_batch_balance WHERE id = NEW.id;
  UPDATE starter_credit_batches SET revoked = 1 WHERE id = NEW.id;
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
`

function wrapSqlite(sqlite: DatabaseSync): Database {
  let transaction = Promise.resolve()
  return {
    prepare(query) {
      return {
        bind(...values: SqlValue[]) {
          const statement = sqlite.prepare(query)
          return {
            bind: () => { throw new Error('already_bound') },
            first: async <T>() => (statement.get(...values) ?? null) as T | null,
            all: async <T>() => ({ results: statement.all(...values) as T[] }),
            run: async () => ({ meta: { changes: Number(statement.run(...values).changes) } }),
          }
        },
        first: async () => { throw new Error('not_bound') },
        all: async () => { throw new Error('not_bound') },
        run: async () => { throw new Error('not_bound') },
      }
    },
    batch(statements) {
      const result = transaction.then(async () => {
        sqlite.exec('BEGIN')
        try {
          const results = []
          for (const statement of statements) results.push(await statement.run())
          sqlite.exec('COMMIT')
          return results
        } catch (error) {
          sqlite.exec('ROLLBACK')
          throw error
        }
      })
      transaction = result.then(() => undefined, () => undefined)
      return result
    },
  }
}

test('B1: legacy f711fd3 database upgraded through 0007 matches fresh schema 100%, conserves batches, and passes +/- adjustments & custom providers', async () => {
  const readMig = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')
  const upgraded = new DatabaseSync(':memory:')
  upgraded.exec('PRAGMA foreign_keys = ON')
  upgraded.exec(readMig('0001_identity.sql'))
  upgraded.exec(LEGACY_F711FD3_0002_SQL)
  upgraded.exec(readMig('0003_dodo_portal.sql'))
  upgraded.exec(readMig('0004_account_settings.sql'))
  upgraded.exec(readMig('0005_resources.sql'))
  upgraded.exec(readMig('0006_auth_and_audit.sql'))
  upgraded.prepare("INSERT INTO starter_environment VALUES (1, ?, 'test')").run(origin)

  const db = wrapSqlite(upgraded)
  const owner = await seedIdentity(upgraded, 'legacy-owner')
  const buyer = await seedIdentity(upgraded, 'legacy-buyer')
  const env = {
    COMMERCE_DB: db, COMMERCE_MODE: 'test', DEMO_MODE: 'false', COMMERCE_ORIGIN: origin,
    COMMERCE_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: 'owner@example.test',
  }
  upgraded.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
    .run((await emailFingerprint(env, 'owner@example.test'))!, owner.context.userId)
  upgraded.prepare('INSERT INTO starter_preferences(user_id, display_name, low_balance) VALUES (?, ?, 1)')
    .run(buyer.context.userId, 'Legacy Customer')

  // Seed a 60-credit paid batch under the legacy f711fd3 schema (plus a colliding-prefix task settled under pre-0006 triggers to test I5 migration!).
  upgraded.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
    VALUES ('ord-legacy', ?, ?, 'rk-legacy', 'stripe', 'test', 'pack60', 'price_60', 'pack', 60, 600, 'USD', 'paid', ?)`).run(buyer.context.accountId, buyer.context.userId, now() - 60)
  upgraded.exec(`
    INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('chg-legacy', 'ord-legacy', 'stripe', 'test', 'pay-legacy', 'one', 600, 'USD', 60);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
      SELECT 'chg-legacy', account_id, 60, unixepoch() - 60 FROM starter_orders WHERE id = 'ord-legacy';
    INSERT INTO starter_tasks(id, account_id, actor, task_key, input_hash, units, state, created)
      SELECT 'task-colliding', account_id, buyer_id, 'admin-adjust-user-work', '${'a'.repeat(64)}', 10, 'held', unixepoch() - 30 FROM starter_orders WHERE id = 'ord-legacy';
  `)

  const beforeBalance = upgraded.prepare('SELECT id, units, available, spent, held FROM starter_batch_balance').all()
  assert.equal((beforeBalance[0] as { available: number }).available, 50)

  // Apply 0007 and 0008 forward migrations with PRAGMA foreign_keys = ON enforced throughout.
  upgraded.exec(readMig('0007_integrity_and_verification.sql'))
  upgraded.exec(readMig('0008_consistency_and_hardening.sql'))
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal((upgraded.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1)

  // Verify exact batch conservation & CASCADE child preservation after upgrade.
  const afterBalance = upgraded.prepare('SELECT id, units, available, spent, held FROM starter_batch_balance').all()
  assert.deepEqual(afterBalance, beforeBalance)
  assert.equal((upgraded.prepare('SELECT display_name FROM starter_preferences WHERE user_id = ?').get(buyer.context.userId) as { display_name: string }).display_name, 'Legacy Customer')
  // Legacy non-password users are safely marked email_verified = 1.
  assert.equal((upgraded.prepare('SELECT email_verified FROM starter_users WHERE id = ?').get(owner.context.userId) as { email_verified: number }).email_verified, 1)
  // Legacy colliding-prefix task without matching adjustment row is classified as 'usage', NOT 'admin_adjust', and settles as 'spend'!
  assert.equal((upgraded.prepare("SELECT task_kind FROM starter_tasks WHERE id = 'task-colliding'").get() as { task_kind: string }).task_kind, 'usage')
  upgraded.exec("UPDATE starter_tasks SET state = 'spent', completed = unixepoch() WHERE id = 'task-colliding'")
  assert.equal((upgraded.prepare("SELECT action FROM starter_credit_ledger WHERE task_id = 'task-colliding' AND action <> 'hold'").get() as { action: string }).action, 'spend')

  // Compare complete schema object-by-object against a fresh 0001..0007 database.
  const fresh = fixture().sqlite
  const norm = (s: DatabaseSync) => s.prepare("SELECT type, name, tbl_name, replace(replace(sql, char(13), ''), '  ', ' ') AS sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
  assert.deepEqual(norm(upgraded), norm(fresh))

  // Verify +25 and -15 admin adjustments succeed cleanly on the upgraded legacy DB!
  const postAdjust = (payload: object) => directory(new Request(`${origin}/api/owner/directory/credits`, {
    method: 'POST',
    headers: { Cookie: owner.cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }), env, '', '')

  const plus = await postAdjust({ accountId: buyer.context.accountId, delta: 25, reason: 'Legacy upgrade +25', confirm: 'ADJUST_CREDITS', requestId: 'legacy-req-plus-001' })
  assert.equal(plus.status, 200)
  assert.deepEqual(await plus.json().then(d => ({ b: d.balanceBefore, a: d.balanceAfter })), { b: 50, a: 75 })

  const minus = await postAdjust({ accountId: buyer.context.accountId, delta: -15, reason: 'Legacy upgrade -15', confirm: 'ADJUST_CREDITS', requestId: 'legacy-req-minus-002' })
  assert.equal(minus.status, 200)
  assert.deepEqual(await minus.json().then(d => ({ b: d.balanceBefore, a: d.balanceAfter })), { b: 75, a: 60 })

  // Custom provider insert succeeds under relaxed CHECK.
  upgraded.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
    VALUES ('ord-custom', ?, ?, 'rk-custom', 'custompay', 'test', 'pack', 'item_1', 'pack', 10, 0, 'USD', 'paid', unixepoch())`)
    .run(buyer.context.accountId, buyer.context.userId)
  assert.equal((upgraded.prepare("SELECT provider FROM starter_orders WHERE id = 'ord-custom'").get() as { provider: string }).provider, 'custompay')

  // I5: Verify 748c0d2 (0001..0006 with admin_adjust CHECK) DB containing an already-settled colliding-prefix task
  // gets reclassified from action='admin_adjust' to action='spend' with an immutable audit trail entry!
  const r1Db = new DatabaseSync(':memory:')
  r1Db.exec('PRAGMA foreign_keys = ON')
  for (const m of ['0001_identity.sql', '0002_billing.sql', '0003_dodo_portal.sql', '0004_account_settings.sql', '0005_resources.sql', '0006_auth_and_audit.sql']) {
    r1Db.exec(readMig(m))
  }
  const r1User = await seedIdentity(r1Db, 'r1-i5')
  r1Db.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
    VALUES ('ord-r1', ?, ?, 'rk-r1', 'stripe', 'test', 'pack60', 'price_60', 'pack', 60, 600, 'USD', 'paid', unixepoch() - 60)`).run(r1User.context.accountId, r1User.context.userId)
  r1Db.exec(`
    INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('chg-r1', 'ord-r1', 'stripe', 'test', 'pay-r1', 'one', 600, 'USD', 60);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
      SELECT 'chg-r1', account_id, 60, unixepoch() - 60 FROM starter_orders WHERE id = 'ord-r1';
    INSERT INTO starter_tasks(id, account_id, actor, task_key, input_hash, units, state, created)
      SELECT 'task-r1-col', account_id, buyer_id, 'admin-adjust-user-work', '${'b'.repeat(64)}', 5, 'held', unixepoch() - 20 FROM starter_orders WHERE id = 'ord-r1';
    UPDATE starter_tasks SET state = 'spent', completed = unixepoch() - 10 WHERE id = 'task-r1-col';
  `)
  assert.equal((r1Db.prepare("SELECT action FROM starter_credit_ledger WHERE task_id = 'task-r1-col' AND action <> 'hold'").get() as { action: string }).action, 'admin_adjust')
  r1Db.exec(readMig('0007_integrity_and_verification.sql'))
  r1Db.exec(readMig('0008_consistency_and_hardening.sql'))
  assert.deepEqual(r1Db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal((r1Db.prepare("SELECT task_kind FROM starter_tasks WHERE id = 'task-r1-col'").get() as { task_kind: string }).task_kind, 'usage')
  assert.equal((r1Db.prepare("SELECT action FROM starter_credit_ledger WHERE task_id = 'task-r1-col' AND action <> 'hold'").get() as { action: string }).action, 'spend')
  const reclassAudit = r1Db.prepare("SELECT action, target_id FROM starter_admin_audit WHERE action = 'ledger_reclassify'").all() as { action: string; target_id: string }[]
  assert.deepEqual(reclassAudit.map(r => r.target_id), ['task-r1-col'])
})

test('B2: active/unconfirmed subscriptions block self-deletion and late raced renewals route to review with zero grant', async () => {
  const { db, env, sqlite } = fixture()
  const user = await seedIdentity(sqlite, 'sub-delete')
  const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
  env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })

  sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status)
    VALUES ('ord-sub-b2', ?, ?, 'rk-sub-b2', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_b2', 'sub_b2', 'active')`)
    .run(user.context.accountId, user.context.userId, now() - 7200)
  const scope = `${user.context.accountId}:0`

  // All non-ended subscription states MUST block self-deletion with 409 active_subscription_exists.
  for (const state of ['active', 'past_due', 'paused', 'trialing', 'canceling', null]) {
    sqlite.prepare('UPDATE starter_orders SET subscription_status = ? WHERE id = ?').run(state, 'ord-sub-b2')
    const blocked = await commerce(request('account/delete', { confirm: 'DELETE' }, user.cookie, scope), env)
    assert.equal(blocked.status, 409)
    assert.equal((await blocked.json()).error, 'active_subscription_exists')
  }

  // Once subscription is confirmed ended, self-deletion succeeds.
  sqlite.prepare("UPDATE starter_orders SET subscription_status = 'ended' WHERE id = 'ord-sub-b2'").run()
  const deleted = await commerce(request('account/delete', { confirm: 'DELETE' }, user.cookie, scope), env)
  assert.equal(deleted.status, 200)

  // Now simulate a late / raced renewal payment AND subscription active event arriving AFTER deletion.
  const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-sub-b2'").get() as unknown as Order
  const proof = await paymentProof(env, order)
  await applyEvent(db, env, 'stripe', 'test', 'evt_late_renewal_pay', {
    type: 'payment', order: { id: order.id, proof }, payment: 'pi_late_b2', cycle: String(now()),
    customer: 'cus_b2', subscription: 'sub_b2', product: 'price_pro', currency: 'USD',
    amount: 1000, list: 1000, due: 1000, starts: now() - 10, expires: now() + 86400,
  })
  await applyEvent(db, env, 'stripe', 'test', 'evt_late_renewal_sub', {
    type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_b2', customer: 'cus_b2',
    state: 'active', at: now() + 10,
  })

  // Zero charges, zero batches granted, BOTH events retained and routed to starter_billing_reviews!
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-sub-b2'").get() as { n: number }).n, 0)
  assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 0)
  const reviews = sqlite.prepare("SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = 'ord-sub-b2' ORDER BY event_ref").all() as { event_ref: string; reason: string }[]
  assert.deepEqual(reviews.map(r => [r.event_ref, r.reason]), [
    ['evt_late_renewal_pay', 'deleted_account_payment'],
    ['evt_late_renewal_sub', 'deleted_account_payment'],
  ])
})

test('B3: password registration starts unverified, blocks owner/Google-link/invite until #verify-email= confirmation persists email_verified=1', async () => {
  const f = fixture()
  const ownerEmail = 'founder-pwd@example.test'
  const env = {
    ...f.env,
    COMMERCE_PASSWORD_AUTH: 'true',
    COMMERCE_GOOGLE_ID: 'gid_test',
    COMMERCE_GOOGLE_SECRET: 'gsec_test',
    COMMERCE_REVIEW_OWNER: ownerEmail,
    A7S_ADMIN_AUTH: 'account',
    A7S_DOMAIN: new URL(origin).host,
    A7S_OWNER_EMAIL: ownerEmail,
  }

  // 1) Register with password -> emailVerified=false and verification email auto-sent.
  const reg = await commerce(request('auth/password/register', { email: ownerEmail, password: 'Password1234!', language: 'zh' }), env)
  assert.equal(reg.status, 201)
  const regBody = await reg.json()
  assert.equal(regBody.emailVerified, false)
  assert.equal(regBody.verificationEmailSent, true)
  const cookie = reg.headers.get('set-cookie')!.split(';')[0]
  const acct = await (await commerce(request('account?settings=1', undefined, cookie), env)).json()
  assert.equal(acct.settings.emailVerified, false)
  const scope = `${acct.accountId}:${acct.scopeVersion}`

  // 2) Unverified password user MUST be blocked from /admin, /owner/directory, reviews API, Google linking, and team invite acceptance.
  assert.equal((await adminRoute(new Request(`${origin}/admin`, { headers: { Cookie: cookie } }), env, '', '', accounts)).status, 403)
  assert.equal((await adminRoute(new Request(`${origin}/api/admin/analytics?days=7`, { headers: { Cookie: cookie } }), env, '', '', accounts)).status, 403)
  assert.equal((await commerce(request('reviews', undefined, cookie, scope), env)).status, 403)
  assert.equal((await directory(new Request(`${origin}/owner/directory`, { headers: { Cookie: cookie } }), env, '', '')).status, 403)
  assert.equal((await directory(new Request(`${origin}/api/owner/directory`, { headers: { Cookie: cookie } }), env, '', '')).status, 403)
  const linkBlocked = await commerce(request('auth/google/link', { email: ownerEmail, language: 'zh' }, cookie, scope), env)
  assert.equal(linkBlocked.status, 403)
  assert.equal((await linkBlocked.json()).error, 'email_unverified')

  // 3) No mail configured returns explicit 503 mail_unavailable on resend (also counts 1 toward rate limit).
  const noMailRes = await commerce(request('auth/verify-email/request', { email: ownerEmail, purpose: 'verify_email' }, cookie, scope), {
    ...env, COMMERCE_EMAIL: undefined, COMMERCE_EMAIL_FROM: undefined,
  })
  assert.equal(noMailRes.status, 503)

  // 4) Resend verification email works and enforces rate limit (subjectLimit=3 per 15m -> 2 more succeed, 4th returns 429).
  for (let i = 0; i < 2; i++) {
    assert.equal((await commerce(request('auth/verify-email/request', { email: ownerEmail, purpose: 'verify_email', language: 'en' }, cookie, scope), env)).status, 200)
  }
  assert.equal((await commerce(request('auth/verify-email/request', { email: ownerEmail, purpose: 'verify_email', language: 'en' }, cookie, scope), env)).status, 429)

  // Extract token from latest #verify-email= mail link.
  const mail = f.passwordless.at(-1)!
  const verifyUrl = new URL(mail.text.split('\n\n')[1])
  assert.match(verifyUrl.hash, /^#verify-email=[a-f0-9]{64}$/)
  const verifyToken = verifyUrl.hash.slice('#verify-email='.length)

  // Invalid token rejected (401); valid token succeeds via POST /api/commerce/auth/verify-email and persists email_verified=1; replay rejected (401).
  assert.equal((await commerce(request('auth/verify-email', { token: '0'.repeat(64) }, cookie, scope), env)).status, 401)
  const verified = await commerce(request('auth/verify-email', { token: verifyToken }, cookie, scope), env)
  assert.equal(verified.status, 200)
  assert.equal((await verified.json()).emailVerified, true)
  assert.equal((await commerce(request('auth/verify-email', { token: verifyToken }, cookie, scope), env)).status, 401)

  // 5) After verification: settings.emailVerified=true, /admin, /owner/directory, reviews API, and Google link start ALL unlock!
  const acctAfter = await (await commerce(request('account?settings=1', undefined, cookie), env)).json()
  assert.equal(acctAfter.settings.emailVerified, true)
  assert.equal((await adminRoute(new Request(`${origin}/admin`, { headers: { Cookie: cookie } }), env, '', '', accounts)).status, 200)
  assert.equal((await adminRoute(new Request(`${origin}/api/admin/analytics?days=7`, { headers: { Cookie: cookie } }), env, '', '', accounts)).status, 200)
  assert.equal((await commerce(request('reviews', undefined, cookie, scope), env)).status, 200)
  assert.equal((await directory(new Request(`${origin}/owner/directory`, { headers: { Cookie: cookie } }), env, '', '')).status, 200)
  assert.equal((await directory(new Request(`${origin}/api/owner/directory`, { headers: { Cookie: cookie } }), env, '', '')).status, 200)
  assert.equal((await commerce(request('auth/google/link', { email: ownerEmail, language: 'zh' }, cookie, scope), env)).status, 200)
})

test('B4: local.mjs CLI serializer strictly stringifies numeric params and rejects invalid param types', () => {
  assert.equal(serializeD1Param(25), '25')
  assert.equal(serializeD1Param('hello'), 'hello')
  assert.throws(() => serializeD1Param(Number.NaN), /non-finite/)
  assert.throws(() => serializeD1Param(undefined), /Unsupported/)
  const serialized = serializeD1Batch([{ sql: 'SELECT ?, ?', params: ['ord-1', 100] }])
  assert.deepEqual(serialized, [{ sql: 'SELECT ?, ?', params: ['ord-1', '100'] }])
})

test('I4 & M4: concurrent credit adjustments produce exact atomic snapshots, request_id deduplicates retries, and reason length is unified to 200', async () => {
  const { db, env, sqlite } = fixture()
  const owner = await seedIdentity(sqlite, 'i4-owner')
  const buyer = await seedIdentity(sqlite, 'i4-buyer')
  const ownerEmail = 'i4-owner@example.test'
  const settings = { ...env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: ownerEmail }
  sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
    .run((await emailFingerprint(env, ownerEmail))!, owner.context.userId)

  const post = (path: string, payload: object) => directory(new Request(`${origin}/api/owner/directory/${path}`, {
    method: 'POST',
    headers: { Cookie: owner.cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }), settings, '', '')

  // Concurrent +30 and +50 adjustments from initial balance 0 MUST yield atomic snapshots (0->30, 30->80) or (0->50, 50->80), NEVER stale (0->30, 0->50).
  const [r1, r2] = await Promise.all([
    post('credits', { accountId: buyer.context.accountId, delta: 30, reason: 'Concurrent +30', confirm: 'ADJUST_CREDITS', requestId: 'req-concurrent-001' }),
    post('credits', { accountId: buyer.context.accountId, delta: 50, reason: 'Concurrent +50', confirm: 'ADJUST_CREDITS', requestId: 'req-concurrent-002' }),
  ])
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  const b1 = await r1.json()
  const b2 = await r2.json()
  const ordered = [b1, b2].sort((a, b) => a.balanceBefore - b.balanceBefore)
  assert.equal(ordered[0].balanceBefore, 0)
  assert.equal(ordered[1].balanceBefore, ordered[0].balanceAfter)
  assert.equal(ordered[1].balanceAfter, 80)
  assert.equal((await entitlements(db, buyer.context)).units, 80)

  // Verify audit log JSON matches exact atomic snapshots.
  const audits = sqlite.prepare("SELECT detail FROM starter_admin_audit WHERE action = 'admin_adjust'").all() as { detail: string }[]
  const parsedAudits = audits.map(a => JSON.parse(a.detail) as { balanceBefore: number; balanceAfter: number }).sort((a, b) => a.balanceBefore - b.balanceBefore)
  assert.equal(parsedAudits[0].balanceBefore, 0)
  assert.equal(parsedAudits[1].balanceBefore, parsedAudits[0].balanceAfter)
  assert.equal(parsedAudits[1].balanceAfter, 80)

  // Retry with the same requestId returns deduplicated original result without double-granting.
  const retry = await post('credits', { accountId: buyer.context.accountId, delta: 30, reason: 'Concurrent +30', confirm: 'ADJUST_CREDITS', requestId: 'req-concurrent-001' })
  assert.equal(retry.status, 200)
  const retryBody = await retry.json()
  assert.equal(retryBody.deduplicated, true)
  assert.equal(retryBody.adjustId, b1.adjustId)
  assert.equal((await entitlements(db, buyer.context)).units, 80)

  // Same requestId with different delta is rejected with 409 idempotency_conflict.
  const conflict = await post('credits', { accountId: buyer.context.accountId, delta: 99, reason: 'Tampered retry', confirm: 'ADJUST_CREDITS', requestId: 'req-concurrent-001' })
  assert.equal(conflict.status, 409)

  // M4: Unified 200-char reason limit across ban, credits, and review resolution.
  assert.equal(MAX_NOTE_LENGTH, 200)
  sqlite.prepare("INSERT INTO starter_billing_reviews VALUES ('stripe', 'test', 'evt-m4', NULL, 'mismatch', unixepoch())").run()
  assert.equal((await post('credits', { accountId: buyer.context.accountId, delta: 1, reason: 'x'.repeat(201), confirm: 'ADJUST_CREDITS' })).status, 400)
  assert.equal((await post('ban', { userId: buyer.context.userId, action: 'ban', reason: 'x'.repeat(201), confirm: 'BAN' })).status, 400)
  assert.equal((await post('reviews/resolve', { kind: 'exception', provider: 'stripe', ref: 'evt-m4', note: 'x'.repeat(201), confirm: 'RESOLVE_REVIEW' })).status, 400)
  assert.equal((await post('reviews/resolve', { kind: 'exception', provider: 'stripe', ref: 'evt-m4', note: 'x'.repeat(200), confirm: 'RESOLVE_REVIEW' })).status, 200)
})

test('I5: reserveTask rejects reserved admin-adjust- prefix while directory uses structured task_kind', async () => {
  const { db, sqlite } = fixture()
  const user = await seedIdentity(sqlite, 'i5-user')
  await assert.rejects(
    reserveTask(db, user.context, { taskKey: 'admin-adjust-spoof-001', inputHash: 'b'.repeat(64), units: 0 }),
    /invalid_request/,
  )
  await assert.rejects(
    reserveTask(db, user.context, { taskKey: 'ADMIN-ADJUST-SPOOF-002', inputHash: 'b'.repeat(64), units: 0 }),
    /invalid_request/,
  )
  const normal = await reserveTask(db, user.context, { taskKey: 'regular-task-00001', inputHash: 'b'.repeat(64), units: 0 })
  assert.equal(normal.created, true)
  const row = sqlite.prepare('SELECT task_kind FROM starter_tasks WHERE id = ?').get(normal.task.id) as { task_kind: string }
  assert.equal(row.task_kind, 'usage')
})

test('I6: team owner can transfer ownership or dissolve empty team, and personal self-deletion queues personal media purges without touching team files', async () => {
  const { db, env, sqlite } = fixture()
  const jobsSql = readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8')
  sqlite.exec(jobsSql)

  const founder = await seedIdentity(sqlite, 'i6-founder')
  const mate = await seedIdentity(sqlite, 'i6-mate')

  // Create team 1 (with mate -> must block dissolve until transfer/removal) and team 2 (empty -> dissolvable).
  const team1 = await createTeam(db, founder.context, token())
  sqlite.prepare("INSERT INTO starter_members VALUES (?, ?, 'member')").run(team1, mate.context.userId)
  await switchAccount(db, founder.context, team1, true)
  const team1Ctx = await resolveAccount(request('account', undefined, founder.cookie), env)
  const team1Scope = `${team1Ctx.accountId}:${team1Ctx.scopeVersion}`

  // Seed a team media job (must NEVER be purged when founder deletes personal account) AND a personal media job (MUST be purged).
  const teamTaskId = crypto.randomUUID()
  const personalTaskId = crypto.randomUUID()
  sqlite.prepare("INSERT INTO starter_tasks(id, account_id, actor, task_key, input_hash, units, state, created, task_kind) VALUES (?, ?, ?, 'team-media-0001', ?, 0, 'spent', unixepoch(), 'usage')")
    .run(teamTaskId, team1, founder.context.userId, 'c'.repeat(64))
  sqlite.prepare("INSERT INTO starter_media_jobs(id, task_id, account_id, task_key, input_hash, status, units, details, next_at, created_at) VALUES (?, ?, ?, 'team-media-0001', ?, 'succeeded', 1, ?, 0, ?)")
    .run(crypto.randomUUID(), teamTaskId, team1, 'c'.repeat(64), JSON.stringify({ files: { image: 'media/team/shared.png' } }), Date.now())
  sqlite.prepare("INSERT INTO starter_tasks(id, account_id, actor, task_key, input_hash, units, state, created, task_kind) VALUES (?, ?, ?, 'personal-media-01', ?, 0, 'spent', unixepoch(), 'usage')")
    .run(personalTaskId, founder.context.accountId, founder.context.userId, 'd'.repeat(64))
  sqlite.prepare("INSERT INTO starter_media_jobs(id, task_id, account_id, task_key, input_hash, status, units, details, next_at, created_at) VALUES (?, ?, ?, 'personal-media-01', ?, 'succeeded', 1, ?, 0, ?)")
    .run(crypto.randomUUID(), personalTaskId, founder.context.accountId, 'd'.repeat(64), JSON.stringify({ files: { image: 'media/personal/pic.png', bundle: 'media/personal/kit.zip' } }), Date.now())

  // Team with another member cannot be dissolved yet.
  const cantDissolve = await commerce(request('team/dissolve', {}, founder.cookie, team1Scope), env)
  assert.equal(cantDissolve.status, 409)
  assert.equal((await cantDissolve.json()).error, 'team_has_members')

  // Transfer ownership to mate, then founder leaves team1 as member.
  assert.equal((await commerce(request('team/transfer', { member: mate.context.userId }, founder.cookie, team1Scope), env)).status, 200)
  assert.equal((await commerce(request('leave', {}, founder.cookie, team1Scope), env)).status, 200)

  // Now create an empty team2, attach an active team subscription -> dissolve blocked; end sub -> dissolve succeeds!
  const backPersonal = await resolveAccount(request('account', undefined, founder.cookie), env)
  const team2 = await createTeam(db, backPersonal, token())
  await switchAccount(db, backPersonal, team2, true)
  const team2Ctx = await resolveAccount(request('account', undefined, founder.cookie), env)
  const team2Scope = `${team2Ctx.accountId}:${team2Ctx.scopeVersion}`
  sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created, subscription_ref, subscription_status)
    VALUES ('ord-team-sub', ?, ?, 'rk-team-sub', 'stripe', 'test', 'pro', 'price_pro', 'subscription', 100, 1000, 'USD', 'paid', unixepoch(), 'sub_team', 'active')`)
    .run(team2, founder.context.userId)
  assert.equal((await commerce(request('team/dissolve', {}, founder.cookie, team2Scope), env)).status, 409)
  sqlite.prepare("UPDATE starter_orders SET subscription_status = 'ended' WHERE id = 'ord-team-sub'").run()
  assert.equal((await commerce(request('team/dissolve', {}, founder.cookie, team2Scope), env)).status, 200)

  // Trigger automatically returned founder to personal space; now self-delete succeeds!
  // Simulate R2 failure so purge records stay durable in starter_file_purges for inspection.
  const personalNow = await resolveAccount(request('account', undefined, founder.cookie), env)
  assert.equal(personalNow.kind, 'personal')
  const delRes = await commerce(request('account/delete', { confirm: 'DELETE' }, founder.cookie, `${personalNow.accountId}:${personalNow.scopeVersion}`), {
    ...env,
    MEDIA_BUCKET: {
      async get() { return null },
      async delete() { throw new Error('transient_r2_error') },
    },
  })
  assert.equal(delRes.status, 200)

  // Personal media assets are atomically queued in starter_file_purges and detached from starter_media_jobs.
  const purges = (sqlite.prepare('SELECT account_id, asset, object_key FROM starter_file_purges ORDER BY asset').all() as { account_id: string; asset: string; object_key: string }[])
    .map(row => ({ account_id: row.account_id, asset: row.asset, object_key: row.object_key }))
  assert.deepEqual(purges, [
    { account_id: founder.context.accountId, asset: 'bundle', object_key: 'media/personal/kit.zip' },
    { account_id: founder.context.accountId, asset: 'image', object_key: 'media/personal/pic.png' },
  ])
  const personalDetails = JSON.parse(String((sqlite.prepare('SELECT details FROM starter_media_jobs WHERE task_id = ?').get(personalTaskId) as { details: string }).details))
  assert.equal(personalDetails.files, undefined)
  // Team shared media remains 100% untouched!
  const teamDetails = JSON.parse(String((sqlite.prepare('SELECT details FROM starter_media_jobs WHERE task_id = ?').get(teamTaskId) as { details: string }).details))
  assert.equal(teamDetails.files.image, 'media/team/shared.png')
})

test('I12: atomic conditional rate limiter prevents concurrent burst bypass and preserves shared IP quota on subject rejection', async () => {
  const { db, env } = fixture()
  const rule = { scope: 'concurrent-burst', windowSeconds: 60, ipLimit: 5, subjectLimit: 3 }
  const req = new Request(`${origin}/api/commerce/checkout`, {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '198.51.100.42' },
  })
  const t0 = 1_750_000_000
  // Fire 12 concurrent requests for the same subject -> strictly 3 allowed, 9 rejected with 429!
  const outcomes = await Promise.allSettled(
    Array.from({ length: 12 }, () => enforceRateLimit(db, env, req, rule, 'sub-burst-1', t0)),
  )
  const allowed = outcomes.filter(o => o.status === 'fulfilled').length
  const rejected = outcomes.filter(
    o => o.status === 'rejected' && o.reason instanceof CommerceError && o.reason.status === 429 && (o.reason.retryAfter ?? 0) >= 1,
  ).length
  assert.equal(allowed, 3)
  assert.equal(rejected, 9)

  // Shared IP still has 2 remaining slots (5 - 3 = 2) because the 9 subject-rejected calls did NOT burn IP quota!
  const otherSub = await Promise.allSettled(
    Array.from({ length: 4 }, () => enforceRateLimit(db, env, req, rule, 'sub-burst-2', t0)),
  )
  assert.equal(otherSub.filter(o => o.status === 'fulfilled').length, 2)
  assert.equal(otherSub.filter(o => o.status === 'rejected').length, 2)
})

function interceptNextBatch(db: Database, onBeforeBatch: () => Promise<void>): Database {
  let armed = true
  return {
    prepare: query => db.prepare(query),
    async batch(statements) {
      if (armed) {
        armed = false
        await onBeforeBatch()
      }
      return db.batch(statements)
    },
  }
}

test('B2 round-2 concurrency: both interleavings of deleteSelfAccount and renewal/activation are mutually exclusive and retain full reconciliation details', async () => {
  // Interleaving 1: payment finishes pre-reads, pauses before batch -> deletion commits -> payment resumes -> active arrives.
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'b2-race-1')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status)
      VALUES ('ord-race-1', ?, ?, 'rk-race-1', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_r1', 'sub_r1', 'ended')`)
      .run(user.context.accountId, user.context.userId, now() - 7200)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-race-1'").get() as unknown as Order
    const proof = await paymentProof(env, order)

    const pausedPaymentDb = interceptNextBatch(db, async () => {
      await accounts.deleteSelfAccount(db, user.context, new URL(origin + '/account'), 'DELETE')
    })

    await applyEvent(pausedPaymentDb, env, 'stripe', 'test', 'evt_race1_pay', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pi_race_1', cycle: String(now()),
      customer: 'cus_r1', subscription: 'sub_r1', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: now() - 10, expires: now() + 86400,
    })
    await applyEvent(db, env, 'stripe', 'test', 'evt_race1_sub', {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r1', customer: 'cus_r1',
      state: 'active', at: now() + 10,
    })

    const deletedRow = sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(user.context.userId) as { deleted_at: number | null }
    assert.ok(deletedRow.deleted_at !== null)
    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-race-1'").get() as { subscription_status: string }).subscription_status, 'ended')
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-race-1'").get() as { n: number }).n, 0)
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 0)
    const reviews = sqlite.prepare("SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = 'ord-race-1' ORDER BY event_ref").all() as { event_ref: string; reason: string }[]
    assert.deepEqual(reviews.map(r => [r.event_ref, r.reason]), [
      ['evt_race1_pay', 'deleted_account_payment'],
      ['evt_race1_sub', 'deleted_account_payment'],
    ])
    const eventRow = sqlite.prepare("SELECT details FROM starter_payment_event_details WHERE event_ref = 'evt_race1_pay'").get() as { details: string }
    const details = JSON.parse(eventRow.details) as Record<string, unknown>
    assert.deepEqual(
      { provider: details.provider, paymentId: details.paymentId, currency: details.currency, amount: details.amount, orderId: details.orderId, subscriptionId: details.subscriptionId },
      { provider: 'stripe', paymentId: 'pi_race_1', currency: 'USD', amount: 1000, orderId: 'ord-race-1', subscriptionId: 'sub_r1' },
    )
  }

  // Interleaving 2: deletion finishes pre-reads (sees ended), pauses before batch -> active + payment commit -> deletion resumes and MUST ABORT without touching identity.
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'b2-race-2')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    sqlite.prepare('INSERT INTO starter_preferences(user_id, display_name, low_balance) VALUES (?, ?, 0)')
      .run(user.context.userId, 'Still Active')
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status)
      VALUES ('ord-race-2', ?, ?, 'rk-race-2', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_r2', 'sub_r2', 'ended')`)
      .run(user.context.accountId, user.context.userId, now() - 7200)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-race-2'").get() as unknown as Order
    const proof = await paymentProof(env, order)

    const pausedDeleteDb = interceptNextBatch(db, async () => {
      await applyEvent(db, env, 'stripe', 'test', 'evt_race2_sub', {
        type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r2', customer: 'cus_r2',
        state: 'active', at: now() + 5,
      })
      await applyEvent(db, env, 'stripe', 'test', 'evt_race2_pay', {
        type: 'payment', order: { id: order.id, proof }, payment: 'pi_race_2', cycle: String(now()),
        customer: 'cus_r2', subscription: 'sub_r2', product: 'price_pro', currency: 'USD',
        amount: 1000, list: 1000, due: 1000, starts: now() - 10, expires: now() + 86400,
      })
    })

    await assert.rejects(
      accounts.deleteSelfAccount(pausedDeleteDb, user.context, new URL(origin + '/account'), 'DELETE'),
      error => error instanceof CommerceError && error.code === 'active_subscription_exists' && error.status === 409,
    )

    // User MUST NOT be deleted, identity & preferences & session stay 100% intact, and active 100-credit subscription remains valid.
    assert.equal(sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(user.context.userId), undefined)
    assert.equal((sqlite.prepare('SELECT display_name FROM starter_preferences WHERE user_id = ?').get(user.context.userId) as { display_name: string }).display_name, 'Still Active')
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_sessions WHERE user_id = ?').get(user.context.userId) as { n: number }).n, 1)
    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-race-2'").get() as { subscription_status: string }).subscription_status, 'active')
    assert.equal((await entitlements(db, user.context)).units, 100)
  }
})

test('NI2: concurrent transferTeamOwnership to two different members strictly produces 1 success, 1 scope_changed, and exactly 1 owner', async () => {
  const { db, env, sqlite } = fixture()
  const ownerA = await seedIdentity(sqlite, 'ni2-owner-a')
  const memberB = await seedIdentity(sqlite, 'ni2-member-b')
  const memberC = await seedIdentity(sqlite, 'ni2-member-c')
  const teamId = await createTeam(db, ownerA.context, token())
  sqlite.prepare("INSERT INTO starter_members VALUES (?, ?, 'member')").run(teamId, memberB.context.userId)
  sqlite.prepare("INSERT INTO starter_members VALUES (?, ?, 'member')").run(teamId, memberC.context.userId)
  await switchAccount(db, ownerA.context, teamId, true)
  const teamCtx = await resolveAccount(request('account', undefined, ownerA.cookie), env)

  // Both transfers complete their pre-read before either commits.
  const [resB, resC] = await Promise.allSettled([
    accounts.transferTeamOwnership(db, teamCtx, memberB.context.userId),
    accounts.transferTeamOwnership(db, teamCtx, memberC.context.userId),
  ])
  const fulfilled = [resB, resC].filter(r => r.status === 'fulfilled')
  const rejected = [resB, resC].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.ok(rejected[0].reason instanceof CommerceError && rejected[0].reason.code === 'scope_changed' && rejected[0].reason.status === 409)

  const roles = sqlite.prepare('SELECT user_id, role FROM starter_members WHERE account_id = ? ORDER BY user_id').all(teamId) as { user_id: string; role: string }[]
  assert.equal(roles.filter(r => r.role === 'owner').length, 1)
  assert.equal(roles.filter(r => r.role === 'member').length, 2)
  assert.equal(roles.find(r => r.user_id === ownerA.context.userId)?.role, 'member')
})

test('NI3: concurrent unflagged overlapping subscription charges grant strictly once, route second to review, while idempotent replay, adjacent period, and post-refund recharge succeed', async () => {
  const { db, env, sqlite } = fixture()
  const user = await seedIdentity(sqlite, 'ni3-sub')
  const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
  env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
  sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status)
    VALUES ('ord-ni3', ?, ?, 'rk-ni3', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'open', ?, 'cus_ni3', 'sub_ni3', 'active')`)
    .run(user.context.accountId, user.context.userId, now() - 100)
  const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-ni3'").get() as unknown as Order
  const proof = await paymentProof(env, order)
  const periodStart = now() - 60
  const periodEnd = now() + 30 * 86400

  // Interleave two full positive payments 3 seconds apart sharing the same period_end (no proration flag).
  const pausedFirstDb = interceptNextBatch(db, async () => {
    await applyEvent(db, env, 'stripe', 'test', 'evt_ni3_pay_2', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pi_ni3_2', cycle: String(periodStart + 3),
      customer: 'cus_ni3', subscription: 'sub_ni3', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: periodStart + 3, expires: periodEnd,
    })
  })
  await applyEvent(pausedFirstDb, env, 'stripe', 'test', 'evt_ni3_pay_1', {
    type: 'payment', order: { id: order.id, proof }, payment: 'pi_ni3_1', cycle: String(periodStart),
    customer: 'cus_ni3', subscription: 'sub_ni3', product: 'price_pro', currency: 'USD',
    amount: 1000, list: 1000, due: 1000, starts: periodStart, expires: periodEnd,
  })

  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-ni3'").get() as { n: number }).n, 1)
  assert.equal((await entitlements(db, user.context)).units, 100)
  const reviewRow = sqlite.prepare("SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = 'ord-ni3'").get() as { event_ref: string; reason: string }
  assert.deepEqual({ event_ref: reviewRow.event_ref, reason: reviewRow.reason }, { event_ref: 'evt_ni3_pay_1', reason: 'overlapping_period_review' })

  // 1) Same payment replay under a new event_ref stays idempotent (still 1 charge, 100 units).
  await applyEvent(db, env, 'stripe', 'test', 'evt_ni3_pay_2_replay', {
    type: 'payment', order: { id: order.id, proof }, payment: 'pi_ni3_2', cycle: String(periodStart + 3),
    customer: 'cus_ni3', subscription: 'sub_ni3', product: 'price_pro', currency: 'USD',
    amount: 1000, list: 1000, due: 1000, starts: periodStart + 3, expires: periodEnd,
  })
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-ni3'").get() as { n: number }).n, 1)
  assert.equal((await entitlements(db, user.context)).units, 100)

  // 2) Adjacent non-overlapping period [periodEnd, periodEnd + 30d] succeeds cleanly!
  await applyEvent(db, env, 'stripe', 'test', 'evt_ni3_next_cycle', {
    type: 'payment', order: { id: order.id, proof }, payment: 'pi_ni3_next', cycle: String(periodEnd),
    customer: 'cus_ni3', subscription: 'sub_ni3', product: 'price_pro', currency: 'USD',
    amount: 1000, list: 1000, due: 1000, starts: periodEnd, expires: periodEnd + 30 * 86400,
  })
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-ni3'").get() as { n: number }).n, 2)

  // 3) Refunding pi_ni3_2 frees the current period so a replacement charge with the SAME [starts, expires) AND SAME cycle_ref succeeds!
  await applyEvent(db, env, 'stripe', 'test', 'evt_ni3_refund_2', {
    type: 'refund', refund: 're_ni3_2', payment: 'pi_ni3_2', currency: 'USD', amount: 1000, full: true,
  })
  assert.equal((await entitlements(db, user.context)).units, 0)
  await applyEvent(db, env, 'stripe', 'test', 'evt_ni3_recharge', {
    type: 'payment', order: { id: order.id, proof }, payment: 'pi_ni3_recharge', cycle: String(periodStart + 3),
    customer: 'cus_ni3', subscription: 'sub_ni3', product: 'price_pro', currency: 'USD',
    amount: 1000, list: 1000, due: 1000, starts: periodStart + 3, expires: periodEnd,
  })
  assert.equal((await entitlements(db, user.context)).units, 100)
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = 'ord-ni3' AND reason = 'payment_or_cycle_conflict'").get() as { n: number }).n, 0)
  // Refund history of pi_ni3_2 must remain intact.
  assert.equal((sqlite.prepare("SELECT refunded FROM starter_charges WHERE payment_ref = 'pi_ni3_2'").get() as { refunded: number }).refunded, 1)
})

test('NM1: concurrent identical request_id deductions that exhaust balance both return 200 with identical snapshot and deduct once', async () => {
  const { db, env, sqlite } = fixture()
  const owner = await seedIdentity(sqlite, 'nm1-owner')
  const buyer = await seedIdentity(sqlite, 'nm1-buyer')
  const ownerEmail = 'nm1-owner@example.test'
  const settings = { ...env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: ownerEmail }
  sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
    .run((await emailFingerprint(env, ownerEmail))!, owner.context.userId)

  const post = (payload: object) => directory(new Request(`${origin}/api/owner/directory/credits`, {
    method: 'POST',
    headers: { Cookie: owner.cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }), settings, '', '')

  assert.equal((await post({ accountId: buyer.context.accountId, delta: 80, reason: 'Seed 80', confirm: 'ADJUST_CREDITS', requestId: 'nm1-seed-0001' })).status, 200)
  assert.equal((await entitlements(db, buyer.context)).units, 80)

  const [d1, d2] = await Promise.all([
    post({ accountId: buyer.context.accountId, delta: -80, reason: 'Deduct all 80', confirm: 'ADJUST_CREDITS', requestId: 'nm1-deduct-80-same' }),
    post({ accountId: buyer.context.accountId, delta: -80, reason: 'Deduct all 80', confirm: 'ADJUST_CREDITS', requestId: 'nm1-deduct-80-same' }),
  ])
  assert.equal(d1.status, 200)
  assert.equal(d2.status, 200)
  const b1 = await d1.json()
  const b2 = await d2.json()
  assert.equal(b1.adjustId, b2.adjustId)
  assert.equal(b1.balanceBefore, 80)
  assert.equal(b1.balanceAfter, 0)
  assert.equal(b2.balanceBefore, 80)
  assert.equal(b2.balanceAfter, 0)
  assert.equal(Boolean(b1.deduplicated) !== Boolean(b2.deduplicated), true)
  assert.equal((await entitlements(db, buyer.context)).units, 0)
})

test('NM2 & I13: account settings exposes full blockingSubscriptions beyond latest-50 history, and ?sku= resolver matches/rejects accurately', async () => {
  const { env, sqlite } = fixture()
  const user = await seedIdentity(sqlite, 'nm2-user')
  const stripeEnv = { ...env, STRIPE_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_123', STRIPE_WEBHOOK_SECRET: 'whsec_123' }
  const tBase = now() - 10_000
  sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status)
    VALUES ('ord-old-sub-51', ?, ?, 'rk-old-sub-51', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 900, 'USD', 'paid', ?, 'cus_51', 'sub_51', 'active')`)
    .run(user.context.accountId, user.context.userId, tBase)
  for (let i = 1; i <= 50; i++) {
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
      VALUES (?, ?, ?, ?, 'stripe', 'test', 'credits-100', 'price_pack', 'pack', 100, 500, 'USD', 'paid', ?)`)
      .run(`ord-pack-${i}`, user.context.accountId, user.context.userId, `rk-pack-${i}`, tBase + i)
  }

  const scope = `${user.context.accountId}:0`
  const billingBody = await (await commerce(request('billing', undefined, user.cookie, scope), stripeEnv)).json()
  assert.equal(billingBody.orders.length, 50)
  assert.equal(billingBody.orders.filter((o: { kind: string }) => o.kind === 'subscription').length, 0)

  const accountBody = await (await commerce(request('account?settings=1', undefined, user.cookie), stripeEnv)).json()
  assert.equal(accountBody.settings.blockingSubscriptions.length, 1)
  assert.equal(accountBody.settings.blockingSubscriptions[0].id, 'ord-old-sub-51')
  assert.equal(accountBody.settings.blockingSubscriptions[0].canManage, true)

  // I13: ?sku= query resolution
  const products = [
    { sku: 'pro-monthly', available: true },
    { sku: 'credits-100', available: true },
    { sku: 'disabled-sku', available: false },
  ]
  assert.deepEqual(resolveRequestedSku('', products, false), { status: 'none' })
  assert.deepEqual(resolveRequestedSku('pro-monthly', products, false), {
    status: 'matched',
    sku: 'pro-monthly',
    product: products[0],
  })
  assert.deepEqual(resolveRequestedSku('pro-yearly', products, false), { status: 'unavailable', sku: 'pro-yearly' })
  assert.deepEqual(resolveRequestedSku('disabled-sku', products, false), { status: 'unavailable', sku: 'disabled-sku' })
  assert.deepEqual(resolveRequestedSku('pro-monthly', products, true), { status: 'unavailable', sku: 'pro-monthly' })
})

test('B2 round-3 full matrix: all 6 interleavings (including payment-before-active ④⑤), standalone ended deletion, replay of historical payment, and pending renewal resolution', async () => {
  const setupEndedOrder = async (suffix: string) => {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, suffix)
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    sqlite.prepare('INSERT INTO starter_preferences(user_id, display_name, low_balance) VALUES (?, ?, 0)')
      .run(user.context.userId, `User ${suffix}`)
    sqlite.prepare('INSERT INTO starter_password_credentials(user_id, password_hash, salt, iterations, updated_at) VALUES (?, ?, ?, 100000, ?)')
      .run(user.context.userId, 'hash', 'salt', now())
    sqlite.prepare("INSERT INTO starter_identities(provider, subject_hash, user_id, email_hash, created_at) VALUES ('google', ?, ?, ?, ?)")
      .run(`sub-${suffix}`, user.context.userId, `hash-${suffix}`, now())
    const orderId = `ord-${suffix}`
    const subRef = `sub-${suffix}`
    const cusRef = `cus-${suffix}`
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES (?, ?, ?, ?, 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, ?, ?, 'ended', ?)`)
      .run(orderId, user.context.accountId, user.context.userId, `rk-${suffix}`, now() - 7200, cusRef, subRef, now() - 600)
    const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderId) as unknown as Order
    const proof = await paymentProof(env, order)
    const paymentEvent = {
      type: 'payment' as const, order: { id: order.id, proof }, payment: `pay-${suffix}`, cycle: String(now()),
      customer: cusRef, subscription: subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: now() - 10, expires: now() + 86400,
    }
    const activeEvent = {
      type: 'subscription' as const, order: { id: order.id, proof }, subscription: subRef, customer: cusRef,
      state: 'active', at: now() + 10,
    }
    const assertIdentityIntact = () => {
      assert.equal(sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(user.context.userId), undefined)
      const u = sqlite.prepare('SELECT login_hash FROM starter_users WHERE id = ?').get(user.context.userId) as { login_hash: string }
      assert.equal(u.login_hash, `hash-${suffix}`)
      assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_sessions WHERE user_id = ?').get(user.context.userId) as { n: number }).n, 1)
      assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_preferences WHERE user_id = ?').get(user.context.userId) as { n: number }).n, 1)
      assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_identities WHERE user_id = ?').get(user.context.userId) as { n: number }).n, 1)
      assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_password_credentials WHERE user_id = ?').get(user.context.userId) as { n: number }).n, 1)
    }
    return { db, env, sqlite, user, order, proof, paymentEvent, activeEvent, assertIdentityIntact }
  }

  // ④ Deletion pre-read -> payment commits (pending renewal) -> deletion resumes (409) -> active arrives (applies 100)
  {
    const s = await setupEndedOrder('b2-iv')
    const pausedDeleteDb = interceptNextBatch(s.db, async () => {
      await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_iv_pay', s.paymentEvent)
      // Payment alone must not grant credits while still ended, but must record pending renewal.
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0)
      assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = ? AND status = 'pending'").get(s.order.id) as { n: number }).n, 1)
    })
    await assert.rejects(
      accounts.deleteSelfAccount(pausedDeleteDb, s.user.context, new URL(origin + '/account'), 'DELETE'),
      error => error instanceof CommerceError && error.code === 'active_subscription_exists' && error.status === 409,
    )
    s.assertIdentityIntact()
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_iv_active', s.activeEvent)
    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'deleted_account_payment'").get(s.order.id) as { n: number }).n, 0)
  }

  // ⑤ Payment commits -> deletion attempts (409) -> active arrives (applies 100)
  {
    const s = await setupEndedOrder('b2-v')
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_v_pay', s.paymentEvent)
    await assert.rejects(
      accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE'),
      error => error instanceof CommerceError && error.code === 'active_subscription_exists' && error.status === 409,
    )
    s.assertIdentityIntact()
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_v_active', s.activeEvent)
    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'deleted_account_payment'").get(s.order.id) as { n: number }).n, 0)
  }

  // ⑥ Deletion pre-read -> payment -> active -> deletion resumes (409)
  {
    const s = await setupEndedOrder('b2-vi')
    const pausedDeleteDb = interceptNextBatch(s.db, async () => {
      await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_vi_pay', s.paymentEvent)
      await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_vi_active', s.activeEvent)
    })
    await assert.rejects(
      accounts.deleteSelfAccount(pausedDeleteDb, s.user.context, new URL(origin + '/account'), 'DELETE'),
      error => error instanceof CommerceError && error.code === 'active_subscription_exists' && error.status === 409,
    )
    s.assertIdentityIntact()
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
  }

  // Standalone ended order AND out-of-order replay of a previously recorded charge both allow deletion cleanly.
  {
    const s = await setupEndedOrder('b2-replay')
    // Historical charge occurred while subscription was active prior to ending.
    s.sqlite.prepare("UPDATE starter_orders SET subscription_status = 'active' WHERE id = ?").run(s.order.id)
    s.sqlite.prepare(`INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, period_start, period_end, feature, units, subscription_ref, refunded)
      VALUES ('chg-hist', ?, 'stripe', 'test', 'pay-old-hist', 'old-cycle', 1000, 'USD', ?, ?, 'pro', 100, ?, 0)`)
      .run(s.order.id, now() - 86400 * 30, now() - 3600, s.order.subscription_ref)
    s.sqlite.prepare("UPDATE starter_orders SET subscription_status = 'ended' WHERE id = ?").run(s.order.id)
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_old_replay', {
      ...s.paymentEvent, payment: 'pay-old-hist', cycle: 'old-cycle', starts: now() - 86400 * 30, expires: now() - 3600,
    })
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = ?").get(s.order.id) as { n: number }).n, 0)
    await accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE')
    assert.ok((s.sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(s.user.context.userId) as { deleted_at: number | null }).deleted_at !== null)
  }

  // Pending renewal resolved by full refund unblocks normal deletion.
  {
    const s = await setupEndedOrder('b2-refund-unblock')
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_ru_pay', s.paymentEvent)
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_ru_refund', {
      type: 'refund', refund: 're_ru_1', payment: s.paymentEvent.payment, currency: 'USD', amount: 1000, full: true,
    })
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE order_id = ?").get(s.order.id) as { status: string }).status, 'resolved')
    await accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE')
    assert.ok((s.sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(s.user.context.userId) as { deleted_at: number | null }).deleted_at !== null)
  }
})

test('NI3 / I1 round-3: unified active service windows block mixed-source double-grant and never roll back Waffo paused/ended transitions', async () => {
  // Part A: Mixed-source overlapping period ([T,E) payment + periodless T+3 payment + [T+3,E) subscription event) -> strictly 100 units, 1 review.
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'ni3-mixed')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status)
      VALUES ('ord-mixed', ?, ?, 'rk-mixed', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'open', ?, 'cus_m', 'sub_m', 'active')`)
      .run(user.context.accountId, user.context.userId, now() - 100)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-mixed'").get() as unknown as Order
    const proof = await paymentProof(env, order)
    const t0 = now() - 60
    const tEnd = now() + 30 * 86400

    await applyEvent(db, env, 'stripe', 'test', 'evt_m_1', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pi_m_1', cycle: String(t0),
      customer: 'cus_m', subscription: 'sub_m', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    await applyEvent(db, env, 'stripe', 'test', 'evt_m_2', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pi_m_2', cycle: String(t0 + 3),
      customer: 'cus_m', subscription: 'sub_m', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000,
    })
    await applyEvent(db, env, 'stripe', 'test', 'evt_m_3_sub', {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_m', customer: 'cus_m',
      state: 'active', at: now() + 5, cycle: String(t0 + 3), starts: t0 + 3, expires: tEnd,
    })

    assert.equal((await entitlements(db, user.context)).units, 100)
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1)
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = 'ord-mixed' AND reason = 'overlapping_period_review'").get() as { n: number }).n, 1)
  }

  // Part B: Waffo-style separated events: paused & ended with overlapping sub01:2 must NEVER be rolled back.
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'ni3-waffo')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', provider: 'waffo', refs: { waffo: 'PROD_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'waffo', products: [sub] })
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES ('ord-waffo', ?, ?, 'rk-waffo', 'waffo', 'test', 'pro-monthly', 'PROD_pro', 'subscription', 100, 'pro', 1000, 'USD', 'open', ?, ?, 'sub01', NULL, 0)`)
      .run(user.context.accountId, user.context.userId, now() - 100, user.context.accountId)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-waffo'").get() as unknown as Order
    const proof = await paymentProof(env, order)
    const t0 = now() - 60
    const tEnd = now() + 30 * 86400

    await applyEvent(db, env, 'waffo', 'test', 'evt_w_act', {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub01', customer: user.context.accountId,
      state: 'active', at: now() + 1, cycle: 'sub01:1', starts: t0, expires: tEnd, currency: 'USD',
    })
    await applyEvent(db, env, 'waffo', 'test', 'evt_w_pay', {
      type: 'payment', order: { id: order.id, proof }, payment: 'wp_1', cycle: 'sub01:1',
      customer: user.context.accountId, subscription: 'sub01', product: 'PROD_pro', productSku: 'pro-monthly',
      currency: 'USD', amount: 1000, list: 1000, due: 1000,
    })
    assert.deepEqual(await entitlements(db, user.context), { units: 100, features: ['pro'], subscriptions: ['ord-waffo'] })

    await applyEvent(db, env, 'waffo', 'test', 'evt_w_pause', {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub01', customer: user.context.accountId,
      state: 'paused', at: now() + 20, cycle: 'sub01:2', starts: t0 + 10, expires: tEnd, currency: 'USD',
    })
    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-waffo'").get() as { subscription_status: string }).subscription_status, 'paused')
    assert.deepEqual(await entitlements(db, user.context), { units: 0, features: [], subscriptions: [] })

    await applyEvent(db, env, 'waffo', 'test', 'evt_w_end', {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub01', customer: user.context.accountId,
      state: 'ended', at: now() + 40, cycle: 'sub01:2', starts: t0 + 10, expires: tEnd, currency: 'USD',
    })
    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-waffo'").get() as { subscription_status: string }).subscription_status, 'ended')
    assert.deepEqual(await entitlements(db, user.context), { units: 0, features: [], subscriptions: [] })
  }
})

test('I5 & migration compat: DB enforces immutability on audit tables and preserves 4-column starter_payment_events', async () => {
  const { sqlite } = fixture()
  const user = await seedIdentity(sqlite, 'i5-immut')
  sqlite.prepare("INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created) VALUES ('aud-1', 'owner:1', 'test', 'user', ?, '{}', ?)")
    .run(user.context.userId, now())
  sqlite.prepare("INSERT INTO starter_admin_credit_adjustments(id, account_id, action, delta, balance_before, balance_after, reason, actor, ref_id, created) VALUES ('adj-1', ?, 'admin_adjust', 10, 0, 10, 'bonus', 'owner:1', 'ref-1', ?)")
    .run(user.context.accountId, now())

  assert.throws(() => sqlite.prepare("UPDATE starter_admin_audit SET detail = detail WHERE id = 'aud-1'").run(), /audit_log_immutable/)
  assert.throws(() => sqlite.prepare("DELETE FROM starter_admin_audit WHERE id = 'aud-1'").run(), /audit_log_immutable/)
  assert.throws(() => sqlite.prepare("UPDATE starter_admin_credit_adjustments SET reason = reason WHERE id = 'adj-1'").run(), /audit_log_immutable/)
  assert.throws(() => sqlite.prepare("DELETE FROM starter_admin_credit_adjustments WHERE id = 'adj-1'").run(), /audit_log_immutable/)

  // starter_payment_events must stay strictly 4 columns so legacy 4-value INSERTs keep working after 0007+0008.
  const cols = (sqlite.prepare('PRAGMA table_info(starter_payment_events)').all() as { name: string }[]).map(c => c.name)
  assert.deepEqual(cols, ['provider', 'environment', 'event_ref', 'received'])
  sqlite.prepare("INSERT INTO starter_payment_events VALUES ('stripe', 'test', 'legacy-4-val-evt', ?)").run(now())
})

test('B2 & NI3 round-4 hardening: activation race retries unconsumed pending, isolates conflicting pending/periods, handles concurrent payment_ref, early refunds, and millisecond timestamps', async () => {
  const setupEnded = async (suffix: string, checkedOffsetSec = -600, checkedAsMillis = false) => {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, suffix)
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro', waffo: 'PROD_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    const orderId = `ord-${suffix}`
    const subRef = `sub-${suffix}`
    const cusRef = `cus-${suffix}`
    const baseSec = now() + checkedOffsetSec
    const checkedValue = checkedAsMillis ? baseSec * 1000 : baseSec
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES (?, ?, ?, ?, 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, ?, ?, 'ended', ?)`)
      .run(orderId, user.context.accountId, user.context.userId, `rk-${suffix}`, now() - 7200, cusRef, subRef, checkedValue)
    const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderId) as unknown as Order
    const proof = await paymentProof(env, order)
    return { db, env, sqlite, user, order, proof, subRef, cusRef }
  }

  // 1) Blocker 1: Activation A pre-reads empty pending -> P commits pending -> A resumes -> DB trigger aborts & A retries to consume P!
  {
    const s = await setupEnded('r4-b1')
    const t0 = now() - 60
    const tEnd = now() + 86400
    const pausedActivateDb = interceptNextBatch(s.db, async () => {
      await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_b1_pay', {
        type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_r4_b1', cycle: String(t0),
        customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
        amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
      })
    })
    await applyEvent(pausedActivateDb, s.env, 'stripe', 'test', 'evt_r4_b1_act', {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'active', at: now() + 10,
    })
    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = ? AND status = 'pending'").get(s.order.id) as { n: number }).n, 0)
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE payment_ref = 'pay_r4_b1'").get() as { status: string }).status, 'applied')
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 0)
  }

  // 2a) Blocker 2: Two pending renewals sharing same cycle_ref -> first applies, second moves to 'review' with duplicate_cycle_review!
  {
    const s = await setupEnded('r4-b2-dup')
    const t0 = now() - 60
    const tEnd = now() + 86400
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_dup_1', {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_dup_a', cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_dup_2', {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_dup_b', cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_dup_act', {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'active', at: now() + 10,
    })
    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    const statuses = s.sqlite.prepare('SELECT payment_ref, status FROM starter_pending_renewals WHERE order_id = ? ORDER BY payment_ref').all(s.order.id) as { payment_ref: string; status: string }[]
    assert.deepEqual(statuses.map(r => [r.payment_ref, r.status]), [['pay_dup_a', 'applied'], ['pay_dup_b', 'review']])
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    const reviews = s.sqlite.prepare('SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = ?').all(s.order.id) as { event_ref: string; reason: string }[]
    assert.deepEqual(reviews.map(r => [r.event_ref, r.reason]), [['evt_r4_dup_2', 'duplicate_cycle_review']])
  }

  // 2b) Blocker 2: Two pending renewals with overlapping periods [T,E) & [T+3,E) -> first applies + order active, second moves to 'review'!
  {
    const s = await setupEnded('r4-b2-ovl')
    const t0 = now() - 60
    const tEnd = now() + 86400
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_ovl_1', {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_ovl_a', cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_ovl_2', {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_ovl_b', cycle: String(t0 + 3),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0 + 3, expires: tEnd,
    })
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_r4_ovl_act', {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'active', at: now() + 10,
    })
    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    const statuses = s.sqlite.prepare('SELECT payment_ref, status FROM starter_pending_renewals WHERE order_id = ? ORDER BY payment_ref').all(s.order.id) as { payment_ref: string; status: string }[]
    assert.deepEqual(statuses.map(r => [r.payment_ref, r.status]), [['pay_ovl_a', 'applied'], ['pay_ovl_b', 'review']])
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    const reviews = s.sqlite.prepare('SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = ?').all(s.order.id) as { event_ref: string; reason: string }[]
    assert.deepEqual(reviews.map(r => [r.event_ref, r.reason]), [['evt_r4_ovl_2', 'overlapping_period_review']])
  }

  // 2c) Blocker 2: Resuming paused -> active with an overlapping period MUST restore active + 100 units and only record review.
  {
    const s = await setupEnded('r4-b2-pause')
    const t0 = now() - 60
    const tEnd = now() + 86400
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_rp_act1', {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'active', at: now() + 1, cycle: String(t0), starts: t0, expires: tEnd,
    })
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_rp_pay1', {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_rp_1', cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_rp_pause', {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'paused', at: now() + 5,
    })
    assert.equal((await entitlements(s.db, s.user.context)).units, 0)
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_rp_resume', {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'active', at: now() + 10, cycle: String(t0 + 3), starts: t0 + 3, expires: tEnd,
    })
    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'overlapping_period_review'").get(s.order.id) as { n: number }).n, 1)
  }

  // 2d) Blocker 2: Concurrent duplicate payment_ref inserting pending renewal returns idempotently without throwing UNIQUE error.
  {
    const s = await setupEnded('r4-b2-conc')
    const t0 = now() - 60
    const tEnd = now() + 86400
    const payBody = {
      type: 'payment' as const, order: { id: s.order.id, proof: s.proof }, payment: 'pay_conc_same', cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    }
    const pausedPayDb = interceptNextBatch(s.db, async () => {
      await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_conc_inner', payBody)
    })
    await applyEvent(pausedPayDb, s.env, 'stripe', 'test', 'evt_conc_outer', payBody)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_payment_events WHERE event_ref IN ('evt_conc_inner', 'evt_conc_outer')").get() as { n: number }).n, 2)
  }

  // 3a) Blocker 3: Early full refund arriving BEFORE payment P -> P lands resolved, refund applied, deletion succeeds!
  {
    const s = await setupEnded('r4-b3-early')
    const t0 = now() - 60
    const tEnd = now() + 86400
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_early_ref', {
      type: 'refund', refund: 're_early_1', payment: 'pay_early_1', currency: 'USD', amount: 1000, full: true,
    })
    await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_early_pay', {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_early_1', cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE payment_ref = 'pay_early_1'").get() as { status: string }).status, 'resolved')
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_refunds WHERE refund_ref = 're_early_1'").get() as { status: string }).status, 'applied')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 0)
    await accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE')
    assert.ok((s.sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(s.user.context.userId) as { deleted_at: number | null }).deleted_at !== null)
  }

  // 3b) Blocker 3: Refund pre-reads no P -> P commits -> refund resumes -> trigger aborts & retries -> P resolved, deletion succeeds!
  {
    const s = await setupEnded('r4-b3-race')
    const t0 = now() - 60
    const tEnd = now() + 86400
    const pausedRefundDb = interceptNextBatch(s.db, async () => {
      await applyEvent(s.db, s.env, 'stripe', 'test', 'evt_race_ref_pay', {
        type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: 'pay_race_ref', cycle: String(t0),
        customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
        amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
      })
    })
    await applyEvent(pausedRefundDb, s.env, 'stripe', 'test', 'evt_race_ref_ref', {
      type: 'refund', refund: 're_race_ref', payment: 'pay_race_ref', currency: 'USD', amount: 1000, full: true,
    })
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE payment_ref = 'pay_race_ref'").get() as { status: string }).status, 'resolved')
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_refunds WHERE refund_ref = 're_race_ref'").get() as { status: string }).status, 'applied')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 0)
    await accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE')
    assert.ok((s.sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(s.user.context.userId) as { deleted_at: number | null }).deleted_at !== null)
  }

  // 3c) Blocker 3: Millisecond timestamps (-30s, -700s, +35s) against legacy millisecond subscription_checked.
  for (const scenario of [
    { suffix: 'ms-m30', deltaSec: -30, expectResolved: false, expectReviewCount: 1 },
    { suffix: 'ms-m700', deltaSec: -700, expectResolved: false, expectReviewCount: 1 },
    { suffix: 'ms-p35', deltaSec: 35, expectResolved: true, expectReviewCount: 0 },
  ]) {
    const s = await setupEnded(scenario.suffix, -600, true)
    const t0 = now() - 60
    const tEnd = now() + 86400
    await applyEvent(s.db, s.env, 'stripe', 'test', `evt_${scenario.suffix}_pay`, {
      type: 'payment', order: { id: s.order.id, proof: s.proof }, payment: `pay_${scenario.suffix}`, cycle: String(t0),
      customer: s.cusRef, subscription: s.subRef, product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    const endedAtMs = (now() + scenario.deltaSec) * 1000
    await applyEvent(s.db, s.env, 'stripe', 'test', `evt_${scenario.suffix}_end`, {
      type: 'subscription', order: { id: s.order.id, proof: s.proof }, subscription: s.subRef, customer: s.cusRef,
      state: 'ended', at: endedAtMs,
    })
    const status = (s.sqlite.prepare('SELECT status FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { status: string }).status
    const revCount = (s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n
    assert.equal(status, scenario.expectResolved ? 'resolved' : 'pending', scenario.suffix)
    assert.equal(revCount, scenario.expectReviewCount, scenario.suffix)
    if (scenario.expectResolved) {
      await accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE')
      assert.ok((s.sqlite.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get(s.user.context.userId) as { deleted_at: number | null }).deleted_at !== null)
    } else {
      await assert.rejects(
        accounts.deleteSelfAccount(s.db, s.user.context, new URL(origin + '/account'), 'DELETE'),
        error => error instanceof CommerceError && error.code === 'active_subscription_exists' && error.status === 409,
      )
    }
  }
})

test('R5-1..R5-5 & R5-8 regressions: active-to-ended payment race, Waffo millisecond & late-period signed webhooks, paused/pending overlap isolation, dual-activation concurrency, and admin deduction excluded from media usage', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const waffoStore = 'STO_' + 'R'.repeat(22)
  const waffoMerchant = 'MER_' + 'R'.repeat(22)
  const waffoProduct = 'PROD_' + 'R'.repeat(22)

  // R5-1: P reads active -> E commits ended before P's charge batch -> DB guard aborts & P retries into pending_renewal (0 charge, 1 pending, 1 review, delete 409)
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'r5-1-race')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    const t0 = now() - 60
    const tEnd = now() + 86400
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES ('ord-r5-1', ?, ?, 'rk-r5-1', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_r5_1', 'sub_r5_1', 'active', ?)`)
      .run(user.context.accountId, user.context.userId, now() - 3600, (now() - 600) * 1000)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-r5-1'").get() as unknown as Order
    const proof = await paymentProof(env, order)

    const pausedPayDb = interceptNextBatch(db, async () => {
      await applyEvent(db, env, 'stripe', 'test', 'evt_r5_1_end', {
        type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r5_1', customer: 'cus_r5_1',
        state: 'ended', at: now() - 20,
      })
    })
    await applyEvent(pausedPayDb, env, 'stripe', 'test', 'evt_r5_1_pay', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pay_r5_1', cycle: String(t0),
      customer: 'cus_r5_1', subscription: 'sub_r5_1', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd, at: now(),
    })

    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-r5-1'").get() as { subscription_status: string }).subscription_status, 'ended')
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-r5-1'").get() as { n: number }).n, 0)
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = 'ord-r5-1' AND status = 'pending'").get() as { n: number }).n, 1)
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = 'ord-r5-1' AND reason = 'pending_renewal_confirmation'").get() as { n: number }).n, 1)
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 0)

    const delRes = await commerce(request('account/delete', { confirm: 'DELETE' }, user.cookie, `${user.context.accountId}:0`), env)
    assert.equal(delRes.status, 409)
  }

  // Helper for signed Waffo webhooks hitting the real Worker route
  const setupWaffo = async (suffix: string, initialStatus: string | null = null, initialChecked = 0) => {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, suffix)
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', provider: 'waffo', refs: { waffo: waffoProduct } })
    Object.assign(env, {
      COMMERCE_CATALOG: JSON.stringify({ defaultProvider: 'waffo', products: [sub] }),
      WAFFO_ENABLED: 'true', WAFFO_STORE_ID: waffoStore, WAFFO_MERCHANT_ID: waffoMerchant,
      WAFFO_PRIVATE_KEY: privatePem, WAFFO_WEBHOOK_PUBLIC_KEY: publicPem,
    })
    const orderId = `ord-${suffix}`
    const subRef = `sub_${suffix}`
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES (?, ?, ?, ?, 'waffo', 'test', 'pro-monthly', ?, 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, ?, ?, ?, ?)`)
      .run(orderId, user.context.accountId, user.context.userId, `rk-${suffix}`, waffoProduct, now() - 7200, user.context.accountId, subRef, initialStatus, initialChecked)
    const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderId) as unknown as Order
    const proof = await paymentProof(env, order)

    const deliverWaffo = async (eventType: string, eventId: string, timestampMs: number, extraData: Record<string, unknown> = {}) => {
      const stamp = Date.now()
      const raw = JSON.stringify({
        id: eventId,
        eventType,
        eventId,
        mode: 'test',
        timestamp: new Date(timestampMs).toISOString(),
        storeId: waffoStore,
        data: {
          orderMetadata: { starter_order: order.id, starter_proof: proof, starter_product: waffoProduct },
          productMetadata: { starter_sku: 'pro-monthly' },
          orderMerchantExternalId: order.id,
          merchantProvidedBuyerIdentity: user.context.accountId,
          orderId: subRef,
          currency: 'USD',
          ...extraData,
        },
      })
      const sig = 't=' + stamp + ',v1=' + sign('RSA-SHA256', Buffer.from(stamp + '.' + raw), privateKey).toString('base64')
      return commerce(new Request(origin + '/api/commerce/webhooks/waffo', {
        method: 'POST', body: raw, headers: { 'X-Waffo-Signature': sig },
      }), env)
    }

    return { db, env, sqlite, user, order, proof, subRef, deliverWaffo }
  }

  // R5-2 (1): Same Unix second S: payment_succeeded -> activated(S+100ms) -> canceled(S+900ms) -> replay canceled -> ended, 0 units, idempotent
  {
    const s = await setupWaffo('r5-2-same-sec')
    const baseSec = now()
    const tStart = baseSec - 60
    const tEnd = baseSec + 86400
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_pay_1', baseSec * 1000 + 50, {
      paymentId: 'wpay_1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.activated', 'w_act_1', baseSec * 1000 + 100, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_can_1', baseSec * 1000 + 900, {})).status, 200)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_can_1', baseSec * 1000 + 900, {})).status, 200)
    const row = s.sqlite.prepare('SELECT subscription_status, subscription_checked FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string; subscription_checked: number }
    assert.equal(row.subscription_status, 'ended')
    assert.equal(row.subscription_checked, baseSec * 1000 + 900)
    assert.equal((await entitlements(s.db, s.user.context)).units, 0)
  }

  // R5-2 (2): ended(S-600s) -> P(S+900ms) -> older canceled(S+100ms) -> pending stays pending, review preserved, delete 409
  {
    const baseSec = now()
    const s = await setupWaffo('r5-2-reverse', 'ended', (baseSec - 600) * 1000)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_rev_pay', baseSec * 1000 + 900, {
      paymentId: 'wpay_rev', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_rev_can_old', baseSec * 1000 + 100, {})).status, 200)
    assert.equal((s.sqlite.prepare('SELECT status FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { status: string }).status, 'pending')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 1)
    const delRes = await commerce(request('account/delete', { confirm: 'DELETE' }, s.user.cookie, `${s.user.context.accountId}:0`), s.env)
    assert.equal(delRes.status, 409)
  }

  // R5-2 (3): canceled(S+100ms) -> P -> new eventId at exact same timestamp canceled(S+100ms) -> order did NOT advance, pending stays pending, delete 409
  {
    const baseSec = now()
    const s = await setupWaffo('r5-2-same-ts', 'active', (baseSec - 600) * 1000)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_same_can_1', baseSec * 1000 + 100, {})).status, 200)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_same_pay', baseSec * 1000 + 50, {
      paymentId: 'wpay_same_ts', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_same_can_2', baseSec * 1000 + 100, {})).status, 200)
    assert.equal((s.sqlite.prepare('SELECT status FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { status: string }).status, 'pending')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 1)
    const delRes = await commerce(request('account/delete', { confirm: 'DELETE' }, s.user.cookie, `${s.user.context.accountId}:0`), s.env)
    assert.equal(delRes.status, 409)
  }

  // R5-2 (4): ended(S-600s) -> P(S) -> newer canceled(S+35s) -> resolved, review cleared, delete 200
  {
    const baseSec = now()
    const s = await setupWaffo('r5-2-unlock', 'ended', (baseSec - 600) * 1000)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_unl_pay', baseSec * 1000, {
      paymentId: 'wpay_unl', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_unl_can', (baseSec + 35) * 1000, {})).status, 200)
    assert.equal((s.sqlite.prepare('SELECT status FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { status: string }).status, 'resolved')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 0)
    const delRes = await commerce(request('account/delete', { confirm: 'DELETE' }, s.user.cookie, `${s.user.context.accountId}:0`), s.env)
    assert.equal(delRes.status, 200)
  }

  // R5-3: Late Waffo subscription.renewed(S-60s, with period) arriving after uncanceled(S-1s, no period) + payment_succeeded(period 1)
  // MUST NOT drop the unique period and MUST grant 100 units without rolling back subscription_checked!
  {
    const baseSec = now()
    const tStart = baseSec - 120
    const tEnd = baseSec + 86400
    const s = await setupWaffo('r5-3-late-period')
    assert.equal((await s.deliverWaffo('subscription.uncanceled', 'w_unc_1', (baseSec - 1) * 1000, {})).status, 200)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_lp_pay', baseSec * 1000, {
      paymentId: 'wpay_lp_1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await entitlements(s.db, s.user.context)).units, 0)
    assert.equal((await s.deliverWaffo('subscription.renewed', 'w_lp_ren', (baseSec - 60) * 1000, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)
    // Replay renewed idempotently
    assert.equal((await s.deliverWaffo('subscription.renewed', 'w_lp_ren', (baseSec - 60) * 1000, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)

    const ord = s.sqlite.prepare('SELECT subscription_status, subscription_checked FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string; subscription_checked: number }
    assert.equal(ord.subscription_status, 'active')
    assert.equal(ord.subscription_checked, (baseSec - 1) * 1000, 'subscription_checked must not roll back')
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
  }

  // R5-4 (1): Two overlapping payments [T,E) & [T+3,E) collected while paused, then A resumes active ->
  // MUST grant 100 units for the first valid payment and isolate ONLY the second to overlapping_period_review!
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'r5-4-paused')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    const t0 = now() - 60
    const tEnd = now() + 86400
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES ('ord-r5-4p', ?, ?, 'rk-r5-4p', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_r5_4p', 'sub_r5_4p', 'paused', ?)`)
      .run(user.context.accountId, user.context.userId, now() - 3600, (now() - 300) * 1000)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-r5-4p'").get() as unknown as Order
    const proof = await paymentProof(env, order)

    await applyEvent(db, env, 'stripe', 'test', 'evt_r5_4p_1', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pay_r5_4p_1', cycle: String(t0),
      customer: 'cus_r5_4p', subscription: 'sub_r5_4p', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })
    await applyEvent(db, env, 'stripe', 'test', 'evt_r5_4p_2', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pay_r5_4p_2', cycle: String(t0 + 3),
      customer: 'cus_r5_4p', subscription: 'sub_r5_4p', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0 + 3, expires: tEnd,
    })
    assert.equal((await entitlements(db, user.context)).units, 0)

    await applyEvent(db, env, 'stripe', 'test', 'evt_r5_4p_act', {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r5_4p', customer: 'cus_r5_4p',
      state: 'active', at: now() + 10,
    })
    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-r5-4p'").get() as { subscription_status: string }).subscription_status, 'active')
    assert.equal((await entitlements(db, user.context)).units, 100, 'First valid paused-period payment must be fulfilled on resume')
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = 'ord-r5-4p' AND status = 'active'").get() as { n: number }).n, 1)
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = 'ord-r5-4p' AND reason = 'overlapping_period_review'").get() as { n: number }).n, 1)
  }

  // R5-4 (2): Waffo cycle 1 granted 100 -> ended -> cycle 2 periodless payment enters pending -> A supplies overlapping cycle 2 period ->
  // cycle 2 pending MUST become 'review' (NOT 'applied'), zero 2nd charge, 1 active window, 100 units, clear review!
  {
    const baseSec = now()
    const t0 = baseSec - 60
    const tEnd = baseSec + 86400
    const s = await setupWaffo('r5-4-waffo-ovl')
    assert.equal((await s.deliverWaffo('subscription.activated', 'w4_act1', baseSec * 1000 + 10, {
      periodNumber: 1,
      currentPeriodStart: new Date(t0 * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w4_pay1', baseSec * 1000 + 20, {
      paymentId: 'w4_p1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w4_can', baseSec * 1000 + 30, {})).status, 200)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w4_pay2', baseSec * 1000 + 40, {
      paymentId: 'w4_p2', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 2,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE payment_ref = 'w4_p2'").get() as { status: string }).status, 'pending')

    // Activation reports period 2 overlapping period 1
    assert.equal((await s.deliverWaffo('subscription.activated', 'w4_act2', baseSec * 1000 + 50, {
      periodNumber: 2,
      currentPeriodStart: new Date((t0 + 10) * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE payment_ref = 'w4_p2'").get() as { status: string }).status, 'review')
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'overlapping_period_review'").get(s.order.id) as { n: number }).n, 1)
  }

  // R5-5: Dual concurrent activation A2 pre-reads pending -> A1 commits -> A2 resumes via Worker webhook ->
  // BOTH return HTTP 200 (zero UNIQUE failure / zero 503), 1 charge, 100 units!
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'r5-5-dual-act')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    const t0 = now() - 60
    const tEnd = now() + 86400
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES ('ord-r5-5', ?, ?, 'rk-r5-5', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_r5_5', 'sub_r5_5', 'ended', ?)`)
      .run(user.context.accountId, user.context.userId, now() - 3600, (now() - 600) * 1000)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-r5-5'").get() as unknown as Order
    const proof = await paymentProof(env, order)

    await applyEvent(db, env, 'stripe', 'test', 'evt_r5_5_pay', {
      type: 'payment', order: { id: order.id, proof }, payment: 'pay_r5_5', cycle: String(t0),
      customer: 'cus_r5_5', subscription: 'sub_r5_5', product: 'price_pro', currency: 'USD',
      amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
    })

    const eventA1: PaymentEvent = {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r5_5', customer: 'cus_r5_5',
      state: 'active', at: now() + 5,
    }
    const eventA2: PaymentEvent = {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r5_5', customer: 'cus_r5_5',
      state: 'active', at: now() + 10,
    }
    const stubAdapter = (eventId: string, event: PaymentEvent): PaymentAdapter => ({
      id: 'stripe',
      async create() { throw new Error('unused') },
      async read() { return { eventId, event } },
      async portal() { throw new Error('unused') },
    })

    let a1Status = 0
    const pausedDbA2 = interceptNextBatch(db, async () => {
      const r1 = await commerce(new Request(origin + '/api/commerce/webhooks/stripe', {
        method: 'POST', body: '{}',
      }), env, () => ({ stripe: stubAdapter('evt_r5_5_a1', eventA1) }))
      a1Status = r1.status
    })
    const r2 = await commerce(new Request(origin + '/api/commerce/webhooks/stripe', {
      method: 'POST', body: '{}',
    }), { ...env, COMMERCE_DB: pausedDbA2 }, () => ({ stripe: stubAdapter('evt_r5_5_a2', eventA2) }))

    assert.equal(a1Status, 200)
    assert.equal(r2.status, 200, 'Second concurrent activation must succeed with HTTP 200 without UNIQUE conflict')
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-r5-5'").get() as { n: number }).n, 1)
    assert.equal((await entitlements(db, user.context)).units, 100)
  }

  // R5-8: Admin credit deduction (-15) must NEVER inflate media settledUnits, while genuine usage + spent missing-deliverable review ARE counted
  {
    const { db, env, sqlite } = fixture()
    const ownerUser = await seedIdentity(sqlite, 'r5-8-owner')
    const buyer = await seedIdentity(sqlite, 'r5-8-buyer')
    const ownerEmail = 'owner-r5-8@example.test'
    const ownerHash = await emailFingerprint(env, ownerEmail)
    sqlite.prepare('UPDATE starter_users SET login_hash = ?, email_verified = 1 WHERE id = ?').run(ownerHash, ownerUser.context.userId)
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
      VALUES ('ord-r5-8', ?, ?, 'rk-r5-8', 'stripe', 'test', 'credits-100', 'price_pack', 'pack', 100, 1000, 'USD', 'paid', ?)`)
      .run(buyer.context.accountId, buyer.context.userId, now() - 60)
    sqlite.prepare(`INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('chg-r5-8', 'ord-r5-8', 'stripe', 'test', 'pay-r5-8', 'one', 1000, 'USD', 100)`).run()
    sqlite.prepare(`INSERT INTO starter_credit_batches(id, account_id, units, starts)
      VALUES ('chg-r5-8', ?, 100, ?)`).run(buyer.context.accountId, now() - 60)

    const dirEnv = { ...env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: ownerEmail }
    const dedRes = await directory(
      new Request(origin + '/api/owner/directory/credits', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: ownerUser.cookie },
        body: JSON.stringify({ accountId: buyer.context.accountId, delta: -15, reason: 'Manual audit clawback', confirm: 'ADJUST_CREDITS' }),
      }),
      dirEnv,
      '',
      '',
    )
    assert.equal(dedRes.status, 200)

    const afterAdminDeduct = await creditUsageSummary(db, buyer.context)
    assert.deepEqual(afterAdminDeduct, { availableUnits: 85, settledUnits: 0, reservedUnits: 0 })

    // Now add 1 normal 10-unit media usage spend + 1 spent 10-unit missing-deliverable usage task
    const t1 = await reserveTask(db, buyer.context, { taskKey: 'media-usage-ok-01', inputHash: 'a'.repeat(64), units: 10 })
    await settleTask(db, t1.task.id)
    const t2 = await reserveTask(db, buyer.context, { taskKey: 'media-usage-miss-02', inputHash: 'b'.repeat(64), units: 10 })
    await settleTask(db, t2.task.id)

    const afterMixed = await creditUsageSummary(db, buyer.context)
    assert.deepEqual(afterMixed, { availableUnits: 65, settledUnits: 20, reservedUnits: 0 })
  }
})

test('R6-1, R6-2 & R6-3: batch-leading unique event claim + per-order revision CAS guarantee serializable entitlements, same-eventId idempotency, and zero stale reviews', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const waffoStore = 'STO_' + 'Q'.repeat(22)
  const waffoMerchant = 'MER_' + 'Q'.repeat(22)
  const waffoProduct = 'PROD_' + 'Q'.repeat(22)

  const setupWaffo = async (suffix: string, initialStatus: string | null = null, initialChecked = 0) => {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, suffix)
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', provider: 'waffo', refs: { waffo: waffoProduct } })
    Object.assign(env, {
      COMMERCE_CATALOG: JSON.stringify({ defaultProvider: 'waffo', products: [sub] }),
      WAFFO_ENABLED: 'true', WAFFO_STORE_ID: waffoStore, WAFFO_MERCHANT_ID: waffoMerchant,
      WAFFO_PRIVATE_KEY: privatePem, WAFFO_WEBHOOK_PUBLIC_KEY: publicPem,
    })
    const orderId = `ord-${suffix}`
    const subRef = `sub_${suffix}`
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES (?, ?, ?, ?, 'waffo', 'test', 'pro-monthly', ?, 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, ?, ?, ?, ?)`)
      .run(orderId, user.context.accountId, user.context.userId, `rk-${suffix}`, waffoProduct, now() - 7200, user.context.accountId, subRef, initialStatus, initialChecked)
    const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderId) as unknown as Order
    const proof = await paymentProof(env, order)

    const deliverWaffo = async (
      eventType: string,
      eventId: string,
      timestampMs: number,
      extraData: Record<string, unknown> = {},
      overrideDb: Database = db,
    ) => {
      const stamp = Date.now()
      const raw = JSON.stringify({
        id: eventId,
        eventType,
        eventId,
        mode: 'test',
        timestamp: new Date(timestampMs).toISOString(),
        storeId: waffoStore,
        data: {
          orderMetadata: { starter_order: order.id, starter_proof: proof, starter_product: waffoProduct },
          productMetadata: { starter_sku: 'pro-monthly' },
          orderMerchantExternalId: order.id,
          merchantProvidedBuyerIdentity: user.context.accountId,
          orderId: subRef,
          currency: 'USD',
          ...extraData,
        },
      })
      const sig = 't=' + stamp + ',v1=' + sign('RSA-SHA256', Buffer.from(stamp + '.' + raw), privateKey).toString('base64')
      return commerce(new Request(origin + '/api/commerce/webhooks/waffo', {
        method: 'POST', body: raw, headers: { 'X-Waffo-Signature': sig },
      }), { ...env, COMMERCE_DB: overrideDb })
    }

    return { db, env, sqlite, user, order, proof, subRef, deliverWaffo }
  }

  // R6-1 Scenario 1 (forward & reverse): initial NULL status -> A(+100ms) with period 1 pauses before batch ->
  // Waffo P(+50ms) periodless commits -> A resumes -> CAS retries & grants 100 units, 1 charge, 1 period, 1 window, 0 reviews.
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const s = await setupWaffo('r6-1-s1-fwd', null, 0)
    let payResStatus = 0
    const pausedActDb = interceptNextBatch(s.db, async () => {
      const pRes = await s.deliverWaffo('subscription.payment_succeeded', 'w_r61_p1', baseSec * 1000 + 50, {
        paymentId: 'wpay_r61_1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
        listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
      })
      payResStatus = pRes.status
    })
    const actRes = await s.deliverWaffo('subscription.activated', 'w_r61_a1', baseSec * 1000 + 100, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    }, pausedActDb)
    assert.equal(payResStatus, 200)
    assert.equal(actRes.status, 200)
    // Replay both with same eventIds
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_r61_p1', baseSec * 1000 + 50, {
      paymentId: 'wpay_r61_1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.activated', 'w_r61_a1', baseSec * 1000 + 100, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)

    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active')
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
  }
  // R6-1 Scenario 1 reverse: P(+50ms) pauses -> A(+100ms) commits -> P resumes -> 100 units!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const s = await setupWaffo('r6-1-s1-rev', null, 0)
    let actResStatus = 0
    const pausedPayDb = interceptNextBatch(s.db, async () => {
      const aRes = await s.deliverWaffo('subscription.activated', 'w_r61_ra1', baseSec * 1000 + 100, {
        periodNumber: 1,
        currentPeriodStart: new Date(tStart * 1000).toISOString(),
        currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
      })
      actResStatus = aRes.status
    })
    const payRes = await s.deliverWaffo('subscription.payment_succeeded', 'w_r61_rp1', baseSec * 1000 + 50, {
      paymentId: 'wpay_r61_r1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    }, pausedPayDb)
    assert.equal(actResStatus, 200)
    assert.equal(payRes.status, 200)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
  }

  // R6-1 Scenario 2: paused -> A pre-reads 0 charges & pauses -> direct windowed P commits -> A resumes & replays -> active, 1 charge, 1 window, 100 units.
  {
    const { db, env, sqlite } = fixture()
    const user = await seedIdentity(sqlite, 'r6-1-s2-paused')
    const sub = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'pro', refs: { stripe: 'price_pro' } })
    env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
    const t0 = now() - 60
    const tEnd = t0 + 86400
    sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, feature, minor_amount, currency, status, created, customer_ref, subscription_ref, subscription_status, subscription_checked)
      VALUES ('ord-r6-1-s2', ?, ?, 'rk-r6-1-s2', 'stripe', 'test', 'pro-monthly', 'price_pro', 'subscription', 100, 'pro', 1000, 'USD', 'paid', ?, 'cus_r61s2', 'sub_r61s2', 'paused', ?)`)
      .run(user.context.accountId, user.context.userId, now() - 3600, (now() - 300) * 1000)
    const order = sqlite.prepare("SELECT * FROM starter_orders WHERE id = 'ord-r6-1-s2'").get() as unknown as Order
    const proof = await paymentProof(env, order)

    const pausedActDb = interceptNextBatch(db, async () => {
      await applyEvent(db, env, 'stripe', 'test', 'evt_r61s2_pay', {
        type: 'payment', order: { id: order.id, proof }, payment: 'pay_r61s2', cycle: String(t0),
        customer: 'cus_r61s2', subscription: 'sub_r61s2', product: 'price_pro', currency: 'USD',
        amount: 1000, list: 1000, due: 1000, starts: t0, expires: tEnd,
      })
    })
    const actEvt: PaymentEvent = {
      type: 'subscription', order: { id: order.id, proof }, subscription: 'sub_r61s2', customer: 'cus_r61s2',
      state: 'active', at: now() + 10,
    }
    await applyEvent(pausedActDb, env, 'stripe', 'test', 'evt_r61s2_act', actEvt)
    await applyEvent(db, env, 'stripe', 'test', 'evt_r61s2_act', actEvt)

    assert.equal((sqlite.prepare("SELECT subscription_status FROM starter_orders WHERE id = 'ord-r6-1-s2'").get() as { subscription_status: string }).subscription_status, 'active')
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_charges WHERE order_id = 'ord-r6-1-s2'").get() as { n: number }).n, 1)
    assert.equal((sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = 'ord-r6-1-s2' AND status = 'active'").get() as { n: number }).n, 1)
    assert.equal((await entitlements(db, user.context)).units, 100)
  }

  // R6-1 Scenario 3: ended -> Waffo P enters pending -> renewed(+100ms, period 1) pre-reads pending & pauses ->
  // periodless uncanceled(+50ms) claims pending -> renewed resumes & replays -> 1 charge, 1 period, 1 window, 100 units!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const s = await setupWaffo('r6-1-s3-pending', 'ended', (baseSec - 600) * 1000)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_r61s3_p', baseSec * 1000, {
      paymentId: 'wpay_r61s3', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)

    let uncStatus = 0
    const pausedRenewDb = interceptNextBatch(s.db, async () => {
      const uRes = await s.deliverWaffo('subscription.uncanceled', 'w_r61s3_unc', baseSec * 1000 + 50, {})
      uncStatus = uRes.status
    })
    const renRes = await s.deliverWaffo('subscription.renewed', 'w_r61s3_ren', baseSec * 1000 + 100, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    }, pausedRenewDb)
    assert.equal(uncStatus, 200)
    assert.equal(renRes.status, 200)
    assert.equal((await s.deliverWaffo('subscription.renewed', 'w_r61s3_ren', baseSec * 1000 + 100, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)

    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
  }

  // R6-2: Concurrent identical-eventId `subscription.canceled(S+100ms)` MUST NOT resolve pending renewal or unblock account deletion!
  {
    const baseSec = now() - 80
    const s = await setupWaffo('r6-2-dup-cancel', 'active', (baseSec - 600) * 1000)
    let innerCancelStatus = 0
    let payStatus = 0
    let deleteMidStatus = 0
    const pausedOuterCancelDb = interceptNextBatch(s.db, async () => {
      const c2 = await s.deliverWaffo('subscription.canceled', 'w_r62_same_e', baseSec * 1000 + 100, {})
      innerCancelStatus = c2.status
      const pRes = await s.deliverWaffo('subscription.payment_succeeded', 'w_r62_pay', baseSec * 1000, {
        paymentId: 'wpay_r62', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
        listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
      })
      payStatus = pRes.status
      const delMid = await commerce(request('account/delete', { confirm: 'DELETE' }, s.user.cookie, `${s.user.context.accountId}:0`), s.env)
      deleteMidStatus = delMid.status
    })
    const outerCancelRes = await s.deliverWaffo('subscription.canceled', 'w_r62_same_e', baseSec * 1000 + 100, {}, pausedOuterCancelDb)
    assert.equal(innerCancelStatus, 200)
    assert.equal(payStatus, 200)
    assert.equal(deleteMidStatus, 409)
    assert.equal(outerCancelRes.status, 200)

    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_payment_events').get() as { n: number }).n, 2)
    assert.equal((s.sqlite.prepare('SELECT status FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { status: string }).status, 'pending')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'pending_renewal_confirmation'").get(s.order.id) as { n: number }).n, 1)
    const delAfter = await commerce(request('account/delete', { confirm: 'DELETE' }, s.user.cookie, `${s.user.context.accountId}:0`), s.env)
    assert.equal(delAfter.status, 409, 'Concurrent duplicate canceled event MUST NOT unblock account deletion')
  }

  // R6-2 bonus: Concurrent identical-eventId dual activation returns 200/200 without hitting starter_charges UNIQUE and grants 100 units once.
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const s = await setupWaffo('r6-2-dup-act', 'ended', (baseSec - 600) * 1000)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_r62a_p', baseSec * 1000, {
      paymentId: 'wpay_r62a', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    let innerStatus = 0
    const pausedOuterAct = interceptNextBatch(s.db, async () => {
      const r = await s.deliverWaffo('subscription.activated', 'w_r62a_same', baseSec * 1000 + 100, {
        periodNumber: 1,
        currentPeriodStart: new Date(tStart * 1000).toISOString(),
        currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
      })
      innerStatus = r.status
    })
    const outerRes = await s.deliverWaffo('subscription.activated', 'w_r62a_same', baseSec * 1000 + 100, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    }, pausedOuterAct)
    assert.equal(innerStatus, 200)
    assert.equal(outerRes.status, 200)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
    assert.equal((await entitlements(s.db, s.user.context)).units, 100)
  }

  // R6-3: Overlapping cycle 2 pending -> A(+50ms) pre-reads & pauses -> E(+60ms) resolves pending & clears review ->
  // A resumes -> order stays ended, pending stays resolved, ZERO overlapping_period_review written, delete returns 200!
  {
    const baseSec = now() - 80
    const t0 = baseSec - 100
    const tEnd = t0 + 86400
    const s = await setupWaffo('r6-3-stale-rev', null, 0)
    assert.equal((await s.deliverWaffo('subscription.activated', 'w_r63_a1', baseSec * 1000 + 10, {
      periodNumber: 1,
      currentPeriodStart: new Date(t0 * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_r63_p1', baseSec * 1000 + 20, {
      paymentId: 'wpay_r63_1', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)
    assert.equal((await s.deliverWaffo('subscription.canceled', 'w_r63_c1', baseSec * 1000 + 30, {})).status, 200)
    assert.equal((await s.deliverWaffo('subscription.payment_succeeded', 'w_r63_p2', baseSec * 1000 + 40, {
      paymentId: 'wpay_r63_2', paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 2,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })).status, 200)

    let end2Status = 0
    const pausedAct2Db = interceptNextBatch(s.db, async () => {
      const c2 = await s.deliverWaffo('subscription.canceled', 'w_r63_c2', baseSec * 1000 + 60, {})
      end2Status = c2.status
    })
    const act2Res = await s.deliverWaffo('subscription.activated', 'w_r63_a2', baseSec * 1000 + 50, {
      periodNumber: 2,
      currentPeriodStart: new Date((t0 + 10) * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    }, pausedAct2Db)
    assert.equal(end2Status, 200)
    assert.equal(act2Res.status, 200)

    assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'ended')
    assert.equal((s.sqlite.prepare("SELECT status FROM starter_pending_renewals WHERE payment_ref = 'wpay_r63_2'").get() as { status: string }).status, 'resolved')
    assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'overlapping_period_review'").get(s.order.id) as { n: number }).n, 0)
    assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0)
    const delRes = await commerce(request('account/delete', { confirm: 'DELETE' }, s.user.cookie, `${s.user.context.accountId}:0`), s.env)
    assert.equal(delRes.status, 200)
  }

  // R7-1: Late valid non-overlapping period arriving while order is ended MUST persist ONLY the objective
  // starter_subscription_periods fact (staying ended, 0 windows, 0 batches, 0 reviews) so subsequent
  // periodless reactivation (uncanceled / activated / recovered) reconciles and grants 100 units across all 4 orderings.
  for (const reactivateType of ['subscription.uncanceled', 'subscription.activated', 'subscription.recovered'] as const) {
    const tag = reactivateType.slice('subscription.'.length)
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const payPayload = (payId: string) => ({
      paymentId: payId, paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })
    const renewPayload = {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
    }

    const assertFinal100 = async (s: Awaited<ReturnType<typeof setupWaffo>>, label: string) => {
      assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active', label)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1, label)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1, label)
      assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1, label)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1, label)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0, label)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0, label)
      assert.equal((await entitlements(s.db, s.user.context)).units, 100, label)
    }

    // Order 1: P(+20) -> R(+30) -> E(+40) -> U(+50) = 100 units
    {
      const s = await setupWaffo(`r7-1-o1-${tag}`, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_r71_o1_p_${tag}`, baseSec * 1000 + 20, payPayload(`wpay_r71_o1_${tag}`))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_r71_o1_r_${tag}`, baseSec * 1000 + 30, renewPayload)).status, 200)
      assert.equal((await s.deliverWaffo('subscription.canceled', `w_r71_o1_e_${tag}`, baseSec * 1000 + 40, {})).status, 200)
      assert.equal((await entitlements(s.db, s.user.context)).units, 0)
      assert.equal((await s.deliverWaffo(reactivateType, `w_r71_o1_u_${tag}`, baseSec * 1000 + 50, {})).status, 200)
      await assertFinal100(s, `Order 1 (${tag})`)
    }

    // Order 2: P(+20) -> E(+40) -> R(+30) -> U(+50) + full same-eventId replay = 100 units
    {
      const s = await setupWaffo(`r7-1-o2-${tag}`, 'active', (baseSec - 600) * 1000)
      const sendP = () => s.deliverWaffo('subscription.payment_succeeded', `w_r71_o2_p_${tag}`, baseSec * 1000 + 20, payPayload(`wpay_r71_o2_${tag}`))
      const sendE = () => s.deliverWaffo('subscription.canceled', `w_r71_o2_e_${tag}`, baseSec * 1000 + 40, {})
      const sendR = () => s.deliverWaffo('subscription.renewed', `w_r71_o2_r_${tag}`, baseSec * 1000 + 30, renewPayload)
      const sendU = () => s.deliverWaffo(reactivateType, `w_r71_o2_u_${tag}`, baseSec * 1000 + 50, {})

      assert.equal((await sendP()).status, 200)
      assert.equal((await sendE()).status, 200)
      assert.equal((await sendR()).status, 200)
      // While ended: period fact persisted, order stays ended, latest event stays E, 0 windows, 0 batches, 0 reviews, 0 credits.
      const midOrder = s.sqlite.prepare('SELECT subscription_status, subscription_checked_event_ref, revision FROM starter_orders WHERE id = ?')
        .get(s.order.id) as { subscription_status: string; subscription_checked_event_ref: string; revision: number }
      assert.equal(midOrder.subscription_status, 'ended')
      assert.equal(midOrder.subscription_checked_event_ref, `subscription.canceled:w_r71_o2_e_${tag}`)
      assert.equal(midOrder.revision, 3)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 0)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0)
      assert.equal((await entitlements(s.db, s.user.context)).units, 0)

      assert.equal((await sendU()).status, 200)
      await assertFinal100(s, `Order 2 (${tag})`)
      // Replay all 4 events with identical eventIds
      assert.equal((await sendP()).status, 200)
      assert.equal((await sendE()).status, 200)
      assert.equal((await sendR()).status, 200)
      assert.equal((await sendU()).status, 200)
      await assertFinal100(s, `Order 2 replay (${tag})`)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_payment_events').get() as { n: number }).n, 4)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_payment_event_details').get() as { n: number }).n, 4)
      assert.equal((s.sqlite.prepare('SELECT revision FROM starter_orders WHERE id = ?').get(s.order.id) as { revision: number }).revision, 4)
    }

    // Order 3: P(+20) -> E(+40) -> U(+50) -> R(+30) = 100 units
    {
      const s = await setupWaffo(`r7-1-o3-${tag}`, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_r71_o3_p_${tag}`, baseSec * 1000 + 20, payPayload(`wpay_r71_o3_${tag}`))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.canceled', `w_r71_o3_e_${tag}`, baseSec * 1000 + 40, {})).status, 200)
      assert.equal((await s.deliverWaffo(reactivateType, `w_r71_o3_u_${tag}`, baseSec * 1000 + 50, {})).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_r71_o3_r_${tag}`, baseSec * 1000 + 30, renewPayload)).status, 200)
      await assertFinal100(s, `Order 3 (${tag})`)
    }

    // Order 4: initial NULL status -> P(+20) -> R(+30) paused before first batch -> E(+40) commits ->
    // R resumes (CAS retry persists period while ended) -> U(+50) = 100 units
    {
      const s = await setupWaffo(`r7-1-o4-${tag}`, null, 0)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_r71_o4_p_${tag}`, baseSec * 1000 + 20, payPayload(`wpay_r71_o4_${tag}`))).status, 200)
      let cancelStatus = 0
      const pausedRenewDb = interceptNextBatch(s.db, async () => {
        const eRes = await s.deliverWaffo('subscription.canceled', `w_r71_o4_e_${tag}`, baseSec * 1000 + 40, {})
        cancelStatus = eRes.status
      })
      const rRes = await s.deliverWaffo('subscription.renewed', `w_r71_o4_r_${tag}`, baseSec * 1000 + 30, renewPayload, pausedRenewDb)
      assert.equal(cancelStatus, 200)
      assert.equal(rRes.status, 200)
      assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'ended')
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0)
      assert.equal((await entitlements(s.db, s.user.context)).units, 0)
      assert.equal((await s.deliverWaffo(reactivateType, `w_r71_o4_u_${tag}`, baseSec * 1000 + 50, {})).status, 200)
      await assertFinal100(s, `Order 4 (${tag})`)
    }
  }

  // R8-1: Full 24 permutations of [P(+20), R(+30), E(+40), U(+50)] x 3 reactivation types = 72 cases,
  // each delivered + replayed with identical eventIds -> 72/72 MUST grant exactly 100 units with 0 reviews!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const permute = <T>(items: T[]): T[][] => {
      if (items.length <= 1) return [items]
      const out: T[][] = []
      for (let idx = 0; idx < items.length; idx++) {
        const head = items[idx]
        const rest = [...items.slice(0, idx), ...items.slice(idx + 1)]
        for (const tail of permute(rest)) out.push([head, ...tail])
      }
      return out
    }
    const allPerms = permute(['P', 'R', 'E', 'U'] as const)
    assert.equal(allPerms.length, 24)

    for (const reactivateType of ['subscription.uncanceled', 'subscription.activated', 'subscription.recovered'] as const) {
      const tag = reactivateType.slice('subscription.'.length)
      for (const perm of allPerms) {
        const permKey = perm.join('')
        const s = await setupWaffo(`r8-1-${tag}-${permKey}`, 'active', (baseSec - 600) * 1000)
        const dispatch = (step: 'P' | 'R' | 'E' | 'U') => {
          if (step === 'P') {
            return s.deliverWaffo('subscription.payment_succeeded', `w_r81_${tag}_${permKey}_p`, baseSec * 1000 + 20, {
              paymentId: `wpay_r81_${tag}_${permKey}`, paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
              listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
            })
          }
          if (step === 'R') {
            return s.deliverWaffo('subscription.renewed', `w_r81_${tag}_${permKey}_r`, baseSec * 1000 + 30, {
              periodNumber: 1,
              currentPeriodStart: new Date(tStart * 1000).toISOString(),
              currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
            })
          }
          if (step === 'E') {
            return s.deliverWaffo('subscription.canceled', `w_r81_${tag}_${permKey}_e`, baseSec * 1000 + 40, {})
          }
          return s.deliverWaffo(reactivateType, `w_r81_${tag}_${permKey}_u`, baseSec * 1000 + 50, {})
        }
        const assertPermState = async (phase: string) => {
          const label = `R8-1 ${tag} ${permKey} (${phase})`
          const ord = s.sqlite.prepare('SELECT subscription_status, revision FROM starter_orders WHERE id = ?')
            .get(s.order.id) as { subscription_status: string; revision: number }
          assert.equal(ord.subscription_status, 'active', label)
          assert.equal(ord.revision, 4, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_payment_events').get() as { n: number }).n, 4, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_payment_event_details').get() as { n: number }).n, 4, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1, label)
          assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0, label)
          assert.equal((await entitlements(s.db, s.user.context)).units, 100, label)
        }
        for (const step of perm) assert.equal((await dispatch(step)).status, 200)
        await assertPermState('initial')
        for (const step of perm) assert.equal((await dispatch(step)).status, 200)
        await assertPermState('replay')
      }
    }
  }

  // R8-2: After A1, P1, P2 (second paid unwindowed charge), all 3 orderings H->J->U, J->H->U, J->U->H
  // (plus full same-eventId replay) MUST keep 100 units, 1 active window, 1 batch, and record EXACTLY 1 overlapping_period_review!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const tailOrders = [
      ['H', 'J', 'U'],
      ['J', 'H', 'U'],
      ['J', 'U', 'H'],
    ] as const
    for (const tail of tailOrders) {
      const tailKey = tail.join('')
      const s = await setupWaffo(`r8-2-${tailKey}`, 'active', (baseSec - 600) * 1000)
      const sendA1 = () => s.deliverWaffo('subscription.activated', `w_r82_${tailKey}_a1`, baseSec * 1000 + 10, {
        periodNumber: 1,
        currentPeriodStart: new Date(tStart * 1000).toISOString(),
        currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
      })
      const sendP1 = () => s.deliverWaffo('subscription.payment_succeeded', `w_r82_${tailKey}_p1`, baseSec * 1000 + 20, {
        paymentId: `wpay_r82_${tailKey}_1`, paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
        listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
      })
      const sendP2 = () => s.deliverWaffo('subscription.payment_succeeded', `w_r82_${tailKey}_p2`, baseSec * 1000 + 40, {
        paymentId: `wpay_r82_${tailKey}_2`, paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 2,
        listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
      })
      const sendTail = (step: 'H' | 'J' | 'U') => {
        if (step === 'H') {
          return s.deliverWaffo('subscription.activated', `w_r82_${tailKey}_h`, baseSec * 1000 + 50, {
            periodNumber: 2,
            currentPeriodStart: new Date((tStart + 10) * 1000).toISOString(),
            currentPeriodEnd: new Date(tEnd * 1000).toISOString(),
          })
        }
        if (step === 'J') {
          return s.deliverWaffo('subscription.canceled', `w_r82_${tailKey}_j`, baseSec * 1000 + 60, {})
        }
        return s.deliverWaffo('subscription.uncanceled', `w_r82_${tailKey}_u`, baseSec * 1000 + 70, {})
      }

      assert.equal((await sendA1()).status, 200)
      assert.equal((await sendP1()).status, 200)
      assert.equal((await sendP2()).status, 200)
      for (const step of tail) assert.equal((await sendTail(step)).status, 200)

      const assertR82 = async (phase: string) => {
        const label = `R8-2 ${tailKey} (${phase})`
        assert.equal((s.sqlite.prepare('SELECT subscription_status FROM starter_orders WHERE id = ?').get(s.order.id) as { subscription_status: string }).subscription_status, 'active', label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 2, label)
        assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 1, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_pending_renewals WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0, label)
        assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'overlapping_period_review'").get(s.order.id) as { n: number }).n, 1, label)
        assert.equal((await entitlements(s.db, s.user.context)).units, 100, label)
      }
      await assertR82('initial')
      // Replay all 6 deliveries with identical eventIds
      assert.equal((await sendA1()).status, 200)
      assert.equal((await sendP1()).status, 200)
      assert.equal((await sendP2()).status, 200)
      for (const step of tail) assert.equal((await sendTail(step)).status, 200)
      await assertR82('replay')
    }
  }

  // R9-1: Unresolved overlapping_period_review MUST persistently isolate P2 across all 5 orderings
  // even after P1 is fully refunded (D) and a periodless recovery (W) arrives, and a subsequent
  // cycle-1 recharge (P1b) must fulfill cleanly on cycle 1 across all 3 full sequences!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const tEnd = tStart + 86400
    const period = (n: number, start: number, end: number) => ({
      periodNumber: n,
      currentPeriodStart: new Date(start * 1000).toISOString(),
      currentPeriodEnd: new Date(end * 1000).toISOString(),
    })
    const pay = (id: string, n: number) => ({
      paymentId: id,
      paymentStatus: 'succeeded',
      chargedAmount: '10.00',
      periodNumber: n,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })

    // 3 full sequences: H->J->U->D->W, J->H->U->D->W, J->U->H->D->W (+ full replay + cycle 1 recharge +110)
    for (const tail of [['H', 'J', 'U'], ['J', 'H', 'U'], ['J', 'U', 'H']] as const) {
      const key = `r91f-${tail.join('')}`
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      const p1Id = `wpay_${key}_1`
      const p2Id = `wpay_${key}_2`
      const p1bId = `wpay_${key}_1b`
      const p2EventId = `w_${key}_p2`
      const steps: Record<string, [string, number, Record<string, unknown>]> = {
        A: ['subscription.activated', 10, period(1, tStart, tEnd)],
        P: ['subscription.payment_succeeded', 20, pay(p1Id, 1)],
        Q: ['subscription.payment_succeeded', 40, pay(p2Id, 2)],
        H: ['subscription.activated', 50, period(2, tStart + 10, tEnd)],
        J: ['subscription.canceled', 60, {}],
        U: ['subscription.uncanceled', 70, {}],
        D: ['refund.succeeded', 80, {
          paymentId: p1Id, refundStatus: 'succeeded', refundedAmount: '10.00', originalChargedAmount: '10.00',
        }],
        W: ['subscription.recovered', 90, {}],
      }
      const seq = ['A', 'P', 'Q', ...tail, 'D', 'W'] as const
      const runSeq = async () => {
        for (const k of seq) {
          const [type, ms, fields] = steps[k]
          const evId = k === 'Q' ? p2EventId : `w_${key}_${k.toLowerCase()}`
          assert.equal((await s.deliverWaffo(type, evId, baseSec * 1000 + ms, fields)).status, 200)
        }
      }
      const assertAfterW = async (phase: string) => {
        const label = `R9-1 full ${tail.join('')} (${phase})`
        const ord = s.sqlite.prepare('SELECT subscription_status, revision FROM starter_orders WHERE id = ?')
          .get(s.order.id) as { subscription_status: string; revision: number }
        assert.equal(ord.subscription_status, 'active', label)
        assert.equal(ord.revision, 8, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_payment_events').get() as { n: number }).n, 8, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 2, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1, label)
        assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 0, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1, label)
        const reviews = s.sqlite.prepare("SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = ?").all(s.order.id) as { event_ref: string; reason: string }[]
        assert.deepEqual(reviews.map(r => ({ event_ref: r.event_ref, reason: r.reason })), [{ event_ref: `subscription.payment_succeeded:${p2EventId}`, reason: 'overlapping_period_review' }], label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_review_resolutions').get() as { n: number }).n, 0, label)
        assert.equal((await entitlements(s.db, s.user.context)).units, 0, label)
      }

      await runSeq()
      await assertAfterW('initial')
      await runSeq()
      await assertAfterW('replay')

      // Follow up with a fresh cycle-1 recharge (+110ms) and replay it -> ALL 3 sequences MUST fulfill on cycle 1!
      const sendP1b = () => s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p1b`, baseSec * 1000 + 110, pay(p1bId, 1))
      assert.equal((await sendP1b()).status, 200)
      assert.equal((await sendP1b()).status, 200)

      const activeWin = s.sqlite.prepare(`SELECT w.cycle_ref, c.payment_ref
        FROM starter_active_service_windows w JOIN starter_charges c ON c.id = w.charge_id
        WHERE w.order_id = ? AND w.status = 'active'`).all(s.order.id) as { cycle_ref: string; payment_ref: string }[]
      assert.deepEqual(activeWin.map(w => ({ cycle_ref: w.cycle_ref, payment_ref: w.payment_ref })), [{ cycle_ref: `${s.subRef}:1`, payment_ref: p1bId }], `R9-1 recharge ${tail.join('')}: active window must belong to cycle 1 recharge`)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 3)
      assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1)
      assert.equal((await entitlements(s.db, s.user.context)).units, 100)
    }

    // 2 short sequences: H->J->D->W and J->H->D->W (+ full replay) -> BOTH 0 units, 0 active windows, 1 unresolved P2 review
    for (const pair of [['H', 'J'], ['J', 'H']] as const) {
      const key = `r91s-${pair.join('')}`
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      const p1Id = `wpay_${key}_1`
      const p2Id = `wpay_${key}_2`
      const p2EventId = `w_${key}_p2`
      const steps: Record<string, [string, number, Record<string, unknown>]> = {
        A: ['subscription.activated', 10, period(1, tStart, tEnd)],
        P: ['subscription.payment_succeeded', 20, pay(p1Id, 1)],
        Q: ['subscription.payment_succeeded', 40, pay(p2Id, 2)],
        H: ['subscription.activated', 50, period(2, tStart + 10, tEnd)],
        J: ['subscription.canceled', 60, {}],
        D: ['refund.succeeded', 80, {
          paymentId: p1Id, refundStatus: 'succeeded', refundedAmount: '10.00', originalChargedAmount: '10.00',
        }],
        W: ['subscription.recovered', 90, {}],
      }
      const seq = ['A', 'P', 'Q', ...pair, 'D', 'W'] as const
      for (const phase of ['initial', 'replay']) {
        for (const k of seq) {
          const [type, ms, fields] = steps[k]
          const evId = k === 'Q' ? p2EventId : `w_${key}_${k.toLowerCase()}`
          assert.equal((await s.deliverWaffo(type, evId, baseSec * 1000 + ms, fields)).status, 200)
        }
        const label = `R9-1 short ${pair.join('')} (${phase})`
        assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 0, label)
        assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_credit_batches').get() as { n: number }).n, 1, label)
        const reviews = s.sqlite.prepare('SELECT event_ref, reason FROM starter_billing_reviews WHERE order_id = ?').all(s.order.id) as { event_ref: string; reason: string }[]
        assert.deepEqual(reviews.map(r => ({ event_ref: r.event_ref, reason: r.reason })), [{ event_ref: `subscription.payment_succeeded:${p2EventId}`, reason: 'overlapping_period_review' }], label)
        assert.equal((await entitlements(s.db, s.user.context)).units, 0, label)
      }
    }
  }

  // R9-2: Business-timestamp monotonic LWW on starter_subscription_periods (`observed_at`) guarantees
  // all 6 same-cycle revision orderings (3 extend + 3 shorten, plus full same-eventId replay) converge
  // to the exact authoritative window and balance regardless of arrival order!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const shortEnd = baseSec + 20 // valid at event time S, expired at readback now() = S + 80
    const longEnd = tStart + 86400
    const period = (n: number, start: number, end: number) => ({
      periodNumber: n,
      currentPeriodStart: new Date(start * 1000).toISOString(),
      currentPeriodEnd: new Date(end * 1000).toISOString(),
    })
    const pay = (id: string) => ({
      paymentId: id,
      paymentStatus: 'succeeded',
      chargedAmount: '10.00',
      periodNumber: 1,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })

    const cases = [
      { mode: 'extend', rEnd: shortEnd, uEnd: longEnd, expectedEnd: longEnd, expectedUnits: 100 },
      { mode: 'shorten', rEnd: longEnd, uEnd: shortEnd, expectedEnd: shortEnd, expectedUnits: 0 },
    ] as const

    for (const c of cases) {
      for (const seq of ['ERUP', 'ERPU', 'EURP'] as const) {
        const key = `r92-${c.mode}-${seq}`
        const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
        const events: Record<string, [string, number, Record<string, unknown>]> = {
          P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}`)],
          R: ['subscription.renewed', 30, period(1, tStart, c.rEnd)],
          E: ['subscription.canceled', 40, {}],
          U: ['subscription.uncanceled', 50, period(1, tStart, c.uEnd)],
        }
        for (const phase of ['initial', 'replay']) {
          for (const k of seq) {
            const [type, ms, fields] = events[k]
            assert.equal((await s.deliverWaffo(type, `w_${key}_${k.toLowerCase()}`, baseSec * 1000 + ms, fields)).status, 200)
          }
          const label = `R9-2 ${c.mode} ${seq} (${phase})`
          const ord = s.sqlite.prepare('SELECT subscription_status, revision, subscription_checked FROM starter_orders WHERE id = ?')
            .get(s.order.id) as { subscription_status: string; revision: number; subscription_checked: number }
          assert.equal(ord.subscription_status, 'active', label)
          assert.equal(ord.revision, 4, label)
          assert.equal(ord.subscription_checked, baseSec * 1000 + 50, label)
          const per = s.sqlite.prepare('SELECT starts, expires, observed_at FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { starts: number; expires: number; observed_at: number }
          assert.deepEqual({ starts: per.starts, expires: per.expires, observed_at: per.observed_at }, { starts: tStart, expires: c.expectedEnd, observed_at: baseSec * 1000 + 50 }, label)
          const win = s.sqlite.prepare("SELECT starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'")
            .get(s.order.id) as { starts_at: number; expires_at: number }
          assert.deepEqual({ starts_at: win.starts_at, expires_at: win.expires_at }, { starts_at: tStart, expires_at: c.expectedEnd }, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0, label)
          assert.equal((await entitlements(s.db, s.user.context)).units, c.expectedUnits, label)
        }
      }
    }

    // Same-millisecond distinct period bounds must NOT silently overwrite and must route to manual review.
    {
      const key = 'r92-same-ms'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r1`, baseSec * 1000 + 50, period(1, tStart, longEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u2`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      const per = s.sqlite.prepare('SELECT starts, expires, observed_at, conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ?')
        .get(s.order.id) as { starts: number; expires: number; observed_at: number; conflict_event_ref: string | null; conflict_details: string | null }
      assert.deepEqual({ starts: per.starts, expires: per.expires, observed_at: per.observed_at }, { starts: tStart, expires: longEnd, observed_at: baseSec * 1000 + 50 })
      assert.equal(per.conflict_event_ref, `subscription.uncanceled:w_${key}_u2`)
      assert.ok(per.conflict_details)
      assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'overlapping_period_review'").get(s.order.id) as { n: number }).n, 1)
    }
  }

  // R10-1: Full 24 extend + 24 shorten permutations (48/48, including PREU/PRUE/RPEU/RPUE) +
  // 4 restricted same-cycle revision controls (spent, held, refunded, overlapping) + concurrent reserveTask race!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const shortEnd = baseSec + 20 // valid at event time S, expired at readback now() = S + 80
    const longEnd = tStart + 86400
    const period = (n: number, start: number, end: number) => ({
      periodNumber: n,
      currentPeriodStart: new Date(start * 1000).toISOString(),
      currentPeriodEnd: new Date(end * 1000).toISOString(),
    })
    const pay = (id: string, n = 1) => ({
      paymentId: id,
      paymentStatus: 'succeeded',
      chargedAmount: '10.00',
      periodNumber: n,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })
    const permute = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [[...items]]
      const out: T[][] = []
      for (let idx = 0; idx < items.length; idx++) {
        const head = items[idx]
        const rest = [...items.slice(0, idx), ...items.slice(idx + 1)]
        for (const tail of permute(rest)) out.push([head, ...tail])
      }
      return out
    }
    const all24 = permute(['P', 'R', 'E', 'U'] as const)
    assert.equal(all24.length, 24)
    const inputHash = 'a'.repeat(64)

    for (const cfg of [
      { mode: 'extend', rEnd: shortEnd, uEnd: longEnd, expectedEnd: longEnd, expectedUnits: 100, expectPro: true },
      { mode: 'shorten', rEnd: longEnd, uEnd: shortEnd, expectedEnd: shortEnd, expectedUnits: 0, expectPro: false },
    ] as const) {
      for (const perm of all24) {
        const seq = perm.join('')
        const key = `r101-${cfg.mode}-${seq}`
        const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
        const events: Record<'P' | 'R' | 'E' | 'U', [string, number, Record<string, unknown>]> = {
          P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}`)],
          R: ['subscription.renewed', 30, period(1, tStart, cfg.rEnd)],
          E: ['subscription.canceled', 40, {}],
          U: ['subscription.uncanceled', 50, period(1, tStart, cfg.uEnd)],
        }
        for (const phase of ['initial', 'replay']) {
          for (const step of perm) {
            const [type, ms, fields] = events[step]
            assert.equal((await s.deliverWaffo(type, `w_${key}_${step.toLowerCase()}`, baseSec * 1000 + ms, fields)).status, 200)
          }
          const label = `R10-1 ${cfg.mode} ${seq} (${phase})`
          const ord = s.sqlite.prepare('SELECT subscription_status, revision, subscription_checked FROM starter_orders WHERE id = ?')
            .get(s.order.id) as { subscription_status: string; revision: number; subscription_checked: number }
          assert.equal(ord.subscription_status, 'active', label)
          assert.equal(ord.revision, 4, label)
          assert.equal(ord.subscription_checked, baseSec * 1000 + 50, label)
          const per = s.sqlite.prepare('SELECT starts, expires, observed_at FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { starts: number; expires: number; observed_at: number }
          assert.deepEqual({ starts: per.starts, expires: per.expires, observed_at: per.observed_at }, { starts: tStart, expires: cfg.expectedEnd, observed_at: baseSec * 1000 + 50 }, label)
          const win = s.sqlite.prepare("SELECT starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'")
            .get(s.order.id) as { starts_at: number; expires_at: number; status: string }
          assert.deepEqual({ starts_at: win.starts_at, expires_at: win.expires_at, status: win.status }, { starts_at: tStart, expires_at: cfg.expectedEnd, status: 'active' }, label)
          const batch = s.sqlite.prepare('SELECT starts, expires, units, revoked FROM starter_credit_batches').get() as { starts: number; expires: number; units: number; revoked: number }
          assert.deepEqual({ starts: batch.starts, expires: batch.expires, units: batch.units, revoked: batch.revoked }, { starts: tStart, expires: cfg.expectedEnd, units: 100, revoked: 0 }, label)
          const grants = s.sqlite.prepare("SELECT count(*) AS n, SUM(units) AS total FROM starter_credit_ledger WHERE action = 'grant'").get() as { n: number; total: number }
          assert.deepEqual({ n: grants.n, total: grants.total }, { n: 1, total: 100 }, label)
          const hist = await chargeHistory(s.db, s.user.context, 'test', s.order.id)
          assert.equal(hist.length, 1, label)
          assert.equal(hist[0].starts, tStart, label)
          assert.equal(hist[0].expires, cfg.expectedEnd, label)
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ?').get(s.order.id) as { n: number }).n, 0, label)
          const ent = await entitlements(s.db, s.user.context)
          assert.equal(ent.units, cfg.expectedUnits, label)
          assert.deepEqual(ent.features, cfg.expectPro ? ['pro'] : [], label)
          assert.deepEqual(ent.subscriptions, cfg.expectPro ? [s.order.id] : [], label)
        }
        // Verify real credit reservation & settlement on key previously-failing sequences (PREU/PRUE/RPEU/RPUE) + ERUP
        if (['PREU', 'PRUE', 'RPEU', 'RPUE', 'ERUP'].includes(seq)) {
          if (cfg.expectPro) {
            const res = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_spend`, inputHash, units: 10 })
            assert.equal(res.created, true)
            const settled = await settleTask(s.db, res.task.id)
            assert.equal(settled?.state, 'spent')
            assert.equal((await entitlements(s.db, s.user.context)).units, 90)
          } else {
            await assert.rejects(
              () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_fail`, inputHash, units: 10 }),
              err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
            )
          }
        }
      }
    }

    // 4 restricted same-cycle revision controls: spent, held, refunded, overlapping + concurrent reserveTask race
    // Control 1: spent = 10 -> preserve history & record 1 auditable period_revision_review
    {
      const key = 'r101-ctl-spent'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 30, period(1, tStart, longEnd))).status, 200)
      const res = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_use`, inputHash, units: 10 })
      await settleTask(s.db, res.task.id)
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      const per = s.sqlite.prepare('SELECT starts, expires, observed_at FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { starts: number; expires: number; observed_at: number }
      const win = s.sqlite.prepare("SELECT starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { starts_at: number; expires_at: number }
      const batch = s.sqlite.prepare('SELECT starts, expires FROM starter_credit_batches').get() as { starts: number; expires: number }
      assert.deepEqual({ starts: per.starts, expires: per.expires }, { starts: tStart, expires: longEnd })
      assert.deepEqual({ starts: win.starts_at, expires: win.expires_at }, { starts: tStart, expires: longEnd })
      assert.deepEqual({ starts: batch.starts, expires: batch.expires }, { starts: tStart, expires: longEnd })
      assert.equal((await entitlements(s.db, s.user.context)).units, 90)
      const rev = s.sqlite.prepare(`SELECT r.reason, r.event_ref, ped.details
        FROM starter_billing_reviews r
        JOIN starter_payment_event_details ped ON ped.provider = r.provider AND ped.environment = r.environment AND ped.event_ref = r.event_ref
       WHERE r.order_id = ?`).all(s.order.id) as { reason: string; event_ref: string; details: string }[]
      assert.equal(rev.length, 1)
      assert.equal(rev[0].reason, 'period_revision_review')
      const detail = JSON.parse(rev[0].details) as Record<string, unknown>
      assert.equal(detail.order_id, s.order.id)
      assert.equal(detail.subscription_ref, s.subRef)
      assert.equal(detail.cycle_ref, `${s.subRef}:1`)
      assert.ok(detail.charge_id)
      assert.equal(detail.old_starts, tStart)
      assert.equal(detail.old_expires, longEnd)
      assert.equal(detail.new_starts, tStart)
      assert.equal(detail.new_expires, shortEnd)
      assert.equal(detail.event_ref, rev[0].event_ref)
      assert.equal(detail.revision_block_reason, 'in_use')
    }

    // Control 2: held = 10 -> preserve history & record 1 auditable period_revision_review
    {
      const key = 'r101-ctl-held'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 30, period(1, tStart, longEnd))).status, 200)
      await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_hold`, inputHash, units: 10 })
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      const per = s.sqlite.prepare('SELECT starts, expires FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { starts: number; expires: number }
      const win = s.sqlite.prepare("SELECT starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { starts_at: number; expires_at: number }
      const batch = s.sqlite.prepare('SELECT starts, expires FROM starter_credit_batches').get() as { starts: number; expires: number }
      assert.deepEqual({ starts: per.starts, expires: per.expires }, { starts: tStart, expires: longEnd })
      assert.deepEqual({ starts: win.starts_at, expires: win.expires_at }, { starts: tStart, expires: longEnd })
      assert.deepEqual({ starts: batch.starts, expires: batch.expires }, { starts: tStart, expires: longEnd })
      assert.equal((await entitlements(s.db, s.user.context)).units, 90)
      const rev = s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'period_revision_review'").get(s.order.id) as { n: number }
      assert.equal(rev.n, 1)
    }

    // Control 3: fully refunded -> preserve history & record 1 auditable period_revision_review
    {
      const key = 'r101-ctl-refunded'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 30, period(1, tStart, shortEnd))).status, 200)
      assert.equal((await s.deliverWaffo('refund.succeeded', `w_${key}_d`, baseSec * 1000 + 40, {
        paymentId: `wpay_${key}`, refundStatus: 'succeeded', refundedAmount: '10.00', originalChargedAmount: '10.00',
      })).status, 200)
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, longEnd))).status, 200)
      const per = s.sqlite.prepare('SELECT starts, expires FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { starts: number; expires: number }
      const win = s.sqlite.prepare('SELECT starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ?').get(s.order.id) as { starts_at: number; expires_at: number; status: string }
      const batch = s.sqlite.prepare('SELECT starts, expires, revoked FROM starter_credit_batches').get() as { starts: number; expires: number; revoked: number }
      assert.deepEqual({ starts: per.starts, expires: per.expires }, { starts: tStart, expires: shortEnd })
      assert.deepEqual({ starts_at: win.starts_at, expires_at: win.expires_at, status: win.status }, { starts_at: tStart, expires_at: shortEnd, status: 'refunded' })
      assert.deepEqual({ starts: batch.starts, expires: batch.expires, revoked: batch.revoked }, { starts: tStart, expires: shortEnd, revoked: 1 })
      const rev = s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'period_revision_review'").get(s.order.id) as { n: number }
      assert.equal(rev.n, 1)
    }

    // Control 4: overlapping another active window -> preserve history & record 1 auditable period_revision_review
    {
      const key = 'r101-ctl-overlap'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      const c1End = tStart + 1000
      const c2End = tStart + 2000
      assert.equal((await s.deliverWaffo('subscription.activated', `w_${key}_a1`, baseSec * 1000 + 10, period(1, tStart, c1End))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p1`, baseSec * 1000 + 20, pay(`wpay_${key}_1`, 1))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.activated', `w_${key}_a2`, baseSec * 1000 + 30, period(2, c1End, c2End))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p2`, baseSec * 1000 + 40, pay(`wpay_${key}_2`, 2))).status, 200)
      // Attempt to extend cycle 1 into cycle 2 [tStart, tStart + 1500)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_u1`, baseSec * 1000 + 50, period(1, tStart, tStart + 1500))).status, 200)
      const per1 = s.sqlite.prepare('SELECT starts, expires FROM starter_subscription_periods WHERE order_id = ? AND cycle_ref = ?').get(s.order.id, `${s.subRef}:1`) as { starts: number; expires: number }
      const win1 = s.sqlite.prepare("SELECT starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ? AND cycle_ref = ? AND status = 'active'").get(s.order.id, `${s.subRef}:1`) as { starts_at: number; expires_at: number }
      assert.deepEqual({ starts: per1.starts, expires: per1.expires }, { starts: tStart, expires: c1End })
      assert.deepEqual({ starts: win1.starts_at, expires: win1.expires_at }, { starts: tStart, expires: c1End })
      const rev = s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'period_revision_review'").get(s.order.id) as { n: number }
      assert.equal(rev.n, 1)
    }

    // Control 5: concurrent reserveTask race during revision batch -> starter_guard_batch_revise_in_use rolls back
    // the entire revision batch and retries cleanly into the restricted review branch!
    {
      const key = 'r101-ctl-race'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 30, period(1, tStart, longEnd))).status, 200)
      let reservedDuringPause = false
      const racedDb = interceptNextBatch(s.db, async () => {
        const res = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_race`, inputHash, units: 10 })
        reservedDuringPause = res.created
      })
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd), racedDb)).status, 200)
      assert.equal(reservedDuringPause, true)
      const per = s.sqlite.prepare('SELECT starts, expires FROM starter_subscription_periods WHERE order_id = ?').get(s.order.id) as { starts: number; expires: number }
      const win = s.sqlite.prepare("SELECT starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { starts_at: number; expires_at: number }
      const batch = s.sqlite.prepare('SELECT starts, expires, held FROM starter_batch_balance').get() as { starts: number; expires: number; held: number }
      assert.deepEqual({ starts: per.starts, expires: per.expires }, { starts: tStart, expires: longEnd })
      assert.deepEqual({ starts: win.starts_at, expires: win.expires_at }, { starts: tStart, expires: longEnd })
      assert.deepEqual({ starts: batch.starts, expires: batch.expires, held: batch.held }, { starts: tStart, expires: longEnd, held: 10 })
      assert.equal((await entitlements(s.db, s.user.context)).units, 90)
      const rev = s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'period_revision_review'").get(s.order.id) as { n: number }
      assert.equal(rev.n, 1)
    }
  }

  // R10-2: Same-millisecond distinct period conflict MUST persistently freeze cycle 1 across all 6
  // 3-event permutations (RUP, URP, RPU, UPR, PRU, PUR), survive periodless recovery, leave unrelated
  // cycle 2 unaffected, and fulfill idempotently on explicit resolvePeriodConflict()!
  {
    const baseSec = now() - 80
    const tStart = baseSec - 100
    const shortEnd = baseSec + 20 // expired at readback now() = S + 80
    const longEnd = tStart + 86400
    const period = (n: number, start: number, end: number) => ({
      periodNumber: n,
      currentPeriodStart: new Date(start * 1000).toISOString(),
      currentPeriodEnd: new Date(end * 1000).toISOString(),
    })
    const pay = (id: string, n = 1) => ({
      paymentId: id,
      paymentStatus: 'succeeded',
      chargedAmount: '10.00',
      periodNumber: n,
      listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
    })
    const inputHash = 'b'.repeat(64)
    const sixPerms = ['RUP', 'URP', 'RPU', 'UPR', 'PRU', 'PUR'] as const

    for (const resolveMode of ['long', 'short'] as const) {
      const targetEnd = resolveMode === 'long' ? longEnd : shortEnd
      const expectedResolvedUnits = resolveMode === 'long' ? 100 : 0
      for (const perm of sixPerms) {
        const key = `r102-${resolveMode}-${perm}`
        const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
        const events: Record<'R' | 'U' | 'P', [string, number, Record<string, unknown>]> = {
          R: ['subscription.renewed', 50, period(1, tStart, longEnd)],
          U: ['subscription.uncanceled', 50, period(1, tStart, shortEnd)],
          P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}`, 1)],
        }
        const deliverAll = async () => {
          for (const step of perm) {
            const [type, ms, fields] = events[step as 'R' | 'U' | 'P']
            assert.equal((await s.deliverWaffo(type, `w_${key}_${step.toLowerCase()}`, baseSec * 1000 + ms, fields)).status, 200)
          }
        }
        const assertFrozen = async (phase: string) => {
          const label = `R10-2 ${resolveMode} ${perm} (${phase})`
          const ent = await entitlements(s.db, s.user.context)
          assert.equal(ent.units, 0, label)
          assert.deepEqual(ent.features, [], label)
          assert.deepEqual(ent.subscriptions, [], label)
          await assert.rejects(
            () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_${phase.replace(/[^a-z0-9]/gi, '_')}`, inputHash, units: 10 }),
            err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
            label,
          )
          assert.equal((s.sqlite.prepare('SELECT count(*) AS n FROM starter_charges WHERE order_id = ?').get(s.order.id) as { n: number }).n, 1, label)
          assert.equal((s.sqlite.prepare("SELECT count(*) AS n FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").get(s.order.id) as { n: number }).n, 0, label)
          const per = s.sqlite.prepare('SELECT conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ? AND cycle_ref = ?')
            .get(s.order.id, `${s.subRef}:1`) as { conflict_event_ref: string | null; conflict_details: string | null }
          assert.ok(per.conflict_event_ref, label)
          assert.ok(per.conflict_details, label)
          const cd = JSON.parse(per.conflict_details!) as Record<string, unknown>
          assert.equal(cd.order_id, s.order.id, label)
          assert.equal(cd.subscription_ref, s.subRef, label)
          assert.equal(cd.cycle_ref, `${s.subRef}:1`, label)
          assert.deepEqual(
            [cd.first_expires, cd.second_expires].sort((a, b) => Number(a) - Number(b)),
            [shortEnd, longEnd],
            label,
          )
          assert.ok(cd.first_event_ref && cd.second_event_ref && cd.first_event_ref !== cd.second_event_ref, label)
          const unresolvedReviews = s.sqlite.prepare(`SELECT r.event_ref, r.reason
            FROM starter_billing_reviews r
            LEFT JOIN starter_review_resolutions rr
              ON rr.kind = 'exception' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.event_ref
           WHERE r.order_id = ? AND rr.resolved_at IS NULL`).all(s.order.id) as { event_ref: string; reason: string }[]
          assert.equal(unresolvedReviews.length, 1, label)
          assert.equal(unresolvedReviews[0].reason, 'overlapping_period_review', label)
        }

        await deliverAll()
        await assertFrozen('initial')
        await deliverAll()
        await assertFrozen('replay')

        // Periodless recovery must NOT auto-grant the disputed cycle!
        assert.equal((await s.deliverWaffo('subscription.recovered', `w_${key}_rec`, baseSec * 1000 + 60, {})).status, 200)
        await assertFrozen('after-recovered')

        // Resolve conflict explicitly with selected bounds (long or short) bound strictly to expectedConflictEventRef
        const activeConflict = s.sqlite.prepare('SELECT conflict_event_ref FROM starter_subscription_periods WHERE order_id = ? AND cycle_ref = ?')
          .get(s.order.id, `${s.subRef}:1`) as { conflict_event_ref: string }
        const resolved1 = await resolvePeriodConflict(s.db, {
          orderId: s.order.id,
          subscriptionRef: s.subRef,
          cycleRef: `${s.subRef}:1`,
          starts: tStart,
          expires: targetEnd,
          expectedConflictEventRef: activeConflict.conflict_event_ref,
          actor: 'owner:test-operator',
          note: `Selected ${resolveMode} bounds after provider audit`,
        })
        assert.equal(resolved1.ok, true)
        assert.equal(resolved1.idempotent, false)
        assert.equal(resolved1.eventRef, activeConflict.conflict_event_ref)

        // Repeat resolvePeriodConflict + replay all original webhook events -> 100% idempotent, zero double-grant
        const resolved2 = await resolvePeriodConflict(s.db, {
          orderId: s.order.id,
          subscriptionRef: s.subRef,
          cycleRef: `${s.subRef}:1`,
          starts: tStart,
          expires: targetEnd,
          expectedConflictEventRef: activeConflict.conflict_event_ref,
          actor: 'owner:test-operator',
          note: `Selected ${resolveMode} bounds after provider audit`,
        })
        assert.equal(resolved2.ok, true)
        assert.equal(resolved2.idempotent, true)
        assert.equal(resolved2.eventRef, activeConflict.conflict_event_ref)
        await deliverAll()

        const labelRes = `R10-2 ${resolveMode} ${perm} (resolved)`
        const entRes = await entitlements(s.db, s.user.context)
        assert.equal(entRes.units, expectedResolvedUnits, labelRes)
        assert.deepEqual(entRes.features, resolveMode === 'long' ? ['pro'] : [], labelRes)
        assert.deepEqual(entRes.subscriptions, resolveMode === 'long' ? [s.order.id] : [], labelRes)
        const activeWins = s.sqlite.prepare("SELECT starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").all(s.order.id) as { starts_at: number; expires_at: number }[]
        assert.deepEqual(activeWins.map(w => ({ starts_at: w.starts_at, expires_at: w.expires_at })), [{ starts_at: tStart, expires_at: targetEnd }], labelRes)
        const grants = s.sqlite.prepare("SELECT count(*) AS n, SUM(units) AS total FROM starter_credit_ledger WHERE action = 'grant'").get() as { n: number; total: number }
        assert.deepEqual({ n: grants.n, total: grants.total }, { n: 1, total: 100 }, labelRes)
        const unresolvedAfter = s.sqlite.prepare(`SELECT count(*) AS n
          FROM starter_billing_reviews r
          LEFT JOIN starter_review_resolutions rr
            ON rr.kind = 'exception' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.event_ref
         WHERE r.order_id = ? AND rr.resolved_at IS NULL`).get(s.order.id) as { n: number }
        assert.equal(unresolvedAfter.n, 0, labelRes)

        if (resolveMode === 'long') {
          const res = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_spend`, inputHash, units: 10 })
          const settled = await settleTask(s.db, res.task.id)
          assert.equal(settled?.state, 'spent', labelRes)
          assert.equal((await entitlements(s.db, s.user.context)).units, 90, labelRes)
        } else {
          await assert.rejects(
            () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_fail_res`, inputHash, units: 10 }),
            err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
            labelRes,
          )
        }
      }
    }

    // Unrelated undisputed cycle 2 on the SAME order must fulfill 100 units normally while cycle 1 stays frozen!
    for (const perm of ['RUP', 'RPU'] as const) {
      const key = `r102-c2-${perm}`
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      const events: Record<'R' | 'U' | 'P', [string, number, Record<string, unknown>]> = {
        R: ['subscription.renewed', 50, period(1, tStart, longEnd)],
        U: ['subscription.uncanceled', 50, period(1, tStart, shortEnd)],
        P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}_1`, 1)],
      }
      for (const step of perm) {
        const [type, ms, fields] = events[step as 'R' | 'U' | 'P']
        assert.equal((await s.deliverWaffo(type, `w_${key}_${step.toLowerCase()}`, baseSec * 1000 + ms, fields)).status, 200)
      }
      assert.equal((await entitlements(s.db, s.user.context)).units, 0)
      // Cycle 2 starts at shortEnd (S + 20) and ends at shortEnd + 86400 -> active right now (S + 80) and undisputed
      assert.equal((await s.deliverWaffo('subscription.activated', `w_${key}_a2`, baseSec * 1000 + 70, period(2, shortEnd, shortEnd + 86400))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p2`, baseSec * 1000 + 80, pay(`wpay_${key}_2`, 2))).status, 200)
      const ent = await entitlements(s.db, s.user.context)
      assert.equal(ent.units, 100)
      assert.deepEqual(ent.features, ['pro'])
      const activeWin = s.sqlite.prepare("SELECT cycle_ref FROM starter_active_service_windows WHERE order_id = ? AND status = 'active'").all(s.order.id) as { cycle_ref: string }[]
      assert.deepEqual(activeWin.map(w => w.cycle_ref), [`${s.subRef}:2`])
    }

    // R11-1: Unconditional dispute freeze decoupled from batch revision (4 controls + full-refund conservation + cycle 2 isolation)
    for (const mode of ['releaseBeforeU', 'releaseAfterU', 'raceHoldDuringU', 'spentBeforeU'] as const) {
      const key = `r111-${mode}`
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 50, period(1, tStart, longEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`, 1))).status, 200)

      if (mode === 'releaseBeforeU') {
        const h = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_hold`, inputHash, units: 10 })
        assert.equal((await releaseTask(s.db, h.task.id))?.state, 'released')
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      } else if (mode === 'releaseAfterU') {
        const h = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_hold`, inputHash, units: 10 })
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
        assert.equal((await releaseTask(s.db, h.task.id))?.state, 'released')
      } else if (mode === 'raceHoldDuringU') {
        let heldTaskId = ''
        const racedDb = interceptNextBatch(s.db, async () => {
          const h = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_race`, inputHash, units: 10 })
          heldTaskId = h.task.id
        })
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd), racedDb)).status, 200)
        assert.ok(heldTaskId)
        assert.equal((await releaseTask(s.db, heldTaskId))?.state, 'released')
      } else {
        const h = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_spend`, inputHash, units: 10 })
        assert.equal((await settleTask(s.db, h.task.id))?.state, 'spent')
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      }

      const win = s.sqlite.prepare('SELECT status FROM starter_active_service_windows WHERE order_id = ? AND cycle_ref = ?')
        .get(s.order.id, `${s.subRef}:1`) as { status: string }
      assert.equal(win.status, 'disputed', mode)
      const ent = await entitlements(s.db, s.user.context)
      assert.equal(ent.units, 0, mode)
      assert.deepEqual(ent.features, [], mode)
      assert.equal((await availableCredits(s.db, s.user.context))?.units, 0, mode)
      await assert.rejects(
        () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_after_u`, inputHash, units: 10 }),
        err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
        mode,
      )

      if (mode === 'spentBeforeU') {
        // Revising bounds on a spent batch is rejected (409 batch_in_use_cannot_revise), while cycle 2 remains unaffected.
        const cRef = (s.sqlite.prepare('SELECT conflict_event_ref FROM starter_subscription_periods WHERE order_id = ? AND cycle_ref = ?')
          .get(s.order.id, `${s.subRef}:1`) as { conflict_event_ref: string }).conflict_event_ref
        await assert.rejects(
          () => resolvePeriodConflict(s.db, {
            orderId: s.order.id,
            subscriptionRef: s.subRef,
            cycleRef: `${s.subRef}:1`,
            starts: tStart,
            expires: shortEnd,
            expectedConflictEventRef: cRef,
            actor: 'owner:test-operator',
            note: 'Attempt shorten after spend',
          }),
          err => err instanceof CommerceError && err.code === 'batch_in_use_cannot_revise' && err.status === 409,
        )
        assert.equal((await s.deliverWaffo('subscription.activated', `w_${key}_a2`, baseSec * 1000 + 70, period(2, shortEnd, shortEnd + 86400))).status, 200)
        assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p2`, baseSec * 1000 + 80, pay(`wpay_${key}_2`, 2))).status, 200)
        assert.equal((await entitlements(s.db, s.user.context)).units, 100)
      }

      // Full refund conservation: reclaim exact units - spent (100 when spent=0, 90 when spent=10), window -> refunded
      assert.equal((await s.deliverWaffo('refund.succeeded', `w_${key}_ref`, baseSec * 1000 + 90, {
        paymentId: `wpay_${key}`, refundStatus: 'succeeded', refundedAmount: '10.00', originalChargedAmount: '10.00',
      })).status, 200)
      const winAfterRef = s.sqlite.prepare('SELECT status FROM starter_active_service_windows WHERE order_id = ? AND cycle_ref = ?')
        .get(s.order.id, `${s.subRef}:1`) as { status: string }
      assert.equal(winAfterRef.status, 'refunded', mode)
      const reclaim = s.sqlite.prepare("SELECT SUM(units) AS total FROM starter_credit_ledger WHERE action = 'reclaim'")
        .get() as { total: number }
      assert.equal(reclaim.total, mode === 'spentBeforeU' ? 90 : 100, mode)
    }

    // R11-2: Owner directory generic resolve rejects cycle period conflicts (400 period_selection_required),
    // exposes structured periodConflict candidates, and resolves via resolvePeriodConflict() with explicit selection!
    {
      const setupOwnerDirectory = async (s: Awaited<ReturnType<typeof setupWaffo>>) => {
        const email = 'operator-r112@example.test'
        const settings = { ...s.env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: email }
        s.sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
          .run(await emailFingerprint(s.env, email), s.user.context.userId)
        const get = (path: string) => directory(new Request(origin + path, { headers: { Cookie: s.user.cookie } }), settings, '', '')
        const html = await (await get('/owner/directory')).text()
        const { confirmToken } = JSON.parse(html.match(/const options=(.+);/)![1]) as { confirmToken: string }
        const postResolve = (body: Record<string, unknown>) => directory(new Request(origin + '/api/owner/directory/reviews/resolve', {
          method: 'POST',
          headers: {
            Cookie: s.user.cookie,
            Origin: origin,
            'Content-Type': 'application/json',
            'X-Owner-Confirm-Token': confirmToken,
          },
          body: JSON.stringify(body),
        }), settings, '', '')
        return { get, postResolve }
      }

      // 4 pre/post payment sequences + all 6 permutations: generic resolve G without period selection returns 400
      for (const seq of ['RU', 'UR', 'RUP', 'URP', 'RPU', 'UPR', 'PRU', 'PUR'] as const) {
        const key = `r112-reject-${seq}`
        const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
        const ev: Record<'R' | 'U' | 'P', [string, number, Record<string, unknown>]> = {
          R: ['subscription.renewed', 50, period(1, tStart, longEnd)],
          U: ['subscription.uncanceled', 50, period(1, tStart, shortEnd)],
          P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}`, 1)],
        }
        for (const ch of seq) {
          const [type, ms, fields] = ev[ch as 'R' | 'U' | 'P']
          assert.equal((await s.deliverWaffo(type, `w_${key}_${ch.toLowerCase()}`, baseSec * 1000 + ms, fields)).status, 200)
        }
        const { get, postResolve } = await setupOwnerDirectory(s)
        const listBefore = await (await get('/api/owner/directory?view=reviews')).json() as {
          items: { reviewKind: string; provider: string; ref: string; resolvedAt: number | null; periodConflict?: { conflictEventRef: string; candidates: { starts: number; expires: number }[] } }[]
        }
        assert.equal(listBefore.items.length, 1, seq)
        assert.equal(listBefore.items[0].resolvedAt, null, seq)
        assert.ok(listBefore.items[0].periodConflict, seq)
        assert.equal(listBefore.items[0].periodConflict!.candidates.length, 2, seq)

        const genericRes = await postResolve({
          kind: listBefore.items[0].reviewKind,
          provider: listBefore.items[0].provider,
          ref: listBefore.items[0].ref,
          note: 'Generic resolve without choosing interval',
          confirm: 'RESOLVE_REVIEW',
        })
        assert.equal(genericRes.status, 400, seq)
        assert.equal(((await genericRes.json()) as { error: string }).error, 'period_selection_required', seq)

        // Follow-up P (if not delivered yet) or periodless recovery W must keep credits at 0 and reject spend
        if (!seq.includes('P')) {
          assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`, 1))).status, 200)
        } else {
          assert.equal((await s.deliverWaffo('subscription.recovered', `w_${key}_w`, baseSec * 1000 + 90, {})).status, 200)
        }
        const ent = await entitlements(s.db, s.user.context)
        assert.equal(ent.units, 0, seq)
        assert.deepEqual(ent.features, [], seq)
        await assert.rejects(
          () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_blocked`, inputHash, units: 10 }),
          err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
          seq,
        )
        const audits = s.sqlite.prepare("SELECT count(*) AS n FROM starter_admin_audit WHERE action IN ('review_resolve', 'period_conflict_resolve')")
          .get() as { n: number }
        assert.equal(audits.n, 0, seq)

        // Explicit period selection + expectedConflictEventRef via the same directory endpoint resolves cleanly (200)
        const explicitRes = await postResolve({
          kind: listBefore.items[0].reviewKind,
          provider: listBefore.items[0].provider,
          ref: listBefore.items[0].ref,
          note: 'Selected long interval via owner directory',
          confirm: 'RESOLVE_REVIEW',
          selectedStarts: tStart,
          selectedExpires: longEnd,
          expectedConflictEventRef: listBefore.items[0].periodConflict!.conflictEventRef,
        })
        assert.equal(explicitRes.status, 200, seq)
        const body = await explicitRes.json() as { ok: boolean; idempotent: boolean; eventRef: string }
        assert.equal(body.ok, true, seq)
        assert.equal(body.idempotent, false, seq)
        assert.equal(body.eventRef, listBefore.items[0].periodConflict!.conflictEventRef, seq)
        assert.equal((await entitlements(s.db, s.user.context)).units, 100, seq)
        const spent = await reserveTask(s.db, s.user.context, { taskKey: `task_${key}_spend`, inputHash, units: 10 })
        assert.equal((await settleTask(s.db, spent.task.id))?.state, 'spent', seq)
        assert.equal((await entitlements(s.db, s.user.context)).units, 90, seq)
        const conflictAudits = s.sqlite.prepare("SELECT action FROM starter_admin_audit WHERE action IN ('review_resolve', 'period_conflict_resolve')")
          .all() as { action: string }[]
        assert.deepEqual(conflictAudits.map(a => a.action), ['period_conflict_resolve'], seq)
      }
    }

    // R11-3: expectedConflictEventRef binding + pairwise conflict_details overwrite + source_event_ref precision
    {
      const key = 'r113-repeat'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 50, period(1, tStart, longEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`, 1))).status, 200)

      const firstConflictRef = `subscription.uncanceled:w_${key}_u`
      // Missing expectedConflictEventRef -> 400 missing_expected_conflict_ref
      await assert.rejects(
        () => resolvePeriodConflict(s.db, {
          orderId: s.order.id,
          subscriptionRef: s.subRef,
          cycleRef: `${s.subRef}:1`,
          starts: tStart,
          expires: longEnd,
          expectedConflictEventRef: '',
          actor: 'owner:test',
          note: 'Missing ref',
        }),
        err => err instanceof CommerceError && err.code === 'missing_expected_conflict_ref' && err.status === 400,
      )

      const first = await resolvePeriodConflict(s.db, {
        orderId: s.order.id,
        subscriptionRef: s.subRef,
        cycleRef: `${s.subRef}:1`,
        starts: tStart,
        expires: longEnd,
        expectedConflictEventRef: firstConflictRef,
        actor: 'owner:test',
        note: 'Select long',
      })
      assert.equal(first.idempotent, false)
      assert.equal(first.eventRef, firstConflictRef)

      // Trigger a brand-new conflict at +70 with two expired short windows (125s and 130s)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_x`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 5))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_v`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 10))).status, 200)
      const secondConflictRef = `subscription.uncanceled:w_${key}_v`

      const perNew = s.sqlite.prepare('SELECT conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ?')
        .get(s.order.id) as { conflict_event_ref: string; conflict_details: string }
      assert.equal(perNew.conflict_event_ref, secondConflictRef)
      const cdNew = JSON.parse(perNew.conflict_details) as Record<string, unknown>
      assert.equal(cdNew.first_event_ref, `subscription.renewed:w_${key}_x`)
      assert.equal(cdNew.second_event_ref, secondConflictRef)
      assert.equal(cdNew.first_expires, shortEnd + 5)
      assert.equal(cdNew.second_expires, shortEnd + 10)
      assert.equal(cdNew.observed_at, baseSec * 1000 + 70)

      // Exact retry of the first resolution request returns idempotent=true with U and NEVER touches new conflict V!
      const retry = await resolvePeriodConflict(s.db, {
        orderId: s.order.id,
        subscriptionRef: s.subRef,
        cycleRef: `${s.subRef}:1`,
        starts: tStart,
        expires: longEnd,
        expectedConflictEventRef: firstConflictRef,
        actor: 'owner:test',
        note: 'Select long',
      })
      assert.equal(retry.idempotent, true)
      assert.equal(retry.eventRef, firstConflictRef)

      // Attempting to pass unauthorized old longEnd against V must fail with 400 invalid_period_candidate
      await assert.rejects(
        () => resolvePeriodConflict(s.db, {
          orderId: s.order.id,
          subscriptionRef: s.subRef,
          cycleRef: `${s.subRef}:1`,
          starts: tStart,
          expires: longEnd,
          expectedConflictEventRef: secondConflictRef,
          actor: 'owner:test',
          note: 'Unauthorized old bounds',
        }),
        err => err instanceof CommerceError && err.code === 'invalid_period_candidate' && err.status === 400,
      )

      const perStillNew = s.sqlite.prepare('SELECT conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
        .get(s.order.id) as { conflict_event_ref: string | null }
      assert.equal(perStillNew.conflict_event_ref, secondConflictRef)
      assert.equal((await entitlements(s.db, s.user.context)).units, 0)
      await assert.rejects(
        () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_blocked`, inputHash, units: 10 }),
        err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
      )
    }

    // R11-3 source_event_ref precision: B(+30, long) -> R(+50, long) -> U(+50, short) -> P must point first_event_ref to R (not B)
    {
      const key = 'r113-source'
      const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
      assert.equal((await s.deliverWaffo('subscription.activated', `w_${key}_b`, baseSec * 1000 + 30, period(1, tStart, longEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 50, period(1, tStart, longEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
      assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`, 1))).status, 200)
      const per = s.sqlite.prepare('SELECT source_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ?')
        .get(s.order.id) as { source_event_ref: string; conflict_details: string }
      assert.equal(per.source_event_ref, `subscription.renewed:w_${key}_r`)
      const cd = JSON.parse(per.conflict_details) as Record<string, unknown>
      assert.equal(cd.first_event_ref, `subscription.renewed:w_${key}_r`)
      assert.equal(cd.second_event_ref, `subscription.uncanceled:w_${key}_u`)
    }

    // R11-4: Strictly newer validated notification V(+70, 130s) arriving before vs after resolution MUST converge identically!
    {
      const snapshots: Record<string, unknown> = {}
      for (const variant of ['early', 'late'] as const) {
        const key = `r114-${variant}`
        const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
        assert.equal((await s.deliverWaffo('subscription.renewed', `w_${key}_r`, baseSec * 1000 + 50, period(1, tStart, longEnd))).status, 200)
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_u`, baseSec * 1000 + 50, period(1, tStart, shortEnd))).status, 200)
        assert.equal((await s.deliverWaffo('subscription.payment_succeeded', `w_${key}_p`, baseSec * 1000 + 20, pay(`wpay_${key}`, 1))).status, 200)

        const vRef = `subscription.uncanceled:w_${key}_v`
        if (variant === 'early') {
          assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_v`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 10))).status, 200)
        }
        const resolved = await resolvePeriodConflict(s.db, {
          orderId: s.order.id,
          subscriptionRef: s.subRef,
          cycleRef: `${s.subRef}:1`,
          starts: tStart,
          expires: longEnd,
          expectedConflictEventRef: `subscription.uncanceled:w_${key}_u`,
          actor: 'owner:test',
          note: 'Select long',
        })
        assert.equal(resolved.idempotent, false, variant)
        if (variant === 'early') {
          assert.deepEqual(resolved.appliedNewerCandidate, {
            eventRef: vRef,
            observedAt: baseSec * 1000 + 70,
            starts: tStart,
            expires: shortEnd + 10,
          })
        }
        // Deliver V twice (fresh + replay in late; duplicate replay in early)
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_v`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 10))).status, 200)
        assert.equal((await s.deliverWaffo('subscription.uncanceled', `w_${key}_v`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 10))).status, 200)

        const ord = s.sqlite.prepare('SELECT subscription_status, revision, subscription_checked FROM starter_orders WHERE id = ?')
          .get(s.order.id) as { subscription_status: string; revision: number; subscription_checked: number }
        const per = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
          .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
        const win = s.sqlite.prepare('SELECT starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ?')
          .get(s.order.id) as { starts_at: number; expires_at: number; status: string }
        const batch = s.sqlite.prepare('SELECT starts, expires, units, revoked FROM starter_credit_batches').get() as { starts: number; expires: number; units: number; revoked: number }
        const unresolved = (s.sqlite.prepare(`SELECT count(*) AS n FROM starter_billing_reviews r
          LEFT JOIN starter_review_resolutions rr ON rr.kind = 'exception' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.event_ref
         WHERE r.order_id = ? AND rr.resolved_at IS NULL`).get(s.order.id) as { n: number }).n
        const ent = await entitlements(s.db, s.user.context)
        await assert.rejects(
          () => reserveTask(s.db, s.user.context, { taskKey: `task_${key}_after`, inputHash, units: 10 }),
          err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
          variant,
        )
        // Replay resolvePeriodConflict(U) -> idempotent=true
        const retryU = await resolvePeriodConflict(s.db, {
          orderId: s.order.id,
          subscriptionRef: s.subRef,
          cycleRef: `${s.subRef}:1`,
          starts: tStart,
          expires: longEnd,
          expectedConflictEventRef: `subscription.uncanceled:w_${key}_u`,
          actor: 'owner:test',
          note: 'Select long',
        })
        assert.equal(retryU.idempotent, true, variant)

        snapshots[variant] = {
          status: ord.subscription_status,
          revision: ord.revision,
          checked: ord.subscription_checked,
          periodStarts: per.starts,
          periodExpires: per.expires,
          observedAt: per.observed_at,
          sourceSuffix: per.source_event_ref.endsWith('_v'),
          conflictRef: per.conflict_event_ref,
          winStarts: win.starts_at,
          winExpires: win.expires_at,
          winStatus: win.status,
          batchStarts: batch.starts,
          batchExpires: batch.expires,
          batchUnits: batch.units,
          batchRevoked: batch.revoked,
          unresolved,
          units: ent.units,
          features: ent.features,
        }
      }
      assert.deepEqual(snapshots.early, snapshots.late)
      assert.equal((snapshots.early as { observedAt: number }).observedAt, baseSec * 1000 + 70)
      assert.equal((snapshots.early as { periodExpires: number }).periodExpires, shortEnd + 10)
      assert.equal((snapshots.early as { units: number }).units, 0)
    }

    // R12-1 through R12-5: Single ordered `queued_events` fold + owner directory historical conflict routing & strict ref binding
    {
      const setupR12Order = async (key: string, vExpires = shortEnd + 10) => {
        const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
        const ev: Record<'P' | 'R' | 'U' | 'X' | 'V' | 'Z', [string, number, Record<string, unknown>]> = {
          P: ['payment_succeeded', 20, pay(`wpay_${key}`, 1)],
          R: ['renewed', 50, period(1, tStart, longEnd)],
          U: ['uncanceled', 50, period(1, tStart, shortEnd)],
          X: ['renewed', 70, period(1, tStart, shortEnd + 5)],
          V: ['uncanceled', 70, period(1, tStart, vExpires)],
          Z: ['renewed', 80, period(1, tStart, longEnd + 50)],
        }
        const send = async (seq: string) => {
          for (const ch of seq) {
            const [type, ms, data] = ev[ch as keyof typeof ev]
            assert.equal((await s.deliverWaffo(`subscription.${type}`, `${key}_${ch.toLowerCase()}`, baseSec * 1000 + ms, data)).status, 200, `${key}:${ch}`)
          }
        }
        const ref = (ch: keyof typeof ev) => `subscription.${ev[ch][0]}:${key}_${ch.toLowerCase()}`
        const email = `owner-${key}@example.test`
        const ownerEnv = { ...s.env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: email }
        s.sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
          .run(await emailFingerprint(s.env, email), s.user.context.userId)
        const getDir = (path: string) => directory(new Request(origin + path, { headers: { Cookie: s.user.cookie } }), ownerEnv, '', '')
        const html = await (await getDir('/owner/directory')).text()
        const { confirmToken } = JSON.parse(html.match(/const options=(.+);/)![1]) as { confirmToken: string }
        const postDirResolve = (body: Record<string, unknown>) => directory(new Request(origin + '/api/owner/directory/reviews/resolve', {
          method: 'POST',
          headers: {
            Cookie: s.user.cookie,
            Origin: origin,
            'Content-Type': 'application/json',
            'X-Owner-Confirm-Token': confirmToken,
          },
          body: JSON.stringify(body),
        }), ownerEnv, '', '')
        const pick = (ch: keyof typeof ev, end?: number, expected: keyof typeof ev = ch, note?: string) => postDirResolve({
          kind: 'exception',
          provider: 'waffo',
          ref: ref(ch),
          note: note ?? (end ? `Select interval ending ${end}` : 'Generic overwrite attempt'),
          confirm: 'RESOLVE_REVIEW',
          ...(end ? { selectedStarts: tStart, selectedExpires: end, expectedConflictEventRef: ref(expected) } : {}),
        })
        return { s, send, ref, getDir, postDirResolve, pick }
      }

      // R12-1: Three orderings (RUPXV->Z->pickU, RUPXV->pickU->Z, RUP->pickU->XVZ) MUST identically preserve V+Z
      // after resolving U, then identically converge to Z(+80, 86450s, 100 credits -> spend 10 -> 90) after resolving V!
      const r121AfterU: Record<string, unknown> = {}
      const r121AfterV: Record<string, unknown> = {}
      for (const variant of ['chainA', 'chainB', 'chainC'] as const) {
        const { s, send, ref, pick } = await setupR12Order(`r121-${variant}`)
        if (variant === 'chainA') {
          await send('RUPXVZ')
          assert.equal((await pick('U', longEnd)).status, 200, variant)
        } else if (variant === 'chainB') {
          await send('RUPXV')
          assert.equal((await pick('U', longEnd)).status, 200, variant)
          await send('Z')
        } else {
          await send('RUP')
          assert.equal((await pick('U', longEnd)).status, 200, variant)
          await send('XVZ')
        }
        await send('RUPXVZ') // Full-sequence replay

        const perU = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ?')
          .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null; conflict_details: string | null }
        const cdU = JSON.parse(perU.conflict_details!) as { queued_events?: { event_ref: string; observed_at: number; expires: number }[] }
        const entU = await entitlements(s.db, s.user.context)
        await assert.rejects(
          () => reserveTask(s.db, s.user.context, { taskKey: `task_${variant}_blocked`, inputHash, units: 10 }),
          err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
          variant,
        )
        r121AfterU[variant] = {
          starts: perU.starts,
          expires: perU.expires,
          observedAt: perU.observed_at,
          sourceIsX: perU.source_event_ref === ref('X'),
          conflictIsV: perU.conflict_event_ref === ref('V'),
          queuedZ: cdU.queued_events?.map(q => ({ isZ: q.event_ref === ref('Z'), observedAt: q.observed_at, expires: q.expires })),
          units: entU.units,
          features: entU.features,
        }

        // Now resolve V explicitly -> queued Z(+80, 86450s) replays identically across all 3 orderings
        const resV = await pick('V', shortEnd + 10)
        assert.equal(resV.status, 200, variant)
        const resVBody = await resV.json() as { eventRef: string; idempotent: boolean; appliedExpires: number }
        assert.equal(resVBody.eventRef, ref('V'), variant)
        assert.equal(resVBody.idempotent, false, variant)
        assert.equal(resVBody.appliedExpires, longEnd + 50, variant)
        await send('RUPXVZ') // Full-sequence replay after V resolved

        const perV = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
          .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
        const entV = await entitlements(s.db, s.user.context)
        assert.equal(entV.units, 100, variant)
        assert.deepEqual(entV.features, ['pro'], variant)
        const spent = await reserveTask(s.db, s.user.context, { taskKey: `task_${variant}_spend`, inputHash, units: 10 })
        assert.equal((await settleTask(s.db, spent.task.id))?.state, 'spent', variant)
        const entAfterSpend = await entitlements(s.db, s.user.context)
        r121AfterV[variant] = {
          starts: perV.starts,
          expires: perV.expires,
          observedAt: perV.observed_at,
          sourceIsZ: perV.source_event_ref === ref('Z'),
          conflict: perV.conflict_event_ref,
          unitsAfterSpend: entAfterSpend.units,
          features: entAfterSpend.features,
        }
      }
      assert.deepEqual(r121AfterU.chainA, r121AfterU.chainB)
      assert.deepEqual(r121AfterU.chainA, r121AfterU.chainC)
      assert.deepEqual(r121AfterV.chainA, r121AfterV.chainB)
      assert.deepEqual(r121AfterV.chainA, r121AfterV.chainC)
      assert.equal((r121AfterV.chainA as { unitsAfterSpend: number }).unitsAfterSpend, 90)

      // R12-2: In-use batch (both spent=10 AND held=10 controls) receiving same-bounds newer V_long(+70, 86400s)
      // advances observed_at & source_event_ref with 0 revision reviews, so subsequent X(+70, 125s) freezes both orderings!
      for (const usageKind of ['spent', 'held'] as const) {
        const r122Snapshots: Record<string, unknown> = {}
        for (const variant of ['sameA', 'sameB'] as const) {
          const { s, send, ref, pick } = await setupR12Order(`r122-${usageKind}-${variant}`, longEnd)
          await send('RP')
          const task = await reserveTask(s.db, s.user.context, { taskKey: `task_r122_${usageKind}_${variant}_init`, inputHash, units: 10 })
          if (usageKind === 'spent') {
            assert.equal((await settleTask(s.db, task.task.id))?.state, 'spent')
          }
          await send('U')
          if (variant === 'sameA') await send('V')
          assert.equal((await pick('U', longEnd)).status, 200, `${usageKind}:${variant}`)
          if (variant === 'sameB') await send('V')

          const midPer = s.sqlite.prepare('SELECT observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
          assert.equal(midPer.observed_at, baseSec * 1000 + 70, `${usageKind}:${variant}`)
          assert.equal(midPer.source_event_ref, ref('V'), `${usageKind}:${variant}`)
          assert.equal(midPer.conflict_event_ref, null, `${usageKind}:${variant}`)
          const midRevReviews = (s.sqlite.prepare("SELECT count(*) AS n FROM starter_billing_reviews WHERE order_id = ? AND reason = 'period_revision_review'")
            .get(s.order.id) as { n: number }).n
          assert.equal(midRevReviews, 0, `${usageKind}:${variant}`)

          await send('XVX')
          const perEnd = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
          const winEnd = s.sqlite.prepare('SELECT status, starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ?')
            .get(s.order.id) as { status: string; starts_at: number; expires_at: number }
          const entEnd = await entitlements(s.db, s.user.context)
          await assert.rejects(
            () => reserveTask(s.db, s.user.context, { taskKey: `task_r122_${usageKind}_${variant}_next`, inputHash, units: 10 }),
            err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
            `${usageKind}:${variant}`,
          )
          r122Snapshots[variant] = {
            starts: perEnd.starts,
            expires: perEnd.expires,
            observedAt: perEnd.observed_at,
            sourceIsV: perEnd.source_event_ref === ref('V'),
            conflictIsX: perEnd.conflict_event_ref === ref('X'),
            winStatus: winEnd.status,
            winExpires: winEnd.expires_at,
            units: entEnd.units,
            features: entEnd.features,
          }
        }
        assert.deepEqual(r122Snapshots.sameA, r122Snapshots.sameB, usageKind)
        assert.equal((r122Snapshots.sameA as { winStatus: string }).winStatus, 'disputed', usageKind)
        assert.equal((r122Snapshots.sameA as { units: number }).units, 0, usageKind)
      }

      // R12-3: In-use batch (spent=10) receiving XV before vs after resolving U converges identically:
      // keeps 86400s active window, 90 credits -> spend 10 -> 80, 2 period_revision_reviews (X & V), 0 deadlock 409,
      // and full refund reclaims exact remaining 80 (plus untouched control reclaims exact 90)!
      const r123Snapshots: Record<string, unknown> = {}
      for (const variant of ['usedA', 'usedB'] as const) {
        const { s, send, ref, pick } = await setupR12Order(`r123-${variant}`)
        await send('RP')
        const initSpend = await reserveTask(s.db, s.user.context, { taskKey: `task_r123_${variant}_init`, inputHash, units: 10 })
        assert.equal((await settleTask(s.db, initSpend.task.id))?.state, 'spent')
        await send('U')
        if (variant === 'usedA') await send('XV')
        assert.equal((await pick('U', longEnd)).status, 200, variant)
        if (variant === 'usedB') await send('XV')

        const per = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
          .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
        const win = s.sqlite.prepare('SELECT status, starts_at, expires_at FROM starter_active_service_windows WHERE order_id = ?')
          .get(s.order.id) as { status: string; starts_at: number; expires_at: number }
        const batch = s.sqlite.prepare('SELECT starts, expires, spent FROM starter_batch_balance').get() as { starts: number; expires: number; spent: number }
        const revReviews = s.sqlite.prepare("SELECT event_ref FROM starter_billing_reviews WHERE order_id = ? AND reason = 'period_revision_review' ORDER BY event_ref")
          .all(s.order.id) as { event_ref: string }[]
        const entBefore = await entitlements(s.db, s.user.context)
        assert.equal(entBefore.units, 90, variant)
        assert.deepEqual(entBefore.features, ['pro'], variant)

        // Spend 10 more -> 80 remaining
        const nextSpend = await reserveTask(s.db, s.user.context, { taskKey: `task_r123_${variant}_next`, inputHash, units: 10 })
        assert.equal((await settleTask(s.db, nextSpend.task.id))?.state, 'spent')
        assert.equal((await entitlements(s.db, s.user.context)).units, 80, variant)

        // Full refund conserves units - spent = 80 (and separate untouched spent=10 check reclaims 90 below)
        assert.equal((await s.deliverWaffo('refund.succeeded', `r123_${variant}_ref`, baseSec * 1000 + 95, {
          paymentId: `wpay_r123-${variant}`, refundStatus: 'succeeded', refundedAmount: '10.00', originalChargedAmount: '10.00',
        })).status, 200)
        const reclaim = (s.sqlite.prepare("SELECT SUM(units) AS total FROM starter_credit_ledger WHERE action = 'reclaim'")
          .get() as { total: number }).total

        r123Snapshots[variant] = {
          periodExpires: per.expires,
          observedAt: per.observed_at,
          sourceIsR: per.source_event_ref === ref('R'),
          conflict: per.conflict_event_ref,
          winStatus: win.status,
          winExpires: win.expires_at,
          batchExpires: batch.expires,
          batchSpentBeforeNext: batch.spent,
          revReviewSuffixes: revReviews.map(r => r.event_ref.endsWith('_x') ? 'X' : r.event_ref.endsWith('_v') ? 'V' : r.event_ref).sort(),
          reclaim,
        }
      }
      assert.deepEqual(r123Snapshots.usedA, r123Snapshots.usedB)
      assert.equal((r123Snapshots.usedA as { periodExpires: number }).periodExpires, longEnd)
      assert.equal((r123Snapshots.usedA as { winStatus: string }).winStatus, 'active')
      assert.deepEqual((r123Snapshots.usedA as { revReviewSuffixes: string[] }).revReviewSuffixes, ['V', 'X'])
      assert.equal((r123Snapshots.usedA as { reclaim: number }).reclaim, 80)

      // R12-3 full-refund conservation with spent=10 (no second spend) -> exact reclaim 90
      {
        const { s, send, pick } = await setupR12Order('r123-refund90')
        await send('RP')
        const initSpend = await reserveTask(s.db, s.user.context, { taskKey: 'task_r123_refund90', inputHash, units: 10 })
        assert.equal((await settleTask(s.db, initSpend.task.id))?.state, 'spent')
        await send('UXV')
        assert.equal((await pick('U', longEnd)).status, 200)
        assert.equal((await s.deliverWaffo('refund.succeeded', 'r123_refund90_ref', baseSec * 1000 + 95, {
          paymentId: 'wpay_r123-refund90', refundStatus: 'succeeded', refundedAmount: '10.00', originalChargedAmount: '10.00',
        })).status, 200)
        assert.equal((s.sqlite.prepare("SELECT SUM(units) AS total FROM starter_credit_ledger WHERE action = 'reclaim'").get() as { total: number }).total, 90)
      }

      // R12-4: Promoted & resolved conflict V MUST remain recognized as a period conflict on retry & generic POST
      {
        const { s, send, ref, pick } = await setupR12Order('r124-retry')
        await send('RUPXV')
        assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200)
        const firstV = await pick('V', shortEnd + 10, 'V', 'Original V note')
        assert.equal(firstV.status, 200)
        const firstVBody = await firstV.json() as { eventRef: string; idempotent: boolean }
        assert.equal(firstVBody.eventRef, ref('V'))
        assert.equal(firstVBody.idempotent, false)

        // Exact retry of V -> 200 with eventRef=V & idempotent=true, NO new audit
        const retryV = await pick('V', shortEnd + 10, 'V', 'Original V note')
        assert.equal(retryV.status, 200)
        const retryVBody = await retryV.json() as { eventRef: string; idempotent: boolean }
        assert.equal(retryVBody.eventRef, ref('V'))
        assert.equal(retryVBody.idempotent, true)

        // Generic POST without period selection -> 400 period_selection_required, note untouched!
        const genericV = await pick('V', undefined, 'V', 'Malicious generic overwrite')
        assert.equal(genericV.status, 400)
        assert.equal(((await genericV.json()) as { error: string }).error, 'period_selection_required')

        const resRow = s.sqlite.prepare("SELECT note FROM starter_review_resolutions WHERE kind = 'exception' AND ref = ?")
          .get(ref('V')) as { note: string }
        assert.equal(resRow.note, 'Original V note')
        const audits = s.sqlite.prepare('SELECT action FROM starter_admin_audit ORDER BY rowid').all() as { action: string }[]
        assert.deepEqual(audits.map(a => a.action), ['period_conflict_resolve', 'period_conflict_resolve'])
      }

      // R12-5: Mixed ref=U + expectedConflictEventRef=V MUST fail with 409 conflict_ref_mismatch and leave V unresolved
      {
        const { s, send, ref, pick } = await setupR12Order('r125-mix')
        await send('RUP')
        assert.equal((await pick('U', longEnd, 'U', 'Resolve U first')).status, 200)
        await send('XV')

        const mixed = await pick('U', shortEnd + 5, 'V', 'Cross-ref mix attempt')
        assert.equal(mixed.status, 409)
        assert.equal(((await mixed.json()) as { error: string }).error, 'conflict_ref_mismatch')

        const perStillV = s.sqlite.prepare('SELECT conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
          .get(s.order.id) as { conflict_event_ref: string | null }
        assert.equal(perStillV.conflict_event_ref, ref('V'))
        const audits = s.sqlite.prepare('SELECT action FROM starter_admin_audit ORDER BY rowid').all() as { action: string }[]
        assert.deepEqual(audits.map(a => a.action), ['period_conflict_resolve'])
        assert.equal((await entitlements(s.db, s.user.context)).units, 0)
        await assert.rejects(
          () => reserveTask(s.db, s.user.context, { taskKey: 'task_r125_blocked', inputHash, units: 10 }),
          err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
        )
      }

      // R13 pure-function invariants: arrival-order `seq ASC`, shared same-ms intake/promotion gate, display preview
      {
        const r13Base = {
          order_id: 'ord_pure',
          subscription_ref: 'sub_pure',
          cycle_ref: 'sub_pure:1',
          first_starts: tStart,
          first_expires: longEnd,
          first_event_ref: 'ev_r',
          second_starts: tStart,
          second_expires: shortEnd,
          second_event_ref: 'ev_u',
          observed_at: baseSec * 1000 + 50,
        }
        const lateQueue = extractQueuedPeriodEvents({
          ...r13Base,
          queued_events: [
            { event_ref: 'ev_x', observed_at: baseSec * 1000 + 70, starts: tStart, expires: shortEnd + 5, seq: 2 },
            { event_ref: 'ev_z', observed_at: baseSec * 1000 + 80, starts: tStart, expires: longEnd + 50, seq: 1 },
            { event_ref: 'ev_v', observed_at: baseSec * 1000 + 70, starts: tStart, expires: shortEnd + 10, seq: 3 },
          ],
        })
        assert.deepEqual(lateQueue.map(e => e.event_ref), ['ev_z', 'ev_x', 'ev_v'])
        assert.equal(deriveDisplayNewerCandidate({ ...r13Base, queued_events: lateQueue })?.event_ref, 'ev_z')

        const r12Queue = extractQueuedPeriodEvents({
          ...r13Base,
          queued_events: [
            { event_ref: 'ev_x', observed_at: baseSec * 1000 + 70, starts: tStart, expires: shortEnd + 5, seq: 1 },
            { event_ref: 'ev_v', observed_at: baseSec * 1000 + 70, starts: tStart, expires: shortEnd + 10, seq: 2 },
            { event_ref: 'ev_z', observed_at: baseSec * 1000 + 80, starts: tStart, expires: longEnd + 50, seq: 3 },
          ],
        })
        assert.equal(deriveDisplayNewerCandidate({ ...r13Base, queued_events: r12Queue }), null)

        const known = [{ starts: tStart, expires: shortEnd + 5 }, { starts: tStart, expires: longEnd }]
        assert.equal(shouldQueueDuringPeriodConflict({ observed_at: baseSec * 1000 + 69, starts: tStart, expires: shortEnd + 10 }, baseSec * 1000 + 70, known), false)
        assert.equal(shouldQueueDuringPeriodConflict({ observed_at: baseSec * 1000 + 70, starts: tStart, expires: longEnd }, baseSec * 1000 + 70, known), false)
        assert.equal(shouldQueueDuringPeriodConflict({ observed_at: baseSec * 1000 + 70, starts: tStart, expires: shortEnd + 10 }, baseSec * 1000 + 70, known), true)
        assert.equal(shouldQueueDuringPeriodConflict({ observed_at: baseSec * 1000 + 80, starts: tStart, expires: longEnd }, baseSec * 1000 + 70, known), true)
      }

      // R13-1: Arrival-order `seq ASC` replay across ALL 4 cut points (RUPZXV->pickU, RUPZX->pickU->V,
      // RUPZ->pickU->XV, RUP->pickU->ZXV + full replay) MUST identically converge to Z/+80/86450,
      // 0 unresolved, single active window, 100 credits -> real spend 10 -> 90!
      {
        const r131Snapshots: Record<string, unknown> = {}
        for (const [variant, before, after] of [
          ['cut1_RUPZXV', 'RUPZXV', ''],
          ['cut2_RUPZX', 'RUPZX', 'V'],
          ['cut3_RUPZ', 'RUPZ', 'XV'],
          ['cut4_RUP', 'RUP', 'ZXV'],
        ] as const) {
          const { s, send, ref, pick } = await setupR12Order(`r131-${variant}`)
          await send(before)
          const resU = await pick('U', longEnd, 'U', `R13-1 ${variant}`)
          assert.equal(resU.status, 200, variant)
          const resUBody = await resU.json() as { eventRef: string; appliedExpires: number; idempotent: boolean }
          assert.equal(resUBody.eventRef, ref('U'), variant)
          assert.equal(resUBody.idempotent, false, variant)
          if (before.includes('Z')) {
            assert.equal(resUBody.appliedExpires, longEnd + 50, variant)
          }
          await send(after)
          await send('RUPZXV') // Full-sequence replay

          const per = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null; conflict_details: string | null }
          assert.equal(per.source_event_ref, ref('Z'), variant)
          assert.equal(per.observed_at, baseSec * 1000 + 80, variant)
          assert.equal(per.starts, tStart, variant)
          assert.equal(per.expires, longEnd + 50, variant)
          assert.equal(per.conflict_event_ref, null, variant)
          assert.equal(per.conflict_details, null, variant)

          const windows = s.sqlite.prepare('SELECT cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ?')
            .all(s.order.id) as { cycle_ref: string; starts_at: number; expires_at: number; status: string }[]
          assert.equal(windows.length, 1, variant)
          assert.equal(windows[0].status, 'active', variant)
          assert.equal(windows[0].starts_at, tStart, variant)
          assert.equal(windows[0].expires_at, longEnd + 50, variant)

          const unresolved = (s.sqlite.prepare(`SELECT count(*) AS n FROM starter_billing_reviews r
            LEFT JOIN starter_review_resolutions rr ON rr.kind = 'exception' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.event_ref
            WHERE r.order_id = ? AND rr.resolved_at IS NULL`).get(s.order.id) as { n: number }).n
          assert.equal(unresolved, 0, variant)

          const audits = s.sqlite.prepare("SELECT detail FROM starter_admin_audit WHERE target_id = ? AND action = 'period_conflict_resolve'")
            .all(s.order.id) as { detail: string }[]
          assert.equal(audits.length, 1, variant)
          const auditDetail = JSON.parse(audits[0].detail) as { selectedExpires: number; appliedExpires: number }
          assert.equal(auditDetail.selectedExpires, longEnd, variant)
          if (before.includes('Z')) {
            assert.equal(auditDetail.appliedExpires, longEnd + 50, variant)
          }

          const entBefore = await entitlements(s.db, s.user.context)
          assert.equal(entBefore.units, 100, variant)
          assert.deepEqual(entBefore.features, ['pro'], variant)
          const spent = await reserveTask(s.db, s.user.context, { taskKey: `task_r131_${variant}`, inputHash, units: 10 })
          assert.equal((await settleTask(s.db, spent.task.id))?.state, 'spent', variant)
          const entAfter = await entitlements(s.db, s.user.context)
          assert.equal(entAfter.units, 90, variant)

          r131Snapshots[variant] = {
            starts: per.starts,
            expires: per.expires,
            observedAt: per.observed_at,
            sourceIsZ: per.source_event_ref === ref('Z'),
            conflict: per.conflict_event_ref,
            winStatus: windows[0].status,
            winExpires: windows[0].expires_at,
            unresolved,
            unitsBefore: entBefore.units,
            unitsAfter: entAfter.units,
            features: entAfter.features,
          }
        }
        assert.deepEqual(r131Snapshots.cut1_RUPZXV, r131Snapshots.cut2_RUPZX)
        assert.deepEqual(r131Snapshots.cut1_RUPZXV, r131Snapshots.cut3_RUPZ)
        assert.deepEqual(r131Snapshots.cut1_RUPZXV, r131Snapshots.cut4_RUP)
      }

      // R13-2: Third distinct same-ms interval Y(+70, T+130) MUST be queued identically across ALL 3 cut points
      // (RUPXVY->pickU->pickV, RUPXV->pickU->Y->pickV, RUP->pickU->XVY->pickV), staying frozen on Y (0 credits, 402)
      // until Y is explicitly resolved; duplicate-bounds new-ref events at +70 MUST NOT trigger a redundant conflict!
      {
        const r132AfterV: Record<string, unknown> = {}
        const r132AfterY: Record<string, unknown> = {}
        for (const variant of ['cut1_RUPXVY', 'cut2_RUPXV_Y', 'cut3_RUP_XVY'] as const) {
          const { s, send, ref, pick } = await setupR12Order(`r132-${variant}`, longEnd)
          const yRef = `subscription.activated:r132-${variant}_y`
          const sendY = async () => {
            assert.equal((await s.deliverWaffo('subscription.activated', `r132-${variant}_y`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 10))).status, 200, variant)
          }
          if (variant === 'cut1_RUPXVY') {
            await send('RUPXV')
            await sendY()
            assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200, variant)
          } else if (variant === 'cut2_RUPXV_Y') {
            await send('RUPXV')
            assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200, variant)
            await sendY()
          } else {
            await send('RUP')
            assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200, variant)
            await send('XV')
            await sendY()
          }

          // Resolve V explicitly with 86400s -> Y MUST remain unresolved and cycle stays frozen (0 credits, 402)
          const resV = await pick('V', longEnd, 'V', 'Resolve V')
          assert.equal(resV.status, 200, variant)
          await send('RUPXV')
          await sendY()

          const perV = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null; conflict_details: string | null }
          assert.equal(perV.source_event_ref, ref('V'), variant)
          assert.equal(perV.observed_at, baseSec * 1000 + 70, variant)
          assert.equal(perV.starts, tStart, variant)
          assert.equal(perV.expires, longEnd, variant)
          assert.equal(perV.conflict_event_ref, yRef, variant)
          const yDetailsRow = s.sqlite.prepare('SELECT details FROM starter_payment_event_details WHERE event_ref = ?')
            .get(yRef) as { details: string } | undefined
          assert.ok(yDetailsRow, variant)
          assert.equal((JSON.parse(yDetailsRow.details) as { recorded_during_period_conflict?: boolean }).recorded_during_period_conflict, true, variant)

          const entV = await entitlements(s.db, s.user.context)
          assert.equal(entV.units, 0, variant)
          assert.deepEqual(entV.features, [], variant)
          await assert.rejects(
            () => reserveTask(s.db, s.user.context, { taskKey: `task_r132_${variant}_blocked`, inputHash, units: 10 }),
            err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
            variant,
          )
          r132AfterV[variant] = {
            starts: perV.starts,
            expires: perV.expires,
            observedAt: perV.observed_at,
            sourceIsV: perV.source_event_ref === ref('V'),
            conflictIsY: perV.conflict_event_ref === yRef,
            units: entV.units,
            features: entV.features,
          }

          // Now explicitly resolve Y -> all 3 cut points converge to V/86400s, active, 100 -> spend 10 -> 90!
          const resY = await resolvePeriodConflict(s.db, {
            orderId: s.order.id,
            subscriptionRef: s.subRef,
            cycleRef: `${s.subRef}:1`,
            starts: tStart,
            expires: longEnd,
            expectedConflictEventRef: yRef,
            actor: 'owner:r13',
            note: 'Resolve third same-ms conflict Y',
          })
          assert.equal(resY.ok, true, variant)
          assert.equal(resY.idempotent, false, variant)
          await send('RUPXV')
          await sendY()

          const perY = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
          assert.equal(perY.conflict_event_ref, null, variant)
          assert.equal(perY.source_event_ref, ref('V'), variant)
          assert.equal(perY.expires, longEnd, variant)
          const entBeforeSpend = await entitlements(s.db, s.user.context)
          assert.equal(entBeforeSpend.units, 100, variant)
          assert.deepEqual(entBeforeSpend.features, ['pro'], variant)
          const spent = await reserveTask(s.db, s.user.context, { taskKey: `task_r132_${variant}_spend`, inputHash, units: 10 })
          assert.equal((await settleTask(s.db, spent.task.id))?.state, 'spent', variant)
          const entAfterSpend = await entitlements(s.db, s.user.context)
          assert.equal(entAfterSpend.units, 90, variant)
          const auditCount = (s.sqlite.prepare("SELECT count(*) AS n FROM starter_admin_audit WHERE target_id = ? AND action = 'period_conflict_resolve'")
            .get(s.order.id) as { n: number }).n
          assert.equal(auditCount, 3, variant)

          r132AfterY[variant] = {
            starts: perY.starts,
            expires: perY.expires,
            observedAt: perY.observed_at,
            sourceIsV: perY.source_event_ref === ref('V'),
            conflict: perY.conflict_event_ref,
            unitsAfterSpend: entAfterSpend.units,
            auditCount,
          }
        }
        assert.deepEqual(r132AfterV.cut1_RUPXVY, r132AfterV.cut2_RUPXV_Y)
        assert.deepEqual(r132AfterV.cut1_RUPXVY, r132AfterV.cut3_RUP_XVY)
        assert.deepEqual(r132AfterY.cut1_RUPXVY, r132AfterY.cut2_RUPXV_Y)
        assert.deepEqual(r132AfterY.cut1_RUPXVY, r132AfterY.cut3_RUP_XVY)

        // R13-2 control: Same-ms events with IDENTICAL bounds to known {X, V} but NEW event refs MUST NOT cause redundant conflicts!
        for (const variant of ['dup1', 'dup2', 'dup3'] as const) {
          const { s, send, pick } = await setupR12Order(`r132-${variant}`, longEnd)
          const sendDups = async () => {
            assert.equal((await s.deliverWaffo('subscription.activated', `r132-${variant}_xdup`, baseSec * 1000 + 70, period(1, tStart, shortEnd + 5))).status, 200)
            assert.equal((await s.deliverWaffo('subscription.activated', `r132-${variant}_vdup`, baseSec * 1000 + 70, period(1, tStart, longEnd))).status, 200)
          }
          if (variant === 'dup1') {
            await send('RUPXV')
            await sendDups()
            assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200)
          } else if (variant === 'dup2') {
            await send('RUPXV')
            assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200)
            await sendDups()
          } else {
            await send('RUP')
            assert.equal((await pick('U', longEnd, 'U', 'Resolve U')).status, 200)
            await send('XV')
            await sendDups()
          }
          assert.equal((await pick('V', longEnd, 'V', 'Resolve V')).status, 200)
          const per = s.sqlite.prepare('SELECT conflict_event_ref, expires FROM starter_subscription_periods WHERE order_id = ?')
            .get(s.order.id) as { conflict_event_ref: string | null; expires: number }
          assert.equal(per.conflict_event_ref, null, variant)
          assert.equal(per.expires, longEnd, variant)
          assert.equal((await entitlements(s.db, s.user.context)).units, 100, variant)
          // Verify duplicate-bound events were still preserved in starter_payment_event_details for audit provenance
          const dupCount = (s.sqlite.prepare("SELECT count(*) AS n FROM starter_payment_event_details WHERE event_ref IN (?, ?)")
            .get(`subscription.activated:r132-${variant}_xdup`, `subscription.activated:r132-${variant}_vdup`) as { n: number }).n
          assert.equal(dupCount, 2, variant)
        }
      }

      // R13-3: Pure in-memory fold BEFORE cross-cycle overlap validation unlocks safe queued revision X(300s)
      // across ALL 3 orderings (RUPXHQ->pickU, RUPHQX->pickU, RUPX->pickU->HQ + replay), while keeping
      // 400 invalid_period_candidate for direct X, 409 overlapping_service_period when no safe revision exists,
      // and 409 batch_in_use_cannot_revise on spent batches!
      {
        const setupR133Order = async (key: string) => {
          const s = await setupWaffo(key, 'active', (baseSec - 600) * 1000)
          const ev: Record<'P' | 'R' | 'U' | 'X' | 'H' | 'Q', [string, number, Record<string, unknown>]> = {
            P: ['payment_succeeded', 20, pay(`wpay_${key}_1`, 1)],
            R: ['renewed', 50, period(1, tStart, longEnd)],
            U: ['uncanceled', 50, period(1, tStart, tStart + 500)],
            X: ['renewed', 70, period(1, tStart, tStart + 300)],
            H: ['activated', 75, period(2, tStart + 400, longEnd)],
            Q: ['payment_succeeded', 80, pay(`wpay_${key}_2`, 2)],
          }
          const send = async (seq: string) => {
            for (const ch of seq) {
              const [type, ms, data] = ev[ch as keyof typeof ev]
              assert.equal((await s.deliverWaffo(`subscription.${type}`, `${key}_${ch.toLowerCase()}`, baseSec * 1000 + ms, data)).status, 200, `${key}:${ch}`)
            }
          }
          const ref = (ch: keyof typeof ev) => `subscription.${ev[ch][0]}:${key}_${ch.toLowerCase()}`
          const email = `owner-${key}@example.test`
          const ownerEnv = { ...s.env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: email }
          s.sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
            .run(await emailFingerprint(s.env, email), s.user.context.userId)
          const getDir = (path: string) => directory(new Request(origin + path, { headers: { Cookie: s.user.cookie } }), ownerEnv, '', '')
          const html = await (await getDir('/owner/directory')).text()
          const { confirmToken } = JSON.parse(html.match(/const options=(.+);/)![1]) as { confirmToken: string }
          const pickU = (end: number, note = 'Resolve R13-3 U') => directory(new Request(origin + '/api/owner/directory/reviews/resolve', {
            method: 'POST',
            headers: {
              Cookie: s.user.cookie,
              Origin: origin,
              'Content-Type': 'application/json',
              'X-Owner-Confirm-Token': confirmToken,
            },
            body: JSON.stringify({
              kind: 'exception',
              provider: 'waffo',
              ref: ref('U'),
              note,
              confirm: 'RESOLVE_REVIEW',
              selectedStarts: tStart,
              selectedExpires: end,
              expectedConflictEventRef: ref('U'),
            }),
          }), ownerEnv, '', '')
          return { s, send, ref, getDir, pickU }
        }

        const r133Snapshots: Record<string, unknown> = {}
        for (const [variant, before, after, selectedEnd] of [
          ['seq1_RUPXHQ_long', 'RUPXHQ', '', longEnd],
          ['seq2_RUPHQX_long', 'RUPHQX', '', longEnd],
          ['seq3_RUPX_HQ_long', 'RUPX', 'HQ', longEnd],
          ['seq4_RUPXHQ_short500', 'RUPXHQ', '', tStart + 500],
        ] as const) {
          const { s, send, ref, getDir, pickU } = await setupR133Order(`r133-${variant}`)
          await send(before)

          // Verify GET reviews exposes queuedEventsCount=1 and read-only newerCandidate=300s
          const revRes = await getDir('/api/owner/directory?view=reviews')
          const revJson = await revRes.json() as {
            items: { ref: string; periodConflict?: { queuedEventsCount: number; newerCandidate: { expires: number; eventRef: string } | null; candidates: { expires: number }[] } }[]
          }
          const uItem = revJson.items.find(it => it.ref === ref('U'))
          assert.ok(uItem?.periodConflict, variant)
          assert.equal(uItem.periodConflict.queuedEventsCount, 1, variant)
          assert.equal(uItem.periodConflict.newerCandidate?.expires, tStart + 300, variant)
          assert.deepEqual(uItem.periodConflict.candidates.map(c => c.expires), [longEnd, tStart + 500], variant)

          // Submitting X(300s) directly MUST still be rejected with 400 invalid_period_candidate
          const directX = await pickU(tStart + 300, 'Direct X rejected')
          assert.equal(directX.status, 400, variant)
          assert.equal(((await directX.json()) as { error: string }).error, 'invalid_period_candidate', variant)

          // Selecting authorized candidate resolves atomically and applies queued safe X(300s)
          const okRes = await pickU(selectedEnd, `Resolve ${variant}`)
          assert.equal(okRes.status, 200, variant)
          const okBody = await okRes.json() as { eventRef: string; appliedExpires: number; starts: number; expires: number }
          assert.equal(okBody.eventRef, ref('U'), variant)
          assert.equal(okBody.expires, selectedEnd, variant)
          assert.equal(okBody.appliedExpires, tStart + 300, variant)

          await send(after)
          await send('RUPXHQ') // Full-sequence replay

          const per1 = s.sqlite.prepare('SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref FROM starter_subscription_periods WHERE cycle_ref = ?')
            .get(`${s.subRef}:1`) as { starts: number; expires: number; observed_at: number; source_event_ref: string; conflict_event_ref: string | null }
          assert.equal(per1.source_event_ref, ref('X'), variant)
          assert.equal(per1.observed_at, baseSec * 1000 + 70, variant)
          assert.equal(per1.starts, tStart, variant)
          assert.equal(per1.expires, tStart + 300, variant)
          assert.equal(per1.conflict_event_ref, null, variant)

          const windows = s.sqlite.prepare('SELECT cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ? ORDER BY starts_at ASC')
            .all(s.order.id) as { cycle_ref: string; starts_at: number; expires_at: number; status: string }[]
          assert.equal(windows.length, 2, variant)
          assert.deepEqual(windows.map(w => ({ cycle: w.cycle_ref.slice(-2), starts: w.starts_at - tStart, expires: w.expires_at - tStart, status: w.status })), [
            { cycle: ':1', starts: 0, expires: 300, status: 'active' },
            { cycle: ':2', starts: 400, expires: longEnd - tStart, status: 'active' },
          ], variant)

          const audit = s.sqlite.prepare("SELECT detail FROM starter_admin_audit WHERE target_id = ? AND action = 'period_conflict_resolve'")
            .get(s.order.id) as { detail: string }
          const auditDetail = JSON.parse(audit.detail) as { selectedExpires: number; appliedExpires: number }
          assert.equal(auditDetail.selectedExpires, selectedEnd, variant)
          assert.equal(auditDetail.appliedExpires, tStart + 300, variant)

          const entBefore = await entitlements(s.db, s.user.context)
          assert.equal(entBefore.units, 100, variant)
          assert.deepEqual(entBefore.features, ['pro'], variant)
          const spent = await reserveTask(s.db, s.user.context, { taskKey: `task_r133_${variant}`, inputHash, units: 10 })
          assert.equal((await settleTask(s.db, spent.task.id))?.state, 'spent', variant)
          const entAfter = await entitlements(s.db, s.user.context)
          assert.equal(entAfter.units, 90, variant)

          r133Snapshots[variant] = {
            per1Expires: per1.expires,
            per1ObservedAt: per1.observed_at,
            per1SourceIsX: per1.source_event_ref === ref('X'),
            per1Conflict: per1.conflict_event_ref,
            windows: windows.map(w => [w.starts_at - tStart, w.expires_at - tStart, w.status]),
            unitsBefore: entBefore.units,
            unitsAfter: entAfter.units,
          }
        }
        assert.deepEqual(r133Snapshots.seq1_RUPXHQ_long, r133Snapshots.seq2_RUPHQX_long)
        assert.deepEqual(r133Snapshots.seq1_RUPXHQ_long, r133Snapshots.seq3_RUPX_HQ_long)
        assert.deepEqual(r133Snapshots.seq1_RUPXHQ_long, r133Snapshots.seq4_RUPXHQ_short500)

        // R13-3 control A: Without a newer safe revision (RUPHQ), BOTH overlapping candidates still reject with 409!
        {
          const { s, send, ref, pickU } = await setupR133Order('r133-no-x-409')
          await send('RUPHQ')
          for (const badEnd of [longEnd, tStart + 500]) {
            const rej = await pickU(badEnd, 'Overlapping candidate without X')
            assert.equal(rej.status, 409)
            assert.equal(((await rej.json()) as { error: string }).error, 'overlapping_service_period')
          }
          const per1 = s.sqlite.prepare('SELECT conflict_event_ref FROM starter_subscription_periods WHERE cycle_ref = ?')
            .get(`${s.subRef}:1`) as { conflict_event_ref: string | null }
          assert.equal(per1.conflict_event_ref, ref('U'))
        }

        // R13-3 control B: Spent cycle-1 batch MUST NOT be silently revised by queued X; short -> 409 batch_in_use_cannot_revise,
        // long (whose final persisted interval stays 86400s because X is blocked by in_use) -> 409 overlapping_service_period!
        {
          const { s, send, ref, pickU } = await setupR133Order('r133-in-use-409')
          await send('RP')
          const spend1 = await reserveTask(s.db, s.user.context, { taskKey: 'task_r133_in_use_init', inputHash, units: 10 })
          assert.equal((await settleTask(s.db, spend1.task.id))?.state, 'spent')
          await send('UXHQ')
          const rejShort = await pickU(tStart + 500, 'Modify spent batch short')
          assert.equal(rejShort.status, 409)
          assert.equal(((await rejShort.json()) as { error: string }).error, 'batch_in_use_cannot_revise')
          const rejLong = await pickU(longEnd, 'Long stays overlapping on spent batch')
          assert.equal(rejLong.status, 409)
          assert.equal(((await rejLong.json()) as { error: string }).error, 'overlapping_service_period')
          const per1 = s.sqlite.prepare('SELECT conflict_event_ref FROM starter_subscription_periods WHERE cycle_ref = ?')
            .get(`${s.subRef}:1`) as { conflict_event_ref: string | null }
          assert.equal(per1.conflict_event_ref, ref('U'))
        }
      }
    }

    // Legacy 0001-0002 / 0001-0007 schema fallback: both availableCredits() and chargeHistory() gracefully return 60 units
    for (const upTo of [2, 7] as const) {
      const legacySqlite = new DatabaseSync(':memory:')
      const migDir = new URL('../migrations/', import.meta.url)
      const migFiles = [
        '0001_identity.sql',
        '0002_billing.sql',
        '0003_dodo_portal.sql',
        '0004_account_settings.sql',
        '0005_resources.sql',
        '0006_auth_and_audit.sql',
        '0007_integrity_and_verification.sql',
      ].slice(0, upTo)
      for (const file of migFiles) {
        legacySqlite.exec(readFileSync(new URL(file, migDir), 'utf8'))
      }
      const legacyDb: Database = {
        prepare(query: string) {
          let bound: SqlValue[] = []
          const stmt = {
            bind(...values: SqlValue[]) { bound = values; return stmt },
            async first<T>() { return (legacySqlite.prepare(query).get(...bound) as T | undefined) ?? null },
            async all<T>() { return { results: legacySqlite.prepare(query).all(...bound) as T[] } },
            async run() { legacySqlite.prepare(query).run(...bound); return { success: true } },
          }
          return stmt
        },
        async batch(stmts) {
          const out = []
          for (const st of stmts) out.push(await st.run())
          return out
        },
      }
      const ts = now()
      legacySqlite.exec(`
        INSERT INTO starter_users(id, login_hash) VALUES ('u-leg', 'h-leg');
        INSERT INTO starter_accounts(id, kind, personal_user) VALUES ('a-leg', 'personal', 'u-leg');
        INSERT INTO starter_members(account_id, user_id, role) VALUES ('a-leg', 'u-leg', 'owner');
        INSERT INTO starter_sessions(token_hash, user_id, account_id, revision, expires)
          VALUES ('tok-leg', 'u-leg', 'a-leg', 0, ${ts + 3600});
        INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
          VALUES ('o-leg', 'a-leg', 'u-leg', 'rk-leg', 'stripe', 'test', 'pack-60', 'price_60', 'pack', 60, 600, 'USD', 'paid', ${ts - 10});
        INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
          VALUES ('c-leg', 'o-leg', 'stripe', 'test', 'pay-leg', 'one', 600, 'USD', 60);
        INSERT INTO starter_credit_batches(id, account_id, units, starts)
          VALUES ('c-leg', 'a-leg', 60, ${ts - 10});
      `)
      const ctx = {
        userId: 'u-leg',
        accountId: 'a-leg',
        kind: 'personal' as const,
        role: 'owner' as const,
        permission: 'write' as const,
        source: 'session' as const,
        credential: 'tok-leg',
        scopeVersion: 0,
      }
      assert.equal((await availableCredits(legacyDb, ctx))?.units, 60, `legacy 0001-000${upTo} availableCredits`)
      const hist = await chargeHistory(legacyDb, ctx, 'test', 'o-leg')
      assert.equal(hist.length, 1, `legacy 0001-000${upTo} chargeHistory`)
      assert.equal(hist[0].units, 60, `legacy 0001-000${upTo} chargeHistory units`)
      legacySqlite.close()
    }
  }
})
