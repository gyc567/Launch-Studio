import { owner, scopeGuard, type AccountContext, type IdentityEnv } from './accounts.ts'
import { bytes, CommerceError, hex, mac, now, same, sql, token, type Database, type Statement } from './db.ts'
import { normalizeA7sVisitorId } from './providers/http.ts'

export const providers = ['stripe', 'dodo', 'waffo'] as const
export type BuiltinProvider = typeof providers[number]
export type Provider = BuiltinProvider | (string & {})
export type Mode = 'test' | 'live'
type Kind = 'pack' | 'feature' | 'subscription'

export interface Product {
  sku: string
  kind: Kind
  amount: number
  currency: string
  units: number
  feature?: string
  provider?: Provider
  refs: Partial<Record<Provider, string>>
  discount?: boolean
  display?: Partial<Record<string, { name: string; description?: string }>>
  interval?: 'monthly' | 'yearly' | 'weekly' | 'quarterly'
}

export interface Order {
  id: string
  account_id: string
  buyer_id: string
  provider: Provider
  environment: Mode
  sku: string
  product_ref: string
  kind: Kind
  units: number
  feature: string | null
  minor_amount: number
  currency: string
  allow_discount: number
  status: string
  created: number
  checkout_ref: string | null
  checkout_lock?: string | null
  checkout_url: string | null
  customer_ref: string | null
  subscription_ref: string | null
  subscription_status?: string | null
  subscription_checked?: number
  subscription_checked_event_ref?: string | null
  revision?: number
}

export interface BillingEnv extends IdentityEnv {
  MEDIA_OWNER_MODE?: string
  OFFICIAL_DEMO?: string
  DEMO_MODE?: string
  TEST_PROTECTION?: string
  COMMERCE_LOCAL_PREVIEW?: string
  COMMERCE_LOCAL_SIMULATE?: string
  COMMERCE_MODE?: string
  COMMERCE_CATALOG?: string
  COMMERCE_REVIEW_OWNER?: string
  COMMERCE_PASSWORD_AUTH?: string
  STRIPE_ENABLED?: string
  STRIPE_KEEP_EXISTING?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  DODO_ENABLED?: string
  DODO_KEEP_EXISTING?: string
  DODO_API_KEY?: string
  DODO_WEBHOOK_SECRET?: string
  DODO_BUSINESS_ID?: string
  WAFFO_ENABLED?: string
  WAFFO_KEEP_EXISTING?: string
  WAFFO_MERCHANT_ID?: string
  WAFFO_PRIVATE_KEY?: string
  WAFFO_STORE_ID?: string
  WAFFO_WEBHOOK_PUBLIC_KEY?: string
}

export type OrderLink = { id?: string; proof?: string }
export type CheckoutLink = Required<OrderLink> & { a7sVisitorId?: string }

export type ChargePaymentEvent = {
  type: 'payment'
  order: OrderLink
  payment: string
  cycle: string
  customer?: string
  subscription?: string
  product: string
  productSku?: string
  portalLoginHash?: string
  currency: string
  amount: number
  list: number
  due: number
  starts?: number
  expires?: number
  /** Optional provider-reported payment occurrence timestamp (seconds or milliseconds). */
  at?: number
  proration?: number
  discountAmount?: number
  taxAmount?: number
  netAmount?: number
  hasDiscount?: boolean
  evidenceIncomplete?: boolean
  listExplicit?: boolean
  discountRules?: { kind: 'percentage' | 'flat'; amount: number }[]
}

export type SubscriptionPaymentEvent = {
  type: 'subscription'
  order: OrderLink
  subscription: string
  customer?: string
  state: string
  at: number
  cycle?: string
  starts?: number
  expires?: number
  replacementSku?: string
  currency?: string
}

export type PaymentEvent =
  | ChargePaymentEvent
  | { type: 'refund'; refund: string; payment: string; currency: string; amount: number | null; full: boolean }
  | SubscriptionPaymentEvent
  | { type: 'failed'; order: OrderLink; at: number }
  | { type: 'review'; order?: OrderLink; reason: string }

/**
 * OCP provider policy hooks. Providers customize portal scoping, subscription
 * transitions, payment product resolution, and post-payment SQL without adding
 * provider-specific branches into billing.ts.
 */
export interface ProviderPolicy {
  canManagePortal?(db: Database, env: BillingEnv, order: Order, teams: boolean): Promise<boolean>
  validateSubscription?(event: SubscriptionPaymentEvent, order: Order, products: Product[]): { valid: boolean; replacement?: boolean }
  resolvePayment?(
    event: ChargePaymentEvent,
    order: Order,
    products: Product[],
  ): { changedProduct?: Product; mismatch: boolean; resolvedEvent?: ChargePaymentEvent }
  beforePaymentApply?(db: Database, event: ChargePaymentEvent, order: Order, changedProduct?: Product): Promise<void>
  afterPaymentStatements?(db: Database, event: ChargePaymentEvent, order: Order, payment: string): Statement[]
}

export interface PaymentAdapter extends ProviderPolicy {
  readonly id?: string
  checkoutEnabled?: boolean
  create(order: Order, link: CheckoutLink, returnUrl: string, language: string): Promise<{ id: string; url: string }>
  read(request: Request, raw: string): Promise<{ eventId: string; event?: PaymentEvent }>
  portal(order: Order, returnUrl: string): Promise<string>
}

export type Adapter = PaymentAdapter
export type Adapters = Partial<Record<Provider, PaymentAdapter>>

const providerPolicies = new Map<string, ProviderPolicy>()

export function registerProviderPolicy(provider: string, policy: ProviderPolicy) {
  providerPolicies.set(provider, policy)
}

export function getProviderPolicy(provider: string, adapter?: PaymentAdapter): ProviderPolicy {
  const registered = providerPolicies.get(provider)
  return {
    canManagePortal: adapter?.canManagePortal ?? registered?.canManagePortal ?? defaultProviderPolicy.canManagePortal,
    validateSubscription: adapter?.validateSubscription ?? registered?.validateSubscription ?? defaultProviderPolicy.validateSubscription,
    resolvePayment: adapter?.resolvePayment ?? registered?.resolvePayment ?? defaultProviderPolicy.resolvePayment,
    beforePaymentApply: adapter?.beforePaymentApply ?? registered?.beforePaymentApply,
    afterPaymentStatements: adapter?.afterPaymentStatements ?? registered?.afterPaymentStatements,
  }
}

const defaultProviderPolicy: ProviderPolicy = {
  async canManagePortal(_db, _env, order) {
    return Boolean(order.customer_ref)
  },
  validateSubscription(event, order) {
    if (order.kind !== 'subscription' || !positive(event.at) || Boolean(event.replacementSku)) {
      return { valid: false }
    }
    if (order.subscription_ref && order.subscription_ref !== event.subscription) return { valid: false }
    if (order.customer_ref && event.customer && order.customer_ref !== event.customer) return { valid: false }
    return { valid: true, replacement: false }
  },
  resolvePayment(event, order, products) {
    const changedProduct = order.kind === 'subscription' && event.product !== order.product_ref
      ? products.find(p => p.kind === 'subscription' && p.currency === order.currency && p.refs[order.provider] === event.product)
      : undefined
    return { changedProduct, mismatch: event.product !== order.product_ref && !changedProduct }
  },
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/
const providerName = /^[a-z][a-z0-9_-]{1,31}$/
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const price = (value: unknown): value is number => value === 0 || positive(value)
const isProvider = (value: unknown): value is Provider =>
  typeof value === 'string' && value !== 'admin' && providerName.test(value)

export function catalog(env: BillingEnv): { defaultProvider?: Provider; products: Product[] } {
  if (!env.COMMERCE_CATALOG) return { products: [] }
  try {
    const parsed = JSON.parse(env.COMMERCE_CATALOG)
    if (parsed.defaultProvider !== undefined && !isProvider(parsed.defaultProvider)) throw new Error()
    if (!Array.isArray(parsed.products) || parsed.products.length > 100) throw new Error()
    const skus = new Set()
    const references = new Set()
    for (const product of parsed.products as Product[]) {
      if (!identifier.test(product.sku) || skus.has(product.sku) ||
          !['pack', 'feature', 'subscription'].includes(product.kind) || !positive(product.amount) ||
          !price(product.units) || !/^[A-Z]{3}$/.test(product.currency) ||
          (product.kind === 'pack' && !product.units) || (product.kind === 'feature' && (!product.feature || product.units)) ||
          (product.feature !== undefined && !identifier.test(product.feature)) ||
          (product.discount !== undefined && typeof product.discount !== 'boolean') ||
          (product.provider !== undefined && !isProvider(product.provider)) || !product.refs) throw new Error()
      if (product.interval !== undefined && (product.kind !== 'subscription' ||
          !['monthly', 'yearly', 'weekly', 'quarterly'].includes(product.interval))) throw new Error()
      if (product.display !== undefined) {
        if (!product.display || typeof product.display !== 'object' || Array.isArray(product.display)) throw new Error()
        for (const [language, copy] of Object.entries(product.display)) {
          if (!/^(en|zh|ja|ko|de|fr|es|pt)$/.test(language) || !copy || typeof copy.name !== 'string' ||
              !copy.name.trim() || copy.name.length > 120 ||
              (copy.description !== undefined && (typeof copy.description !== 'string' || copy.description.length > 300))) throw new Error()
        }
      }
      skus.add(product.sku)
      for (const [provider, ref] of Object.entries(product.refs)) {
        const refKey = [provider, ref].join(':')
        if (!isProvider(provider) || typeof ref !== 'string' || !identifier.test(ref) || references.has(refKey)) throw new Error()
        references.add(refKey)
      }
    }
    return parsed
  } catch {
    throw new CommerceError('catalog_invalid', 503)
  }
}

export function mode(env: BillingEnv): Mode | null {
  if (env.MEDIA_OWNER_MODE === 'true' || env.OFFICIAL_DEMO === 'true') return null
  return env.TEST_PROTECTION !== 'true' && env.DEMO_MODE === 'false' && (env.COMMERCE_MODE === 'test' || env.COMMERCE_MODE === 'live')
    ? env.COMMERCE_MODE : null
}

export async function paymentProof(env: BillingEnv, order: Order) {
  if (!env.COMMERCE_AUTH_SECRET || env.COMMERCE_AUTH_SECRET.length < 32) throw new CommerceError('commerce_unavailable', 503)
  const payload = JSON.stringify(['order', env.COMMERCE_ORIGIN, order.id, order.account_id, order.buyer_id, order.provider,
    order.environment, order.product_ref, order.minor_amount, order.currency, order.kind, order.units, order.feature, order.allow_discount])
  return hex(await mac(bytes(env.COMMERCE_AUTH_SECRET), payload))
}

type CheckoutSnapshot = { language: string; a7sVisitorId?: string }

function encodeCheckoutSnapshot(language: string, a7sVisitorId?: string): string {
  const safeLang = /^[a-z]{2}$/.test(language) ? language : 'en'
  const safeVisitor = normalizeA7sVisitorId(a7sVisitorId) ?? ''
  return `snap:v1:${safeLang}:${safeVisitor}`
}

function parseCheckoutSnapshot(raw: string | null | undefined): CheckoutSnapshot | null {
  if (typeof raw !== 'string' || !raw) return null
  const snapPart = raw.startsWith('lease:') ? raw.slice(raw.indexOf('|') + 1) : raw
  const match = /^snap:v1:([a-z]{2}):([a-f0-9]{32})?$/.exec(snapPart)
  if (!match) return null
  return match[2] ? { language: match[1], a7sVisitorId: match[2] } : { language: match[1] }
}

export async function checkout(db: Database, env: BillingEnv, adapters: Adapters, context: AccountContext,
  sku: unknown, key: unknown, language: string, a7sVisitorId?: unknown) {
  owner(context)
  const environment = mode(env)
  if (!environment || typeof sku !== 'string' || typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) {
    throw new CommerceError('checkout_unavailable', 503)
  }
  const normalizedVisitorId = normalizeA7sVisitorId(a7sVisitorId)
  const initialSnapshot = encodeCheckoutSnapshot(language, normalizedVisitorId)
  const guard = scopeGuard(context)
  const existing = () => sql(db, `SELECT * FROM starter_orders WHERE account_id = ? AND request_key = ?
    AND ${guard.condition}`, context.accountId, key, ...guard.values).first<Order>()
  let order = await existing()
  if (!order) {
    const settings = catalog(env)
    const product = settings.products.find(product => product.sku === sku)
    const provider = product?.provider ?? settings.defaultProvider
    const reference = provider && product?.refs[provider]
    if (!product || !provider || !reference || !adapters[provider] || adapters[provider]?.checkoutEnabled === false) throw new CommerceError('provider_unavailable', 503)
    order = await sql(db, `INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider,
      environment, sku, product_ref, kind, units, feature, minor_amount, currency, allow_discount, created, checkout_lock)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.condition}
      ON CONFLICT(account_id, request_key) DO NOTHING RETURNING *`,
    crypto.randomUUID(), context.accountId, context.userId, key, provider, environment, sku, reference, product.kind,
    product.units, product.feature ?? null, product.amount, product.currency, Number(product.discount === true), now(),
    initialSnapshot, ...guard.values).first<Order>() ?? await existing()
  }
  if (!order) throw new CommerceError('scope_changed', 409)
  if (order.sku !== sku || order.buyer_id !== context.userId) throw new CommerceError('idempotency_conflict', 409)
  const adapter = adapters[order.provider]
  if (!adapter || order.environment !== environment || !['open', 'failed'].includes(order.status)) throw new CommerceError('checkout_unavailable', 409)
  if (order.checkout_url && order.created > now() - 1500) return { order: order.id, url: order.checkout_url }
  if (order.created <= now() - 1500) throw new CommerceError('checkout_expired', 409)
  const locked = parseCheckoutSnapshot(order.checkout_lock) ?? { language, a7sVisitorId: normalizedVisitorId }
  const lockedSnapshot = encodeCheckoutSnapshot(locked.language, locked.a7sVisitorId)
  const lease = `lease:${token()}|${lockedSnapshot}`
  const claim = await sql(db, `UPDATE starter_orders SET checkout_lock = ?, checkout_locked_until = ?
    WHERE id = ? AND (checkout_locked_until IS NULL OR checkout_locked_until <= unixepoch()) AND checkout_ref IS NULL
      AND ${guard.condition} RETURNING id`, lease, now() + 45, order.id, ...guard.values).first()
  if (!claim) throw new CommerceError('checkout_pending', 409)
  try {
    const returnUrl = new URL('/account', env.COMMERCE_ORIGIN)
    returnUrl.searchParams.set('lang', locked.language)
    const binding: CheckoutLink = locked.a7sVisitorId
      ? { id: order.id, proof: await paymentProof(env, order), a7sVisitorId: locked.a7sVisitorId }
      : { id: order.id, proof: await paymentProof(env, order) }
    const result = await adapter.create(order, binding, returnUrl.href, locked.language)
    const url = secureUrl(result.url)
    const updated = await sql(db, `UPDATE starter_orders SET checkout_ref = ?, checkout_url = ?,
      checkout_lock = NULL, checkout_locked_until = NULL WHERE id = ? AND checkout_lock = ? RETURNING id`,
    checkedRef(result.id), url, order.id, lease).first()
    if (!updated || !await existing()) throw new CommerceError('scope_changed', 409)
    return { order: order.id, url }
  } finally {
    await sql(db, 'UPDATE starter_orders SET checkout_lock = ?, checkout_locked_until = NULL WHERE id = ? AND checkout_lock = ?',
      lockedSnapshot, order.id, lease).run()
  }
}

export function secureUrl(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* Provider returned no usable redirect. */ }
  throw new CommerceError('provider_unavailable', 502)
}

export function checkedRef(ref: string) {
  if (!identifier.test(ref)) throw new CommerceError('invalid_provider_response', 502)
  return ref
}

export async function portal(db: Database, env: BillingEnv, adapters: Adapters, context: AccountContext, orderId: unknown) {
  owner(context)
  if (typeof orderId !== 'string') throw new CommerceError('order_missing', 404)
  const guard = scopeGuard(context)
  const order = await sql(db, `SELECT * FROM starter_orders WHERE id = ? AND account_id = ? AND ${guard.condition}`,
    orderId, context.accountId, ...guard.values).first<Order>()
  if (!order?.customer_ref || order.environment !== mode(env)) throw new CommerceError('order_missing', 404)
  const adapter = adapters[order.provider]
  const policy = getProviderPolicy(order.provider, adapter)
  const teams = env.COMMERCE_TEAMS === 'true'
  if (policy.canManagePortal && !(await policy.canManagePortal(db, env, order, teams))) {
    throw new CommerceError('provider_portal_scope', 409)
  }
  if (!adapter) throw new CommerceError('provider_unavailable', 503)
  const url = secureUrl(await adapter.portal(order, new URL('/account', env.COMMERCE_ORIGIN).href))
  if (!await sql(db, `SELECT 1 WHERE ${guard.condition}`, ...guard.values).first()) throw new CommerceError('scope_changed', 409)
  return { url }
}

function aggregate(db: Database, orderId: string) {
  return [
    sql(db, `UPDATE starter_charges AS c SET refunded = 1
      WHERE c.order_id = ? AND refunded = 0 AND minor_amount > 0
      AND EXISTS (SELECT 1 FROM starter_refunds r WHERE r.provider = c.provider AND r.environment = c.environment
        AND r.payment_ref = c.payment_ref AND r.currency = c.currency AND r.amount = c.minor_amount AND r.full_confirmed = 1)`, orderId),
    sql(db, `UPDATE starter_active_service_windows SET status = 'refunded'
      WHERE order_id = ? AND status IN ('active', 'disputed')
        AND charge_id IN (SELECT id FROM starter_charges WHERE order_id = ? AND refunded = 1)`, orderId, orderId),
    sql(db, `UPDATE starter_refunds AS r SET status = 'applied'
      WHERE full_confirmed = 1 AND EXISTS (SELECT 1 FROM starter_charges c
        WHERE c.order_id = ? AND c.provider = r.provider AND c.environment = r.environment
          AND c.payment_ref = r.payment_ref AND c.refunded = 1 AND c.minor_amount = r.amount AND c.currency = r.currency)`, orderId),
    sql(db, `UPDATE starter_orders SET status = 'refunded' WHERE id = ? AND kind <> 'subscription'
      AND EXISTS (SELECT 1 FROM starter_charges WHERE order_id = ? AND refunded = 1)`, orderId, orderId),
  ]
}

function insertActiveServiceWindowForPayment(db: Database, orderId: string, paymentRef: string) {
  return sql(db, `INSERT OR IGNORE INTO starter_active_service_windows(
      id, order_id, charge_id, cycle_ref, starts_at, expires_at, status, created_at
    )
    SELECT
      c.id,
      c.order_id,
      c.id,
      c.cycle_ref,
      COALESCE(c.period_start, p.starts),
      COALESCE(c.period_end, p.expires),
      'active',
      unixepoch()
    FROM starter_charges c
    JOIN starter_orders o ON o.id = c.order_id
    LEFT JOIN starter_subscription_periods p
      ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
    WHERE o.id = ?
      AND c.payment_ref = ?
      AND o.kind = 'subscription'
      AND c.refunded = 0
      AND c.subscription_ref = o.subscription_ref
      AND COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
      AND COALESCE(c.period_start, p.starts) IS NOT NULL
      AND COALESCE(c.period_end, p.expires) IS NOT NULL
      AND COALESCE(c.period_end, p.expires) > COALESCE(c.period_start, p.starts)
      AND NOT EXISTS (SELECT 1 FROM starter_active_service_windows w WHERE w.charge_id = c.id)
      AND p.conflict_event_ref IS NULL
      AND NOT EXISTS (
        SELECT 1
          FROM starter_billing_reviews r
          LEFT JOIN starter_payment_event_details ped
            ON ped.provider = r.provider AND ped.environment = r.environment AND ped.event_ref = r.event_ref
          LEFT JOIN starter_review_resolutions rr
            ON rr.kind = 'exception'
           AND rr.provider = r.provider
           AND rr.environment = r.environment
           AND rr.ref = r.event_ref
         WHERE r.order_id = c.order_id
           AND r.provider = c.provider
           AND r.environment = c.environment
           AND r.reason = 'overlapping_period_review'
           AND rr.resolved_at IS NULL
           AND (json_extract(ped.details, '$.payment_ref') = c.payment_ref OR r.event_ref = 'overlap:' || c.payment_ref)
      )`, orderId, paymentRef)
}

function grant(db: Database, orderId: string) {
  return sql(db, `INSERT INTO starter_credit_batches(id, account_id, units, starts, expires)
    SELECT
      c.id,
      o.account_id,
      c.units,
      CASE WHEN o.kind = 'subscription' THEN w.starts_at ELSE COALESCE(c.period_start, o.created) END,
      CASE WHEN o.kind = 'subscription' THEN w.expires_at ELSE c.period_end END
    FROM starter_charges c
    JOIN starter_orders o ON o.id = c.order_id
    LEFT JOIN starter_active_service_windows w ON w.charge_id = c.id AND w.status = 'active'
    WHERE o.id = ? AND c.units > 0 AND c.refunded = 0
      AND (o.kind <> 'subscription' OR w.id IS NOT NULL)
    ON CONFLICT(id) DO NOTHING`, orderId)
}

export function validPeriod(starts?: number, expires?: number): starts is number {
  return positive(starts) && positive(expires) && starts < expires && expires - starts <= 2 * 366 * 86400
}

/**
 * Normalizes epoch timestamps from seconds (< 1e11) or milliseconds (>= 1e11) into whole Unix milliseconds.
 * Preserves sub-second ordering across providers (e.g. Waffo ISO timestamps in the same second).
 */
export function normalizeEpochMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return Math.abs(value) < 1e11 ? Math.trunc(value) * 1000 : Math.trunc(value)
}

/**
 * Normalizes epoch timestamps from seconds or milliseconds into whole Unix seconds.
 */
export function normalizeEpochSeconds(value: number | null | undefined): number | null {
  const ms = normalizeEpochMs(value)
  return ms === null ? null : Math.floor(ms / 1000)
}

const NORMALIZED_CHECKED_MS_SQL =
  'CASE WHEN subscription_checked < 100000000000 THEN subscription_checked * 1000 ELSE subscription_checked END'
const NORMALIZED_PENDING_CREATED_MS_SQL =
  'CASE WHEN created_at < 100000000000 THEN created_at * 1000 ELSE created_at END'

async function isDeletedPersonalAccount(db: Database, accountId: string): Promise<boolean> {
  try {
    const row = await sql(db, `SELECT a.kind, u.login_hash AS loginHash, st.deleted_at AS deletedAt
      FROM starter_accounts a
      LEFT JOIN starter_users u ON u.id = a.personal_user
      LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
      WHERE a.id = ?`, accountId)
      .first<{ kind: string; loginHash: string | null; deletedAt: number | null }>()
    if (row?.kind !== 'personal') return false
    return row.deletedAt !== null || !row.loginHash || row.loginHash.startsWith('deleted:')
  } catch (error) {
    if (error instanceof Error && /no such table: (main\.)?starter_user_status\b/.test(error.message)) {
      const row = await sql(db, `SELECT a.kind, u.login_hash AS loginHash
        FROM starter_accounts a
        LEFT JOIN starter_users u ON u.id = a.personal_user
        WHERE a.id = ?`, accountId)
        .first<{ kind: string; loginHash: string | null }>()
      return Boolean(row && row.kind === 'personal' && (!row.loginHash || row.loginHash.startsWith('deleted:')))
    }
    throw error
  }
}

function paymentEventDetails(
  provider: Provider,
  event?: PaymentEvent,
  orderId?: string | null,
  extra?: Record<string, unknown>,
): string | null {
  if (!event) return null
  if (event.type === 'payment') {
    const resolvedOrderId = orderId ?? event.order?.id ?? null
    const resolvedSubId = event.subscription ?? null
    return JSON.stringify({
      type: 'payment',
      provider,
      paymentId: event.payment,
      payment_ref: event.payment,
      currency: event.currency,
      amount: event.amount,
      amount_minor: event.amount,
      orderId: resolvedOrderId,
      order_id: resolvedOrderId,
      subscriptionId: resolvedSubId,
      subscription_ref: resolvedSubId,
      ...extra,
    })
  }
  if (event.type === 'subscription') {
    const resolvedOrderId = orderId ?? event.order?.id ?? null
    return JSON.stringify({
      type: 'subscription',
      provider,
      paymentId: null,
      payment_ref: null,
      currency: event.currency ?? null,
      amount: null,
      amount_minor: null,
      orderId: resolvedOrderId,
      order_id: resolvedOrderId,
      subscriptionId: event.subscription,
      subscription_ref: event.subscription,
      state: event.state,
      cycle_ref: event.cycle ?? null,
      starts: event.starts ?? null,
      expires: event.expires ?? null,
      ...extra,
    })
  }
  if (event.type === 'refund') {
    const resolvedOrderId = orderId ?? null
    return JSON.stringify({
      type: 'refund',
      provider,
      paymentId: event.payment,
      payment_ref: event.payment,
      refundId: event.refund,
      currency: event.currency,
      amount: event.amount,
      amount_minor: event.amount,
      orderId: resolvedOrderId,
      order_id: resolvedOrderId,
      subscriptionId: null,
      subscription_ref: null,
      ...extra,
    })
  }
  const resolvedOrderId = orderId ?? event.order?.id ?? null
  return JSON.stringify({
    type: event.type,
    provider,
    paymentId: null,
    payment_ref: null,
    currency: null,
    amount: null,
    amount_minor: null,
    orderId: resolvedOrderId,
    order_id: resolvedOrderId,
    subscriptionId: null,
    subscription_ref: null,
    ...extra,
  })
}

interface PendingRenewalRow {
  id: string
  order_id: string
  provider: string
  environment: string
  payment_ref: string
  event_ref: string
  cycle_ref: string
  starts_at: number | null
  expires_at: number | null
  amount_minor: number
  currency: string
  credits: number
  payload_json: string
  created_at: number
}

interface PendingRenewalMeta {
  customer?: string | null
  subscription?: string | null
  feature?: string | null
  portalLoginHash?: string | null
}

interface ExistingChargeRow {
  id: string
  payment_ref: string
  cycle_ref: string
  period_start: number | null
  period_end: number | null
  subscription_ref: string | null
  refunded: number
}

interface ServiceWindowRow {
  charge_id: string
  cycle_ref: string
  starts_at: number
  expires_at: number
  status: 'active' | 'refunded' | 'disputed'
}

interface BatchUsageRow {
  id: string
  starts: number
  expires: number | null
  revoked: number
  spent: number
  held: number
}

export interface PeriodBounds {
  starts: number
  expires: number
}

interface StoredPeriodRow extends PeriodBounds {
  observed_at: number
  source_event_ref?: string | null
  conflict_event_ref?: string | null
  conflict_details?: string | null
}

export interface QueuedPeriodEvent {
  event_ref: string
  observed_at: number
  starts: number
  expires: number
  seq: number
}

export interface NewerPeriodCandidate {
  starts: number
  expires: number
  observed_at: number
  event_ref: string
}

export interface NewerPeriodConflict {
  first_starts: number
  first_expires: number
  first_event_ref: string | null
  second_starts: number
  second_expires: number
  second_event_ref: string
  observed_at: number
}

export interface PeriodConflictDetails {
  order_id: string
  subscription_ref: string
  cycle_ref: string
  first_starts: number
  first_expires: number
  first_event_ref: string | null
  second_starts: number
  second_expires: number
  second_event_ref: string
  observed_at: number
  /** Single authoritative ordered queue of strictly newer period events arriving during this conflict (R12-1). */
  queued_events?: QueuedPeriodEvent[]
  /** Bounds already explicitly adjudicated at `observed_at` prior to this conflict (R14-1). */
  resolved_same_ms_bounds?: PeriodBounds[]
  /** Legacy read-compatibility fields from pre-R12 snapshots; superseded by `queued_events`. */
  newer_candidate?: NewerPeriodCandidate | null
  newer_conflict?: NewerPeriodConflict | null
}

/**
 * Normalizes and deduplicates valid `(starts, expires)` period bounds (R14-1).
 */
export function dedupePeriodBounds(bounds: readonly PeriodBounds[]): PeriodBounds[] {
  const deduped: PeriodBounds[] = []
  for (const item of bounds) {
    if (!item || !validPeriod(item.starts, item.expires)) continue
    if (!deduped.some(existing => existing.starts === item.starts && existing.expires === item.expires)) {
      deduped.push({ starts: item.starts, expires: item.expires })
    }
  }
  return deduped
}

function hasPeriodBounds(bounds: readonly PeriodBounds[], target: PeriodBounds): boolean {
  return bounds.some(item => item.starts === target.starts && item.expires === target.expires)
}

/**
 * Extracts validated same-millisecond resolved bounds from a conflict snapshot (backward-compatible with legacy JSON).
 */
export function extractResolvedSameMsBounds(details: PeriodConflictDetails | null | undefined): PeriodBounds[] {
  if (!details || !Array.isArray(details.resolved_same_ms_bounds)) return []
  return dedupePeriodBounds(details.resolved_same_ms_bounds)
}

/**
 * Extracts and deterministically orders (`seq ASC` arrival order, deduplicated by `event_ref`)
 * all queued period events from `PeriodConflictDetails`, with backward-compatible fallback
 * for any legacy snapshot that only persisted `newer_candidate` / `newer_conflict`.
 */
export function extractQueuedPeriodEvents(details: PeriodConflictDetails | null | undefined): QueuedPeriodEvent[] {
  if (!details) return []
  const rawList: QueuedPeriodEvent[] = []
  if (Array.isArray(details.queued_events)) {
    for (let i = 0; i < details.queued_events.length; i++) {
      const item = details.queued_events[i]
      const observedAt = normalizeEpochMs(item?.observed_at)
      if (
        item &&
        typeof item.event_ref === 'string' &&
        item.event_ref.length > 0 &&
        observedAt !== null &&
        validPeriod(item.starts, item.expires)
      ) {
        const seq = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq > 0 ? item.seq : i + 1
        rawList.push({
          event_ref: item.event_ref,
          observed_at: observedAt,
          starts: item.starts,
          expires: item.expires,
          seq,
        })
      }
    }
  } else {
    if (details.newer_conflict) {
      const nc = details.newer_conflict
      const observedAt = normalizeEpochMs(nc.observed_at)
      if (observedAt !== null) {
        if (validPeriod(nc.first_starts, nc.first_expires) && typeof nc.first_event_ref === 'string' && nc.first_event_ref) {
          rawList.push({
            event_ref: nc.first_event_ref,
            observed_at: observedAt,
            starts: nc.first_starts,
            expires: nc.first_expires,
            seq: 1,
          })
        }
        if (validPeriod(nc.second_starts, nc.second_expires) && typeof nc.second_event_ref === 'string' && nc.second_event_ref) {
          rawList.push({
            event_ref: nc.second_event_ref,
            observed_at: observedAt,
            starts: nc.second_starts,
            expires: nc.second_expires,
            seq: 2,
          })
        }
      }
    } else if (details.newer_candidate) {
      const nc = details.newer_candidate
      const observedAt = normalizeEpochMs(nc.observed_at)
      if (observedAt !== null && validPeriod(nc.starts, nc.expires) && typeof nc.event_ref === 'string' && nc.event_ref) {
        rawList.push({
          event_ref: nc.event_ref,
          observed_at: observedAt,
          starts: nc.starts,
          expires: nc.expires,
          seq: 1,
        })
      }
    }
  }
  // R13-1: Strictly preserve true arrival order (`seq ASC`) — NEVER re-sort by `observed_at`!
  rawList.sort((a, b) => a.seq - b.seq)
  const seen = new Set<string>()
  const deduped: QueuedPeriodEvent[] = []
  for (const item of rawList) {
    if (seen.has(item.event_ref)) continue
    seen.add(item.event_ref)
    deduped.push(item)
  }
  return deduped
}

/**
 * R13-2: Single pure gate shared by live conflict intake (`buildDisputedNewerEventPatch`) and
 * conflict-promotion tail filtering (`foldQueuedPeriodEvents` Step B):
 * - Strictly earlier than `conflictObservedAt` -> skip (`false`).
 * - Strictly newer than `conflictObservedAt` -> queue in arrival order (`true`).
 * - Equal to `conflictObservedAt` -> queue ONLY if `(starts, expires)` is not already in `knownSameMsBounds`
 *   (so a third distinct interval at the same millisecond is preserved, while duplicate bounds with a
 *   new event ref never spawn a redundant conflict).
 */
export function shouldQueueDuringPeriodConflict(
  ev: Pick<QueuedPeriodEvent, 'observed_at' | 'starts' | 'expires'>,
  conflictObservedAt: number,
  knownSameMsBounds: readonly PeriodBounds[],
): boolean {
  if (ev.observed_at < conflictObservedAt) return false
  if (ev.observed_at > conflictObservedAt) return true
  return !knownSameMsBounds.some(b => b.starts === ev.starts && b.expires === ev.expires)
}

/**
 * Derives an unambiguous read-only preview of the latest queued event when replaying `queued_events`
 * in arrival order (`seq ASC`) produces a single unambiguous newer candidate without a same-millisecond
 * distinct-bounds tie; returns null if the queue is empty or hits an unresolved same-millisecond tie.
 */
export function deriveDisplayNewerCandidate(details: PeriodConflictDetails | null | undefined): NewerPeriodCandidate | null {
  const queue = extractQueuedPeriodEvents(details)
  if (queue.length === 0) return null
  const conflictObservedAt = normalizeEpochMs(details?.observed_at) ?? 0
  let curObservedAt = conflictObservedAt
  let curStarts: number | null = null
  let curExpires: number | null = null
  let latest: QueuedPeriodEvent | null = null
  for (const ev of queue) {
    if (ev.observed_at < curObservedAt) continue
    if (ev.observed_at === conflictObservedAt) {
      // A same-millisecond distinct interval queued under the active conflict will promote a follow-up conflict.
      return null
    }
    if (ev.observed_at === curObservedAt) {
      if (ev.starts === curStarts && ev.expires === curExpires) continue
      return null
    }
    curObservedAt = ev.observed_at
    curStarts = ev.starts
    curExpires = ev.expires
    latest = ev
  }
  if (!latest) return null
  return {
    starts: latest.starts,
    expires: latest.expires,
    observed_at: latest.observed_at,
    event_ref: latest.event_ref,
  }
}

export function parsePeriodConflictDetails(raw: string | null | undefined): PeriodConflictDetails | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<PeriodConflictDetails>
    if (
      typeof parsed?.order_id === 'string' &&
      typeof parsed?.subscription_ref === 'string' &&
      typeof parsed?.cycle_ref === 'string' &&
      positive(parsed.first_starts) &&
      positive(parsed.first_expires) &&
      positive(parsed.second_starts) &&
      positive(parsed.second_expires) &&
      typeof parsed.second_event_ref === 'string' &&
      typeof parsed.observed_at === 'number'
    ) {
      return parsed as PeriodConflictDetails
    }
  } catch { /* malformed snapshot */ }
  return null
}

export type SameCycleRevisionDecision =
  | { kind: 'none' }
  | {
      kind: 'sync'
      chargeId: string
      hasBatch: boolean
      oldStarts: number
      oldExpires: number
      newStarts: number
      newExpires: number
      observedAtMs: number
    }
  | {
      kind: 'restricted_review'
      reason: 'refunded' | 'in_use' | 'overlapping' | 'window_not_active' | 'unresolved_review'
      chargeId: string | null
      oldStarts: number
      oldExpires: number
      newStarts: number
      newExpires: number
    }

/**
 * Pure single-responsibility evaluator for same-cycle period revisions (R10-1).
 * When a newer business-timestamp notification revises bounds of an already-windowed or refunded cycle,
 * decides whether all three tables (period, active service window, credit batch) can be synchronized
 * atomically or whether history must be preserved untouched alongside an auditable review record.
 */
export function evaluateSameCycleRevision(params: {
  storedPeriod: StoredPeriodRow | null | undefined
  incoming: { cycle: string; starts: number; expires: number }
  incomingAtMs: number
  cycleCharges: readonly ExistingChargeRow[]
  allWindows: readonly ServiceWindowRow[]
  batchByChargeId: ReadonlyMap<string, BatchUsageRow>
  unresolvedOverlapPaymentRefs: ReadonlySet<string>
}): SameCycleRevisionDecision {
  const {
    storedPeriod,
    incoming,
    incomingAtMs,
    cycleCharges,
    allWindows,
    batchByChargeId,
    unresolvedOverlapPaymentRefs,
  } = params
  if (!storedPeriod || storedPeriod.conflict_event_ref) return { kind: 'none' }
  const storedObservedMs = normalizeEpochMs(storedPeriod.observed_at) ?? 0
  if (incomingAtMs <= storedObservedMs) return { kind: 'none' }
  if (storedPeriod.starts === incoming.starts && storedPeriod.expires === incoming.expires) {
    return { kind: 'none' }
  }

  const activeCharge = cycleCharges.find(c => c.refunded === 0) ?? null
  const refundedCharge = cycleCharges.find(c => c.refunded === 1) ?? null
  if (refundedCharge) {
    return {
      kind: 'restricted_review',
      reason: 'refunded',
      chargeId: activeCharge?.id ?? refundedCharge.id,
      oldStarts: storedPeriod.starts,
      oldExpires: storedPeriod.expires,
      newStarts: incoming.starts,
      newExpires: incoming.expires,
    }
  }
  if (!activeCharge) return { kind: 'none' }

  const existingWindow = allWindows.find(w => w.charge_id === activeCharge.id) ?? null
  if (!existingWindow) return { kind: 'none' }

  if (existingWindow.status !== 'active') {
    return {
      kind: 'restricted_review',
      reason: 'window_not_active',
      chargeId: activeCharge.id,
      oldStarts: existingWindow.starts_at,
      oldExpires: existingWindow.expires_at,
      newStarts: incoming.starts,
      newExpires: incoming.expires,
    }
  }
  if (unresolvedOverlapPaymentRefs.has(activeCharge.payment_ref)) {
    return {
      kind: 'restricted_review',
      reason: 'unresolved_review',
      chargeId: activeCharge.id,
      oldStarts: existingWindow.starts_at,
      oldExpires: existingWindow.expires_at,
      newStarts: incoming.starts,
      newExpires: incoming.expires,
    }
  }
  const batch = batchByChargeId.get(activeCharge.id)
  if (batch && (batch.spent !== 0 || batch.held !== 0 || batch.revoked !== 0)) {
    return {
      kind: 'restricted_review',
      reason: 'in_use',
      chargeId: activeCharge.id,
      oldStarts: existingWindow.starts_at,
      oldExpires: existingWindow.expires_at,
      newStarts: incoming.starts,
      newExpires: incoming.expires,
    }
  }
  const overlapsOtherActive = allWindows.some(
    w => w.status === 'active' && w.charge_id !== activeCharge.id &&
      incoming.starts < w.expires_at && w.starts_at < incoming.expires,
  )
  if (overlapsOtherActive) {
    return {
      kind: 'restricted_review',
      reason: 'overlapping',
      chargeId: activeCharge.id,
      oldStarts: existingWindow.starts_at,
      oldExpires: existingWindow.expires_at,
      newStarts: incoming.starts,
      newExpires: incoming.expires,
    }
  }
  return {
    kind: 'sync',
    chargeId: activeCharge.id,
    hasBatch: Boolean(batch),
    oldStarts: existingWindow.starts_at,
    oldExpires: existingWindow.expires_at,
    newStarts: incoming.starts,
    newExpires: incoming.expires,
    observedAtMs: incomingAtMs,
  }
}

export type AuthoritativePeriodDecision =
  | { kind: 'selected'; period: PeriodBounds; observedAt: number }
  | { kind: 'conflict' }

/**
 * Single authoritative period selector by business timestamp (Last-Write-Wins on `observed_at` in Unix ms).
 * Shared by pending-renewal consumption, unwindowed-charge reconciliation, direct payment windowing,
 * and `starter_subscription_periods` persistence so arrival order never alters the effective window.
 * Equal-millisecond distinct intervals cannot be ordered deterministically and route to manual review.
 */
export function selectAuthoritativePeriod(
  stored: StoredPeriodRow | null | undefined,
  incoming: PeriodBounds | null | undefined,
  incomingAtMs: number | null | undefined,
): AuthoritativePeriodDecision | null {
  const hasStored = Boolean(stored && stored.expires > stored.starts)
  const hasIncoming = Boolean(incoming && incoming.expires > incoming.starts)
  if (!hasStored && !hasIncoming) return null
  if (!hasStored) {
    return {
      kind: 'selected',
      period: { starts: incoming!.starts, expires: incoming!.expires },
      observedAt: normalizeEpochMs(incomingAtMs) ?? 0,
    }
  }
  const storedObservedMs = normalizeEpochMs(stored!.observed_at) ?? 0
  if (!hasIncoming) {
    return {
      kind: 'selected',
      period: { starts: stored!.starts, expires: stored!.expires },
      observedAt: storedObservedMs,
    }
  }
  const incomingObservedMs = normalizeEpochMs(incomingAtMs) ?? 0
  if (stored!.starts === incoming!.starts && stored!.expires === incoming!.expires) {
    return {
      kind: 'selected',
      period: { starts: stored!.starts, expires: stored!.expires },
      observedAt: Math.max(storedObservedMs, incomingObservedMs),
    }
  }
  if (incomingObservedMs > storedObservedMs) {
    return {
      kind: 'selected',
      period: { starts: incoming!.starts, expires: incoming!.expires },
      observedAt: incomingObservedMs,
    }
  }
  if (storedObservedMs > incomingObservedMs) {
    return {
      kind: 'selected',
      period: { starts: stored!.starts, expires: stored!.expires },
      observedAt: storedObservedMs,
    }
  }
  return { kind: 'conflict' }
}

async function loadUnresolvedOverlapPaymentRefs(
  db: Database,
  provider: Provider,
  environment: Mode,
  orderId: string,
): Promise<Set<string>> {
  const rows = await sql(db, `SELECT r.event_ref, json_extract(ped.details, '$.payment_ref') AS payment_ref
    FROM starter_billing_reviews r
    LEFT JOIN starter_payment_event_details ped
      ON ped.provider = r.provider AND ped.environment = r.environment AND ped.event_ref = r.event_ref
    LEFT JOIN starter_review_resolutions rr
      ON rr.kind = 'exception'
     AND rr.provider = r.provider
     AND rr.environment = r.environment
     AND rr.ref = r.event_ref
   WHERE r.order_id = ?
     AND r.provider = ?
     AND r.environment = ?
     AND r.reason = 'overlapping_period_review'
     AND rr.resolved_at IS NULL`,
  orderId, provider, environment).all<{ event_ref: string; payment_ref: string | null }>()
  const refs = new Set<string>()
  for (const row of rows.results) {
    if (row.payment_ref) refs.add(row.payment_ref)
    if (row.event_ref.startsWith('overlap:')) {
      const ref = row.event_ref.slice('overlap:'.length)
      if (ref) refs.add(ref)
    }
  }
  return refs
}

async function resolveConflictEventRef(
  db: Database,
  provider: Provider,
  environment: Mode,
  paymentRef: string,
): Promise<string> {
  const originDetail = await sql(db, `SELECT event_ref FROM starter_payment_event_details
    WHERE provider = ? AND environment = ? AND json_extract(details, '$.payment_ref') = ? LIMIT 1`,
  provider, environment, paymentRef).first<{ event_ref: string }>()
  return originDetail?.event_ref ?? `overlap:${paymentRef}`
}

async function loadFirstPeriodEventRef(
  db: Database,
  provider: Provider,
  environment: Mode,
  orderId: string,
  subscriptionRef: string,
  cycleRef: string,
  starts: number,
  expires: number,
): Promise<string | null> {
  const row = await sql(db, `SELECT event_ref FROM starter_payment_event_details
    WHERE provider = ? AND environment = ?
      AND json_extract(details, '$.type') = 'subscription'
      AND json_extract(details, '$.order_id') = ?
      AND json_extract(details, '$.subscription_ref') = ?
      AND json_extract(details, '$.cycle_ref') = ?
      AND json_extract(details, '$.starts') = ?
      AND json_extract(details, '$.expires') = ?
    ORDER BY rowid ASC LIMIT 1`,
  provider, environment, orderId, subscriptionRef, cycleRef, starts, expires)
    .first<{ event_ref: string }>()
  return row?.event_ref ?? null
}

async function loadBatchUsageByOrder(db: Database, orderId: string): Promise<Map<string, BatchUsageRow>> {
  const rows = await sql(db, `SELECT b.id, b.starts, b.expires, b.revoked, b.spent, b.held
    FROM starter_batch_balance b
    JOIN starter_charges c ON c.id = b.id
   WHERE c.order_id = ?`, orderId).all<BatchUsageRow>()
  return new Map(rows.results.map(row => [row.id, row]))
}

/**
 * R14-1: Loads all explicitly adjudicated same-millisecond bounds `R(t)` grouped by exact
 * `conflictObservedAt` (ms) for `(orderId, subscriptionRef, cycleRef)` from immutable
 * `period_conflict_resolve` audit records. Legacy audit rows lacking `conflictObservedAt` or
 * `resolvedBounds` are safely skipped; bounds NEVER leak across milliseconds, cycles, or orders.
 */
async function loadResolvedSameMsBoundsMap(
  db: Database,
  params: { orderId: string; subscriptionRef: string; cycleRef: string },
): Promise<Map<number, PeriodBounds[]>> {
  const { orderId, subscriptionRef, cycleRef } = params
  const rows = await sql(db, `SELECT detail FROM starter_admin_audit
    WHERE action = 'period_conflict_resolve'
      AND target_type = 'order'
      AND target_id = ?`, orderId).all<{ detail: string }>()
  const byMs = new Map<number, PeriodBounds[]>()
  for (const row of rows.results) {
    try {
      const parsed = JSON.parse(row.detail) as {
        orderId?: unknown
        subscriptionRef?: unknown
        cycleRef?: unknown
        conflictObservedAt?: unknown
        resolvedBounds?: PeriodBounds[]
      }
      if (parsed.orderId !== undefined && parsed.orderId !== orderId) continue
      if (parsed.subscriptionRef !== subscriptionRef || parsed.cycleRef !== cycleRef) continue
      const conflictObservedAt = normalizeEpochMs(
        typeof parsed.conflictObservedAt === 'number' ? parsed.conflictObservedAt : null,
      )
      if (conflictObservedAt === null || !Array.isArray(parsed.resolvedBounds)) continue
      const merged = dedupePeriodBounds([...(byMs.get(conflictObservedAt) ?? []), ...parsed.resolvedBounds])
      if (merged.length > 0) {
        byMs.set(conflictObservedAt, merged)
      }
    } catch { /* ignore malformed audit JSON */ }
  }
  return byMs
}

/**
 * R14-1: Single read-only query returning explicitly adjudicated bounds `R(observedAt)` strictly
 * scoped to `(orderId, subscriptionRef, cycleRef, observedAt)`.
 */
async function loadResolvedSameMsBounds(
  db: Database,
  params: { orderId: string; subscriptionRef: string; cycleRef: string; observedAt: number },
): Promise<PeriodBounds[]> {
  const normalizedObservedAt = normalizeEpochMs(params.observedAt)
  if (normalizedObservedAt === null) return []
  const byMs = await loadResolvedSameMsBoundsMap(db, params)
  return byMs.get(normalizedObservedAt) ?? []
}

type PendingOverlapReviewReason = 'period_revision_review' | 'overlapping_period_review'

interface PendingOverlapRevision {
  eventRef: string
  observedAt: number
  starts: number
  expires: number
  reviewReason: PendingOverlapReviewReason
}

interface OrderCasGuardOptions {
  orderId: string
  expectedRevision: number
  requireUnresolvedPendingOverlap?: {
    provider: Provider
    environment: Mode
    eventRef: string
    reviewReason: PendingOverlapReviewReason
  } | null
  requireUnlockedCycle?: {
    provider: Provider
    environment: Mode
    subscriptionRef: string
    cycleRef: string
  } | null
}

/**
 * R15-1 & R15-3: Builds an atomic `starter_orders.revision` CAS guard leveraging the existing
 * `starter_guard_order_cas` trigger (0 schema changes). Any unsatisfied precondition sets
 * `NEW.revision = -1`, aborting and rolling back the entire batch (including statement #1
 * `starter_payment_events` claim) with `order_revision_conflict` for deterministic retry.
 */
function buildGuardedOrderCasStatement(db: Database, options: OrderCasGuardOptions): Statement {
  const predicates: string[] = ['revision = ?']
  const params: (string | number | null)[] = [options.expectedRevision]

  if (options.requireUnresolvedPendingOverlap) {
    const { provider, environment, eventRef, reviewReason } = options.requireUnresolvedPendingOverlap
    predicates.push(`EXISTS (
      SELECT 1
        FROM starter_billing_reviews r
       WHERE r.provider = ?
         AND r.environment = ?
         AND r.event_ref = ?
         AND r.order_id = starter_orders.id
         AND r.reason = ?
         AND NOT EXISTS (
           SELECT 1
             FROM starter_review_resolutions rr
            WHERE rr.kind = 'exception'
              AND rr.provider = r.provider
              AND rr.environment = r.environment
              AND rr.ref = r.event_ref
              AND rr.resolved_at IS NOT NULL
         )
    )`)
    params.push(provider, environment, eventRef, reviewReason)
  }

  if (options.requireUnlockedCycle) {
    const { provider, environment, subscriptionRef, cycleRef } = options.requireUnlockedCycle
    // Strictly isomorphic with `isCycleLockedForOverlapPromotion()`:
    // no refunded charge, no revoked/spent/held batch, no non-active window, no unresolved overlap payment review.
    predicates.push(`NOT EXISTS (
      SELECT 1
        FROM starter_charges c
       WHERE c.order_id = starter_orders.id
         AND c.subscription_ref = ?
         AND c.cycle_ref = ?
         AND c.refunded = 1
    )`)
    params.push(subscriptionRef, cycleRef)

    predicates.push(`NOT EXISTS (
      SELECT 1
        FROM starter_charges c
        JOIN starter_credit_batches b ON b.id = c.id
       WHERE c.order_id = starter_orders.id
         AND c.subscription_ref = ?
         AND c.cycle_ref = ?
         AND c.refunded = 0
         AND (
           b.revoked <> 0
           OR EXISTS (
             SELECT 1
               FROM starter_holds h
               JOIN starter_tasks t ON t.id = h.task_id
              WHERE h.batch_id = b.id
                AND t.state IN ('spent', 'held')
           )
         )
    )`)
    params.push(subscriptionRef, cycleRef)

    predicates.push(`NOT EXISTS (
      SELECT 1
        FROM starter_charges c
        JOIN starter_active_service_windows w ON w.charge_id = c.id
       WHERE c.order_id = starter_orders.id
         AND c.subscription_ref = ?
         AND c.cycle_ref = ?
         AND c.refunded = 0
         AND w.status <> 'active'
    )`)
    params.push(subscriptionRef, cycleRef)

    predicates.push(`NOT EXISTS (
      SELECT 1
        FROM starter_charges c
        JOIN starter_billing_reviews r
          ON r.order_id = c.order_id
         AND r.provider = ?
         AND r.environment = ?
         AND r.reason = 'overlapping_period_review'
        LEFT JOIN starter_payment_event_details ped
          ON ped.provider = r.provider
         AND ped.environment = r.environment
         AND ped.event_ref = r.event_ref
        LEFT JOIN starter_review_resolutions rr
          ON rr.kind = 'exception'
         AND rr.provider = r.provider
         AND rr.environment = r.environment
         AND rr.ref = r.event_ref
       WHERE c.order_id = starter_orders.id
         AND c.subscription_ref = ?
         AND c.cycle_ref = ?
         AND c.refunded = 0
         AND rr.resolved_at IS NULL
         AND (json_extract(ped.details, '$.payment_ref') = c.payment_ref OR r.event_ref = 'overlap:' || c.payment_ref)
    )`)
    params.push(provider, environment, subscriptionRef, cycleRef)
  }

  params.push(options.orderId)
  return sql(
    db,
    `UPDATE starter_orders
        SET revision = CASE WHEN ${predicates.join(' AND ')} THEN revision + 1 ELSE -1 END
      WHERE id = ?`,
    ...params,
  )
}

/**
 * R15-2 & R16-1: Builds unified structured `starter_payment_event_details` metadata for single-cycle
 * period revisions (and initial fresh-cycle period notifications) deferred due to cross-cycle
 * overlap across windowed, unwindowed, live, and ended paths.
 */
function buildDeferredOverlapRevisionDetails(params: {
  reason: 'refunded' | 'in_use' | 'overlapping' | 'window_not_active' | 'unresolved_review'
  subscriptionRef: string
  cycleRef: string
  observedAt: number
  chargeId: string | null
  oldStarts: number | null
  oldExpires: number | null
  newStarts: number
  newExpires: number
  eventRef: string
}): Record<string, unknown> {
  return {
    ...(params.reason === 'overlapping' ? { deferred_overlap_revision: true } : {}),
    revision_block_reason: params.reason,
    subscription_ref: params.subscriptionRef,
    cycle_ref: params.cycleRef,
    observed_at: params.observedAt,
    charge_id: params.chargeId,
    old_starts: params.oldStarts,
    old_expires: params.oldExpires,
    new_starts: params.newStarts,
    new_expires: params.newExpires,
    proposed_starts: params.newStarts,
    proposed_expires: params.newExpires,
    event_ref: params.eventRef,
  }
}

/**
 * R16-2: Guard predicate preventing automatic cleanup of `pending_renewal_confirmation` review rows
 * from deleting any legacy row that already has an exception resolution record (preventing orphans).
 */
const NO_EXCEPTION_RESOLUTION_GUARD_SQL = `NOT EXISTS (
  SELECT 1
    FROM starter_review_resolutions rr
   WHERE rr.kind = 'exception'
     AND rr.provider = starter_billing_reviews.provider
     AND rr.environment = starter_billing_reviews.environment
     AND rr.ref = starter_billing_reviews.event_ref
)`

/**
 * R14-2 guard: Strictly protects R12-3 (`in_use`, `held`, `refunded`, `revoked`, non-active window,
 * or unresolved overlap payment reviews) from ever being promoted into a same-ms conflict.
 */
function isCycleLockedForOverlapPromotion(params: {
  cycleCharges: readonly ExistingChargeRow[]
  allWindows: readonly ServiceWindowRow[]
  batchByChargeId: ReadonlyMap<string, BatchUsageRow>
  unresolvedOverlapPaymentRefs: ReadonlySet<string>
}): boolean {
  const { cycleCharges, allWindows, batchByChargeId, unresolvedOverlapPaymentRefs } = params
  if (cycleCharges.some(c => c.refunded === 1)) return true
  const activeCharge = cycleCharges.find(c => c.refunded === 0) ?? null
  if (!activeCharge) return false
  if (unresolvedOverlapPaymentRefs.has(activeCharge.payment_ref)) return true
  const existingWindow = allWindows.find(w => w.charge_id === activeCharge.id) ?? null
  if (existingWindow && existingWindow.status !== 'active') return true
  const batch = batchByChargeId.get(activeCharge.id)
  if (batch && (batch.spent !== 0 || batch.held !== 0 || batch.revoked !== 0)) return true
  return false
}

/**
 * R14-2 & R15-2: Loads the latest unresolved period revision deferred solely due to cross-cycle
 * overlap (`blockReason === 'overlapping'`) for `(orderId, subscriptionRef, cycleRef)` with
 * `observedAt >= minObservedAt`, uniformly covering windowed, unwindowed (late payment),
 * live-deferred, and conflict-fold-deferred reviews while strictly excluding payment overlap
 * reviews (R9) and active/historical same-ms dual-candidate period conflicts.
 */
async function loadPendingOverlapRevision(
  db: Database,
  params: {
    provider: Provider
    environment: Mode
    orderId: string
    subscriptionRef: string
    cycleRef: string
    minObservedAt: number
  },
): Promise<PendingOverlapRevision | null> {
  const { provider, environment, orderId, subscriptionRef, cycleRef, minObservedAt } = params
  const rows = await sql(db, `SELECT r.event_ref, r.reason, ped.details
    FROM starter_billing_reviews r
    LEFT JOIN starter_payment_event_details ped
      ON ped.provider = r.provider
     AND ped.environment = r.environment
     AND ped.event_ref = r.event_ref
    LEFT JOIN starter_review_resolutions rr
      ON rr.kind = 'exception'
     AND rr.provider = r.provider
     AND rr.environment = r.environment
     AND rr.ref = r.event_ref
   WHERE r.order_id = ?
     AND r.provider = ?
     AND r.environment = ?
     AND r.reason IN ('period_revision_review', 'overlapping_period_review')
     AND rr.resolved_at IS NULL
     AND NOT EXISTS (
       SELECT 1
         FROM starter_subscription_periods p
        WHERE p.order_id = r.order_id
          AND p.conflict_event_ref = r.event_ref
     )
   ORDER BY r.created DESC, r.rowid DESC`,
  orderId, provider, environment).all<{ event_ref: string; reason: PendingOverlapReviewReason; details: string | null }>()

  if (rows.results.length === 0) return null

  let deferredAuditMap: Map<string, { observedAt: number; starts: number; expires: number; blockReason: string }> | null = null
  const getDeferredAuditMap = async () => {
    if (deferredAuditMap) return deferredAuditMap
    deferredAuditMap = new Map()
    const audits = await sql(db, `SELECT detail FROM starter_admin_audit
      WHERE action = 'period_conflict_resolve'
        AND target_type = 'order'
        AND target_id = ?
      ORDER BY created DESC, rowid DESC`, orderId).all<{ detail: string }>()
    for (const auditRow of audits.results) {
      try {
        const parsed = JSON.parse(auditRow.detail) as {
          orderId?: unknown
          subscriptionRef?: unknown
          cycleRef?: unknown
          deferredNewerCandidates?: Array<{
            eventRef?: unknown
            observedAt?: unknown
            starts?: unknown
            expires?: unknown
            blockReason?: unknown
          }>
        }
        if (parsed.orderId !== undefined && parsed.orderId !== orderId) continue
        if (parsed.subscriptionRef !== subscriptionRef || parsed.cycleRef !== cycleRef) continue
        if (!Array.isArray(parsed.deferredNewerCandidates)) continue
        for (const item of parsed.deferredNewerCandidates) {
          const observedAt = normalizeEpochMs(typeof item?.observedAt === 'number' ? item.observedAt : null)
          if (
            typeof item?.eventRef === 'string' &&
            item.eventRef &&
            !deferredAuditMap.has(item.eventRef) &&
            observedAt !== null &&
            validPeriod(item.starts as number | undefined, item.expires as number | undefined) &&
            typeof item.blockReason === 'string'
          ) {
            deferredAuditMap.set(item.eventRef, {
              observedAt,
              starts: item.starts as number,
              expires: item.expires as number,
              blockReason: item.blockReason,
            })
          }
        }
      } catch { /* ignore malformed audit JSON */ }
    }
    return deferredAuditMap
  }

  let best: PendingOverlapRevision | null = null
  for (const row of rows.results) {
    // Strictly isolate payment overlap reviews (e.g. R9) from ever being treated as deferred period revisions.
    if (row.event_ref.startsWith('overlap:')) continue

    let parsedDetails: Record<string, unknown> | null = null
    if (row.details) {
      try {
        parsedDetails = JSON.parse(row.details) as Record<string, unknown>
      } catch { /* ignore malformed details JSON */ }
    }
    if (parsedDetails) {
      if (parsedDetails.payment_ref) continue
      if (typeof parsedDetails.type === 'string' && parsedDetails.type !== 'subscription') continue
      if (parsedDetails.conflict_kind === 'same_millisecond_period_conflict') continue
    }

    const isStructuredOverlapDetail = Boolean(
      parsedDetails &&
      parsedDetails.subscription_ref === subscriptionRef &&
      parsedDetails.cycle_ref === cycleRef &&
      parsedDetails.revision_block_reason === 'overlapping' &&
      (parsedDetails.deferred_overlap_revision === true || row.reason === 'period_revision_review'),
    )
    if (isStructuredOverlapDetail && parsedDetails) {
      const observedAt = normalizeEpochMs(
        typeof parsedDetails.observed_at === 'number' ? parsedDetails.observed_at : null,
      )
      const starts = parsedDetails.proposed_starts ?? parsedDetails.new_starts ?? parsedDetails.starts
      const expires = parsedDetails.proposed_expires ?? parsedDetails.new_expires ?? parsedDetails.expires
      if (
        observedAt !== null &&
        observedAt >= minObservedAt &&
        typeof starts === 'number' &&
        typeof expires === 'number' &&
        validPeriod(starts, expires)
      ) {
        if (!best || observedAt > best.observedAt) {
          best = { eventRef: row.event_ref, observedAt, starts, expires, reviewReason: row.reason }
        }
      }
      continue
    }

    const auditMap = await getDeferredAuditMap()
    const fromAudit = auditMap.get(row.event_ref)
    if (fromAudit && fromAudit.blockReason === 'overlapping' && fromAudit.observedAt >= minObservedAt) {
      if (!best || fromAudit.observedAt > best.observedAt) {
        best = {
          eventRef: row.event_ref,
          observedAt: fromAudit.observedAt,
          starts: fromAudit.starts,
          expires: fromAudit.expires,
          reviewReason: row.reason,
        }
      }
    }
  }
  return best
}

/**
 * R14-2 & R15-2: Atomically removes a superseded unresolved deferred-overlap review row without
 * fabricating any generic `review_resolve` audit entry, strictly guarded against active conflicts
 * and already-resolved rows.
 */
function deletePendingOverlapReviewStatement(
  db: Database,
  provider: Provider,
  environment: Mode,
  pendingOverlap: Pick<PendingOverlapRevision, 'eventRef' | 'reviewReason'>,
): Statement {
  return sql(db, `DELETE FROM starter_billing_reviews
    WHERE provider = ? AND environment = ? AND event_ref = ?
      AND reason = ?
      AND NOT EXISTS (
        SELECT 1 FROM starter_subscription_periods p
         WHERE p.order_id = starter_billing_reviews.order_id
           AND p.conflict_event_ref = starter_billing_reviews.event_ref
      )
      AND NOT EXISTS (
        SELECT 1 FROM starter_review_resolutions rr
         WHERE rr.kind = 'exception'
           AND rr.provider = starter_billing_reviews.provider
           AND rr.environment = starter_billing_reviews.environment
           AND rr.ref = starter_billing_reviews.event_ref
           AND rr.resolved_at IS NOT NULL
      )`, provider, environment, pendingOverlap.eventRef, pendingOverlap.reviewReason)
}

type LivePeriodGateResult =
  | { kind: 'normal'; resolvedSameMsBounds: PeriodBounds[]; supersededPendingOverlap: PendingOverlapRevision | null }
  | { kind: 'resolved_same_ms_duplicate' }
  | { kind: 'skip_pending_overlap' }
  | { kind: 'promote_pending_overlap'; pendingOverlap: PendingOverlapRevision; resolvedSameMsBounds: PeriodBounds[] }

/**
 * R14-1, R14-2 & R16-1: Single live-path gate for non-disputed cycles (with or without an existing
 * stored period row), evaluating pending cross-cycle overlap revisions and already-adjudicated
 * same-ms bounds `R(t)` identically across both live active/paused and late ended subscription paths.
 */
async function evaluateLivePeriodGate(params: {
  db: Database
  provider: Provider
  environment: Mode
  orderId: string
  subscriptionRef: string
  storedPeriod: StoredPeriodRow | null | undefined
  eventPeriod: { cycle: string; starts: number; expires: number }
  eventAtMs: number
  cycleCharges: readonly ExistingChargeRow[]
  allWindows: readonly ServiceWindowRow[]
  batchByChargeId: ReadonlyMap<string, BatchUsageRow>
  unresolvedOverlapPaymentRefs: ReadonlySet<string>
}): Promise<LivePeriodGateResult> {
  const {
    db,
    provider,
    environment,
    orderId,
    subscriptionRef,
    storedPeriod,
    eventPeriod,
    eventAtMs,
    cycleCharges,
    allWindows,
    batchByChargeId,
    unresolvedOverlapPaymentRefs,
  } = params

  if (storedPeriod?.conflict_event_ref) {
    return { kind: 'normal', resolvedSameMsBounds: [], supersededPendingOverlap: null }
  }

  const storedObservedMs = storedPeriod ? (normalizeEpochMs(storedPeriod.observed_at) ?? 0) : 0
  const locked = isCycleLockedForOverlapPromotion({
    cycleCharges,
    allWindows,
    batchByChargeId,
    unresolvedOverlapPaymentRefs,
  })
  const pendingOverlap = !locked
    ? await loadPendingOverlapRevision(db, {
        provider,
        environment,
        orderId,
        subscriptionRef,
        cycleRef: eventPeriod.cycle,
        minObservedAt: storedObservedMs,
      })
    : null

  if (pendingOverlap) {
    if (eventAtMs < pendingOverlap.observedAt) {
      // R16-1: When no base period row exists yet and a strictly earlier non-overlapping event arrives
      // (e.g. R(+50, 120) after deferred Y(+70, 450) in HQYRXP/HQYRP), allow persisting the base period
      // row while strictly preserving the unresolved pending overlap candidate untouched.
      if (!storedPeriod) {
        const incomingOverlapsOtherActive = allWindows.some(
          w => w.status === 'active' && w.cycle_ref !== eventPeriod.cycle &&
            eventPeriod.starts < w.expires_at && w.starts_at < eventPeriod.expires,
        )
        if (!incomingOverlapsOtherActive) {
          return { kind: 'normal', resolvedSameMsBounds: [], supersededPendingOverlap: null }
        }
      }
      return { kind: 'skip_pending_overlap' }
    }
    if (eventAtMs === pendingOverlap.observedAt) {
      if (eventPeriod.starts === pendingOverlap.starts && eventPeriod.expires === pendingOverlap.expires) {
        return { kind: 'skip_pending_overlap' }
      }
      const resolvedAtMs = await loadResolvedSameMsBounds(db, {
        orderId,
        subscriptionRef,
        cycleRef: eventPeriod.cycle,
        observedAt: eventAtMs,
      })
      if (hasPeriodBounds(resolvedAtMs, { starts: eventPeriod.starts, expires: eventPeriod.expires })) {
        return { kind: 'resolved_same_ms_duplicate' }
      }
      return {
        kind: 'promote_pending_overlap',
        pendingOverlap,
        resolvedSameMsBounds: resolvedAtMs,
      }
    }
    return {
      kind: 'normal',
      resolvedSameMsBounds: [],
      supersededPendingOverlap: pendingOverlap,
    }
  }

  if (!storedPeriod) {
    return { kind: 'normal', resolvedSameMsBounds: [], supersededPendingOverlap: null }
  }

  const decision = selectAuthoritativePeriod(storedPeriod, eventPeriod, eventAtMs)
  if (decision?.kind === 'conflict') {
    const resolvedAtMs = await loadResolvedSameMsBounds(db, {
      orderId,
      subscriptionRef,
      cycleRef: eventPeriod.cycle,
      observedAt: eventAtMs,
    })
    if (hasPeriodBounds(resolvedAtMs, { starts: eventPeriod.starts, expires: eventPeriod.expires })) {
      return { kind: 'resolved_same_ms_duplicate' }
    }
    return { kind: 'normal', resolvedSameMsBounds: resolvedAtMs, supersededPendingOverlap: null }
  }

  return { kind: 'normal', resolvedSameMsBounds: [], supersededPendingOverlap: null }
}

function upsertSubscriptionPeriodStatement(
  db: Database,
  params: {
    orderId: string
    subscriptionRef: string
    cycle: string
    starts: number
    expires: number
    observedAtMs: number
    sourceEventRef: string
    requireEnded: boolean
  },
): Statement {
  const { orderId, subscriptionRef, cycle, starts, expires, observedAtMs, sourceEventRef, requireEnded } = params
  if (requireEnded) {
    return sql(db, `INSERT INTO starter_subscription_periods(
        order_id, subscription_ref, cycle_ref, starts, expires, observed_at, source_event_ref
      )
      SELECT o.id, ?, ?, ?, ?, ?, ?
        FROM starter_orders o
       WHERE o.id = ?
         AND o.subscription_status = 'ended'
         AND (o.subscription_ref IS NULL OR o.subscription_ref = ?)
      ON CONFLICT(order_id, subscription_ref, cycle_ref) DO UPDATE SET
        starts = excluded.starts,
        expires = excluded.expires,
        observed_at = excluded.observed_at,
        source_event_ref = excluded.source_event_ref
      WHERE excluded.observed_at > starter_subscription_periods.observed_at
        AND starter_subscription_periods.conflict_event_ref IS NULL`,
    subscriptionRef, cycle, starts, expires, observedAtMs, sourceEventRef, orderId, subscriptionRef)
  }
  return sql(db, `INSERT INTO starter_subscription_periods(
      order_id, subscription_ref, cycle_ref, starts, expires, observed_at, source_event_ref
    )
    SELECT id, ?, ?, ?, ?, ?, ?
      FROM starter_orders
     WHERE id = ? AND subscription_ref = ?
    ON CONFLICT(order_id, subscription_ref, cycle_ref) DO UPDATE SET
      starts = excluded.starts,
      expires = excluded.expires,
      observed_at = excluded.observed_at,
      source_event_ref = excluded.source_event_ref
    WHERE excluded.observed_at > starter_subscription_periods.observed_at
      AND starter_subscription_periods.conflict_event_ref IS NULL`,
  subscriptionRef, cycle, starts, expires, observedAtMs, sourceEventRef, orderId, subscriptionRef)
}

function buildSameCycleSyncStatements(
  db: Database,
  params: {
    orderId: string
    subscriptionRef: string
    cycle: string
    chargeId: string
    hasBatch: boolean
    starts: number
    expires: number
    observedAtMs: number
    sourceEventRef: string
    requireEnded: boolean
  },
): Statement[] {
  const statements: Statement[] = [
    upsertSubscriptionPeriodStatement(db, {
      orderId: params.orderId,
      subscriptionRef: params.subscriptionRef,
      cycle: params.cycle,
      starts: params.starts,
      expires: params.expires,
      observedAtMs: params.observedAtMs,
      sourceEventRef: params.sourceEventRef,
      requireEnded: params.requireEnded,
    }),
    sql(db, `UPDATE starter_active_service_windows
      SET starts_at = ?, expires_at = ?
     WHERE charge_id = ? AND order_id = ? AND status = 'active'`,
    params.starts, params.expires, params.chargeId, params.orderId),
  ]
  if (params.hasBatch) {
    statements.push(
      sql(db, `UPDATE starter_credit_batches
        SET starts = ?, expires = ?
       WHERE id = ?`,
      params.starts, params.expires, params.chargeId),
    )
  }
  return statements
}

async function buildSameMsConflictPatch(params: {
  db: Database
  provider: Provider
  environment: Mode
  orderId: string
  subscriptionRef: string
  eventId: string
  eventAtMs: number
  storedPeriod?: StoredPeriodRow | null
  incoming: { cycle: string; starts: number; expires: number }
  resolvedSameMsBounds?: readonly PeriodBounds[]
  pendingOverlap?: PendingOverlapRevision | null
  requireEnded?: boolean
}): Promise<{ statements: Statement[]; extraDetails: Record<string, unknown> }> {
  const {
    db,
    provider,
    environment,
    orderId,
    subscriptionRef,
    eventId,
    eventAtMs,
    storedPeriod,
    incoming,
    resolvedSameMsBounds,
    pendingOverlap,
    requireEnded = false,
  } = params

  const firstStarts = pendingOverlap ? pendingOverlap.starts : storedPeriod!.starts
  const firstExpires = pendingOverlap ? pendingOverlap.expires : storedPeriod!.expires
  const firstEventRef = pendingOverlap
    ? pendingOverlap.eventRef
    : (storedPeriod!.source_event_ref ?? await loadFirstPeriodEventRef(
        db,
        provider,
        environment,
        orderId,
        subscriptionRef,
        incoming.cycle,
        storedPeriod!.starts,
        storedPeriod!.expires,
      ))
  const persistedResolved = resolvedSameMsBounds ? dedupePeriodBounds(resolvedSameMsBounds) : []
  const conflictDetails: PeriodConflictDetails = {
    order_id: orderId,
    subscription_ref: subscriptionRef,
    cycle_ref: incoming.cycle,
    first_starts: firstStarts,
    first_expires: firstExpires,
    first_event_ref: firstEventRef,
    second_starts: incoming.starts,
    second_expires: incoming.expires,
    second_event_ref: eventId,
    observed_at: eventAtMs,
    queued_events: [],
    ...(persistedResolved.length > 0 ? { resolved_same_ms_bounds: persistedResolved } : {}),
  }
  const conflictJson = JSON.stringify(conflictDetails)
  // R11-1, R11-3, R14-2 & R16-1:
  // 1) Pairwise-overwrite conflict_event_ref and conflict_details cleanly on every new conflict
  //    (and when promoting a pending overlapping revision, atomically insert or replace the period
  //    fact and drop the superseded unresolved deferred-overlap review row without fabricating audit).
  // 2) Unconditionally freeze any unrefunded active service window for this cycle as 'disputed'
  //    WITHOUT touching starter_credit_batches bounds (decoupling freeze from historical revision,
  //    so existing held/spent ledger rows stay intact while all new consumption is immediately blocked).
  const statements: Statement[] = []
  if (pendingOverlap) {
    statements.push(deletePendingOverlapReviewStatement(db, provider, environment, pendingOverlap))
    if (storedPeriod) {
      statements.push(
        sql(db, `UPDATE starter_subscription_periods
          SET starts = ?, expires = ?, observed_at = ?, source_event_ref = ?,
              conflict_event_ref = ?, conflict_details = ?
         WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?
           AND conflict_event_ref IS NULL`,
        pendingOverlap.starts, pendingOverlap.expires, pendingOverlap.observedAt, pendingOverlap.eventRef,
        eventId, conflictJson, orderId, subscriptionRef, incoming.cycle),
      )
    } else if (requireEnded) {
      statements.push(
        sql(db, `INSERT INTO starter_subscription_periods(
            order_id, subscription_ref, cycle_ref, starts, expires, observed_at,
            source_event_ref, conflict_event_ref, conflict_details
          )
          SELECT o.id, ?, ?, ?, ?, ?, ?, ?, ?
            FROM starter_orders o
           WHERE o.id = ?
             AND o.subscription_status = 'ended'
             AND (o.subscription_ref IS NULL OR o.subscription_ref = ?)
          ON CONFLICT(order_id, subscription_ref, cycle_ref) DO UPDATE SET
            starts = excluded.starts,
            expires = excluded.expires,
            observed_at = excluded.observed_at,
            source_event_ref = excluded.source_event_ref,
            conflict_event_ref = excluded.conflict_event_ref,
            conflict_details = excluded.conflict_details
          WHERE starter_subscription_periods.conflict_event_ref IS NULL`,
        subscriptionRef, incoming.cycle, pendingOverlap.starts, pendingOverlap.expires,
        pendingOverlap.observedAt, pendingOverlap.eventRef, eventId, conflictJson,
        orderId, subscriptionRef),
      )
    } else {
      statements.push(
        sql(db, `INSERT INTO starter_subscription_periods(
            order_id, subscription_ref, cycle_ref, starts, expires, observed_at,
            source_event_ref, conflict_event_ref, conflict_details
          )
          SELECT o.id, ?, ?, ?, ?, ?, ?, ?, ?
            FROM starter_orders o
           WHERE o.id = ? AND o.subscription_ref = ?
          ON CONFLICT(order_id, subscription_ref, cycle_ref) DO UPDATE SET
            starts = excluded.starts,
            expires = excluded.expires,
            observed_at = excluded.observed_at,
            source_event_ref = excluded.source_event_ref,
            conflict_event_ref = excluded.conflict_event_ref,
            conflict_details = excluded.conflict_details
          WHERE starter_subscription_periods.conflict_event_ref IS NULL`,
        subscriptionRef, incoming.cycle, pendingOverlap.starts, pendingOverlap.expires,
        pendingOverlap.observedAt, pendingOverlap.eventRef, eventId, conflictJson,
        orderId, subscriptionRef),
      )
    }
  } else {
    statements.push(
      sql(db, `UPDATE starter_subscription_periods
        SET conflict_event_ref = ?,
            conflict_details = ?
       WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?
         AND conflict_event_ref IS NULL`,
      eventId, conflictJson, orderId, subscriptionRef, incoming.cycle),
    )
  }
  statements.push(
    sql(db, 'INSERT OR IGNORE INTO starter_billing_reviews VALUES (?, ?, ?, ?, ?, ?)',
      provider, environment, eventId, orderId, 'overlapping_period_review', now()),
    sql(db, `UPDATE starter_active_service_windows
      SET status = 'disputed'
     WHERE order_id = ? AND cycle_ref = ? AND status = 'active'`,
    orderId, incoming.cycle),
  )

  return {
    statements,
    extraDetails: {
      conflict_kind: 'same_millisecond_period_conflict',
      ...(pendingOverlap ? { promoted_from_pending_overlap_ref: pendingOverlap.eventRef } : {}),
      conflict: conflictDetails,
      ...conflictDetails,
    },
  }
}

/**
 * R11-4 / R12-1 / R13-1 / R13-2 / R14-1: Appends validated period notifications arriving while a
 * cycle is frozen in an unresolved same-millisecond conflict into the single arrival-ordered
 * `queued_events` array (`seq ASC`, deduplicated by `event_ref`). Strictly newer notifications and
 * equal-millisecond distinct-bounds notifications outside `K(t) = R(t) ∪ C(t) ∪ Q(t)` are queued
 * uniformly via `shouldQueueDuringPeriodConflict()`; deterministic replay happens inside
 * `resolvePeriodConflict()`.
 */
function buildDisputedNewerEventPatch(params: {
  db: Database
  orderId: string
  subscriptionRef: string
  eventId: string
  eventAtMs: number
  storedPeriod: StoredPeriodRow
  incoming: { cycle: string; starts: number; expires: number }
  resolvedSameMsBounds?: readonly PeriodBounds[]
}): { statements: Statement[]; extraDetails?: Record<string, unknown> } {
  const {
    db,
    orderId,
    subscriptionRef,
    eventId,
    eventAtMs,
    storedPeriod,
    incoming,
    resolvedSameMsBounds,
  } = params
  const conflictRef = storedPeriod.conflict_event_ref
  if (!conflictRef) return { statements: [] }
  const currentDetails = parsePeriodConflictDetails(storedPeriod.conflict_details)
  if (!currentDetails) return { statements: [] }
  const conflictObservedAtMs = normalizeEpochMs(currentDetails.observed_at ?? storedPeriod.observed_at) ?? 0
  const existingQueue = extractQueuedPeriodEvents(currentDetails)
  if (existingQueue.some(item => item.event_ref === eventId)) {
    return { statements: [] }
  }
  const persistedResolved = dedupePeriodBounds([
    ...extractResolvedSameMsBounds(currentDetails),
    ...(resolvedSameMsBounds ?? []),
  ])
  const knownSameMsBounds: PeriodBounds[] = dedupePeriodBounds([
    ...persistedResolved,
    { starts: currentDetails.first_starts, expires: currentDetails.first_expires },
    { starts: currentDetails.second_starts, expires: currentDetails.second_expires },
    ...existingQueue
      .filter(item => item.observed_at === conflictObservedAtMs)
      .map(item => ({ starts: item.starts, expires: item.expires })),
  ])
  if (!shouldQueueDuringPeriodConflict(
    { observed_at: eventAtMs, starts: incoming.starts, expires: incoming.expires },
    conflictObservedAtMs,
    knownSameMsBounds,
  )) {
    return { statements: [] }
  }
  const nextSeq = existingQueue.reduce((max, item) => Math.max(max, item.seq), 0) + 1
  const newEntry: QueuedPeriodEvent = {
    event_ref: eventId,
    observed_at: eventAtMs,
    starts: incoming.starts,
    expires: incoming.expires,
    seq: nextSeq,
  }
  // R13-1: Preserve strict arrival order (`seq ASC`) — NEVER re-sort by `observed_at`!
  const nextQueue = [...existingQueue, newEntry].sort((a, b) => a.seq - b.seq)

  const updatedDetails: PeriodConflictDetails = {
    order_id: currentDetails.order_id,
    subscription_ref: currentDetails.subscription_ref,
    cycle_ref: currentDetails.cycle_ref,
    first_starts: currentDetails.first_starts,
    first_expires: currentDetails.first_expires,
    first_event_ref: currentDetails.first_event_ref,
    second_starts: currentDetails.second_starts,
    second_expires: currentDetails.second_expires,
    second_event_ref: currentDetails.second_event_ref,
    observed_at: currentDetails.observed_at,
    queued_events: nextQueue,
    ...(persistedResolved.length > 0 ? { resolved_same_ms_bounds: persistedResolved } : {}),
  }

  return {
    statements: [
      sql(db, `UPDATE starter_subscription_periods
        SET conflict_details = ?
       WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?
         AND conflict_event_ref = ?`,
      JSON.stringify(updatedDetails), orderId, subscriptionRef, incoming.cycle, conflictRef),
    ],
    extraDetails: {
      recorded_during_period_conflict: true,
      conflict_event_ref: conflictRef,
      queued_event: newEntry,
      queued_events_count: nextQueue.length,
    },
  }
}

export interface DeferredQueuedReview {
  eventRef: string
  observedAt: number
  starts: number
  expires: number
  reviewReason: 'period_revision_review' | 'overlapping_period_review'
  blockReason: 'refunded' | 'in_use' | 'overlapping' | 'window_not_active' | 'unresolved_review'
}

export interface FoldQueuedEventsResult {
  starts: number
  expires: number
  observedAt: number
  sourceEventRef: string | null
  appliedNewerCandidate: AppliedNewerCandidateSummary | null
  deferredReviews: DeferredQueuedReview[]
  promotedConflict: PeriodConflictDetails | null
}

/**
 * Pure deterministic fold over `queued_events` after an operator resolves the current same-millisecond
 * conflict (R12-1 / R12-2 / R12-3 / R13-1 / R13-2 / R14-1 / R14-2). Applies the exact same step rules
 * as live webhook arrivals:
 *   Step A: Identical bounds (`ev.starts === curStarts && ev.expires === curExpires`) advance
 *           `observed_at` and `source_event_ref` when strictly newer without touching batch bounds
 *           or raising `period_revision_review` (even when `spent > 0` or `held > 0`).
 *   Step B: Equal-millisecond distinct bounds (outside `R(t)`) stop folding immediately, promote
 *           into the new active conflict carrying `resolved_same_ms_bounds = R(t)`, and filter all
 *           remaining unprocessed queued events via `shouldQueueDuringPeriodConflict()`.
 *   Step C: Strictly newer distinct bounds evaluate `evaluateSameCycleRevision()` (and cross-cycle
 *           overlap when unwindowed): sync if safe, track unlocked `overlapping`-only deferrals so
 *           competing same-ms revisions promote to explicit conflict (R14-2), and preserve R12-3
 *           restricted reviews (`in_use`, `refunded`, etc.) untouched.
 *   Step D: Strictly older timestamps (against `max(curObservedAt, pendingOverlap.observedAt)`) are
 *           safely skipped.
 */
export function foldQueuedPeriodEvents(params: {
  orderId: string
  subscriptionRef: string
  cycleRef: string
  initialStarts: number
  initialExpires: number
  initialObservedAt: number
  initialSourceEventRef: string | null
  queuedEvents: readonly QueuedPeriodEvent[]
  cycleCharges: readonly ExistingChargeRow[]
  allWindows: readonly ServiceWindowRow[]
  batchByChargeId: ReadonlyMap<string, BatchUsageRow>
  unresolvedOverlapPaymentRefs: ReadonlySet<string>
  isOrderActive: boolean
  resolvedSameMsBoundsByMs?: ReadonlyMap<number, readonly PeriodBounds[]>
}): FoldQueuedEventsResult {
  const {
    orderId,
    subscriptionRef,
    cycleRef,
    initialStarts,
    initialExpires,
    initialObservedAt,
    initialSourceEventRef,
    queuedEvents,
    cycleCharges,
    allWindows,
    batchByChargeId,
    unresolvedOverlapPaymentRefs,
    isOrderActive,
    resolvedSameMsBoundsByMs,
  } = params

  let curStarts = initialStarts
  let curExpires = initialExpires
  let curObservedAt = initialObservedAt
  let curSourceEventRef = initialSourceEventRef
  let appliedNewerCandidate: AppliedNewerCandidateSummary | null = null
  const deferredReviews: DeferredQueuedReview[] = []
  let pendingOverlap: PendingOverlapRevision | null = null

  const activeCharge = cycleCharges.find(c => c.refunded === 0) ?? null
  const hasRefundedCharge = cycleCharges.some(c => c.refunded === 1)
  const existingCycleWindow = activeCharge
    ? allWindows.find(w => w.charge_id === activeCharge.id) ?? null
    : null

  // Virtual window snapshot reflecting the post-resolution state of this cycle for identical evaluation
  // against `evaluateSameCycleRevision()` as if each queued event had arrived live after resolution.
  const otherWindows = activeCharge
    ? allWindows.filter(w => w.charge_id !== activeCharge.id)
    : [...allWindows]
  const virtualCycleWindow: ServiceWindowRow | null = activeCharge && !hasRefundedCharge && (
    (existingCycleWindow && existingCycleWindow.status !== 'refunded') || (!existingCycleWindow && isOrderActive)
  )
    ? {
        charge_id: activeCharge.id,
        cycle_ref: cycleRef,
        starts_at: curStarts,
        expires_at: curExpires,
        status: 'active',
      }
    : existingCycleWindow
      ? { ...existingCycleWindow }
      : null

  const resolvedBoundsAt = (observedAtMs: number): PeriodBounds[] =>
    dedupePeriodBounds(resolvedSameMsBoundsByMs?.get(observedAtMs) ?? [])

  const discardPendingOverlap = () => {
    if (!pendingOverlap) return
    const idx = deferredReviews.findIndex(item => item.eventRef === pendingOverlap!.eventRef)
    if (idx >= 0) {
      deferredReviews.splice(idx, 1)
    }
    pendingOverlap = null
  }

  const promoteSameMsConflict = (
    first: { starts: number; expires: number; observedAt: number; eventRef: string | null },
    second: QueuedPeriodEvent,
    tailEvents: readonly QueuedPeriodEvent[],
  ): FoldQueuedEventsResult => {
    const priorResolved = resolvedBoundsAt(second.observed_at)
    const knownSameMsBounds: PeriodBounds[] = dedupePeriodBounds([
      ...priorResolved,
      { starts: first.starts, expires: first.expires },
      { starts: second.starts, expires: second.expires },
    ])
    const remainingQueue: QueuedPeriodEvent[] = []
    for (const tailEv of tailEvents) {
      if (!shouldQueueDuringPeriodConflict(tailEv, second.observed_at, knownSameMsBounds)) {
        continue
      }
      if (tailEv.observed_at === second.observed_at) {
        knownSameMsBounds.push({ starts: tailEv.starts, expires: tailEv.expires })
      }
      remainingQueue.push({
        ...tailEv,
        seq: remainingQueue.length + 1,
      })
    }
    const promotedConflict: PeriodConflictDetails = {
      order_id: orderId,
      subscription_ref: subscriptionRef,
      cycle_ref: cycleRef,
      first_starts: first.starts,
      first_expires: first.expires,
      first_event_ref: first.eventRef,
      second_starts: second.starts,
      second_expires: second.expires,
      second_event_ref: second.event_ref,
      observed_at: second.observed_at,
      queued_events: remainingQueue,
      ...(priorResolved.length > 0 ? { resolved_same_ms_bounds: priorResolved } : {}),
    }
    return {
      starts: first.starts,
      expires: first.expires,
      observedAt: first.observedAt,
      sourceEventRef: first.eventRef,
      appliedNewerCandidate: null,
      deferredReviews,
      promotedConflict,
    }
  }

  // R13-1: Strictly replay in true arrival order (`seq ASC`), NEVER re-sorting by `observed_at`.
  // Each step evaluates lateness against `effectiveObservedAt`, 1:1 with live arrivals.
  const sortedQueue = [...queuedEvents].sort((a, b) => a.seq - b.seq)

  for (let i = 0; i < sortedQueue.length; i++) {
    const ev = sortedQueue[i]
    const effectiveObservedAt = pendingOverlap ? Math.max(curObservedAt, pendingOverlap.observedAt) : curObservedAt

    // Step D: Strictly earlier than current effective timestamp -> skip safely.
    if (ev.observed_at < effectiveObservedAt) {
      continue
    }

    // R14-2: Competing same-millisecond revision against an unlocked `overlapping`-deferred candidate.
    if (pendingOverlap && ev.observed_at === pendingOverlap.observedAt) {
      if (ev.starts === pendingOverlap.starts && ev.expires === pendingOverlap.expires) {
        continue
      }
      if (hasPeriodBounds(resolvedBoundsAt(ev.observed_at), { starts: ev.starts, expires: ev.expires })) {
        continue
      }
      const first = pendingOverlap
      discardPendingOverlap()
      return promoteSameMsConflict(first, ev, sortedQueue.slice(i + 1))
    }

    // Step A: Exact same bounds -> never modify window/batch and never trigger in_use/period_revision_review.
    if (ev.starts === curStarts && ev.expires === curExpires) {
      if (ev.observed_at > effectiveObservedAt) {
        discardPendingOverlap()
        curObservedAt = ev.observed_at
        curSourceEventRef = ev.event_ref
        appliedNewerCandidate = {
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
        }
      }
      continue
    }

    // Step B: Same millisecond with distinct bounds -> stop folding immediately and promote new conflict
    // (unless the incoming bounds were already explicitly adjudicated at this exact millisecond, R14-1).
    if (ev.observed_at === curObservedAt) {
      if (hasPeriodBounds(resolvedBoundsAt(ev.observed_at), { starts: ev.starts, expires: ev.expires })) {
        continue
      }
      return promoteSameMsConflict(
        {
          starts: curStarts,
          expires: curExpires,
          observedAt: curObservedAt,
          eventRef: curSourceEventRef,
        },
        ev,
        sortedQueue.slice(i + 1),
      )
    }

    // Step C: Strictly newer with distinct bounds -> reuse live `evaluateSameCycleRevision()` rules 1:1.
    const virtualWindows = virtualCycleWindow ? [...otherWindows, virtualCycleWindow] : otherWindows
    const revisionDecision = evaluateSameCycleRevision({
      storedPeriod: {
        starts: curStarts,
        expires: curExpires,
        observed_at: curObservedAt,
        source_event_ref: curSourceEventRef,
        conflict_event_ref: null,
      },
      incoming: { cycle: cycleRef, starts: ev.starts, expires: ev.expires },
      incomingAtMs: ev.observed_at,
      cycleCharges,
      allWindows: virtualWindows,
      batchByChargeId,
      unresolvedOverlapPaymentRefs,
    })

    if (revisionDecision.kind === 'restricted_review') {
      if (revisionDecision.reason === 'overlapping') {
        discardPendingOverlap()
        deferredReviews.push({
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
          reviewReason: 'period_revision_review',
          blockReason: 'overlapping',
        })
        pendingOverlap = {
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
          reviewReason: 'period_revision_review',
        }
      } else {
        deferredReviews.push({
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
          reviewReason: 'period_revision_review',
          blockReason: revisionDecision.reason,
        })
      }
      continue
    }

    if (revisionDecision.kind === 'sync') {
      discardPendingOverlap()
      curStarts = ev.starts
      curExpires = ev.expires
      curObservedAt = ev.observed_at
      curSourceEventRef = ev.event_ref
      if (virtualCycleWindow) {
        virtualCycleWindow.starts_at = ev.starts
        virtualCycleWindow.expires_at = ev.expires
      }
      appliedNewerCandidate = {
        eventRef: ev.event_ref,
        observedAt: ev.observed_at,
        starts: ev.starts,
        expires: ev.expires,
      }
      continue
    }

    // Unwindowed / no active charge case (R15-2): persist single-cycle overlap deferral with the
    // exact same `period_revision_review` reason and `blockReason: 'overlapping'` as windowed cycles.
    const overlapsOtherActive = otherWindows.some(
      w => w.status === 'active' && w.cycle_ref !== cycleRef && ev.starts < w.expires_at && w.starts_at < ev.expires,
    )
    if (overlapsOtherActive) {
      if (!hasRefundedCharge) {
        discardPendingOverlap()
        deferredReviews.push({
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
          reviewReason: 'period_revision_review',
          blockReason: 'overlapping',
        })
        pendingOverlap = {
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
          reviewReason: 'period_revision_review',
        }
      } else {
        deferredReviews.push({
          eventRef: ev.event_ref,
          observedAt: ev.observed_at,
          starts: ev.starts,
          expires: ev.expires,
          reviewReason: 'period_revision_review',
          blockReason: 'overlapping',
        })
      }
      continue
    }

    discardPendingOverlap()
    curStarts = ev.starts
    curExpires = ev.expires
    curObservedAt = ev.observed_at
    curSourceEventRef = ev.event_ref
    appliedNewerCandidate = {
      eventRef: ev.event_ref,
      observedAt: ev.observed_at,
      starts: ev.starts,
      expires: ev.expires,
    }
  }

  return {
    starts: curStarts,
    expires: curExpires,
    observedAt: curObservedAt,
    sourceEventRef: curSourceEventRef,
    appliedNewerCandidate,
    deferredReviews,
    promotedConflict: null,
  }
}

/**
 * Pure deterministic reconciler for subscription service windows and pending renewals (SRP).
 * Evaluates unwindowed unrefunded charges (e.g. charges collected while paused) and pending renewals
 * in deterministic FIFO order using business-timestamp authoritative periods (`selectAuthoritativePeriod`)
 * while strictly isolating charges with unresolved `overlapping_period_review` and cycles with
 * unresolved same-millisecond period conflicts.
 */
function reconcileSubscriptionFulfillment(params: {
  order: Order
  targetSubRef: string
  allCharges: ExistingChargeRow[]
  allWindows: ServiceWindowRow[]
  periodByCycle: Map<string, StoredPeriodRow>
  eventPeriod: { cycle: string; starts: number; expires: number } | null
  eventAtMs: number
  pendingRenewals: PendingRenewalRow[]
  unresolvedOverlapPaymentRefs: ReadonlySet<string>
  unresolvedConflictCycles: ReadonlySet<string>
  willBeActive: boolean
}) {
  const {
    order,
    targetSubRef,
    allCharges,
    allWindows,
    periodByCycle,
    eventPeriod,
    eventAtMs,
    pendingRenewals,
    unresolvedOverlapPaymentRefs,
    unresolvedConflictCycles,
    willBeActive,
  } = params
  const existingPayments = new Set(allCharges.map(c => c.payment_ref))
  const acceptedCycles = new Set(allCharges.filter(c => c.refunded === 0).map(c => c.cycle_ref))
  // Any charge that already has a window row (active, disputed, or refunded) must not be re-windowed here.
  const windowedChargeIds = new Set(allWindows.map(w => w.charge_id))
  const occupiedWindows: { cycle: string; starts: number; expires: number }[] = allWindows
    .filter(w => w.status === 'active')
    .map(w => ({
      cycle: w.cycle_ref,
      starts: w.starts_at,
      expires: w.expires_at,
    }))
  const overlapsOccupied = (starts: number, expires: number, ignoreCycle?: string) =>
    occupiedWindows.some(w => (ignoreCycle === undefined || w.cycle !== ignoreCycle) && starts < w.expires && w.starts < expires)

  const storedEventPeriod = eventPeriod ? periodByCycle.get(eventPeriod.cycle) : undefined
  const eventCycleAlreadyDisputed = Boolean(eventPeriod && unresolvedConflictCycles.has(eventPeriod.cycle))
  const eventPeriodDecision = eventPeriod && !eventCycleAlreadyDisputed
    ? selectAuthoritativePeriod(storedEventPeriod, eventPeriod, eventAtMs)
    : null
  const eventPeriodSameMsConflict = eventPeriodDecision?.kind === 'conflict'
  const authoritativeEventPeriod = eventPeriod && eventPeriodDecision?.kind === 'selected'
    ? { cycle: eventPeriod.cycle, ...eventPeriodDecision.period }
    : null

  const approvedExistingChargeWindows: { chargeId: string; cycleRef: string; starts: number; expires: number }[] = []
  const conflictingExistingCharges: { chargeId: string; paymentRef: string; cycleRef: string }[] = []
  let eventPeriodConflictHandledByItem = false

  for (const charge of allCharges) {
    if (charge.refunded !== 0 || charge.subscription_ref !== targetSubRef || windowedChargeIds.has(charge.id)) {
      continue
    }
    const matchesEventCycle = Boolean(eventPeriod && eventPeriod.cycle === charge.cycle_ref)
    if (unresolvedConflictCycles.has(charge.cycle_ref) || (matchesEventCycle && eventPeriodSameMsConflict)) {
      // Strictly suspend auto-windowing/auto-granting while this cycle has an unresolved period conflict.
      continue
    }
    if (unresolvedOverlapPaymentRefs.has(charge.payment_ref)) {
      // Strictly respect unresolved manual review: never auto-window or auto-grant this charge even if an earlier charge was refunded.
      if (matchesEventCycle && authoritativeEventPeriod && overlapsOccupied(authoritativeEventPeriod.starts, authoritativeEventPeriod.expires)) {
        eventPeriodConflictHandledByItem = true
      }
      continue
    }

    let starts: number | null = null
    let expires: number | null = null
    if (charge.period_start !== null && charge.period_end !== null && charge.period_end > charge.period_start) {
      starts = charge.period_start
      expires = charge.period_end
    } else {
      const decision = selectAuthoritativePeriod(
        periodByCycle.get(charge.cycle_ref),
        matchesEventCycle ? eventPeriod : null,
        matchesEventCycle ? eventAtMs : null,
      )
      if (decision?.kind === 'conflict') {
        continue
      }
      if (decision?.kind === 'selected') {
        starts = decision.period.starts
        expires = decision.period.expires
      }
    }
    if (starts === null || expires === null || expires <= starts) continue

    if (overlapsOccupied(starts, expires)) {
      conflictingExistingCharges.push({ chargeId: charge.id, paymentRef: charge.payment_ref, cycleRef: charge.cycle_ref })
      if (matchesEventCycle) eventPeriodConflictHandledByItem = true
    } else if (willBeActive) {
      occupiedWindows.push({ cycle: charge.cycle_ref, starts, expires })
      windowedChargeIds.add(charge.id)
      approvedExistingChargeWindows.push({ chargeId: charge.id, cycleRef: charge.cycle_ref, starts, expires })
    }
  }

  const resolvedDuplicatePendings: PendingRenewalRow[] = []
  const conflictingPendings: { pending: PendingRenewalRow; reason: string }[] = []
  const acceptedPendings: {
    pending: PendingRenewalRow
    meta: PendingRenewalMeta
    subRef: string
    window: PeriodBounds | null
  }[] = []

  for (const pending of pendingRenewals) {
    const meta = JSON.parse(pending.payload_json) as PendingRenewalMeta
    const pendingSub = meta.subscription ?? targetSubRef

    if (existingPayments.has(pending.payment_ref)) {
      resolvedDuplicatePendings.push(pending)
      continue
    }

    let conflictReason: string | null = null
    let resolvedWindow: PeriodBounds | null = null
    const matchesEventCycle = Boolean(eventPeriod && eventPeriod.cycle === pending.cycle_ref)
    const pendingCycleDisputed = unresolvedConflictCycles.has(pending.cycle_ref) || (matchesEventCycle && eventPeriodSameMsConflict)
    if (pending.order_id !== order.id || pending.currency !== order.currency || !price(pending.amount_minor)) {
      conflictReason = 'payment_details_mismatch'
    } else if (acceptedCycles.has(pending.cycle_ref)) {
      conflictReason = 'duplicate_cycle_review'
    } else if (unresolvedOverlapPaymentRefs.has(pending.payment_ref)) {
      conflictReason = 'overlapping_period_review'
    } else if (!pendingCycleDisputed) {
      let resolvedStarts: number | null = null
      let resolvedExpires: number | null = null
      if (pending.starts_at !== null && pending.expires_at !== null && pending.expires_at > pending.starts_at) {
        resolvedStarts = pending.starts_at
        resolvedExpires = pending.expires_at
      } else {
        const decision = selectAuthoritativePeriod(
          periodByCycle.get(pending.cycle_ref),
          matchesEventCycle ? eventPeriod : null,
          matchesEventCycle ? eventAtMs : null,
        )
        if (decision?.kind === 'selected') {
          resolvedStarts = decision.period.starts
          resolvedExpires = decision.period.expires
        }
      }
      if (resolvedStarts !== null && resolvedExpires !== null && resolvedExpires > resolvedStarts) {
        if (overlapsOccupied(resolvedStarts, resolvedExpires)) {
          conflictReason = 'overlapping_period_review'
          if (matchesEventCycle) eventPeriodConflictHandledByItem = true
        } else {
          resolvedWindow = { starts: resolvedStarts, expires: resolvedExpires }
          occupiedWindows.push({ cycle: pending.cycle_ref, starts: resolvedStarts, expires: resolvedExpires })
        }
      }
    }

    if (conflictReason) {
      conflictingPendings.push({ pending, reason: conflictReason })
      continue
    }

    acceptedCycles.add(pending.cycle_ref)
    existingPayments.add(pending.payment_ref)
    acceptedPendings.push({ pending, meta, subRef: pendingSub, window: resolvedWindow })
  }

  const eventPeriodOverlaps = Boolean(
    authoritativeEventPeriod &&
      overlapsOccupied(authoritativeEventPeriod.starts, authoritativeEventPeriod.expires, authoritativeEventPeriod.cycle),
  )

  return {
    approvedExistingChargeWindows,
    conflictingExistingCharges,
    resolvedDuplicatePendings,
    conflictingPendings,
    acceptedPendings,
    eventPeriodOverlaps,
    eventPeriodSameMsConflict,
    eventCycleAlreadyDisputed,
    eventPeriodConflictHandledByItem,
  }
}

const MAX_CAS_RETRIES = 6

function isDuplicateEventClaimError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed.*starter_payment_events\b/i.test(error.message)
}

function isOrderRevisionConflictError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('order_revision_conflict')
}

function isBatchInUseCannotReviseError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('batch_in_use_cannot_revise')
}

export async function applyEvent(db: Database, env: BillingEnv, provider: Provider, environment: Mode,
  eventId: string, event?: PaymentEvent, adapter?: PaymentAdapter) {
  checkedRef(eventId)
  const seen = await sql(db, `SELECT 1 FROM starter_payment_events WHERE provider = ? AND environment = ? AND event_ref = ?`,
    provider, environment, eventId).first()
  if (seen) return
  // Batch-leading strict unique event claim (NO `OR IGNORE`):
  // any concurrent duplicate delivery of the same (provider, environment, event_ref) aborts at statement #1
  // with zero downstream side effects, while any subsequent rollback also cleanly releases the claim for retry.
  const claimEvent = (orderId?: string | null, extraDetails?: Record<string, unknown>): Statement[] => {
    const details = paymentEventDetails(provider, event, orderId, extraDetails)
    const statements: Statement[] = [
      sql(db,
        `INSERT INTO starter_payment_events(provider, environment, event_ref, received)
         VALUES (?, ?, ?, ?)`,
        provider, environment, eventId, now()),
    ]
    if (details !== null) {
      statements.push(sql(db,
        `INSERT INTO starter_payment_event_details(provider, environment, event_ref, details, recorded_at)
         VALUES (?, ?, ?, ?, ?)`,
        provider, environment, eventId, details, new Date().toISOString()))
    }
    return statements
  }
  const casOrder = (targetOrder: { id: string; revision?: number }): Statement => sql(db,
    'UPDATE starter_orders SET revision = ? WHERE id = ?',
    Number(targetOrder.revision ?? 0) + 1,
    targetOrder.id,
  )
  const commitEventBatch = async (statements: Statement[]): Promise<'committed' | 'duplicate'> => {
    try {
      await db.batch(statements)
      return 'committed'
    } catch (error) {
      if (isDuplicateEventClaimError(error)) {
        const existingEvent = await sql(db,
          `SELECT 1 FROM starter_payment_events WHERE provider = ? AND environment = ? AND event_ref = ?`,
          provider, environment, eventId).first()
        if (existingEvent) return 'duplicate'
      }
      throw error
    }
  }
  const review = (reason: string, orderId?: string) => sql(db, 'INSERT OR IGNORE INTO starter_billing_reviews VALUES (?, ?, ?, ?, ?, ?)',
    provider, environment, eventId, orderId ?? null, reason, now())
  const findOrder = (id: string) => sql(db, `SELECT * FROM starter_orders WHERE id = ? AND provider = ? AND environment = ?`,
    id, provider, environment).first<Order>()

  if (!event) {
    await commitEventBatch(claimEvent(null))
    return
  }
  if (event.type === 'refund') {
    const paymentRef = checkedRef(event.payment)
    const refundRef = checkedRef(event.refund)
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const charge = await sql(db, `SELECT order_id FROM starter_charges WHERE provider = ? AND environment = ? AND payment_ref = ?`,
        provider, environment, paymentRef).first<{ order_id: string }>()
      const pendingRenewal = !charge
        ? await sql(db, `SELECT id, order_id, event_ref, amount_minor, currency FROM starter_pending_renewals
            WHERE provider = ? AND environment = ? AND payment_ref = ? AND status = 'pending'`,
          provider, environment, paymentRef).first<{ id: string; order_id: string; event_ref: string; amount_minor: number; currency: string }>()
        : null
      const resolvedOrderId = charge?.order_id ?? pendingRenewal?.order_id ?? null
      const targetOrder = resolvedOrderId ? await findOrder(resolvedOrderId) : null
      const resolvesPending = Boolean(
        pendingRenewal && event.full && price(event.amount) &&
        event.amount === pendingRenewal.amount_minor && event.currency === pendingRenewal.currency,
      )
      const refundBatch: Statement[] = [
        ...claimEvent(resolvedOrderId),
        ...(targetOrder ? [casOrder(targetOrder)] : []),
        sql(db, `INSERT INTO starter_refunds VALUES (?, ?, ?, ?, ?, ?, ?, 'review', ?)
          ON CONFLICT(provider, environment, refund_ref) DO UPDATE SET full_confirmed = excluded.full_confirmed,
            amount = excluded.amount, currency = excluded.currency
          WHERE starter_refunds.status = 'review' AND excluded.full_confirmed = 1
            AND starter_refunds.payment_ref = excluded.payment_ref`, provider, environment, refundRef,
        paymentRef, price(event.amount) ? event.amount : null, event.currency, Number(event.full), now()),
        ...aggregate(db, charge?.order_id ?? ''),
        // Cover a charge inserted concurrently after the lookup above.
        sql(db, `UPDATE starter_charges AS c SET refunded = 1
          WHERE provider = ? AND environment = ? AND payment_ref = ? AND refunded = 0 AND minor_amount > 0
            AND EXISTS (SELECT 1 FROM starter_refunds r WHERE r.provider = c.provider AND r.environment = c.environment
              AND r.payment_ref = c.payment_ref AND r.currency = c.currency AND r.amount = c.minor_amount AND r.full_confirmed = 1)`,
        provider, environment, paymentRef),
        sql(db, `UPDATE starter_active_service_windows SET status = 'refunded'
          WHERE status IN ('active', 'disputed') AND charge_id IN (
            SELECT id FROM starter_charges WHERE provider = ? AND environment = ? AND payment_ref = ? AND refunded = 1
          )`, provider, environment, paymentRef),
        sql(db, `UPDATE starter_refunds AS r SET status = 'applied'
          WHERE provider = ? AND environment = ? AND payment_ref = ? AND full_confirmed = 1
            AND EXISTS (SELECT 1 FROM starter_charges c WHERE c.provider = r.provider AND c.environment = r.environment
              AND c.payment_ref = r.payment_ref AND c.refunded = 1 AND c.minor_amount = r.amount AND c.currency = r.currency)`,
        provider, environment, paymentRef),
        sql(db, `UPDATE starter_orders SET status = 'refunded' WHERE kind <> 'subscription' AND id IN (
          SELECT order_id FROM starter_charges WHERE provider = ? AND environment = ? AND payment_ref = ? AND refunded = 1)`,
        provider, environment, paymentRef),
      ]
      if (resolvesPending && pendingRenewal) {
        refundBatch.push(
          sql(db, `UPDATE starter_pending_renewals SET status = 'resolved', resolved_at = ?
            WHERE id = ? AND status = 'pending'`, now(), pendingRenewal.id),
          sql(db, `DELETE FROM starter_billing_reviews
            WHERE provider = ? AND environment = ? AND event_ref = ? AND reason = 'pending_renewal_confirmation'
              AND EXISTS (SELECT 1 FROM starter_pending_renewals WHERE id = ? AND status = 'resolved')
              AND ${NO_EXCEPTION_RESOLUTION_GUARD_SQL}`,
          provider, environment, pendingRenewal.event_ref, pendingRenewal.id),
          sql(db, `UPDATE starter_refunds SET status = 'applied'
            WHERE provider = ? AND environment = ? AND refund_ref = ? AND full_confirmed = 1
              AND EXISTS (SELECT 1 FROM starter_pending_renewals WHERE id = ? AND status = 'resolved')`,
          provider, environment, refundRef, pendingRenewal.id),
        )
      } else if (!charge && !pendingRenewal && event.full && price(event.amount)) {
        // Record confirmed full refund arriving before the payment; DB trigger aborts & retries if P raced in.
        refundBatch.push(
          sql(db, `INSERT INTO starter_early_refunds(
              provider, environment, payment_ref, refund_ref, order_id, amount_minor, currency, event_ref, matched_at, recorded_at
            )
            SELECT ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM starter_charges WHERE provider = ? AND environment = ? AND payment_ref = ?
             )
            ON CONFLICT(provider, environment, payment_ref) DO NOTHING`,
          provider, environment, paymentRef, refundRef, event.amount, event.currency, eventId, now(),
          provider, environment, paymentRef),
        )
      }
      try {
        await commitEventBatch(refundBatch)
        return
      } catch (error) {
        if (
          attempt < MAX_CAS_RETRIES - 1 &&
          (isOrderRevisionConflictError(error) || (error instanceof Error && error.message.includes('pending_renewal_arrived')))
        ) {
          continue
        }
        throw error
      }
    }
    return
  }

  const link = event.order
  let order = link?.id ? await findOrder(link.id) : null
  if (event.type === 'review') {
    await commitEventBatch([...claimEvent(order?.id), review(event.reason, order?.id)])
    return
  }
  if (!order || !link?.proof || !same(link.proof, await paymentProof(env, order))) {
    await commitEventBatch([...claimEvent(order?.id), review('order_binding_mismatch', order?.id)])
    return
  }
  if (event.type === 'failed') {
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      if (attempt > 0) {
        const refreshed = await findOrder(order.id)
        if (!refreshed) return
        order = refreshed
      }
      try {
        await commitEventBatch([
          ...claimEvent(order.id),
          casOrder(order),
          sql(db, `UPDATE starter_orders SET status = 'failed' WHERE id = ? AND status = 'open'`, order.id),
        ])
        return
      } catch (error) {
        if (attempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) continue
        throw error
      }
    }
    return
  }

  const policy = getProviderPolicy(provider, adapter)

  if (event.type === 'subscription') {
    const products = catalog(env).products
    const eventAtMs = normalizeEpochMs(event.at)
    const isDeactivating = event.state === 'paused' || event.state === 'ended'
    const checkedSubscriptionRef = checkedRef(event.subscription)
    const eventPeriod = event.cycle && validPeriod(event.starts, event.expires)
      ? { cycle: event.cycle, starts: event.starts!, expires: event.expires! }
      : null

    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      if (attempt > 0) {
        const refreshed = await findOrder(order.id)
        if (!refreshed) return
        order = refreshed
      }
      const deletedPersonal = await isDeletedPersonalAccount(db, order.account_id)
      const check = (policy.validateSubscription ?? defaultProviderPolicy.validateSubscription!)(event, order, products)
      if (!check.valid || eventAtMs === null) {
        await commitEventBatch([...claimEvent(order.id), review('subscription_binding_mismatch', order.id)])
        return
      }
      if (deletedPersonal) {
        if (event.state === 'ended') {
          try {
            await commitEventBatch([
              ...claimEvent(order.id),
              casOrder(order),
              sql(db, `UPDATE starter_orders SET subscription_status = 'ended', subscription_checked = ?,
                subscription_checked_event_ref = ?
                WHERE id = ? AND (${NORMALIZED_CHECKED_MS_SQL}) < ?`, eventAtMs, eventId, order.id, eventAtMs),
            ])
            return
          } catch (error) {
            if (attempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) continue
            throw error
          }
        }
        await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
        return
      }

      const replacement = Boolean(check.replacement)

      if (isDeactivating) {
        const patches: Statement[] = [
          sql(db, `UPDATE starter_orders SET subscription_ref = ?,
            customer_ref = COALESCE(customer_ref, ?), subscription_status = ?, subscription_checked = ?,
            subscription_checked_event_ref = ?
            WHERE id = ? AND (${NORMALIZED_CHECKED_MS_SQL}) < ?
              AND (subscription_ref IS NULL OR subscription_ref = ? OR (subscription_ref = ? AND ? = 1))
              AND (customer_ref IS NULL OR ? IS NULL OR customer_ref = ?)`, checkedSubscriptionRef,
          event.customer ?? null, event.state, eventAtMs, eventId, order.id, eventAtMs, event.subscription, order.subscription_ref,
          Number(replacement), event.customer ?? null, event.customer ?? null),
        ]
        // Never roll back a validated pause/termination on period conflict; record non-blocking review if overlapping.
        if (eventPeriod) {
          const overlapping = await sql(db, `SELECT 1 FROM starter_active_service_windows
            WHERE order_id = ? AND status = 'active' AND cycle_ref <> ?
              AND starts_at < ? AND expires_at > ? LIMIT 1`,
          order.id, eventPeriod.cycle, eventPeriod.expires, eventPeriod.starts).first()
          if (overlapping) {
            patches.push(review('overlapping_period_review', order.id))
          }
        }
        if (event.state === 'ended') {
          // Resolve pending renewals ONLY when THIS ended event actually advanced starter_orders
          // (proven by subscription_checked_event_ref = eventId) AND occurred strictly AFTER the pending
          // renewal timestamp on the unified millisecond timeline.
          const resolvedAt = now()
          patches.push(
            sql(db, `UPDATE starter_pending_renewals SET status = 'resolved', claimed_event_ref = ?, resolved_at = ?
              WHERE order_id = ? AND status = 'pending' AND (${NORMALIZED_PENDING_CREATED_MS_SQL}) < ?
                AND EXISTS (
                  SELECT 1 FROM starter_orders
                   WHERE id = ? AND subscription_status = 'ended'
                     AND subscription_checked = ? AND subscription_checked_event_ref = ?
                )`,
            eventId, resolvedAt, order.id, eventAtMs, order.id, eventAtMs, eventId),
            sql(db, `DELETE FROM starter_billing_reviews
              WHERE provider = ? AND environment = ? AND reason = 'pending_renewal_confirmation'
                AND EXISTS (
                  SELECT 1 FROM starter_orders
                   WHERE id = ? AND subscription_status = 'ended'
                     AND subscription_checked = ? AND subscription_checked_event_ref = ?
                )
                AND event_ref IN (
                  SELECT event_ref FROM starter_pending_renewals
                   WHERE order_id = ? AND status = 'resolved' AND claimed_event_ref = ?
                )
                AND ${NO_EXCEPTION_RESOLUTION_GUARD_SQL}`, provider, environment, order.id, eventAtMs, eventId, order.id, eventId),
          )
        }
        try {
          await commitEventBatch([...claimEvent(order.id), casOrder(order), ...patches])
          return
        } catch (error) {
          if (attempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) continue
          if (error instanceof Error && error.message.includes('deleted_account_payment')) {
            await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
            return
          }
          throw error
        }
      }

      const currentCheckedMs = normalizeEpochMs(order.subscription_checked) ?? 0
      const shouldAdvanceState = eventAtMs > currentCheckedMs

      // Stage A (monotonic state), objective period fact persistence, and Stage B (window & entitlement
      // reconciliation) are strictly orthogonal: an earlier event never rolls back newer state, never
      // activates an ended order, and never touches resolved pendings (preserving R6-3).
      // R8-1 / R8-2 / R9-1 / R9-2:
      // - Persist validated non-conflicting same-subscription periods using business-timestamp LWW (`observed_at`).
      // - If an already-recorded, unrefunded, unwindowed `starter_charges` row (strictly excluding pending/resolved
      //   renewals!) matches `eventPeriod.cycle` and overlaps an existing active service window while ended,
      //   immediately record an idempotent `overlapping_period_review` for that charge's original event_ref and
      //   do NOT persist the conflicting period as an automatic fulfillment source.
      if (!shouldAdvanceState && (!eventPeriod || order.subscription_status === 'ended')) {
        const latePeriodStatements: Statement[] = []
        let lateEventExtraDetails: Record<string, unknown> | undefined
        let lateDeletedPendingOverlap: PendingOverlapRevision | null = null
        let lateGuardSubRef: string | null = null
        if (eventPeriod && order.subscription_status === 'ended') {
          const targetSubRef = order.subscription_ref ?? checkedSubscriptionRef
          if (checkedSubscriptionRef === targetSubRef) {
            lateGuardSubRef = targetSubRef
            const [storedPeriod, cycleCharges, allWindows, batchByChargeId, unresolvedOverlapPaymentRefs] = await Promise.all([
              sql(db, `SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details
                FROM starter_subscription_periods
               WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?`,
              order.id, targetSubRef, eventPeriod.cycle).first<StoredPeriodRow>(),
              sql(db, `SELECT c.id, c.payment_ref, c.cycle_ref, c.period_start, c.period_end, c.subscription_ref, c.refunded
                FROM starter_charges c
                WHERE c.order_id = ?
                  AND c.subscription_ref = ?
                  AND c.cycle_ref = ?
                ORDER BY c.rowid ASC`,
              order.id, targetSubRef, eventPeriod.cycle).all<ExistingChargeRow>(),
              sql(db, `SELECT charge_id, cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows
                WHERE order_id = ?`, order.id).all<ServiceWindowRow>(),
              loadBatchUsageByOrder(db, order.id),
              loadUnresolvedOverlapPaymentRefs(db, provider, environment, order.id),
            ])

            if (storedPeriod?.conflict_event_ref) {
              const conflictDetails = parsePeriodConflictDetails(storedPeriod.conflict_details)
              const conflictObservedAtMs = normalizeEpochMs(conflictDetails?.observed_at ?? storedPeriod.observed_at) ?? 0
              const resolvedSameMsBounds = await loadResolvedSameMsBounds(db, {
                orderId: order.id,
                subscriptionRef: targetSubRef,
                cycleRef: eventPeriod.cycle,
                observedAt: conflictObservedAtMs,
              })
              const newerPatch = buildDisputedNewerEventPatch({
                db,
                orderId: order.id,
                subscriptionRef: targetSubRef,
                eventId,
                eventAtMs,
                storedPeriod,
                incoming: eventPeriod,
                resolvedSameMsBounds,
              })
              if (newerPatch.extraDetails) lateEventExtraDetails = newerPatch.extraDetails
              latePeriodStatements.push(...newerPatch.statements)
            } else {
              const liveGate = await evaluateLivePeriodGate({
                db,
                provider,
                environment,
                orderId: order.id,
                subscriptionRef: targetSubRef,
                storedPeriod,
                eventPeriod,
                eventAtMs,
                cycleCharges: cycleCharges.results,
                allWindows: allWindows.results,
                batchByChargeId,
                unresolvedOverlapPaymentRefs,
              })
              if (liveGate.kind === 'resolved_same_ms_duplicate') {
                lateEventExtraDetails = {
                  resolved_same_ms_duplicate: true,
                  resolved_observed_at: eventAtMs,
                }
              } else if (liveGate.kind === 'skip_pending_overlap') {
                // Late or identical-bounds event relative to an unresolved pending overlap revision.
              } else if (liveGate.kind === 'promote_pending_overlap') {
                lateDeletedPendingOverlap = liveGate.pendingOverlap
                const conflictPatch = await buildSameMsConflictPatch({
                  db,
                  provider,
                  environment,
                  orderId: order.id,
                  subscriptionRef: targetSubRef,
                  eventId,
                  eventAtMs,
                  storedPeriod,
                  incoming: eventPeriod,
                  resolvedSameMsBounds: liveGate.resolvedSameMsBounds,
                  pendingOverlap: liveGate.pendingOverlap,
                  requireEnded: true,
                })
                lateEventExtraDetails = conflictPatch.extraDetails
                latePeriodStatements.push(...conflictPatch.statements)
              } else {
                const supersededOverlap = liveGate.kind === 'normal' ? liveGate.supersededPendingOverlap : null
                const resolvedBoundsForConflict = liveGate.kind === 'normal' ? liveGate.resolvedSameMsBounds : []
                const decision = selectAuthoritativePeriod(storedPeriod, eventPeriod, eventAtMs)
                const lateAppliedAt = now()
                if (decision?.kind === 'conflict' && storedPeriod) {
                  const conflictPatch = await buildSameMsConflictPatch({
                    db,
                    provider,
                    environment,
                    orderId: order.id,
                    subscriptionRef: targetSubRef,
                    eventId,
                    eventAtMs,
                    storedPeriod,
                    incoming: eventPeriod,
                    resolvedSameMsBounds: resolvedBoundsForConflict,
                  })
                  lateEventExtraDetails = conflictPatch.extraDetails
                  latePeriodStatements.push(...conflictPatch.statements)
                } else if (decision?.kind === 'selected') {
                  const revisionDecision = evaluateSameCycleRevision({
                    storedPeriod,
                    incoming: eventPeriod,
                    incomingAtMs: eventAtMs,
                    cycleCharges: cycleCharges.results,
                    allWindows: allWindows.results,
                    batchByChargeId,
                    unresolvedOverlapPaymentRefs,
                  })
                  if (revisionDecision.kind === 'sync') {
                    if (supersededOverlap) {
                      lateDeletedPendingOverlap = supersededOverlap
                      latePeriodStatements.push(
                        deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
                      )
                    }
                    latePeriodStatements.push(
                      ...buildSameCycleSyncStatements(db, {
                        orderId: order.id,
                        subscriptionRef: targetSubRef,
                        cycle: eventPeriod.cycle,
                        chargeId: revisionDecision.chargeId,
                        hasBatch: revisionDecision.hasBatch,
                        starts: revisionDecision.newStarts,
                        expires: revisionDecision.newExpires,
                        observedAtMs: revisionDecision.observedAtMs,
                        sourceEventRef: eventId,
                        requireEnded: true,
                      }),
                    )
                  } else if (revisionDecision.kind === 'restricted_review') {
                    if (supersededOverlap && revisionDecision.reason === 'overlapping') {
                      lateDeletedPendingOverlap = supersededOverlap
                      latePeriodStatements.push(
                        deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
                      )
                    }
                    lateEventExtraDetails = buildDeferredOverlapRevisionDetails({
                      reason: revisionDecision.reason,
                      subscriptionRef: targetSubRef,
                      cycleRef: eventPeriod.cycle,
                      observedAt: eventAtMs,
                      chargeId: revisionDecision.chargeId,
                      oldStarts: revisionDecision.oldStarts,
                      oldExpires: revisionDecision.oldExpires,
                      newStarts: revisionDecision.newStarts,
                      newExpires: revisionDecision.newExpires,
                      eventRef: eventId,
                    })
                    latePeriodStatements.push(review('period_revision_review', order.id))
                  } else {
                    const windowedIds = new Set(allWindows.results.map(w => w.charge_id))
                    const activeWindows = allWindows.results.filter(w => w.status === 'active')
                    const unwindowedCharges = cycleCharges.results.filter(c => c.refunded === 0 && !windowedIds.has(c.id))
                    const overlappingCharges: ExistingChargeRow[] = []
                    for (const charge of unwindowedCharges) {
                      const starts = charge.period_start ?? decision.period.starts
                      const expires = charge.period_end ?? decision.period.expires
                      if (expires <= starts) continue
                      const overlaps = activeWindows.some(
                        w => w.cycle_ref !== charge.cycle_ref && starts < w.expires_at && w.starts_at < expires,
                      )
                      if (overlaps) overlappingCharges.push(charge)
                    }

                    if (overlappingCharges.length > 0) {
                      for (const charge of overlappingCharges) {
                        const conflictEventRef = await resolveConflictEventRef(db, provider, environment, charge.payment_ref)
                        latePeriodStatements.push(
                          sql(db, `INSERT OR IGNORE INTO starter_billing_reviews VALUES (?, ?, ?, ?, 'overlapping_period_review', ?)`,
                            provider, environment, conflictEventRef, order.id, lateAppliedAt),
                        )
                      }
                    } else {
                      const overlapsOtherActive = activeWindows.some(
                        w => w.cycle_ref !== eventPeriod.cycle && eventPeriod.starts < w.expires_at && w.starts_at < eventPeriod.expires,
                      )
                      if (overlapsOtherActive && storedPeriod && eventAtMs > (normalizeEpochMs(storedPeriod.observed_at) ?? 0)) {
                        if (supersededOverlap) {
                          lateDeletedPendingOverlap = supersededOverlap
                          latePeriodStatements.push(
                            deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
                          )
                        }
                        lateEventExtraDetails = buildDeferredOverlapRevisionDetails({
                          reason: 'overlapping',
                          subscriptionRef: targetSubRef,
                          cycleRef: eventPeriod.cycle,
                          observedAt: eventAtMs,
                          chargeId: null,
                          oldStarts: storedPeriod.starts,
                          oldExpires: storedPeriod.expires,
                          newStarts: eventPeriod.starts,
                          newExpires: eventPeriod.expires,
                          eventRef: eventId,
                        })
                        latePeriodStatements.push(review('period_revision_review', order.id))
                      } else {
                        if (supersededOverlap) {
                          lateDeletedPendingOverlap = supersededOverlap
                          latePeriodStatements.push(
                            deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
                          )
                        }
                        latePeriodStatements.push(
                          upsertSubscriptionPeriodStatement(db, {
                            orderId: order.id,
                            subscriptionRef: targetSubRef,
                            cycle: eventPeriod.cycle,
                            starts: eventPeriod.starts,
                            expires: eventPeriod.expires,
                            observedAtMs: eventAtMs,
                            sourceEventRef: eventId,
                            requireEnded: true,
                          }),
                        )
                      }
                    }
                  }
                }
              }
            }
          }
        }
        const lateCasStatement = lateDeletedPendingOverlap
          ? buildGuardedOrderCasStatement(db, {
              orderId: order.id,
              expectedRevision: Number(order.revision ?? 0),
              requireUnresolvedPendingOverlap: {
                provider,
                environment,
                eventRef: lateDeletedPendingOverlap.eventRef,
                reviewReason: lateDeletedPendingOverlap.reviewReason,
              },
              requireUnlockedCycle: eventPeriod && lateGuardSubRef
                ? {
                    provider,
                    environment,
                    subscriptionRef: lateGuardSubRef,
                    cycleRef: eventPeriod.cycle,
                  }
                : null,
            })
          : casOrder(order)
        try {
          await commitEventBatch([...claimEvent(order.id, lateEventExtraDetails), lateCasStatement, ...latePeriodStatements])
          return
        } catch (error) {
          if (attempt < MAX_CAS_RETRIES - 1 && (isOrderRevisionConflictError(error) || isBatchInUseCannotReviseError(error))) continue
          throw error
        }
      }

      const effectiveStatus = shouldAdvanceState ? event.state : (order.subscription_status ?? 'active')
      const willBeActive = effectiveStatus !== 'paused' && effectiveStatus !== 'ended'
      const targetSubRef = shouldAdvanceState ? checkedSubscriptionRef : (order.subscription_ref ?? checkedSubscriptionRef)

      const [allCharges, allWindows, existingPeriods, pendingRenewals, unresolvedOverlapPaymentRefs, batchByChargeId] = await Promise.all([
        sql(db, `SELECT id, payment_ref, cycle_ref, period_start, period_end, subscription_ref, refunded
          FROM starter_charges WHERE order_id = ? ORDER BY rowid ASC`, order.id)
          .all<ExistingChargeRow>(),
        sql(db, `SELECT charge_id, cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows
          WHERE order_id = ?`, order.id)
          .all<ServiceWindowRow>(),
        sql(db, `SELECT cycle_ref, starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details
          FROM starter_subscription_periods
         WHERE order_id = ? AND subscription_ref = ?`, order.id, targetSubRef)
          .all<{
            cycle_ref: string
            starts: number
            expires: number
            observed_at: number
            source_event_ref: string | null
            conflict_event_ref: string | null
            conflict_details: string | null
          }>(),
        shouldAdvanceState && event.state === 'active'
          ? sql(db, `SELECT * FROM starter_pending_renewals
              WHERE order_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC`, order.id)
              .all<PendingRenewalRow>()
          : Promise.resolve({ results: [] as PendingRenewalRow[] }),
        loadUnresolvedOverlapPaymentRefs(db, provider, environment, order.id),
        loadBatchUsageByOrder(db, order.id),
      ])

      const periodByCycle = new Map<string, StoredPeriodRow>(
        existingPeriods.results.map(p => [
          p.cycle_ref,
          {
            starts: p.starts,
            expires: p.expires,
            observed_at: p.observed_at,
            source_event_ref: p.source_event_ref,
            conflict_event_ref: p.conflict_event_ref,
            conflict_details: p.conflict_details,
          },
        ]),
      )
      const unresolvedConflictCycles = new Set<string>(
        existingPeriods.results.filter(p => p.conflict_event_ref !== null).map(p => p.cycle_ref),
      )
      const storedEventPeriod = eventPeriod ? periodByCycle.get(eventPeriod.cycle) : undefined
      const eventCycleCharges = eventPeriod
        ? allCharges.results.filter(c => c.subscription_ref === targetSubRef && c.cycle_ref === eventPeriod.cycle)
        : []
      const liveGate: LivePeriodGateResult = eventPeriod && !storedEventPeriod?.conflict_event_ref
        ? await evaluateLivePeriodGate({
            db,
            provider,
            environment,
            orderId: order.id,
            subscriptionRef: targetSubRef,
            storedPeriod: storedEventPeriod,
            eventPeriod,
            eventAtMs,
            cycleCharges: eventCycleCharges,
            allWindows: allWindows.results,
            batchByChargeId,
            unresolvedOverlapPaymentRefs,
          })
        : { kind: 'normal', resolvedSameMsBounds: [], supersededPendingOverlap: null }

      const reconcileConflictCycles = liveGate.kind === 'promote_pending_overlap' && eventPeriod
        ? new Set([...unresolvedConflictCycles, eventPeriod.cycle])
        : unresolvedConflictCycles
      const reconcileEventPeriod = liveGate.kind === 'normal' ? eventPeriod : null

      const reconciliation = reconcileSubscriptionFulfillment({
        order,
        targetSubRef,
        allCharges: allCharges.results,
        allWindows: allWindows.results,
        periodByCycle,
        eventPeriod: reconcileEventPeriod,
        eventAtMs,
        pendingRenewals: pendingRenewals.results,
        unresolvedOverlapPaymentRefs,
        unresolvedConflictCycles: reconcileConflictCycles,
        willBeActive,
      })

      // Step 1: Resolve/isolate/claim pending renewals BEFORE activating starter_orders so
      // starter_guard_activate_unconsumed_pending aborts & retries if another pending raced in.
      const preActivationPatches: Statement[] = []
      const postActivationPatches: Statement[] = []
      const appliedAt = now()

      for (const pending of reconciliation.resolvedDuplicatePendings) {
        preActivationPatches.push(
          sql(db, `UPDATE starter_pending_renewals SET status = 'resolved', claimed_event_ref = ?, resolved_at = ?
            WHERE id = ? AND status = 'pending'`, eventId, appliedAt, pending.id),
        )
        postActivationPatches.push(
          sql(db, `DELETE FROM starter_billing_reviews
            WHERE provider = ? AND environment = ? AND event_ref = ? AND reason = 'pending_renewal_confirmation'
              AND EXISTS (SELECT 1 FROM starter_pending_renewals WHERE id = ? AND status = 'resolved' AND claimed_event_ref = ?)
              AND ${NO_EXCEPTION_RESOLUTION_GUARD_SQL}`,
          pending.provider, pending.environment, pending.event_ref, pending.id, eventId),
        )
      }

      for (const { pending, reason } of reconciliation.conflictingPendings) {
        const fallbackConflictRef = reason === 'overlapping_period_review'
          ? `overlap:${pending.payment_ref}`
          : `review:${reason}:${pending.payment_ref}`
        preActivationPatches.push(
          sql(db, `UPDATE starter_pending_renewals SET status = 'review', claimed_event_ref = ?, resolved_at = ?
            WHERE id = ? AND status = 'pending'
              AND EXISTS (SELECT 1 FROM starter_orders WHERE id = ? AND (${NORMALIZED_CHECKED_MS_SQL}) < ?)`,
          eventId, appliedAt, pending.id, order.id, eventAtMs),
          // R6-3 & R16-2: Write conflict review ONLY when THIS eventId actually claimed and moved the
          // pending row to 'review'. If a legacy DB already has a resolution for `pending.event_ref`,
          // preserve that row untouched and open a fresh unresolved exception row under `fallbackConflictRef`.
          sql(db, `INSERT INTO starter_billing_reviews(provider, environment, event_ref, order_id, reason, created)
            SELECT ?, ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM starter_pending_renewals
                WHERE id = ? AND status = 'review' AND claimed_event_ref = ?
             )
               AND NOT EXISTS (
                 SELECT 1 FROM starter_review_resolutions rr
                  WHERE rr.kind = 'exception'
                    AND rr.provider = ?
                    AND rr.environment = ?
                    AND rr.ref = ?
               )
            ON CONFLICT(provider, environment, event_ref) DO UPDATE SET reason = excluded.reason`,
          pending.provider, pending.environment, pending.event_ref, order.id, reason, appliedAt,
          pending.id, eventId, pending.provider, pending.environment, pending.event_ref),
          sql(db, `INSERT OR IGNORE INTO starter_billing_reviews(provider, environment, event_ref, order_id, reason, created)
            SELECT ?, ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM starter_pending_renewals
                WHERE id = ? AND status = 'review' AND claimed_event_ref = ?
             )
               AND EXISTS (
                 SELECT 1 FROM starter_review_resolutions rr
                  WHERE rr.kind = 'exception'
                    AND rr.provider = ?
                    AND rr.environment = ?
                    AND rr.ref = ?
               )`,
          pending.provider, pending.environment, fallbackConflictRef, order.id, reason, appliedAt,
          pending.id, eventId, pending.provider, pending.environment, pending.event_ref),
        )
      }

      for (const item of reconciliation.acceptedPendings) {
        const { pending, meta, subRef } = item
        // Step 1: Claim pending with claimed_event_ref = eventId (charge insertion happens in Step 3 AFTER order is active).
        preActivationPatches.push(
          sql(db, `UPDATE starter_pending_renewals SET status = 'applied', claimed_event_ref = ?, resolved_at = ?
            WHERE id = ? AND status = 'pending'
              AND EXISTS (SELECT 1 FROM starter_orders WHERE id = ? AND (${NORMALIZED_CHECKED_MS_SQL}) < ?)`,
          eventId, appliedAt, pending.id, order.id, eventAtMs),
        )
        // Step 3: Insert charge ONLY for the pending row actually claimed by THIS eventId (after order is 'active').
        postActivationPatches.push(
          sql(db, `INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref,
            minor_amount, currency, period_start, period_end, feature, units, subscription_ref)
            SELECT ?, o.id, o.provider, o.environment, pr.payment_ref, pr.cycle_ref,
              pr.amount_minor, o.currency, pr.starts_at, pr.expires_at, ?, pr.credits, ?
              FROM starter_orders o
              JOIN starter_pending_renewals pr ON pr.order_id = o.id
             WHERE o.id = ?
               AND pr.id = ?
               AND pr.status = 'applied'
               AND pr.claimed_event_ref = ?`,
          crypto.randomUUID(), meta.feature ?? order.feature, subRef, order.id, pending.id, eventId),
          sql(db, `UPDATE starter_orders SET status = 'paid'
            WHERE id = ? AND status <> 'refunded'
              AND EXISTS (SELECT 1 FROM starter_pending_renewals WHERE id = ? AND status = 'applied' AND claimed_event_ref = ?)
              AND EXISTS (SELECT 1 FROM starter_charges WHERE order_id = ? AND payment_ref = ?)`,
          order.id, pending.id, eventId, order.id, pending.payment_ref),
          sql(db, `DELETE FROM starter_billing_reviews
            WHERE provider = ? AND environment = ? AND event_ref = ? AND reason = 'pending_renewal_confirmation'
              AND EXISTS (SELECT 1 FROM starter_pending_renewals WHERE id = ? AND status = 'applied' AND claimed_event_ref = ?)
              AND ${NO_EXCEPTION_RESOLUTION_GUARD_SQL}`,
          pending.provider, pending.environment, pending.event_ref, pending.id, eventId),
        )
        if (policy.afterPaymentStatements) {
          const synthEvent: ChargePaymentEvent = {
            type: 'payment',
            order: { id: order.id },
            payment: pending.payment_ref,
            cycle: pending.cycle_ref,
            customer: meta.customer ?? undefined,
            subscription: subRef ?? undefined,
            product: order.product_ref,
            portalLoginHash: meta.portalLoginHash ?? undefined,
            currency: pending.currency,
            amount: pending.amount_minor,
            list: pending.amount_minor,
            due: pending.amount_minor,
            starts: pending.starts_at ?? undefined,
            expires: pending.expires_at ?? undefined,
          }
          postActivationPatches.push(...policy.afterPaymentStatements(db, synthEvent, order, pending.payment_ref))
        }
      }

      // Step 2: Advance starter_orders monotonically ONLY when eventAtMs > currentCheckedMs.
      const stateAdvanceStatements: Statement[] = shouldAdvanceState
        ? [
            sql(db, `UPDATE starter_orders SET subscription_ref = ?,
              customer_ref = COALESCE(customer_ref, ?), subscription_status = ?, subscription_checked = ?,
              subscription_checked_event_ref = ?
              WHERE id = ? AND (${NORMALIZED_CHECKED_MS_SQL}) < ?
                AND (subscription_ref IS NULL OR subscription_ref = ? OR (subscription_ref = ? AND ? = 1))
                AND (customer_ref IS NULL OR ? IS NULL OR customer_ref = ?)`, checkedSubscriptionRef,
            event.customer ?? null, event.state, eventAtMs, eventId, order.id, eventAtMs, event.subscription, order.subscription_ref,
            Number(replacement), event.customer ?? null, event.customer ?? null),
          ]
        : []

      // Stage B: Record non-overlapping period with business-timestamp LWW, atomically synchronize safe
      // same-cycle revisions across period + window + batch (R10-1), and freeze same-ms period conflicts (R10-2).
      const periodStatements: Statement[] = []
      let eventExtraDetails: Record<string, unknown> | undefined
      let deletedPendingOverlap: PendingOverlapRevision | null = null
      if (eventPeriod) {
        if (storedEventPeriod?.conflict_event_ref) {
          // Unresolved cycle conflict remains frozen until resolved explicitly via resolvePeriodConflict(),
          // while strictly newer or unknown same-ms validated notifications are queued in arrival order (R11-4 / R14-1).
          const conflictDetails = parsePeriodConflictDetails(storedEventPeriod.conflict_details)
          const conflictObservedAtMs = normalizeEpochMs(conflictDetails?.observed_at ?? storedEventPeriod.observed_at) ?? 0
          const resolvedSameMsBounds = await loadResolvedSameMsBounds(db, {
            orderId: order.id,
            subscriptionRef: targetSubRef,
            cycleRef: eventPeriod.cycle,
            observedAt: conflictObservedAtMs,
          })
          const newerPatch = buildDisputedNewerEventPatch({
            db,
            orderId: order.id,
            subscriptionRef: targetSubRef,
            eventId,
            eventAtMs,
            storedPeriod: storedEventPeriod,
            incoming: eventPeriod,
            resolvedSameMsBounds,
          })
          if (newerPatch.extraDetails) eventExtraDetails = newerPatch.extraDetails
          periodStatements.push(...newerPatch.statements)
        } else if (liveGate.kind === 'resolved_same_ms_duplicate') {
          eventExtraDetails = {
            resolved_same_ms_duplicate: true,
            resolved_observed_at: eventAtMs,
          }
        } else if (liveGate.kind === 'skip_pending_overlap') {
          // Late or identical-bounds event relative to an unresolved pending overlap revision.
        } else if (liveGate.kind === 'promote_pending_overlap') {
          deletedPendingOverlap = liveGate.pendingOverlap
          const conflictPatch = await buildSameMsConflictPatch({
            db,
            provider,
            environment,
            orderId: order.id,
            subscriptionRef: targetSubRef,
            eventId,
            eventAtMs,
            storedPeriod: storedEventPeriod,
            incoming: eventPeriod,
            resolvedSameMsBounds: liveGate.resolvedSameMsBounds,
            pendingOverlap: liveGate.pendingOverlap,
          })
          eventExtraDetails = conflictPatch.extraDetails
          periodStatements.push(...conflictPatch.statements)
        } else if (reconciliation.eventPeriodSameMsConflict && storedEventPeriod) {
          const conflictPatch = await buildSameMsConflictPatch({
            db,
            provider,
            environment,
            orderId: order.id,
            subscriptionRef: targetSubRef,
            eventId,
            eventAtMs,
            storedPeriod: storedEventPeriod,
            incoming: eventPeriod,
            resolvedSameMsBounds: liveGate.kind === 'normal' ? liveGate.resolvedSameMsBounds : [],
          })
          eventExtraDetails = conflictPatch.extraDetails
          periodStatements.push(...conflictPatch.statements)
        } else {
          const supersededOverlap = liveGate.kind === 'normal' ? liveGate.supersededPendingOverlap : null
          const revisionDecision = evaluateSameCycleRevision({
            storedPeriod: storedEventPeriod,
            incoming: eventPeriod,
            incomingAtMs: eventAtMs,
            cycleCharges: eventCycleCharges,
            allWindows: allWindows.results,
            batchByChargeId,
            unresolvedOverlapPaymentRefs,
          })
          if (revisionDecision.kind === 'sync') {
            if (supersededOverlap) {
              deletedPendingOverlap = supersededOverlap
              periodStatements.push(
                deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
              )
            }
            periodStatements.push(
              ...buildSameCycleSyncStatements(db, {
                orderId: order.id,
                subscriptionRef: targetSubRef,
                cycle: eventPeriod.cycle,
                chargeId: revisionDecision.chargeId,
                hasBatch: revisionDecision.hasBatch,
                starts: revisionDecision.newStarts,
                expires: revisionDecision.newExpires,
                observedAtMs: revisionDecision.observedAtMs,
                sourceEventRef: eventId,
                requireEnded: false,
              }),
            )
          } else if (revisionDecision.kind === 'restricted_review') {
            if (supersededOverlap && revisionDecision.reason === 'overlapping') {
              deletedPendingOverlap = supersededOverlap
              periodStatements.push(
                deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
              )
            }
            eventExtraDetails = buildDeferredOverlapRevisionDetails({
              reason: revisionDecision.reason,
              subscriptionRef: targetSubRef,
              cycleRef: eventPeriod.cycle,
              observedAt: eventAtMs,
              chargeId: revisionDecision.chargeId,
              oldStarts: revisionDecision.oldStarts,
              oldExpires: revisionDecision.oldExpires,
              newStarts: revisionDecision.newStarts,
              newExpires: revisionDecision.newExpires,
              eventRef: eventId,
            })
            periodStatements.push(review('period_revision_review', order.id))
          } else if (reconciliation.eventPeriodOverlaps) {
            if (supersededOverlap) {
              deletedPendingOverlap = supersededOverlap
              periodStatements.push(
                deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
              )
            }
            if (!reconciliation.eventPeriodConflictHandledByItem) {
              if (storedEventPeriod && eventAtMs > (normalizeEpochMs(storedEventPeriod.observed_at) ?? 0)) {
                eventExtraDetails = buildDeferredOverlapRevisionDetails({
                  reason: 'overlapping',
                  subscriptionRef: targetSubRef,
                  cycleRef: eventPeriod.cycle,
                  observedAt: eventAtMs,
                  chargeId: null,
                  oldStarts: storedEventPeriod.starts,
                  oldExpires: storedEventPeriod.expires,
                  newStarts: eventPeriod.starts,
                  newExpires: eventPeriod.expires,
                  eventRef: eventId,
                })
                periodStatements.push(review('period_revision_review', order.id))
              } else if (!storedEventPeriod) {
                eventExtraDetails = buildDeferredOverlapRevisionDetails({
                  reason: 'overlapping',
                  subscriptionRef: targetSubRef,
                  cycleRef: eventPeriod.cycle,
                  observedAt: eventAtMs,
                  chargeId: null,
                  oldStarts: null,
                  oldExpires: null,
                  newStarts: eventPeriod.starts,
                  newExpires: eventPeriod.expires,
                  eventRef: eventId,
                })
                periodStatements.push(review('overlapping_period_review', order.id))
              } else {
                periodStatements.push(review('overlapping_period_review', order.id))
              }
            }
          } else {
            if (supersededOverlap) {
              deletedPendingOverlap = supersededOverlap
              periodStatements.push(
                deletePendingOverlapReviewStatement(db, provider, environment, supersededOverlap),
              )
            }
            periodStatements.push(
              upsertSubscriptionPeriodStatement(db, {
                orderId: order.id,
                subscriptionRef: targetSubRef,
                cycle: eventPeriod.cycle,
                starts: eventPeriod.starts,
                expires: eventPeriod.expires,
                observedAtMs: eventAtMs,
                sourceEventRef: eventId,
                requireEnded: false,
              }),
            )
          }
        }
      }

      const conflictReviewStatements: Statement[] = []
      for (const conflict of reconciliation.conflictingExistingCharges) {
        const conflictEventRef = await resolveConflictEventRef(db, provider, environment, conflict.paymentRef)
        conflictReviewStatements.push(
          sql(db, `INSERT OR IGNORE INTO starter_billing_reviews VALUES (?, ?, ?, ?, 'overlapping_period_review', ?)`,
            provider, environment, conflictEventRef, order.id, appliedAt),
        )
      }

      const windowStatements: Statement[] = []
      if (willBeActive) {
        for (const approved of reconciliation.approvedExistingChargeWindows) {
          windowStatements.push(
            sql(db, `INSERT OR IGNORE INTO starter_active_service_windows(
                id, order_id, charge_id, cycle_ref, starts_at, expires_at, status, created_at
              )
              SELECT c.id, c.order_id, c.id, c.cycle_ref, ?, ?, 'active', unixepoch()
                FROM starter_charges c
                JOIN starter_orders o ON o.id = c.order_id
                LEFT JOIN starter_subscription_periods p
                  ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
               WHERE c.id = ? AND o.id = ? AND o.kind = 'subscription' AND c.refunded = 0
                 AND c.subscription_ref = o.subscription_ref
                 AND COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
                 AND p.conflict_event_ref IS NULL`,
            approved.starts, approved.expires, approved.chargeId, order.id),
          )
        }
        for (const item of reconciliation.acceptedPendings) {
          if (!item.window) continue
          windowStatements.push(
            sql(db, `INSERT OR IGNORE INTO starter_active_service_windows(
                id, order_id, charge_id, cycle_ref, starts_at, expires_at, status, created_at
              )
              SELECT c.id, c.order_id, c.id, c.cycle_ref, ?, ?, 'active', unixepoch()
                FROM starter_charges c
                JOIN starter_orders o ON o.id = c.order_id
                JOIN starter_pending_renewals pr ON pr.order_id = o.id AND pr.payment_ref = c.payment_ref
                LEFT JOIN starter_subscription_periods p
                  ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
               WHERE pr.id = ? AND pr.status = 'applied' AND pr.claimed_event_ref = ?
                 AND o.id = ? AND o.kind = 'subscription' AND c.refunded = 0
                 AND c.subscription_ref = o.subscription_ref
                 AND COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
                 AND p.conflict_event_ref IS NULL`,
            item.window.starts, item.window.expires, item.pending.id, eventId, order.id),
          )
        }
      }

      const mainCasStatement = deletedPendingOverlap
        ? buildGuardedOrderCasStatement(db, {
            orderId: order.id,
            expectedRevision: Number(order.revision ?? 0),
            requireUnresolvedPendingOverlap: {
              provider,
              environment,
              eventRef: deletedPendingOverlap.eventRef,
              reviewReason: deletedPendingOverlap.reviewReason,
            },
            requireUnlockedCycle: eventPeriod
              ? {
                  provider,
                  environment,
                  subscriptionRef: targetSubRef,
                  cycleRef: eventPeriod.cycle,
                }
              : null,
          })
        : casOrder(order)

      try {
        await commitEventBatch([
          ...claimEvent(order.id, eventExtraDetails),
          mainCasStatement,
          ...preActivationPatches,
          ...stateAdvanceStatements,
          ...postActivationPatches,
          ...periodStatements,
          ...conflictReviewStatements,
          ...aggregate(db, order.id),
          ...windowStatements,
          ...(willBeActive ? [grant(db, order.id)] : []),
        ])
        return
      } catch (error) {
        if (attempt < MAX_CAS_RETRIES - 1 && (isOrderRevisionConflictError(error) || isBatchInUseCannotReviseError(error))) {
          continue
        }
        if (error instanceof Error && error.message.includes('pending_renewal_unconsumed') && attempt < MAX_CAS_RETRIES - 1) {
          continue
        }
        if (error instanceof Error && error.message.includes('deleted_account_payment')) {
          await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
          return
        }
        if (error instanceof Error && /UNIQUE constraint failed.*starter_charges/i.test(error.message)) {
          const allMatch = reconciliation.acceptedPendings.length > 0 && (await Promise.all(
            reconciliation.acceptedPendings.map(async item => {
              const existing = await sql(db, `SELECT order_id, payment_ref, minor_amount, currency, cycle_ref
                FROM starter_charges WHERE provider = ? AND environment = ? AND payment_ref = ?`,
              provider, environment, item.pending.payment_ref)
                .first<{ order_id: string; payment_ref: string; minor_amount: number; currency: string; cycle_ref: string }>()
              return Boolean(
                existing &&
                existing.order_id === item.pending.order_id &&
                existing.payment_ref === item.pending.payment_ref &&
                existing.minor_amount === item.pending.amount_minor &&
                existing.currency === item.pending.currency &&
                existing.cycle_ref === item.pending.cycle_ref,
              )
            }),
          )).every(Boolean)
          if (allMatch && attempt < MAX_CAS_RETRIES - 1) {
            continue
          }
          await commitEventBatch([...claimEvent(order.id), review('payment_or_cycle_conflict', order.id)])
          return
        }
        if (error instanceof Error && (error.message.includes('overlapping_service_period') || error.message.includes('overlapping_subscription_period'))) {
          if (attempt < MAX_CAS_RETRIES - 1) continue
          await commitEventBatch([
            ...claimEvent(order.id),
            ...stateAdvanceStatements,
            review('overlapping_period_review', order.id),
          ])
          return
        }
        throw error
      }
    }
    return
  }

  // Never auto-grant credits or activate entitlements for late/raced payments on a deleted personal account.
  if (await isDeletedPersonalAccount(db, order.account_id)) {
    await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
    return
  }

  // Mid-cycle proration invoices always route to manual review to prevent double-granting overlapping periods.
  if (event.proration !== undefined) {
    await commitEventBatch([...claimEvent(order.id), review('proration_requires_review', order.id)])
    return
  }

  const products = catalog(env).products
  const resolution = (policy.resolvePayment ?? defaultProviderPolicy.resolvePayment!)(event, order, products)
  const { changedProduct, mismatch, resolvedEvent } = resolution
  const effective = resolvedEvent ?? event
  if (!mismatch && policy.beforePaymentApply) {
    await policy.beforePaymentApply(db, effective, order, changedProduct)
  }

  const expectedList = changedProduct?.amount ?? order.minor_amount
  const discountAllowed = changedProduct ? Boolean(changedProduct.discount) : Boolean(order.allow_discount)
  const taxAmount = effective.taxAmount ?? 0
  const discountAmount = effective.discountAmount ?? 0
  const netAmount = effective.netAmount ?? (effective.due - taxAmount)
  const amountsConsistent =
    !effective.evidenceIncomplete &&
    price(effective.amount) &&
    price(effective.list) &&
    price(effective.due) &&
    price(taxAmount) &&
    price(discountAmount) &&
    price(netAmount) &&
    effective.list === expectedList &&
    effective.amount === effective.due &&
    netAmount + taxAmount === effective.due &&
    netAmount <= expectedList &&
    (effective.discountAmount === undefined || expectedList - discountAmount === netAmount)

  // Discount eligibility is strictly evaluated pre-tax so tax never masks an unauthorized discount.
  const discountApplied = Boolean(effective.hasDiscount) || discountAmount > 0 || netAmount < expectedList
  const unauthorizedDiscount = !discountAllowed && discountApplied

  if (mismatch || !amountsConsistent || unauthorizedDiscount ||
      effective.currency !== order.currency || (order.kind === 'subscription') !== Boolean(effective.subscription) ||
      (order.subscription_ref && effective.subscription && order.subscription_ref !== effective.subscription) ||
      (order.customer_ref && effective.customer && order.customer_ref !== effective.customer)) {
    await commitEventBatch([...claimEvent(order.id), review('payment_details_mismatch', order.id)])
    return
  }

  const subscription = effective.subscription ? checkedRef(effective.subscription) : null
  const payment = checkedRef(effective.payment)
  const cycleRef = order.kind === 'subscription' ? checkedRef(effective.cycle) : 'one'
  const period = validPeriod(effective.starts, effective.expires)

  for (let paymentAttempt = 0; paymentAttempt < MAX_CAS_RETRIES; paymentAttempt++) {
    if (paymentAttempt > 0) {
      const refreshed = await findOrder(order.id)
      if (!refreshed) return
      order = refreshed
      if (await isDeletedPersonalAccount(db, order.account_id)) {
        await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
        return
      }
      if ((order.subscription_ref && subscription && order.subscription_ref !== subscription) ||
          (order.customer_ref && effective.customer && order.customer_ref !== effective.customer)) {
        await commitEventBatch([...claimEvent(order.id), review('payment_details_mismatch', order.id)])
        return
      }
    }

    // Idempotent replay of an already-recorded charge or pending renewal must never create a new pending renewal.
    const existingCharge = await sql(db, `SELECT id FROM starter_charges
      WHERE provider = ? AND environment = ? AND payment_ref = ?`, provider, environment, payment).first<{ id: string }>()
    const existingPending = !existingCharge
      ? await sql(db, `SELECT id FROM starter_pending_renewals
          WHERE provider = ? AND environment = ? AND payment_ref = ?`, provider, environment, payment).first<{ id: string }>()
      : null
    if (existingPending) {
      await commitEventBatch(claimEvent(order.id))
      return
    }

    // B2: A brand-new positive payment arriving while subscription_status = 'ended' is held as a pending renewal
    // (blocking concurrent account deletion) until a validated 'active' event atomically applies it,
    // unless a matching confirmed full refund already arrived earlier (starter_early_refunds).
    // Recorded in unified Unix milliseconds (event.at if provided, else Date.now()).
    if (!existingCharge && order.kind === 'subscription' && order.subscription_status === 'ended') {
      const pendingPayload = JSON.stringify({
        customer: effective.customer ?? null,
        subscription,
        feature: changedProduct ? changedProduct.feature ?? null : order.feature,
        portalLoginHash: effective.portalLoginHash ?? null,
      })
      const pendingTimeMs = normalizeEpochMs(effective.at) ?? Date.now()
      const earlyRefund = await sql(db, `SELECT refund_ref, amount_minor, currency FROM starter_early_refunds
        WHERE provider = ? AND environment = ? AND payment_ref = ? AND matched_at IS NULL`,
      provider, environment, payment).first<{ refund_ref: string; amount_minor: number; currency: string }>()
      const matchesEarlyRefund = Boolean(
        earlyRefund && earlyRefund.amount_minor === effective.amount && earlyRefund.currency === effective.currency,
      )
      const pendingId = crypto.randomUUID()
      const resolvedNow = now()
      try {
        if (matchesEarlyRefund && earlyRefund) {
          await commitEventBatch([
            ...claimEvent(order.id),
            casOrder(order),
            sql(db, `INSERT INTO starter_pending_renewals(
                id, order_id, provider, environment, payment_ref, event_ref, cycle_ref,
                starts_at, expires_at, amount_minor, currency, credits, payload_json, status, created_at, resolved_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolved', ?, ?)`,
            pendingId, order.id, provider, environment, payment, eventId, cycleRef,
            period ? effective.starts! : null, period ? effective.expires! : null,
            effective.amount, effective.currency, changedProduct?.units ?? order.units, pendingPayload,
            pendingTimeMs, resolvedNow),
            sql(db, `UPDATE starter_early_refunds SET order_id = ?, matched_at = ?
              WHERE provider = ? AND environment = ? AND payment_ref = ? AND matched_at IS NULL`,
            order.id, resolvedNow, provider, environment, payment),
            sql(db, `UPDATE starter_refunds SET status = 'applied'
              WHERE provider = ? AND environment = ? AND refund_ref = ? AND full_confirmed = 1`,
            provider, environment, earlyRefund.refund_ref),
          ])
          return
        }
        await commitEventBatch([
          ...claimEvent(order.id),
          casOrder(order),
          sql(db, `INSERT INTO starter_pending_renewals(
              id, order_id, provider, environment, payment_ref, event_ref, cycle_ref,
              starts_at, expires_at, amount_minor, currency, credits, payload_json, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          pendingId, order.id, provider, environment, payment, eventId, cycleRef,
          period ? effective.starts! : null, period ? effective.expires! : null,
          effective.amount, effective.currency, changedProduct?.units ?? order.units, pendingPayload, pendingTimeMs),
          review('pending_renewal_confirmation', order.id),
        ])
        return
      } catch (error) {
        if (paymentAttempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) {
          continue
        }
        if (error instanceof Error && error.message.includes('deleted_account_payment')) {
          await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
          return
        }
        if (paymentAttempt < MAX_CAS_RETRIES - 1 && error instanceof Error &&
            (error.message.includes('early_refund_exists') || error.message.includes('order_not_ended'))) {
          continue
        }
        if (error instanceof Error && /UNIQUE constraint failed.*starter_pending_renewals/i.test(error.message)) {
          // Concurrent duplicate payment_ref raced to create the same pending renewal: read back and return idempotently.
          const concurrentPending = await sql(db, `SELECT id FROM starter_pending_renewals
            WHERE provider = ? AND environment = ? AND payment_ref = ?`, provider, environment, payment).first<{ id: string }>()
          if (concurrentPending) {
            await commitEventBatch(claimEvent(order.id))
            return
          }
        }
        throw error
      }
    }

    // Guard against overlapping subscription service periods across all active windows
    // (respecting unresolved overlap reviews, unresolved cycle period conflicts, and the single authoritative business-time period selector).
    let cycleHasUnresolvedPeriodConflict = false
    if (!existingCharge && order.kind === 'subscription' && subscription) {
      const unresolvedOverlapPaymentRefs = await loadUnresolvedOverlapPaymentRefs(db, provider, environment, order.id)
      if (unresolvedOverlapPaymentRefs.has(payment)) {
        try {
          await commitEventBatch([...claimEvent(order.id), casOrder(order)])
          return
        } catch (error) {
          if (paymentAttempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) continue
          throw error
        }
      }
      const storedPeriod = await sql(db, `SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details
        FROM starter_subscription_periods
       WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?`,
      order.id, subscription, cycleRef).first<StoredPeriodRow>()
      cycleHasUnresolvedPeriodConflict = Boolean(storedPeriod?.conflict_event_ref)
      if (!cycleHasUnresolvedPeriodConflict) {
        const periodDecision = period
          ? selectAuthoritativePeriod(null, { starts: effective.starts!, expires: effective.expires! }, effective.at ?? null)
          : selectAuthoritativePeriod(storedPeriod, null, null)
        const candidatePeriod = periodDecision?.kind === 'selected' ? periodDecision.period : null
        if (candidatePeriod && candidatePeriod.expires > candidatePeriod.starts) {
          const overlapping = await sql(db, `SELECT 1 FROM starter_active_service_windows
            WHERE order_id = ? AND status = 'active'
              AND starts_at < ? AND expires_at > ?
            LIMIT 1`, order.id, candidatePeriod.expires, candidatePeriod.starts).first()
          if (overlapping) {
            try {
              await commitEventBatch([...claimEvent(order.id), casOrder(order), review('overlapping_period_review', order.id)])
              return
            } catch (error) {
              if (paymentAttempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) continue
              throw error
            }
          }
        }
      }
    }

    const extraStatements = policy.afterPaymentStatements ? policy.afterPaymentStatements(db, effective, order, payment) : []
    try {
      await commitEventBatch([
        ...claimEvent(order.id),
        casOrder(order),
        sql(db, `UPDATE starter_orders SET subscription_ref = COALESCE(subscription_ref, ?), customer_ref = COALESCE(customer_ref, ?)
          WHERE id = ? AND (subscription_ref IS NULL OR subscription_ref = ?)
            AND (customer_ref IS NULL OR ? IS NULL OR customer_ref = ?)`,
        subscription, effective.customer ?? null, order.id, subscription, effective.customer ?? null, effective.customer ?? null),
        sql(db, `INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref,
          minor_amount, currency, period_start, period_end, feature, units, subscription_ref)
          SELECT ?, id, provider, environment, ?, ?, ?, currency, ?, ?, ?, ?, ?
            FROM starter_orders WHERE id = ? AND subscription_ref IS ?
              AND (customer_ref IS NULL OR ? IS NULL OR customer_ref = ?)
              AND NOT EXISTS (SELECT 1 FROM starter_charges ec WHERE ec.provider = ? AND ec.environment = ? AND ec.payment_ref = ?)
          ON CONFLICT DO NOTHING`,
        crypto.randomUUID(), payment, cycleRef, effective.amount,
        period ? effective.starts! : null, period ? effective.expires! : null, changedProduct ? changedProduct.feature ?? null : order.feature,
        changedProduct?.units ?? order.units, subscription, order.id, subscription, effective.customer ?? null, effective.customer ?? null,
        provider, environment, payment),
        sql(db, `INSERT OR IGNORE INTO starter_billing_reviews
          SELECT ?, ?, ?, ?, 'payment_or_cycle_conflict', ? WHERE NOT EXISTS (SELECT 1 FROM starter_charges
          WHERE order_id = ? AND payment_ref = ? AND minor_amount = ?)`,
        provider, environment, eventId, order.id, now(), order.id, payment, effective.amount),
        sql(db, `UPDATE starter_orders SET status = 'paid' WHERE id = ? AND status <> 'refunded'
          AND EXISTS (SELECT 1 FROM starter_charges WHERE order_id = ? AND payment_ref = ?)`, order.id, order.id, payment),
        ...extraStatements,
        ...aggregate(db, order.id),
        ...(cycleHasUnresolvedPeriodConflict ? [] : [insertActiveServiceWindowForPayment(db, order.id, payment)]),
        grant(db, order.id),
      ])
      return
    } catch (error) {
      if (paymentAttempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) {
        continue
      }
      if (error instanceof Error && error.message.includes('order_ended_during_payment') && paymentAttempt < MAX_CAS_RETRIES - 1) {
        // R5-1: Order transitioned to 'ended' after our pre-read; atomic batch rolled back cleanly.
        // Reload order and re-route through the pending_renewal path.
        continue
      }
      if (error instanceof Error && error.message.includes('deleted_account_payment')) {
        await commitEventBatch([...claimEvent(order.id), review('deleted_account_payment', order.id)])
        return
      }
      if (error instanceof Error && (error.message.includes('overlapping_service_period') || error.message.includes('overlapping_subscription_period'))) {
        if (paymentAttempt < MAX_CAS_RETRIES - 1) continue
        await commitEventBatch([...claimEvent(order.id), review('overlapping_period_review', order.id)])
        return
      }
      throw error
    }
  }
}

export interface ResolvePeriodConflictInput {
  orderId: string
  subscriptionRef: string
  cycleRef: string
  starts: number
  expires: number
  expectedConflictEventRef: string
  actor: string
  note: string
}

export interface AppliedNewerCandidateSummary {
  eventRef: string
  observedAt: number
  starts: number
  expires: number
}

export interface ResolvePeriodConflictResult {
  ok: true
  resolved: boolean
  idempotent: boolean
  orderId: string
  subscriptionRef: string
  cycleRef: string
  starts: number
  expires: number
  eventRef: string
  appliedStarts?: number
  appliedExpires?: number
  appliedNewerCandidate?: AppliedNewerCandidateSummary | null
}

async function findPriorPeriodConflictResolution(
  db: Database,
  orderId: string,
  subscriptionRef: string,
  cycleRef: string,
  expectedConflictEventRef: string,
): Promise<{
  starts: number
  expires: number
  appliedStarts?: number
  appliedExpires?: number
  appliedNewerCandidate?: AppliedNewerCandidateSummary | null
} | null> {
  const row = await sql(db, `SELECT detail FROM starter_admin_audit
    WHERE action = 'period_conflict_resolve'
      AND target_type = 'order'
      AND target_id = ?
      AND json_extract(detail, '$.eventRef') = ?
      AND json_extract(detail, '$.subscriptionRef') = ?
      AND json_extract(detail, '$.cycleRef') = ?
    ORDER BY created DESC, rowid DESC LIMIT 1`,
  orderId, expectedConflictEventRef, subscriptionRef, cycleRef).first<{ detail: string }>()
  if (!row?.detail) return null
  try {
    const parsed = JSON.parse(row.detail) as {
      starts?: number
      expires?: number
      appliedStarts?: number
      appliedExpires?: number
      appliedNewerCandidate?: AppliedNewerCandidateSummary | null
    }
    if (positive(parsed.starts) && positive(parsed.expires)) {
      return {
        starts: parsed.starts,
        expires: parsed.expires,
        appliedStarts: positive(parsed.appliedStarts) ? parsed.appliedStarts : undefined,
        appliedExpires: positive(parsed.appliedExpires) ? parsed.appliedExpires : undefined,
        appliedNewerCandidate: parsed.appliedNewerCandidate ?? null,
      }
    }
  } catch { /* malformed audit JSON */ }
  return null
}

/**
 * Atomically resolves a cycle-level same-millisecond period conflict (R10-2 / R11-1 / R11-3 / R11-4)
 * bound strictly to `expectedConflictEventRef` and an authorized candidate interval `[starts, expires)`,
 * writing the canonical exception resolution and audit entry, applying any strictly newer validated
 * period notification persisted during the conflict under deterministic business-time precedence, and
 * idempotently fulfilling or unfreezing the cycle's unrefunded charge under per-order `revision` CAS.
 */
export async function resolvePeriodConflict(
  db: Database,
  input: ResolvePeriodConflictInput,
): Promise<ResolvePeriodConflictResult> {
  const orderId = typeof input.orderId === 'string' ? input.orderId.trim() : ''
  const subscriptionRef = typeof input.subscriptionRef === 'string' ? input.subscriptionRef.trim() : ''
  const cycleRef = typeof input.cycleRef === 'string' ? input.cycleRef.trim() : ''
  const expectedConflictEventRef = typeof input.expectedConflictEventRef === 'string'
    ? input.expectedConflictEventRef.trim()
    : ''
  const actor = typeof input.actor === 'string' ? input.actor.trim() : ''
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  const { starts, expires } = input

  if (!expectedConflictEventRef || expectedConflictEventRef.length > 160 || /[\x00-\x1f\x7f]/.test(expectedConflictEventRef)) {
    throw new CommerceError('missing_expected_conflict_ref', 400)
  }

  if (
    !orderId || orderId.length > 128 ||
    !subscriptionRef || subscriptionRef.length > 160 ||
    !cycleRef || cycleRef.length > 160 ||
    !actor || actor.length > 128 || /[\x00-\x1f\x7f]/.test(actor) ||
    note.length < 2 || note.length > 200 || /[\x00-\x1f\x7f]/.test(note) ||
    !validPeriod(starts, expires)
  ) {
    throw new CommerceError('invalid_request', 400)
  }

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const order = await sql(db, 'SELECT * FROM starter_orders WHERE id = ?', orderId).first<Order>()
    if (order?.kind !== 'subscription') {
      throw new CommerceError('order_missing', 404)
    }
    if (await isDeletedPersonalAccount(db, order.account_id)) {
      throw new CommerceError('account_deleted', 409)
    }

    const periodRow = await sql(db, `SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details
      FROM starter_subscription_periods
     WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?`,
    order.id, subscriptionRef, cycleRef).first<StoredPeriodRow>()
    if (!periodRow) {
      throw new CommerceError('not_found', 404)
    }

    // R11-3: Strictly verify binding to expectedConflictEventRef.
    // If this cycle currently has no conflict OR has moved on to a newer distinct conflict,
    // return idempotent=true ONLY when audit history proves expectedConflictEventRef was already
    // resolved with the exact same (starts, expires) — never clearing a newer conflict!
    if (periodRow.conflict_event_ref !== expectedConflictEventRef) {
      const prior = await findPriorPeriodConflictResolution(
        db,
        order.id,
        subscriptionRef,
        cycleRef,
        expectedConflictEventRef,
      )
      if (prior && prior.starts === starts && prior.expires === expires) {
        return {
          ok: true,
          resolved: true,
          idempotent: true,
          orderId: order.id,
          subscriptionRef,
          cycleRef,
          starts,
          expires,
          eventRef: expectedConflictEventRef,
          appliedStarts: prior.appliedStarts ?? starts,
          appliedExpires: prior.appliedExpires ?? expires,
          appliedNewerCandidate: prior.appliedNewerCandidate ?? null,
        }
      }
      throw new CommerceError('conflict_ref_mismatch', 409)
    }

    const conflictDetails = parsePeriodConflictDetails(periodRow.conflict_details)
    if (!conflictDetails) {
      throw new CommerceError('invalid_period_candidate', 400)
    }

    let selectedSourceEventRef: string | null = null
    let matchedAuthorizedCandidate = false
    if (starts === conflictDetails.first_starts && expires === conflictDetails.first_expires) {
      matchedAuthorizedCandidate = true
      selectedSourceEventRef = conflictDetails.first_event_ref ?? periodRow.source_event_ref ?? null
    } else if (starts === conflictDetails.second_starts && expires === conflictDetails.second_expires) {
      matchedAuthorizedCandidate = true
      selectedSourceEventRef = conflictDetails.second_event_ref
    }
    if (!matchedAuthorizedCandidate) {
      throw new CommerceError('invalid_period_candidate', 400)
    }

    const [cycleCharges, allWindows, batchByChargeId, unresolvedOverlapPaymentRefs] = await Promise.all([
      sql(db, `SELECT id, payment_ref, cycle_ref, period_start, period_end, subscription_ref, refunded
        FROM starter_charges
       WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?
       ORDER BY rowid ASC`,
      order.id, subscriptionRef, cycleRef).all<ExistingChargeRow>(),
      sql(db, `SELECT charge_id, cycle_ref, starts_at, expires_at, status
        FROM starter_active_service_windows
       WHERE order_id = ?`, order.id).all<ServiceWindowRow>(),
      loadBatchUsageByOrder(db, order.id),
      loadUnresolvedOverlapPaymentRefs(db, order.provider, order.environment, order.id),
    ])

    const cycleCharge = cycleCharges.results.find(c => c.refunded === 0) ?? null
    const existingWindow = cycleCharge
      ? allWindows.results.find(w => w.charge_id === cycleCharge.id) ?? null
      : null
    const batch = cycleCharge ? batchByChargeId.get(cycleCharge.id) : undefined
    const batchInUse = Boolean(batch && (batch.spent !== 0 || batch.held !== 0 || batch.revoked !== 0))

    // Validate operator's chosen interval against existing window/batch protection BEFORE replaying
    // queued events (preserves R11-1 409 batch_in_use_cannot_revise on spent/held/revoked batches).
    if (cycleCharge && existingWindow && (existingWindow.status === 'disputed' || existingWindow.status === 'active')) {
      if (batch?.revoked) {
        throw new CommerceError('batch_in_use_cannot_revise', 409)
      }
      const selectedBoundsChanged =
        existingWindow.starts_at !== starts ||
        existingWindow.expires_at !== expires ||
        Boolean(batch && (batch.starts !== starts || batch.expires !== expires))
      if (selectedBoundsChanged && batchInUse) {
        throw new CommerceError('batch_in_use_cannot_revise', 409)
      }
    }

    const conflictEventRef = expectedConflictEventRef
    const conflictObservedAtMs = normalizeEpochMs(conflictDetails.observed_at ?? periodRow.observed_at) ?? 0
    const resolvedAt = now()
    const auditId = crypto.randomUUID()
    const isOrderActive = order.subscription_ref === subscriptionRef &&
      !['paused', 'ended'].includes(order.subscription_status ?? 'active')

    // R14-1: Monotonically accumulate explicitly adjudicated bounds `R(t)` strictly for this
    // `(orderId, subscriptionRef, cycleRef, conflictObservedAtMs)` millisecond so promoted
    // same-millisecond conflicts and post-resolution arrivals never reopen an adjudicated bound.
    const resolvedBoundsByMs = await loadResolvedSameMsBoundsMap(db, {
      orderId: order.id,
      subscriptionRef,
      cycleRef,
    })
    const currentConflictResolvedBounds = dedupePeriodBounds([
      ...(resolvedBoundsByMs.get(conflictObservedAtMs) ?? []),
      ...extractResolvedSameMsBounds(conflictDetails),
      { starts: conflictDetails.first_starts, expires: conflictDetails.first_expires },
      { starts: conflictDetails.second_starts, expires: conflictDetails.second_expires },
    ])
    resolvedBoundsByMs.set(conflictObservedAtMs, currentConflictResolvedBounds)

    // R12-1 / R12-2 / R12-3 / R13-1 / R13-2 / R13-3 / R14-1 / R14-2: Pure in-memory deterministic
    // replay fold over `queued_events` BEFORE cross-cycle overlap validation, so a safe non-overlapping
    // newer revision queued during the conflict is evaluated against the actual final persisted interval
    // while competing same-ms revisions (including overlapping-deferred ones) promote cleanly and
    // R10-2's 409 rejection still fires whenever the final effective interval still overlaps.
    const queuedEvents = extractQueuedPeriodEvents(conflictDetails)
    const fold = foldQueuedPeriodEvents({
      orderId: order.id,
      subscriptionRef,
      cycleRef,
      initialStarts: starts,
      initialExpires: expires,
      initialObservedAt: conflictObservedAtMs,
      initialSourceEventRef: selectedSourceEventRef,
      queuedEvents,
      cycleCharges: cycleCharges.results,
      allWindows: allWindows.results,
      batchByChargeId,
      unresolvedOverlapPaymentRefs,
      isOrderActive,
      resolvedSameMsBoundsByMs: resolvedBoundsByMs,
    })

    const finalStarts = fold.starts
    const finalExpires = fold.expires
    const finalObservedAt = fold.observedAt
    const finalSourceEventRef = fold.sourceEventRef
    const appliedNewerCandidate = fold.appliedNewerCandidate

    // R13-3: Validate cross-cycle overlap on the final persisted interval when activating/restoring
    // an active window (promoted conflicts remain frozen/unwindowed and never activate a window).
    if (!fold.promotedConflict) {
      const overlapsOtherActive = allWindows.results.some(
        w => w.status === 'active' &&
          w.charge_id !== (cycleCharge?.id ?? '') &&
          finalStarts < w.expires_at && w.starts_at < finalExpires,
      )
      if (overlapsOtherActive) {
        throw new CommerceError('overlapping_service_period', 409)
      }
    }

    const statements: Statement[] = [
      sql(db, 'UPDATE starter_orders SET revision = ? WHERE id = ?', Number(order.revision ?? 0) + 1, order.id),
      sql(db, `INSERT INTO starter_review_resolutions(kind, provider, environment, ref, resolved_by, note, resolved_at)
        VALUES ('exception', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kind, provider, environment, ref) DO UPDATE SET
          resolved_by = excluded.resolved_by, note = excluded.note, resolved_at = excluded.resolved_at`,
      order.provider, order.environment, conflictEventRef, actor, note, resolvedAt),
    ]

    for (const deferred of fold.deferredReviews) {
      statements.push(
        sql(db, 'INSERT OR IGNORE INTO starter_billing_reviews VALUES (?, ?, ?, ?, ?, ?)',
          order.provider, order.environment, deferred.eventRef, order.id, deferred.reviewReason, resolvedAt),
      )
    }

    if (fold.promotedConflict) {
      const nextConflict = fold.promotedConflict
      statements.push(
        sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
          VALUES (?, ?, 'period_conflict_resolve', 'order', ?, ?, ?)`,
        auditId, actor, order.id, JSON.stringify({
          orderId: order.id,
          subscriptionRef,
          cycleRef,
          conflictObservedAt: conflictObservedAtMs,
          resolvedBounds: currentConflictResolvedBounds,
          starts,
          expires,
          selectedStarts: starts,
          selectedExpires: expires,
          appliedStarts: finalStarts,
          appliedExpires: finalExpires,
          eventRef: conflictEventRef,
          note,
          supersededByNewerConflict: nextConflict,
          ...(fold.deferredReviews.length ? { deferredNewerCandidates: fold.deferredReviews } : {}),
        }), resolvedAt),
        sql(db, `UPDATE starter_subscription_periods
          SET starts = ?, expires = ?, observed_at = ?, source_event_ref = ?,
              conflict_event_ref = ?, conflict_details = ?
         WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?
           AND conflict_event_ref = ?`,
        finalStarts, finalExpires, finalObservedAt, finalSourceEventRef,
        nextConflict.second_event_ref, JSON.stringify(nextConflict),
        order.id, subscriptionRef, cycleRef, conflictEventRef),
        sql(db, 'INSERT OR IGNORE INTO starter_billing_reviews VALUES (?, ?, ?, ?, ?, ?)',
          order.provider, order.environment, nextConflict.second_event_ref, order.id, 'overlapping_period_review', resolvedAt),
      )

      if (cycleCharge && existingWindow && existingWindow.status !== 'refunded') {
        const boundsChanged =
          existingWindow.starts_at !== finalStarts ||
          existingWindow.expires_at !== finalExpires ||
          Boolean(batch && (batch.starts !== finalStarts || batch.expires !== finalExpires))
        if (!batchInUse && boundsChanged) {
          statements.push(
            sql(db, `UPDATE starter_active_service_windows
              SET status = 'disputed', starts_at = ?, expires_at = ?
             WHERE charge_id = ? AND order_id = ? AND status IN ('active', 'disputed')`,
            finalStarts, finalExpires, cycleCharge.id, order.id),
          )
          if (batch) {
            statements.push(
              sql(db, `UPDATE starter_credit_batches
                SET starts = ?, expires = ?
               WHERE id = ?`,
              finalStarts, finalExpires, cycleCharge.id),
            )
          }
        } else {
          statements.push(
            sql(db, `UPDATE starter_active_service_windows
              SET status = 'disputed'
             WHERE order_id = ? AND cycle_ref = ? AND status = 'active'`,
            order.id, cycleRef),
          )
        }
      }
    } else {
      statements.push(
        sql(db, `INSERT INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
          VALUES (?, ?, 'period_conflict_resolve', 'order', ?, ?, ?)`,
        auditId, actor, order.id, JSON.stringify({
          orderId: order.id,
          subscriptionRef,
          cycleRef,
          conflictObservedAt: conflictObservedAtMs,
          resolvedBounds: currentConflictResolvedBounds,
          starts,
          expires,
          selectedStarts: starts,
          selectedExpires: expires,
          appliedStarts: finalStarts,
          appliedExpires: finalExpires,
          eventRef: conflictEventRef,
          note,
          ...(appliedNewerCandidate ? { appliedNewerCandidate } : {}),
          ...(fold.deferredReviews.length ? { deferredNewerCandidates: fold.deferredReviews } : {}),
        }), resolvedAt),
        sql(db, `UPDATE starter_subscription_periods
          SET starts = ?, expires = ?, observed_at = ?, source_event_ref = ?,
              conflict_event_ref = NULL, conflict_details = NULL
         WHERE order_id = ? AND subscription_ref = ? AND cycle_ref = ?
           AND conflict_event_ref = ?`,
        finalStarts, finalExpires, finalObservedAt, finalSourceEventRef,
        order.id, subscriptionRef, cycleRef, conflictEventRef),
      )

      if (cycleCharge) {
        if (!existingWindow) {
          if (isOrderActive) {
            statements.push(
              sql(db, `INSERT OR IGNORE INTO starter_active_service_windows(
                  id, order_id, charge_id, cycle_ref, starts_at, expires_at, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'active', unixepoch())`,
              cycleCharge.id, order.id, cycleCharge.id, cycleRef, finalStarts, finalExpires),
              grant(db, order.id),
            )
          }
        } else if (existingWindow.status === 'disputed') {
          const boundsChanged =
            existingWindow.starts_at !== finalStarts ||
            existingWindow.expires_at !== finalExpires ||
            Boolean(batch && (batch.starts !== finalStarts || batch.expires !== finalExpires))
          if (batch?.revoked) {
            throw new CommerceError('batch_in_use_cannot_revise', 409)
          }
          if (boundsChanged) {
            if (batchInUse) {
              throw new CommerceError('batch_in_use_cannot_revise', 409)
            }
            statements.push(
              sql(db, `UPDATE starter_active_service_windows
                SET status = 'active', starts_at = ?, expires_at = ?
               WHERE charge_id = ? AND order_id = ? AND status = 'disputed'`,
              finalStarts, finalExpires, cycleCharge.id, order.id),
            )
            if (batch) {
              statements.push(
                sql(db, `UPDATE starter_credit_batches
                  SET starts = ?, expires = ?
                 WHERE id = ?`,
                finalStarts, finalExpires, cycleCharge.id),
              )
            }
          } else {
            // Same bounds as existing window/batch: unfreeze directly without modifying batch bounds
            // so historical spent/held ledger entries remain intact and remaining balance is restored.
            statements.push(
              sql(db, `UPDATE starter_active_service_windows
                SET status = 'active'
               WHERE charge_id = ? AND order_id = ? AND status = 'disputed'`,
              cycleCharge.id, order.id),
            )
          }
          if (isOrderActive) {
            statements.push(grant(db, order.id))
          }
        } else if (existingWindow.status === 'active') {
          const boundsChanged =
            existingWindow.starts_at !== finalStarts ||
            existingWindow.expires_at !== finalExpires ||
            Boolean(batch && (batch.starts !== finalStarts || batch.expires !== finalExpires))
          if (boundsChanged) {
            if (batchInUse) {
              throw new CommerceError('batch_in_use_cannot_revise', 409)
            }
            statements.push(
              sql(db, `UPDATE starter_active_service_windows
                SET starts_at = ?, expires_at = ?
               WHERE charge_id = ? AND order_id = ? AND status = 'active'`,
              finalStarts, finalExpires, cycleCharge.id, order.id),
            )
            if (batch) {
              statements.push(
                sql(db, `UPDATE starter_credit_batches
                  SET starts = ?, expires = ?
                 WHERE id = ?`,
                finalStarts, finalExpires, cycleCharge.id),
              )
            }
          }
          if (isOrderActive) {
            statements.push(grant(db, order.id))
          }
        }
      }
    }

    try {
      await db.batch(statements)
      return {
        ok: true,
        resolved: true,
        idempotent: false,
        orderId: order.id,
        subscriptionRef,
        cycleRef,
        starts,
        expires,
        eventRef: conflictEventRef,
        appliedStarts: finalStarts,
        appliedExpires: finalExpires,
        appliedNewerCandidate,
      }
    } catch (error) {
      if (attempt < MAX_CAS_RETRIES - 1 && isOrderRevisionConflictError(error)) {
        continue
      }
      if (error instanceof Error && error.message.includes('overlapping_service_period')) {
        throw new CommerceError('overlapping_service_period', 409)
      }
      if (isBatchInUseCannotReviseError(error)) {
        throw new CommerceError('batch_in_use_cannot_revise', 409)
      }
      throw error
    }
  }
  throw new CommerceError('commerce_retry', 503)
}

export async function entitlements(db: Database, context: AccountContext) {
  const guard = scopeGuard(context)
  const current = `FROM starter_charges c JOIN starter_orders o ON o.id = c.order_id
    LEFT JOIN starter_active_service_windows w ON w.charge_id = c.id AND w.status = 'active'
    WHERE o.account_id = ? AND c.refunded = 0 AND ${guard.condition}
      AND (o.kind <> 'subscription' OR (
        COALESCE(o.subscription_status, 'active') NOT IN ('paused', 'ended')
        AND c.subscription_ref = o.subscription_ref
        AND w.id IS NOT NULL
        AND w.starts_at <= unixepoch() AND w.expires_at > unixepoch()
        AND NOT EXISTS (
          SELECT 1 FROM starter_subscription_periods p
           WHERE p.order_id = c.order_id
             AND p.subscription_ref = c.subscription_ref
             AND p.cycle_ref = c.cycle_ref
             AND p.conflict_event_ref IS NOT NULL
        )
      ))`
  const [balance, features, subscriptions] = await Promise.all([
    sql(db, `SELECT COALESCE(SUM(b.available), 0) AS units FROM starter_batch_balance b
      JOIN starter_charges c ON c.id = b.id JOIN starter_orders o ON o.id = c.order_id
      WHERE b.account_id = ? AND revoked = 0 AND starts <= unixepoch() AND (expires IS NULL OR expires > unixepoch())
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
        AND ${guard.condition}`,
    context.accountId, ...guard.values).first<{ units: number }>(),
    sql(db, `SELECT DISTINCT c.feature ${current} AND c.feature IS NOT NULL`, context.accountId, ...guard.values).all<{ feature: string }>(),
    sql(db, `SELECT DISTINCT o.id ${current} AND o.kind = 'subscription'`, context.accountId, ...guard.values).all<{ id: string }>(),
  ])
  return { units: balance?.units ?? 0, features: features.results.map(f => f.feature), subscriptions: subscriptions.results.map(s => s.id) }
}
