import { listBlockingSubscriptions, scopeGuard, type AccountContext } from './accounts.ts'
import { getProviderPolicy, type Adapters, type BillingEnv, type Mode, type Order } from './billing.ts'
import { CommerceError, sql, type Database } from './db.ts'

export interface Preferences { name: string; lowBalance: boolean; revision: number }
export interface Session { id: string; current: boolean; expires: number; started: number | null; browser: string | null }
export interface BlockingSubscriptionSummary {
  id: string
  sku: string
  provider: string
  status: string
  subscriptionStatus: string | null
  canManage: boolean
}
export interface Settings {
  profile: Preferences
  method: 'local' | 'google' | 'email'
  sessions: Session[]
  emailVerified: boolean
  hasPassword?: boolean
  linkedGoogle?: boolean
  blockingSubscriptions: BlockingSubscriptionSummary[]
}

export interface ReadSettingsOptions {
  environment?: Mode
  teams?: boolean
  adapters?: Adapters
  env?: BillingEnv
}

const stale = () => new CommerceError('scope_changed', 409)

function isMissingTable(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table: (main\\.)?${table}\\b`).test(error.message)
}

function isMissingColumn(error: unknown, column: string): boolean {
  return error instanceof Error && new RegExp(`no such column: (\\w+\\.)?${column}\\b`).test(error.message)
}

export async function readSettings(
  db: Database,
  context: AccountContext,
  options?: ReadSettingsOptions,
): Promise<Settings> {
  const guard = scopeGuard(context)
  let row: (Preferences & { method: Settings['method']; emailVerified?: number }) | null = null
  try {
    row = await sql(db, `SELECT CASE WHEN u.login_hash = 'starter-local-preview-user' THEN 'local'
        WHEN u.login_hash LIKE 'google:%' THEN 'google' ELSE 'email' END AS method,
        u.email_verified AS emailVerified,
        COALESCE(p.display_name, '') AS name, COALESCE(p.low_balance, 0) AS lowBalance, COALESCE(p.revision, 0) AS revision
      FROM starter_users u LEFT JOIN starter_preferences p ON p.user_id = u.id
      WHERE u.id = ? AND ${guard.condition}`, context.userId, ...guard.values)
      .first<Preferences & { method: Settings['method']; emailVerified: number }>()
  } catch (error) {
    if (!isMissingColumn(error, 'email_verified')) throw error
    row = await sql(db, `SELECT CASE WHEN u.login_hash = 'starter-local-preview-user' THEN 'local'
        WHEN u.login_hash LIKE 'google:%' THEN 'google' ELSE 'email' END AS method,
        1 AS emailVerified,
        COALESCE(p.display_name, '') AS name, COALESCE(p.low_balance, 0) AS lowBalance, COALESCE(p.revision, 0) AS revision
      FROM starter_users u LEFT JOIN starter_preferences p ON p.user_id = u.id
      WHERE u.id = ? AND ${guard.condition}`, context.userId, ...guard.values)
      .first<Preferences & { method: Settings['method']; emailVerified: number }>()
  }
  const sessions = await sql(db, `SELECT d.public_id AS id, d.started, d.browser, s.expires, s.token_hash = ? AS current
    FROM starter_sessions s JOIN starter_session_details d ON d.token_hash = s.token_hash
    WHERE s.user_id = ? AND s.expires > unixepoch() AND ${guard.condition}
    ORDER BY current DESC, s.expires DESC`, context.credential, context.userId, ...guard.values).all<Session>()
  if (!row || !sessions.results.some(session => session.current)) throw stale()

  let hasPassword = false
  let linkedGoogle = false
  try {
    hasPassword = Boolean(await sql(db, 'SELECT 1 FROM starter_password_credentials WHERE user_id = ?', context.userId).first())
  } catch (error) {
    if (!isMissingTable(error, 'starter_password_credentials')) throw error
  }
  try {
    linkedGoogle = Boolean(await sql(db, "SELECT 1 FROM starter_identities WHERE user_id = ? AND provider = 'google'", context.userId).first())
  } catch (error) {
    if (!isMissingTable(error, 'starter_identities')) throw error
  }

  let blockingSubscriptions: BlockingSubscriptionSummary[] = []
  try {
    const personal = await sql(db, 'SELECT id FROM starter_accounts WHERE personal_user = ?', context.userId)
      .first<{ id: string }>()
    if (personal) {
      const blocking = await listBlockingSubscriptions(db, personal.id)
      blockingSubscriptions = await Promise.all(blocking.map(async sub => {
        let canManage = false
        if (options?.adapters && options.environment && sub.environment === options.environment && sub.customerRef) {
          const adapter = options.adapters[sub.provider]
          if (adapter) {
            const policy = getProviderPolicy(sub.provider, adapter)
            if (policy.canManagePortal) {
              const fullOrder = await sql(db, 'SELECT * FROM starter_orders WHERE id = ?', sub.id).first<Order>()
              canManage = Boolean(fullOrder && await policy.canManagePortal(db, options.env ?? {}, fullOrder, Boolean(options.teams)))
            } else {
              canManage = true
            }
          }
        }
        return {
          id: sub.id,
          sku: sub.sku,
          provider: sub.provider,
          status: sub.status,
          subscriptionStatus: sub.subscriptionStatus,
          canManage,
        }
      }))
    }
  } catch (error) {
    if (!isMissingTable(error, 'starter_orders')) throw error
  }

  return {
    method: row.method,
    profile: { name: row.name, lowBalance: Boolean(row.lowBalance), revision: row.revision },
    sessions: sessions.results.map(session => ({ ...session, current: Boolean(session.current) })),
    emailVerified: Boolean(row.emailVerified),
    ...(hasPassword ? { hasPassword: true } : {}),
    ...(linkedGoogle ? { linkedGoogle: true } : {}),
    blockingSubscriptions,
  }
}

export async function savePreferences(db: Database, context: AccountContext, data: Record<string, unknown>) {
  const { name, lowBalance, revision } = data
  if (typeof name !== 'string' || name.length > 60 || /[\p{Cc}\p{Bidi_Control}]/u.test(name) ||
    typeof lowBalance !== 'boolean' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new CommerceError('invalid_request')
  }
  const guard = scopeGuard(context)
  const result = await sql(db, `INSERT INTO starter_preferences(user_id, display_name, low_balance)
    SELECT ?, ?, ? WHERE ${guard.condition} AND
      COALESCE((SELECT revision FROM starter_preferences WHERE user_id = ?), 0) = ?
    ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name,
      low_balance = excluded.low_balance, revision = revision + 1`,
  context.userId, name.trim(), Number(lowBalance), ...guard.values, context.userId, revision).run()
  if (!result.meta.changes) throw stale()
  return { name: name.trim(), lowBalance, revision: revision + 1 }
}

export async function revokeSession(db: Database, context: AccountContext, id: unknown) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new CommerceError('invalid_request')
  const guard = scopeGuard(context)
  const result = await sql(db, `DELETE FROM starter_sessions WHERE user_id = ? AND token_hash <> ?
    AND token_hash = (SELECT token_hash FROM starter_session_details WHERE public_id = ?)
    AND expires > unixepoch() AND ${guard.condition}`, context.userId, context.credential, id, ...guard.values).run()
  if (!result.meta.changes) throw new CommerceError('not_found', 404)
  return { ok: true }
}
