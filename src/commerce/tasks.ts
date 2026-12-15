import { resolveAccount, scopeGuard, type AccountContext } from './accounts.ts'
import { CommerceError, now, sql, token, type Database } from './db.ts'

export { resolveAccount, type AccountContext }
export interface Task {
  id: string
  accountId: string
  actor: string
  inputHash: string
  units: number
  state: 'held' | 'spent' | 'released'
  accountDeleted?: boolean
}

export interface TaskAccountStatus {
  task: Task
  memberActive: boolean
  accountDeleted: boolean
}

const view = 'id, account_id AS accountId, actor, input_hash AS inputHash, units, state'

function isMissingTable(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table: (main\\.)?${table}\\b`).test(error.message)
}

function isMissingColumn(error: unknown, column: string): boolean {
  return error instanceof Error && new RegExp(`no such column: (?:\\w+\\.)?${column}\\b`).test(error.message)
}

const RESERVED_ADMIN_TASK_PREFIX = 'admin-adjust-'

export async function reserveTask(db: Database, context: AccountContext, request: {
  taskKey: string; inputHash: string; units: number
}): Promise<{ task: Task; created: boolean }> {
  if (context.permission === 'read') throw new CommerceError('forbidden', 403)
  const { taskKey, inputHash, units } = request
  if (!/^[A-Za-z0-9_-]{12,128}$/.test(taskKey) || taskKey.toLowerCase().startsWith(RESERVED_ADMIN_TASK_PREFIX) ||
      !/^[a-f0-9]{64}$/.test(inputHash) || !Number.isSafeInteger(units) || units < 0 || units > 1_000_000) {
    throw new CommerceError('invalid_request')
  }
  const guard = scopeGuard(context)
  const id = crypto.randomUUID()
  try {
    const created = await sql(db, `INSERT INTO starter_tasks (id, account_id, actor, task_key, input_hash, units, created, task_kind)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'usage' WHERE ${guard.condition}
      ON CONFLICT(account_id, task_key) DO NOTHING RETURNING ${view}`,
    id, context.accountId, context.userId, taskKey, inputHash, units, now(), ...guard.values).first<Task>()
    if (created) return { task: created, created: true }
  } catch (error) {
    if (error instanceof Error && error.message.includes('starter_insufficient_credits')) throw new CommerceError('insufficient_credits', 402)
    throw error
  }
  const existing = await sql(db, `SELECT ${view} FROM starter_tasks WHERE account_id = ? AND task_key = ?
    AND ${guard.condition}`, context.accountId, taskKey, ...guard.values).first<Task>()
  if (!existing) throw new CommerceError('scope_changed', 409)
  if (existing.inputHash !== inputHash || existing.units !== units || existing.actor !== context.userId) {
    throw new CommerceError('idempotency_conflict', 409)
  }
  return { task: existing, created: false }
}

export function taskOwner(db: Database, taskId: string) {
  return sql(db, `SELECT ${view} FROM starter_tasks WHERE id = ?`, taskId).first<Task>()
}

export async function taskAccountStatus(db: Database, taskId: string): Promise<TaskAccountStatus | null> {
  type StatusRow = Task & {
    accountKind: string
    loginHash: string | null
    deletedAt: number | null
    hasMember: number
  }
  let row: StatusRow | null
  try {
    row = await sql(db, `SELECT t.id, t.account_id AS accountId, t.actor, t.input_hash AS inputHash, t.units, t.state,
        a.kind AS accountKind, u.login_hash AS loginHash, st.deleted_at AS deletedAt,
        EXISTS (SELECT 1 FROM starter_members m WHERE m.account_id = t.account_id AND m.user_id = t.actor) AS hasMember
      FROM starter_tasks t
      JOIN starter_accounts a ON a.id = t.account_id
      LEFT JOIN starter_users u ON u.id = a.personal_user
      LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
      WHERE t.id = ?`, taskId).first<StatusRow>()
  } catch (error) {
    if (!isMissingTable(error, 'starter_user_status')) throw error
    const fallback = await sql(db, `SELECT t.id, t.account_id AS accountId, t.actor, t.input_hash AS inputHash, t.units, t.state,
        a.kind AS accountKind, u.login_hash AS loginHash,
        EXISTS (SELECT 1 FROM starter_members m WHERE m.account_id = t.account_id AND m.user_id = t.actor) AS hasMember
      FROM starter_tasks t
      JOIN starter_accounts a ON a.id = t.account_id
      LEFT JOIN starter_users u ON u.id = a.personal_user
      WHERE t.id = ?`, taskId).first<Omit<StatusRow, 'deletedAt'>>()
    row = fallback ? { ...fallback, deletedAt: null } : null
  }
  if (!row) return null
  const accountDeleted = row.accountKind === 'personal' &&
    (row.deletedAt !== null || !row.loginHash || row.loginHash.startsWith('deleted:'))
  const memberActive = Boolean(row.hasMember) && !accountDeleted
  return {
    task: {
      id: row.id,
      accountId: row.accountId,
      actor: row.actor,
      inputHash: row.inputHash,
      units: row.units,
      state: row.state,
      ...(accountDeleted ? { accountDeleted: true } : {}),
    },
    memberActive,
    accountDeleted,
  }
}

export async function readTask(db: Database, context: AccountContext, taskId: string) {
  const guard = scopeGuard(context)
  return sql(db, `SELECT ${view} FROM starter_tasks WHERE id = ? AND account_id = ? AND ${guard.condition}`,
    taskId, context.accountId, ...guard.values).first<Task>()
}

export async function claimTask(db: Database, taskId: string, seconds = 300) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new CommerceError('invalid_request')
  const lease = token()
  const task = await sql(db, `UPDATE starter_tasks SET lease_token = ?, lease_until = ?
    WHERE id = ? AND state = 'held' AND (lease_until IS NULL OR lease_until <= unixepoch()) RETURNING ${view}`,
  lease, now() + seconds, taskId).first<Task>()
  return task ? { task, lease } : null
}

async function finishTask(db: Database, taskId: string, state: 'spent' | 'released', lease: string | null) {
  if (state === 'spent') {
    let blockedByDeletion = false
    try {
      const task = await sql(db, `UPDATE starter_tasks SET state = 'spent', completed = ?
        WHERE id = ? AND state = 'held' AND lease_token IS ?
          AND (lease_until IS NULL OR lease_until > unixepoch())
          AND NOT EXISTS (
            SELECT 1 FROM starter_accounts a
            LEFT JOIN starter_users u ON u.id = a.personal_user
            LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
            WHERE a.id = starter_tasks.account_id AND a.kind = 'personal'
              AND (st.deleted_at IS NOT NULL OR u.id IS NULL OR u.login_hash LIKE 'deleted:%')
          )
        RETURNING ${view}`,
      now(), taskId, lease).first<Task>()
      if (task) return task
    } catch (error) {
      if (error instanceof Error && error.message.includes('account_deleted')) {
        blockedByDeletion = true
      } else if (isMissingTable(error, 'starter_user_status')) {
        const task = await sql(db, `UPDATE starter_tasks SET state = 'spent', completed = ?
          WHERE id = ? AND state = 'held' AND lease_token IS ?
            AND (lease_until IS NULL OR lease_until > unixepoch())
            AND NOT EXISTS (
              SELECT 1 FROM starter_accounts a
              LEFT JOIN starter_users u ON u.id = a.personal_user
              WHERE a.id = starter_tasks.account_id AND a.kind = 'personal'
                AND (u.id IS NULL OR u.login_hash LIKE 'deleted:%')
            )
          RETURNING ${view}`,
        now(), taskId, lease).first<Task>()
        if (task) return task
      } else {
        throw error
      }
    }
    const status = await taskAccountStatus(db, taskId)
    if (!status) return null
    if (blockedByDeletion || status.accountDeleted) {
      if (status.task.state === 'held') {
        const released = await sql(db, `UPDATE starter_tasks SET state = 'released', completed = ?
          WHERE id = ? AND state = 'held' AND lease_token IS ?
            AND (lease_until IS NULL OR lease_until > unixepoch()) RETURNING ${view}`,
        now(), taskId, lease).first<Task>()
        if (released) return { ...released, accountDeleted: true }
      }
      return { ...status.task, accountDeleted: true }
    }
    return status.task
  }
  const task = await sql(db, `UPDATE starter_tasks SET state = ?, completed = ?
    WHERE id = ? AND state = 'held' AND lease_token IS ?
      AND (lease_until IS NULL OR lease_until > unixepoch()) RETURNING ${view}`,
  state, now(), taskId, lease).first<Task>()
  return task ?? taskOwner(db, taskId)
}

export const settleTask = (db: Database, taskId: string, lease?: string) => finishTask(db, taskId, 'spent', lease ?? null)
export const releaseTask = (db: Database, taskId: string, lease?: string) => finishTask(db, taskId, 'released', lease ?? null)

export function taskFilePrefix(task: Pick<Task, 'accountId' | 'id'>) {
  if (![task.accountId, task.id].every(id => /^[a-f0-9-]{32,36}$/.test(id))) throw new CommerceError('invalid_request')
  return `accounts/${task.accountId}/tasks/${task.id}/`
}

export async function availableCredits(db: Database, context: AccountContext) {
  const guard = scopeGuard(context)
  try {
    return await sql(db, `SELECT COALESCE(SUM(b.available), 0) AS units FROM starter_batch_balance b
      JOIN starter_charges c ON c.id = b.id JOIN starter_orders o ON o.id = c.order_id
      WHERE b.account_id = ? AND b.revoked = 0 AND b.starts <= unixepoch() AND (b.expires IS NULL OR b.expires > unixepoch())
        AND COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
        AND (o.kind <> 'subscription' OR c.subscription_ref = o.subscription_ref)
        AND NOT EXISTS (SELECT 1 FROM starter_active_service_windows w WHERE w.charge_id = b.id AND w.status = 'disputed')
        AND NOT EXISTS (
          SELECT 1 FROM starter_subscription_periods p
           WHERE p.order_id = c.order_id
             AND p.subscription_ref = c.subscription_ref
             AND p.cycle_ref = c.cycle_ref
             AND p.conflict_event_ref IS NOT NULL
        )
        AND ${guard.condition}`, context.accountId, ...guard.values).first<{ units: number }>()
  } catch (error) {
    if (
      !isMissingTable(error, 'starter_active_service_windows') &&
      !isMissingTable(error, 'starter_subscription_periods') &&
      !isMissingColumn(error, 'conflict_event_ref')
    ) {
      throw error
    }
    return await sql(db, `SELECT COALESCE(SUM(b.available), 0) AS units FROM starter_batch_balance b
      JOIN starter_charges c ON c.id = b.id JOIN starter_orders o ON o.id = c.order_id
      WHERE b.account_id = ? AND b.revoked = 0 AND b.starts <= unixepoch() AND (b.expires IS NULL OR b.expires > unixepoch())
        AND COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
        AND (o.kind <> 'subscription' OR c.subscription_ref = o.subscription_ref)
        AND ${guard.condition}`, context.accountId, ...guard.values).first<{ units: number }>()
  }
}

export async function creditUsageSummary(db: Database, context: AccountContext) {
  const guard = scopeGuard(context)
  const [availRow, usageRow] = await Promise.all([
    availableCredits(db, context),
    sql(db, `SELECT
        COALESCE((
          SELECT SUM(l.units)
            FROM starter_credit_ledger l
            JOIN starter_credit_batches b ON b.id = l.batch_id
            LEFT JOIN starter_tasks t ON t.id = l.task_id
           WHERE b.account_id = ?
             AND l.action = 'spend'
             AND COALESCE(t.task_kind, 'usage') = 'usage'
        ), 0) AS spent,
        COALESCE((
          SELECT SUM(h.units)
            FROM starter_holds h
            JOIN starter_tasks t ON t.id = h.task_id
           WHERE t.account_id = ?
             AND t.state = 'held'
             AND t.task_kind = 'usage'
        ), 0) AS held
      WHERE ${guard.condition}`, context.accountId, context.accountId, ...guard.values)
      .first<{ spent: number; held: number }>(),
  ])
  return {
    availableUnits: availRow?.units ?? 0,
    settledUnits: usageRow?.spent ?? 0,
    reservedUnits: usageRow?.held ?? 0,
  }
}

/** Internal recovery only. The identifiers must come from a durable, trusted intent.
 * This lookup grants no membership, task execution, or access to task files.
 */
export function recoverTaskReservation(db: Database, expected: {
  accountId: string; userId: string; taskKey: string; inputHash: string; units: number
}) {
  return sql(db, `SELECT ${view} FROM starter_tasks WHERE account_id = ? AND actor = ?
    AND task_key = ? AND input_hash = ? AND units = ?`,
  expected.accountId, expected.userId, expected.taskKey, expected.inputHash, expected.units).first<Task>()
}
