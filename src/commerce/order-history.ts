import { owner, scopeGuard, type AccountContext } from './accounts.ts'
import { getProviderPolicy, type Adapters, type BillingEnv, type Mode, type Order, type Provider } from './billing.ts'
import { CommerceError, sql, type Database } from './db.ts'

export interface OrderSummary {
  id: string; status: string; kind: string; sku: string; units: number; provider: Provider; amount: number
  currency: string; canManage: boolean; created: number; subscriptionStatus: string | null
}
export interface Charge {
  amount: number; currency: string; units: number; refunded: number
  starts: number | null; expires: number | null; held: number; spent: number
}

export async function history(db: Database, context: AccountContext, mode: Mode, teams: boolean, adapters: Adapters, env: BillingEnv = {}) {
  if (context.role !== 'owner') return []
  const guard = scopeGuard(context)
  const orders = await sql(db, `SELECT *
    FROM starter_orders o WHERE account_id = ? AND environment = ? AND provider <> 'admin' AND ${guard.condition}
    ORDER BY created DESC, id DESC LIMIT 50`, context.accountId, mode, ...guard.values).all<Order & { subscription_status?: string | null }>()
  return Promise.all(orders.results.map(async order => {
    const adapter = adapters[order.provider]
    const policy = getProviderPolicy(order.provider, adapter)
    const canManage = Boolean(
      adapter && order.customer_ref &&
      (policy.canManagePortal ? await policy.canManagePortal(db, env, order, teams) : true),
    )
    return {
      id: order.id,
      sku: order.sku,
      kind: order.kind,
      provider: order.provider,
      units: order.units,
      amount: order.minor_amount,
      currency: order.currency,
      status: order.status,
      subscriptionStatus: order.subscription_status ?? null,
      created: order.created,
      canManage,
    }
  }))
}

function isMissingTable(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table: (main\\.)?${table}\\b`).test(error.message)
}

export async function chargeHistory(db: Database, context: AccountContext, mode: Mode, id: string | null) {
  owner(context)
  if (!id || id.length > 128) throw new CommerceError('invalid_request')
  const guard = scopeGuard(context)
  try {
    const records = await sql(db, `SELECT c.minor_amount AS amount, c.currency, COALESCE(b.units, 0) AS units, c.refunded,
        COALESCE(w.starts_at, c.period_start, p.starts) AS starts, COALESCE(w.expires_at, c.period_end, p.expires) AS expires,
        COALESCE(b.held, 0) AS held, COALESCE(b.spent, 0) AS spent
      FROM starter_charges c JOIN starter_orders o ON o.id = c.order_id
      LEFT JOIN starter_active_service_windows w ON w.charge_id = c.id
      LEFT JOIN starter_subscription_periods p ON p.order_id = o.id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
      LEFT JOIN starter_batch_balance b ON b.id = c.id
      WHERE o.id = ? AND o.account_id = ? AND o.environment = ? AND o.provider <> 'admin' AND ${guard.condition}
      ORDER BY starts DESC, c.id DESC LIMIT 50`, id, context.accountId, mode, ...guard.values).all<Charge>()
    return records.results
  } catch (error) {
    if (!isMissingTable(error, 'starter_active_service_windows')) throw error
    const records = await sql(db, `SELECT c.minor_amount AS amount, c.currency, COALESCE(b.units, 0) AS units, c.refunded,
        COALESCE(c.period_start, p.starts) AS starts, COALESCE(c.period_end, p.expires) AS expires,
        COALESCE(b.held, 0) AS held, COALESCE(b.spent, 0) AS spent
      FROM starter_charges c JOIN starter_orders o ON o.id = c.order_id
      LEFT JOIN starter_subscription_periods p ON p.order_id = o.id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
      LEFT JOIN starter_batch_balance b ON b.id = c.id
      WHERE o.id = ? AND o.account_id = ? AND o.environment = ? AND o.provider <> 'admin' AND ${guard.condition}
      ORDER BY starts DESC, c.id DESC LIMIT 50`, id, context.accountId, mode, ...guard.values).all<Charge>()
    return records.results
  }
}
