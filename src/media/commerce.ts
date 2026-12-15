import { object, type AccountContext, type Commerce, type D1, type ReservationState } from './contracts'

interface LedgerTask { id: string; accountId: string; actor: string; state: ReservationState; accountDeleted?: boolean }
interface LedgerTaskStatus { task: LedgerTask; memberActive: boolean; accountDeleted: boolean }
interface Ledger {
  resolveAccount: Commerce['resolveAccount']
  reserveTask(db: D1, context: AccountContext, request: { taskKey: string; inputHash: string; units: number }):
    Promise<{ task: LedgerTask }>
  recoverTaskReservation(db: D1, request: {
    accountId: string; userId: string; taskKey: string; inputHash: string; units: number
  }): Promise<LedgerTask | null>
  taskOwner(db: D1, taskId: string): Promise<LedgerTask | null>
  taskAccountStatus?(db: D1, taskId: string): Promise<LedgerTaskStatus | null>
  readTask(db: D1, context: AccountContext, taskId: string): Promise<LedgerTask | null>
  settleTask(db: D1, taskId: string): Promise<LedgerTask | null>
  releaseTask(db: D1, taskId: string): Promise<LedgerTask | null>
  availableCredits(db: D1, context: AccountContext): Promise<{ units: number } | null>
  creditUsageSummary?(db: D1, context: AccountContext): Promise<{
    availableUnits: number
    settledUnits: number
    reservedUnits: number
  } | null>
}

export function adaptCommerce(candidate: unknown): Commerce | null {
  const api = object(candidate)
  if (!api || !['resolveAccount', 'reserveTask', 'taskOwner', 'readTask', 'settleTask', 'releaseTask', 'availableCredits', 'recoverTaskReservation']
    .every(name => typeof api[name] === 'function')) return null
  const ledger = candidate as Ledger
  return {
    resolveAccount: ledger.resolveAccount,
    async reserveTask(db, context, request) {
      try {
        const { task } = await ledger.reserveTask(db, context, request)
        return { taskId: task.id }
      } catch (error) {
        const code = object(error)?.code
        const mapped = code === 'insufficient_credits' ? 'insufficient_units'
          : code === 'scope_changed' ? 'authorization_revoked' : code === 'idempotency_conflict' ? 'task_key_conflict' : null
        if (mapped) throw Object.assign(new Error(mapped), { code: mapped })
        throw error
      }
    },
    async recoverTaskReservation(db, context, request) {
      const task = await ledger.recoverTaskReservation(db, {
        ...request, userId: context.userId, accountId: context.accountId,
      })
      return task ? { taskId: task.id } : null
    },
    async taskOwner(db, taskId, context) {
      if (typeof ledger.taskAccountStatus === 'function') {
        const status = await ledger.taskAccountStatus(db, taskId)
        if (!status) return null
        // Async execution & settlement depend on account membership and non-deletion, NEVER on
        // whether the original browser session cookie is still signed in or unexpired (NB1).
        const authorized = status.task.actor === context.userId &&
          status.task.accountId === context.accountId &&
          status.memberActive
        return {
          accountId: status.task.accountId,
          state: status.task.state,
          authorized,
          accountDeleted: status.accountDeleted,
        }
      }
      const task = await ledger.taskOwner(db, taskId)
      if (!task) return null
      const authorized = task.actor === context.userId && task.accountId === context.accountId &&
        Boolean(await ledger.readTask(db, context, taskId))
      return { accountId: task.accountId, state: task.state, authorized, accountDeleted: false }
    },
    async canReadTask(db, taskId, context) { return Boolean(await ledger.readTask(db, context, taskId)) },
    async isAccountDeleted(db, taskId) {
      if (typeof ledger.taskAccountStatus !== 'function') return false
      return Boolean((await ledger.taskAccountStatus(db, taskId))?.accountDeleted)
    },
    async settleTask(db, taskId) {
      const result = await ledger.settleTask(db, taskId)
      if (!result) return null
      if (result.accountDeleted) return 'account_deleted'
      return result.state
    },
    async releaseTask(db, taskId) { return (await ledger.releaseTask(db, taskId))?.state ?? null },
    async availableCredits(db, context) { return (await ledger.availableCredits(db, context))?.units ?? 0 },
    ...(typeof ledger.creditUsageSummary === 'function'
      ? {
          async creditUsageSummary(db: D1, context: AccountContext) {
            return ledger.creditUsageSummary!(db, context)
          },
        }
      : {}),
  }
}
