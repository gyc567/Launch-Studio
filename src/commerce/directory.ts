import { isOwner, type AdminEnv } from '../admin/auth.ts'
import { labels, languages } from '../admin/copy.ts'
import * as accounts from './accounts.ts'
import {
  deriveDisplayNewerCandidate,
  extractQueuedPeriodEvents,
  parsePeriodConflictDetails,
  resolvePeriodConflict,
  type BillingEnv,
} from './billing.ts'
import { bytes, CommerceError, hex, mac, now, same, sql, type Database } from './db.ts'
import { locale, messages, statusLabel } from './messages.ts'
import { enforceRateLimit, RATE_LIMITS } from './rate-limit.ts'
import { resourceCopy } from './resource-copy.ts'
import { bindEnvironment } from './worker.ts'

const headers = {
  'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Robots-Tag': 'noindex, nofollow',
}
const respond = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...headers, ...extra } })
const pageSize = 15
export const MAX_NOTE_LENGTH = 200
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{12,128}$/

// Fixed projections. No prompts, payment handles, object keys,
// customer emails, credentials, provider responses or task inputs.
const views = {
  users: `SELECT u.id AS person, a.id AS account, p.display_name AS name, a.kind, m.role, NULL AS id, NULL AS created,
    st.banned_at AS bannedAt, st.banned_until AS bannedUntil, st.ban_reason AS banReason, st.deleted_at AS deletedAt,
    COALESCE((SELECT SUM(b.available) FROM starter_batch_balance b
      JOIN starter_charges c ON c.id = b.id JOIN starter_orders o ON o.id = c.order_id
      WHERE b.account_id = a.id AND o.environment = ? AND b.revoked = 0 AND b.starts <= unixepoch()
        AND (b.expires IS NULL OR b.expires > unixepoch())
        AND COALESCE(o.subscription_status,'active') NOT IN ('paused','ended')
        AND (o.kind <> 'subscription' OR c.subscription_ref = o.subscription_ref)),0) AS balance
    FROM starter_users u JOIN starter_members m ON m.user_id = u.id JOIN starter_accounts a ON a.id = m.account_id
    LEFT JOIN starter_preferences p ON p.user_id = u.id
    LEFT JOIN starter_user_status st ON st.user_id = u.id`,
  orders: `SELECT buyer_id AS person, account_id AS account, id, created, sku, provider,
    status, minor_amount AS amount, currency, units FROM starter_orders WHERE environment = ? AND provider <> 'admin'`,
  tasks: `SELECT actor AS person, account_id AS account, id, created, state AS status, units
    FROM starter_tasks WHERE task_kind <> 'admin_adjust'`,
  reviews: `SELECT o.buyer_id AS person, o.account_id AS account, o.id, r.created, r.provider,
      r.status, COALESCE(b.spent,0) AS spent, NULL AS reason, NULL AS task, r.amount, r.currency, l.units AS reclaimed,
      'refund' AS reviewKind, r.refund_ref AS ref, rr.resolved_at AS resolvedAt, rr.note AS resolutionNote
    FROM starter_refunds r LEFT JOIN starter_charges c
      ON c.provider = r.provider AND c.environment = r.environment AND c.payment_ref = r.payment_ref
    LEFT JOIN starter_orders o ON o.id = c.order_id
    LEFT JOIN starter_batch_balance b ON b.id = c.id
    LEFT JOIN starter_credit_ledger l ON l.batch_id = b.id AND l.action = 'reclaim'
    LEFT JOIN starter_review_resolutions rr
      ON rr.kind = 'refund' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.refund_ref
    WHERE r.environment = ?
    UNION ALL
    SELECT o.buyer_id, o.account_id, o.id, r.created, r.provider, 'review', 0,
      CASE
        WHEN r.reason IN ('order_binding_mismatch','subscription_binding_mismatch','payment_details_mismatch') THEN 'mismatch'
        WHEN r.reason IN ('proration_requires_review','overlapping_period_review','period_revision_review') THEN 'prorationReview'
        WHEN r.reason = 'deleted_account_payment' THEN 'deletedAccountPayment'
        ELSE NULL
      END, NULL, json_extract(ped.details, '$.amount'), json_extract(ped.details, '$.currency'), NULL,
      'exception', r.event_ref,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM starter_subscription_periods p
           WHERE p.order_id = r.order_id AND p.conflict_event_ref = r.event_ref
        ) THEN NULL
        ELSE rr.resolved_at
      END,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM starter_subscription_periods p
           WHERE p.order_id = r.order_id AND p.conflict_event_ref = r.event_ref
        ) THEN NULL
        ELSE rr.note
      END
      FROM starter_billing_reviews r LEFT JOIN starter_orders o ON o.id = r.order_id
      LEFT JOIN starter_payment_event_details ped
        ON ped.provider = r.provider AND ped.environment = r.environment AND ped.event_ref = r.event_ref
      LEFT JOIN starter_review_resolutions rr
        ON rr.kind = 'exception' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.event_ref
      WHERE r.environment = ?
    UNION ALL
    SELECT o.buyer_id, o.account_id, o.id, t.completed, o.provider, 'spent', h.units, NULL, t.id, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL
      FROM starter_charges c JOIN starter_orders o ON o.id = c.order_id
      JOIN starter_holds h ON h.batch_id = c.id JOIN starter_tasks t ON t.id = h.task_id
      WHERE c.environment = ? AND c.refunded = 1 AND t.state = 'spent'`,
  audit: `SELECT id, actor, action, target_type AS targetType, target_id AS targetId, detail, created,
    NULL AS person, NULL AS account FROM starter_admin_audit`,
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new CommerceError('invalid_request', 400)
  }
  const text = await request.text()
  if (text.length > 8192) throw new CommerceError('body_too_large', 413)
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* invalid json */ }
  throw new CommerceError('invalid_request', 400)
}

async function resolveOwnerActor(request: Request, env: AdminEnv & BillingEnv): Promise<{ actor: string; userId?: string }> {
  if (env.A7S_ADMIN_AUTH === 'account') {
    const context = await accounts.resolveAccount(request, env)
    return { actor: 'owner:' + context.userId, userId: context.userId }
  }
  return { actor: 'owner:access' }
}

async function ownerConfirmToken(env: BillingEnv, actor: string, bucket = Math.floor(now() / 1800)): Promise<string> {
  const secret = env.COMMERCE_AUTH_SECRET
  if (!secret || secret.length < 32) throw new CommerceError('commerce_unavailable', 503)
  return hex(await mac(bytes(secret), `owner-confirm:${actor}:${bucket}`))
}

async function verifyConfirmToken(env: BillingEnv, actor: string, provided: string | null): Promise<boolean> {
  if (!provided) return true
  const currentBucket = Math.floor(now() / 1800)
  const expectedCurrent = await ownerConfirmToken(env, actor, currentBucket)
  if (same(provided, expectedCurrent)) return true
  const expectedPrev = await ownerConfirmToken(env, actor, currentBucket - 1)
  return same(provided, expectedPrev)
}

function cleanNote(input: unknown, max = MAX_NOTE_LENGTH): string {
  if (typeof input !== 'string') throw new CommerceError('invalid_request', 400)
  const trimmed = input.trim()
  if (trimmed.length < 2 || trimmed.length > max || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new CommerceError('invalid_request', 400)
  }
  return trimmed
}

const availableBalanceSubquery = `SELECT COALESCE(SUM(b.available), 0) AS units FROM starter_batch_balance b
  JOIN starter_charges c ON c.id = b.id JOIN starter_orders o ON o.id = c.order_id
  WHERE b.account_id = ? AND o.environment = ? AND b.revoked = 0 AND b.starts <= unixepoch()
    AND (b.expires IS NULL OR b.expires > unixepoch())
    AND COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
    AND (o.kind <> 'subscription' OR c.subscription_ref = o.subscription_ref)`

async function handleBan(
  db: Database,
  actorInfo: { actor: string; userId?: string },
  data: Record<string, unknown>,
) {
  const userId = typeof data.userId === 'string' ? data.userId.trim() : ''
  const action = data.action === 'unban' ? 'unban' : data.action === 'ban' ? 'ban' : ''
  if (!userId || userId.length > 128 || !action) throw new CommerceError('invalid_request', 400)
  const expectedConfirm = action === 'ban' ? 'BAN' : 'UNBAN'
  if (data.confirm !== expectedConfirm) throw new CommerceError('confirmation_required', 400)
  if (action === 'ban' && actorInfo.userId && actorInfo.userId === userId) {
    throw new CommerceError('cannot_ban_self', 400)
  }
  const reason = cleanNote(data.reason, MAX_NOTE_LENGTH)
  let expiresAt: number | null = null
  if (action === 'ban' && data.expiresAt !== undefined && data.expiresAt !== null) {
    if (typeof data.expiresAt !== 'number' || !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= now()) {
      throw new CommerceError('invalid_request', 400)
    }
    expiresAt = data.expiresAt
  }
  const user = await sql(db, 'SELECT id FROM starter_users WHERE id = ?', userId).first<{ id: string }>()
  if (!user) throw new CommerceError('not_found', 404)

  const timestamp = now()
  const auditId = crypto.randomUUID()
  if (action === 'ban') {
    await db.batch([
      sql(db, `INSERT INTO starter_user_status(user_id, banned_at, banned_until, ban_reason)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET banned_at = excluded.banned_at,
          banned_until = excluded.banned_until, ban_reason = excluded.ban_reason`,
      userId, timestamp, expiresAt, reason),
      // Immediately revoke all active sessions and agent keys.
      sql(db, 'DELETE FROM starter_sessions WHERE user_id = ?', userId),
      sql(db, 'DELETE FROM starter_agent_tokens WHERE user_id = ?', userId),
      sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
        VALUES (?, ?, 'user_ban', 'user', ?, ?, ?)`,
      auditId, actorInfo.actor, userId, JSON.stringify({ reason, expiresAt }), timestamp),
    ])
  } else {
    await db.batch([
      sql(db, `INSERT INTO starter_user_status(user_id, banned_at, banned_until, ban_reason)
        VALUES (?, NULL, NULL, NULL)
        ON CONFLICT(user_id) DO UPDATE SET banned_at = NULL, banned_until = NULL, ban_reason = NULL`, userId),
      sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
        VALUES (?, ?, 'user_unban', 'user', ?, ?, ?)`,
      auditId, actorInfo.actor, userId, JSON.stringify({ reason }), timestamp),
    ])
  }
  return { ok: true, auditId, status: action === 'ban' ? 'suspended' : 'active' }
}

async function lookupExistingAdjustment(db: Database, requestId: string) {
  return sql(db, `SELECT a.id AS adjustId, a.account_id AS accountId, a.delta, a.balance_before AS balanceBefore,
      a.balance_after AS balanceAfter, a.reason, a.ref_id AS refId,
      (SELECT au.id FROM starter_admin_audit au WHERE au.action = 'admin_adjust' AND au.target_id = a.account_id
        AND json_extract(au.detail, '$.refId') = a.ref_id ORDER BY au.created DESC LIMIT 1) AS auditId
    FROM starter_admin_credit_adjustments a WHERE a.request_id = ?`, requestId)
    .first<{
      adjustId: string; accountId: string; delta: number; balanceBefore: number; balanceAfter: number
      reason: string; refId: string; auditId: string | null
    }>()
}

async function handleAdjustCredits(
  db: Database,
  environment: string,
  actorInfo: { actor: string; userId?: string },
  data: Record<string, unknown>,
) {
  const accountId = typeof data.accountId === 'string' ? data.accountId.trim() : ''
  const delta = data.delta
  if (!accountId || accountId.length > 128 || typeof delta !== 'number' || !Number.isSafeInteger(delta) ||
      delta === 0 || Math.abs(delta) > 1_000_000) {
    throw new CommerceError('invalid_request', 400)
  }
  if (data.confirm !== 'ADJUST_CREDITS') throw new CommerceError('confirmation_required', 400)
  const reason = cleanNote(data.reason, MAX_NOTE_LENGTH)

  let requestId: string | null = null
  if (data.requestId !== undefined && data.requestId !== null && data.requestId !== '') {
    if (typeof data.requestId !== 'string' || !REQUEST_ID_PATTERN.test(data.requestId)) {
      throw new CommerceError('invalid_request', 400)
    }
    requestId = data.requestId
  }

  const returnExisting = async (reqId: string) => {
    const existing = await lookupExistingAdjustment(db, reqId)
    if (!existing) return null
    if (existing.accountId !== accountId || existing.delta !== delta) {
      throw new CommerceError('idempotency_conflict', 409)
    }
    return {
      ok: true,
      adjustId: existing.adjustId,
      auditId: existing.auditId ?? '',
      balanceBefore: existing.balanceBefore,
      balanceAfter: existing.balanceAfter,
      requestId: reqId,
      deduplicated: true,
    }
  }

  if (requestId) {
    const replay = await returnExisting(requestId)
    if (replay) return replay
  }

  const account = await sql(db, `SELECT a.id, COALESCE(a.personal_user, (
      SELECT m.user_id FROM starter_members m WHERE m.account_id = a.id AND m.role = 'owner' LIMIT 1
    )) AS ownerUserId FROM starter_accounts a WHERE a.id = ?`, accountId)
    .first<{ id: string; ownerUserId: string | null }>()
  if (!account?.ownerUserId) throw new CommerceError('not_found', 404)

  const adjustId = crypto.randomUUID()
  const auditId = crypto.randomUUID()

  try {
    if (delta > 0) {
      const orderId = `admin-ord-${adjustId}`
      const chargeId = `admin-chg-${adjustId}`
      await db.batch([
        sql(db, `INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku,
          product_ref, kind, units, minor_amount, currency, status, created)
          VALUES (?, ?, ?, ?, 'admin', ?, 'admin-adjust', 'admin_adjust', 'pack', ?, 0, 'USD', 'paid', unixepoch())`,
        orderId, accountId, account.ownerUserId, `admin-adjust-${adjustId}`, environment, delta),
        sql(db, `INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref,
          minor_amount, currency, units)
          VALUES (?, ?, 'admin', ?, ?, 'one', 0, 'USD', ?)`,
        chargeId, orderId, environment, `admin-pay-${adjustId}`, delta),
        sql(db, `INSERT INTO starter_credit_batches(id, account_id, units, starts)
          VALUES (?, ?, ?, unixepoch())`, chargeId, accountId, delta),
        // Compute exact balance_before / balance_after atomically inside the same batch transaction.
        sql(db, `INSERT INTO starter_admin_credit_adjustments(id, account_id, action, delta, balance_before,
          balance_after, reason, actor, ref_id, created, request_id)
          SELECT ?, ?, 'admin_adjust', ?, MAX(0, curr.units - ?), curr.units, ?, ?, ?, unixepoch(), ?
            FROM (${availableBalanceSubquery}) curr`,
        adjustId, accountId, delta, delta, reason, actorInfo.actor, chargeId, requestId, accountId, environment),
        sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
          SELECT ?, ?, 'admin_adjust', 'account', account_id,
            json_object('delta', delta, 'balanceBefore', balance_before, 'balanceAfter', balance_after,
              'reason', reason, 'refId', ref_id, 'requestId', request_id),
            created
          FROM starter_admin_credit_adjustments WHERE id = ?`,
        auditId, actorInfo.actor, adjustId),
      ])
    } else {
      const deduct = -delta
      const taskId = crypto.randomUUID()
      await db.batch([
        sql(db, `INSERT INTO starter_tasks(id, account_id, actor, task_key, input_hash, units, state, created, task_kind)
          VALUES (?, ?, ?, ?, ?, ?, 'held', unixepoch(), 'admin_adjust')`,
        taskId, accountId, account.ownerUserId, `admin-adjust-${adjustId}`, '0'.repeat(64), deduct),
        sql(db, `UPDATE starter_tasks SET state = 'spent', completed = unixepoch() WHERE id = ? AND state = 'held'`, taskId),
        // Compute exact balance_before / balance_after atomically after deduction in the same transaction.
        sql(db, `INSERT INTO starter_admin_credit_adjustments(id, account_id, action, delta, balance_before,
          balance_after, reason, actor, ref_id, created, request_id)
          SELECT ?, ?, 'admin_adjust', ?, curr.units + ?, curr.units, ?, ?, ?, unixepoch(), ?
            FROM (${availableBalanceSubquery}) curr`,
        adjustId, accountId, delta, deduct, reason, actorInfo.actor, taskId, requestId, accountId, environment),
        sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
          SELECT ?, ?, 'admin_adjust', 'account', account_id,
            json_object('delta', delta, 'balanceBefore', balance_before, 'balanceAfter', balance_after,
              'reason', reason, 'refId', ref_id, 'requestId', request_id),
            created
          FROM starter_admin_credit_adjustments WHERE id = ?`,
        auditId, actorInfo.actor, adjustId),
      ])
    }
  } catch (error) {
    // Always re-check committed request_id BEFORE surfacing insufficient_credits so concurrent
    // duplicate deductions that exhaust the balance still return identical idempotent results (NM1).
    if (requestId) {
      const replay = await returnExisting(requestId)
      if (replay) return replay
    }
    if (error instanceof Error && error.message.includes('starter_insufficient_credits')) {
      throw new CommerceError('insufficient_credits', 409)
    }
    if (requestId && error instanceof Error && /UNIQUE constraint failed.*(?:request_id|starter_admin_adjust_request_uidx)/i.test(error.message)) {
      const replay = await returnExisting(requestId)
      if (replay) return replay
    }
    throw error
  }

  const snapshot = await sql(db, `SELECT balance_before AS balanceBefore, balance_after AS balanceAfter
    FROM starter_admin_credit_adjustments WHERE id = ?`, adjustId)
    .first<{ balanceBefore: number; balanceAfter: number }>()
  return {
    ok: true,
    adjustId,
    auditId,
    balanceBefore: snapshot?.balanceBefore ?? 0,
    balanceAfter: snapshot?.balanceAfter ?? 0,
    ...(requestId ? { requestId } : {}),
  }
}

interface PeriodConflictCandidateView {
  role: 'first' | 'second'
  starts: number
  expires: number
  observedAt: number
  eventRef: string | null
}

interface PeriodConflictView {
  orderId: string
  subscriptionRef: string
  cycleRef: string
  conflictEventRef: string
  observedAt: number
  candidates: PeriodConflictCandidateView[]
  newerCandidate: {
    starts: number
    expires: number
    observedAt: number
    eventRef: string
  } | null
  queuedEventsCount: number
}

interface PeriodConflictTarget {
  orderId: string
  subscriptionRef: string
  cycleRef: string
}

/**
 * Resolves whether `(provider, environment, ref)` belongs to an active or historically resolved
 * cycle period conflict (including conflicts promoted from `queued_events`, R12-4) by checking
 * all 3 authoritative persistence sources:
 *   1) Active unresolved conflict in `starter_subscription_periods`
 *   2) Historical `period_conflict_resolve` audit record bound to `(provider, environment, ref)`
 *   3) Same-millisecond conflict metadata in `starter_payment_event_details`
 */
async function findPeriodConflictTarget(
  db: Database,
  provider: string,
  environment: string,
  ref: string,
): Promise<PeriodConflictTarget | null> {
  const activePeriodConflict = await sql(db, `SELECT p.order_id, p.subscription_ref, p.cycle_ref
    FROM starter_subscription_periods p
    JOIN starter_orders o ON o.id = p.order_id
   WHERE o.provider = ? AND o.environment = ? AND p.conflict_event_ref = ?
   LIMIT 1`, provider, environment, ref).first<{
    order_id: string
    subscription_ref: string
    cycle_ref: string
  }>()
  if (activePeriodConflict) {
    return {
      orderId: activePeriodConflict.order_id,
      subscriptionRef: activePeriodConflict.subscription_ref,
      cycleRef: activePeriodConflict.cycle_ref,
    }
  }

  const resolvedAudit = await sql(db, `SELECT o.id AS order_id,
      json_extract(a.detail, '$.subscriptionRef') AS subscription_ref,
      json_extract(a.detail, '$.cycleRef') AS cycle_ref
    FROM starter_admin_audit a
    JOIN starter_orders o ON o.id = a.target_id
   WHERE a.action = 'period_conflict_resolve'
     AND a.target_type = 'order'
     AND o.provider = ?
     AND o.environment = ?
     AND json_extract(a.detail, '$.eventRef') = ?
   ORDER BY a.created DESC, a.rowid DESC
   LIMIT 1`, provider, environment, ref).first<{
    order_id: string | null
    subscription_ref: string | null
    cycle_ref: string | null
  }>()
  if (
    typeof resolvedAudit?.order_id === 'string' && resolvedAudit.order_id &&
    typeof resolvedAudit.subscription_ref === 'string' && resolvedAudit.subscription_ref &&
    typeof resolvedAudit.cycle_ref === 'string' && resolvedAudit.cycle_ref
  ) {
    return {
      orderId: resolvedAudit.order_id,
      subscriptionRef: resolvedAudit.subscription_ref,
      cycleRef: resolvedAudit.cycle_ref,
    }
  }

  const eventDetail = await sql(db, `SELECT details FROM starter_payment_event_details
    WHERE provider = ? AND environment = ? AND event_ref = ?
      AND json_extract(details, '$.conflict_kind') = 'same_millisecond_period_conflict'
    LIMIT 1`, provider, environment, ref).first<{ details: string }>()
  const parsed = parsePeriodConflictDetails(eventDetail?.details)
  if (parsed) {
    return {
      orderId: parsed.order_id,
      subscriptionRef: parsed.subscription_ref,
      cycleRef: parsed.cycle_ref,
    }
  }
  return null
}

async function attachPeriodConflicts(
  db: Database,
  environment: string,
  items: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  return Promise.all(items.map(async item => {
    if (item.reviewKind !== 'exception' || typeof item.provider !== 'string' || typeof item.ref !== 'string') {
      return item
    }
    const row = await sql(db, `SELECT p.order_id, p.subscription_ref, p.cycle_ref, p.conflict_event_ref, p.conflict_details
      FROM starter_subscription_periods p
      JOIN starter_orders o ON o.id = p.order_id
     WHERE o.provider = ? AND o.environment = ? AND p.conflict_event_ref = ?
     LIMIT 1`, item.provider, environment, item.ref).first<{
      order_id: string
      subscription_ref: string
      cycle_ref: string
      conflict_event_ref: string
      conflict_details: string | null
    }>()
    if (!row) return item
    const cd = parsePeriodConflictDetails(row.conflict_details)
    if (!cd) return item
    const candidates: PeriodConflictCandidateView[] = [
      {
        role: 'first',
        starts: cd.first_starts,
        expires: cd.first_expires,
        observedAt: cd.observed_at,
        eventRef: cd.first_event_ref,
      },
      {
        role: 'second',
        starts: cd.second_starts,
        expires: cd.second_expires,
        observedAt: cd.observed_at,
        eventRef: cd.second_event_ref,
      },
    ]
    const queuedEvents = extractQueuedPeriodEvents(cd)
    const displayNewer = deriveDisplayNewerCandidate(cd)
    const newerCandidate = displayNewer
      ? {
          starts: displayNewer.starts,
          expires: displayNewer.expires,
          observedAt: displayNewer.observed_at,
          eventRef: displayNewer.event_ref,
        }
      : null
    const periodConflict: PeriodConflictView = {
      orderId: row.order_id,
      subscriptionRef: row.subscription_ref,
      cycleRef: row.cycle_ref,
      conflictEventRef: row.conflict_event_ref,
      observedAt: cd.observed_at,
      candidates,
      newerCandidate,
      queuedEventsCount: queuedEvents.length,
    }
    return { ...item, periodConflict }
  }))
}

const MAX_REVIEW_CAS_RETRIES = 6

function isOrderRevisionConflictError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('order_revision_conflict')
}

async function handleResolveReview(
  db: Database,
  environment: string,
  actorInfo: { actor: string; userId?: string },
  data: Record<string, unknown>,
) {
  const kind = data.kind === 'refund' ? 'refund' : data.kind === 'exception' ? 'exception' : ''
  const provider = typeof data.provider === 'string' ? data.provider.trim() : ''
  const ref = typeof data.ref === 'string' ? data.ref.trim() : ''
  if (!kind || !provider || !ref || provider.length > 32 || ref.length > 160) {
    throw new CommerceError('invalid_request', 400)
  }
  if (data.confirm !== 'RESOLVE_REVIEW') throw new CommerceError('confirmation_required', 400)
  const note = cleanNote(data.note, MAX_NOTE_LENGTH)

  if (kind === 'refund') {
    const exists = await sql(db, 'SELECT 1 FROM starter_refunds WHERE provider = ? AND environment = ? AND refund_ref = ?',
      provider, environment, ref).first()
    if (!exists) throw new CommerceError('not_found', 404)
    const timestamp = now()
    const auditId = crypto.randomUUID()
    await db.batch([
      sql(db, `INSERT INTO starter_review_resolutions(kind, provider, environment, ref, resolved_by, note, resolved_at)
        VALUES ('refund', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kind, provider, environment, ref) DO UPDATE SET
          resolved_by = excluded.resolved_by, note = excluded.note, resolved_at = excluded.resolved_at`,
      provider, environment, ref, actorInfo.actor, note, timestamp),
      sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
        VALUES (?, ?, 'review_resolve', 'refund', ?, ?, ?)`,
      auditId, actorInfo.actor, `${provider}:${ref}`, JSON.stringify({ note }), timestamp),
    ])
    return { ok: true, auditId, resolvedAt: timestamp }
  }

  // R11-2 / R12-4 / R12-5 / R15-3 / R16-2:
  // Serialize order-bound exception review resolution against webhook promotion/supersession via
  // per-order `starter_orders.revision` CAS + in-batch existence, original-reason binding, and
  // unresolved guard; strictly forbid generic resolution of auto-managed `pending_renewal_confirmation`.
  let boundReason: string | null = null
  for (let attempt = 0; ; attempt++) {
    const reviewRow = await sql(db, `SELECT order_id, reason
      FROM starter_billing_reviews
     WHERE provider = ? AND environment = ? AND event_ref = ?`,
    provider, environment, ref).first<{ order_id: string | null; reason: string }>()
    if (!reviewRow) throw new CommerceError('not_found', 404)
    if (reviewRow.reason === 'pending_renewal_confirmation') {
      throw new CommerceError('review_pending_auto_resolution', 409)
    }
    if (boundReason === null) {
      boundReason = reviewRow.reason
    } else if (reviewRow.reason !== boundReason) {
      throw new CommerceError('review_reason_changed', 409)
    }

    const conflictTarget = await findPeriodConflictTarget(db, provider, environment, ref)
    if (conflictTarget) {
      const selectedStarts = data.selectedStarts
      const selectedExpires = data.selectedExpires
      const expectedConflictEventRef = typeof data.expectedConflictEventRef === 'string'
        ? data.expectedConflictEventRef.trim()
        : ''
      if (
        typeof selectedStarts !== 'number' || !Number.isSafeInteger(selectedStarts) || selectedStarts <= 0 ||
        typeof selectedExpires !== 'number' || !Number.isSafeInteger(selectedExpires) || selectedExpires <= selectedStarts ||
        !expectedConflictEventRef
      ) {
        throw new CommerceError('period_selection_required', 400)
      }
      if (expectedConflictEventRef !== ref) {
        throw new CommerceError('conflict_ref_mismatch', 409)
      }
      return await resolvePeriodConflict(db, {
        orderId: conflictTarget.orderId,
        subscriptionRef: conflictTarget.subscriptionRef,
        cycleRef: conflictTarget.cycleRef,
        starts: selectedStarts,
        expires: selectedExpires,
        expectedConflictEventRef,
        actor: actorInfo.actor,
        note,
      })
    }
    const providedExpectedRef = typeof data.expectedConflictEventRef === 'string'
      ? data.expectedConflictEventRef.trim()
      : ''
    if (providedExpectedRef && providedExpectedRef !== ref) {
      throw new CommerceError('conflict_ref_mismatch', 409)
    }

    const order = reviewRow.order_id
      ? await sql(db, 'SELECT id, revision FROM starter_orders WHERE id = ?', reviewRow.order_id)
          .first<{ id: string; revision: number }>()
      : null

    if (!order) {
      const timestamp = now()
      const auditId = crypto.randomUUID()
      await db.batch([
        sql(db, `INSERT INTO starter_review_resolutions(kind, provider, environment, ref, resolved_by, note, resolved_at)
          VALUES ('exception', ?, ?, ?, ?, ?, ?)
          ON CONFLICT(kind, provider, environment, ref) DO UPDATE SET
            resolved_by = excluded.resolved_by, note = excluded.note, resolved_at = excluded.resolved_at`,
        provider, environment, ref, actorInfo.actor, note, timestamp),
        sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
          VALUES (?, ?, 'review_resolve', 'exception', ?, ?, ?)`,
        auditId, actorInfo.actor, `${provider}:${ref}`, JSON.stringify({ note }), timestamp),
      ])
      return { ok: true, auditId, resolvedAt: timestamp }
    }

    // If already resolved (e.g. concurrent duplicate owner resolution or retry), return idempotently
    // without appending duplicate `review_resolve` audit rows.
    const existingResolution = await sql(db, `SELECT resolved_at AS resolvedAt
      FROM starter_review_resolutions
     WHERE kind = 'exception' AND provider = ? AND environment = ? AND ref = ?
       AND resolved_at IS NOT NULL`,
    provider, environment, ref).first<{ resolvedAt: number }>()
    if (existingResolution) {
      const existingAudit = await sql(db, `SELECT id
        FROM starter_admin_audit
       WHERE action = 'review_resolve' AND target_type = 'exception' AND target_id = ?
       ORDER BY created DESC, rowid DESC LIMIT 1`,
      `${provider}:${ref}`).first<{ id: string }>()
      return {
        ok: true,
        auditId: existingAudit?.id ?? '',
        resolvedAt: existingResolution.resolvedAt,
        idempotent: true,
      }
    }

    const timestamp = now()
    const auditId = crypto.randomUUID()
    try {
      await db.batch([
        sql(db, `UPDATE starter_orders
            SET revision = CASE
              WHEN revision = ?
                AND EXISTS (
                  SELECT 1
                    FROM starter_billing_reviews r
                   WHERE r.provider = ?
                     AND r.environment = ?
                     AND r.event_ref = ?
                     AND r.order_id = starter_orders.id
                     AND r.reason = ?
                     AND r.reason <> 'pending_renewal_confirmation'
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM starter_review_resolutions rr
                   WHERE rr.kind = 'exception'
                     AND rr.provider = ?
                     AND rr.environment = ?
                     AND rr.ref = ?
                     AND rr.resolved_at IS NOT NULL
                )
              THEN revision + 1
              ELSE -1
            END
          WHERE id = ?`,
        Number(order.revision ?? 0), provider, environment, ref, reviewRow.reason,
        provider, environment, ref, order.id),
        sql(db, `INSERT INTO starter_review_resolutions(kind, provider, environment, ref, resolved_by, note, resolved_at)
          VALUES ('exception', ?, ?, ?, ?, ?, ?)
          ON CONFLICT(kind, provider, environment, ref) DO UPDATE SET
            resolved_by = excluded.resolved_by, note = excluded.note, resolved_at = excluded.resolved_at`,
        provider, environment, ref, actorInfo.actor, note, timestamp),
        sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
          VALUES (?, ?, 'review_resolve', 'exception', ?, ?, ?)`,
        auditId, actorInfo.actor, `${provider}:${ref}`, JSON.stringify({ note }), timestamp),
      ])
      return { ok: true, auditId, resolvedAt: timestamp }
    } catch (error) {
      if (attempt < MAX_REVIEW_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) {
        continue
      }
      throw error
    }
  }
}

export async function directory(request: Request, env: AdminEnv & BillingEnv, css: string, client: string) {
  const url = new URL(request.url)
  const path = url.pathname
  const page = path === '/owner/directory'
  const isReadApi = path === '/api/owner/directory' || path === '/api/owner/directory/audit'
  const isWriteApi = path === '/api/owner/directory/ban' ||
    path === '/api/owner/directory/credits' ||
    path === '/api/owner/directory/reviews/resolve'

  if (!page && !isReadApi && !isWriteApi) return respond({}, 404)
  if ((page || isReadApi) && request.method !== 'GET') return respond({ error: 'method_not_allowed' }, 405)
  if (isWriteApi && request.method !== 'POST') return respond({ error: 'method_not_allowed' }, 405)

  const deny = () => respond({ error: 'forbidden' }, 403)
  if (env.MEDIA_OWNER_MODE === 'true' || env.OFFICIAL_DEMO === 'true' ||
    env.DEMO_MODE !== 'false' || env.TEST_PROTECTION === 'true' || env.COMMERCE_LOCAL_PREVIEW === 'true' ||
    request.headers.has('Authorization') ||
    (isWriteApi && request.headers.get('Origin') !== url.origin) ||
    (!isWriteApi && request.headers.has('Origin') && request.headers.get('Origin') !== url.origin) ||
    (!page && request.headers.has('Sec-Fetch-Site') && request.headers.get('Sec-Fetch-Site') !== 'same-origin') ||
    !await isOwner(request, env, accounts)) return deny()

  try {
    const { db, environment } = await bindEnvironment(request, env)
    if (page) {
      const lang = locale(url.searchParams.get('lang'))
      const t = resourceCopy(lang)
      const { personal, team, orders, error, back, language, changed } = messages[lang]
      const copy = labels(lang)
      const statuses = Object.fromEntries(['open','paid','failed','refunded'].map(k => [k, statusLabel(lang, k)]))
      const actorInfo = await resolveOwnerActor(request, env)
      const confirmToken = await ownerConfirmToken(env, actorInfo.actor)
      const strings = { ...t, personal, team, orders, error, back, language, changed,
        analytics: copy.title, theme: copy.theme, ...statuses }
      const options = JSON.stringify({ t: strings, lang, languages, confirmToken, maxReasonLength: MAX_NOTE_LENGTH }).replaceAll('<', '\\u003c')
      const nonce = crypto.randomUUID()
      return new Response(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <title>${t.directory}</title><style nonce="${nonce}">${css}</style></head>
        <body><div id="app"></div><script nonce="${nonce}">const options=${options};\n${client}</script></body></html>`,
      { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` } })
    }

    if (isWriteApi) {
      const actorInfo = await resolveOwnerActor(request, env)
      if (!await verifyConfirmToken(env, actorInfo.actor, request.headers.get('X-Owner-Confirm-Token'))) {
        return respond({ error: 'forbidden' }, 403)
      }
      await enforceRateLimit(db, env, request, RATE_LIMITS.ownerDirectoryWrite, actorInfo.actor)
      const data = await readJsonBody(request)
      if (path === '/api/owner/directory/ban') {
        return respond(await handleBan(db, actorInfo, data))
      }
      if (path === '/api/owner/directory/credits') {
        return respond(await handleAdjustCredits(db, environment, actorInfo, data))
      }
      if (path === '/api/owner/directory/reviews/resolve') {
        return respond(await handleResolveReview(db, environment, actorInfo, data))
      }
      return respond({}, 404)
    }

    const tab = path === '/api/owner/directory/audit' ? 'audit' : (url.searchParams.get('view') ?? 'users')
    const index = Number(url.searchParams.get('page') ?? '0')
    let search: string
    try { search = decodeURIComponent(request.headers.get('X-Directory-Search') ?? '').trim() }
    catch { return respond({}, 400) }
    if (!Object.hasOwn(views, tab) || !Number.isSafeInteger(index) || index < 0 || index > 1_000_000 ||
      search.length > 254) return respond({}, 400)
    const email = search.includes('@') ? await accounts.emailFingerprint(env, search) : undefined
    const args = tab === 'reviews' ? [environment, environment, environment]
      : tab === 'tasks' || tab === 'audit' ? [] : [environment]
    const conditions: string[] = []
    const filters: string[] = []
    if (tab === 'audit') {
      if (search && /^[\w:-]{1,96}$/.test(search)) {
        for (const field of ['actor', 'action', 'targetId']) {
          conditions.push(field + ' GLOB ?')
          filters.push(search + '*')
        }
      }
    } else if (email) {
      conditions.push('person = (SELECT id FROM starter_users WHERE login_hash = ?)')
      filters.push(email)
    } else if (search) {
      conditions.push('person IN (SELECT user_id FROM starter_preferences WHERE display_name = ? COLLATE NOCASE)')
      filters.push(search)
      if (/^[\w-]{1,96}$/.test(search)) {
        for (const field of ['person', 'account', 'id', ...(tab === 'reviews' ? ['task'] : [])]) {
          conditions.push(field + ' GLOB ?')
          filters.push(search + '*')
        }
      }
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' OR ') : ''
    const orderBy = tab === 'audit'
      ? 'ORDER BY created DESC, id DESC'
      : `ORDER BY created DESC, person, account, id${tab === 'reviews' ? ', task, status' : ''}`
    const result = await sql(db, `SELECT * FROM (${views[tab as keyof typeof views]}) ${where}
      ${orderBy} LIMIT ? OFFSET ?`,
    ...args, ...filters, pageSize + 1, index * pageSize).all<Record<string, unknown>>()
    const pageItems = result.results.slice(0, pageSize)
    const items = tab === 'reviews' ? await attachPeriodConflicts(db, environment, pageItems) : pageItems
    return respond({ items, more: result.results.length > pageSize })
  } catch (error) {
    if (error instanceof CommerceError) {
      return respond(
        { error: error.code, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) },
        error.status,
        error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {},
      )
    }
    return respond({ error: 'unavailable' }, 503)
  }
}
