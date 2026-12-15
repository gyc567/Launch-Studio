import { emailFingerprint } from '../accounts.ts'
import { registerProviderPolicy, type BillingEnv, type Mode, type PaymentAdapter, type PaymentEvent, type ProviderPolicy } from '../billing.ts'
import { sql } from '../db.ts'
import { api, arr, envelope, epoch, epochMs, fields, invalid, link, nested, num, obj, segment, standardSignature, str } from './http.ts'

export const dodoPolicy: ProviderPolicy = {
  async canManagePortal(db, _env, order, teams) {
    if (teams || !order.customer_ref) return false
    const authorized = await sql(db, 'SELECT 1 FROM starter_dodo_portal_authorizations WHERE order_id = ?', order.id).first()
    if (!authorized) return false
    const shared = await sql(db, `SELECT 1 FROM starter_orders WHERE provider = 'dodo' AND environment = ?
      AND customer_ref = ? AND account_id <> ? LIMIT 1`, order.environment, order.customer_ref, order.account_id).first()
    return !shared
  },
  resolvePayment(event, order, products) {
    const changedProduct = order.kind === 'subscription' && event.product !== order.product_ref
      ? products.find(p => p.kind === 'subscription' && p.currency === order.currency && p.refs[order.provider] === event.product)
      : undefined
    if (event.product !== order.product_ref && !changedProduct) {
      return { changedProduct, mismatch: true }
    }
    const baseList = changedProduct?.amount ?? order.minor_amount
    if (event.evidenceIncomplete) return { changedProduct, mismatch: true }

    // If the event carries structured discount rules from the Dodo adapter, compute the expected
    // pre-tax net amount forward from the authoritative list price (explicit subtotal or order.minor_amount).
    if (event.discountRules !== undefined) {
      if (event.listExplicit && event.list !== baseList) {
        return { changedProduct, mismatch: true }
      }
      const taxAmount = event.taxAmount ?? 0
      const preTax = event.netAmount ?? (event.amount - taxAmount)
      if (!Number.isSafeInteger(taxAmount) || taxAmount < 0 || !Number.isSafeInteger(preTax) ||
          preTax < 0 || preTax > baseList || preTax + taxAmount !== event.amount) {
        return { changedProduct, mismatch: true }
      }
      let rate = 1
      let flatOff = 0
      for (const rule of event.discountRules) {
        if (rule.kind === 'percentage') {
          rate *= (1 - rule.amount / 10000)
        } else {
          flatOff += rule.amount
        }
      }
      const hasPercentage = rate < 1
      const tolerance = hasPercentage ? 1 : 0
      // Forward verification supporting both flat-then-percentage and percentage-then-flat stacking orders,
      // with ±1 minor-unit rounding tolerance only when percentage discounts are present.
      const flatThenPct = Math.max(0, Math.round(Math.max(0, baseList - flatOff) * rate))
      const pctThenFlat = Math.max(0, Math.round(baseList * rate) - flatOff)
      const matched = Math.abs(preTax - flatThenPct) <= tolerance || Math.abs(preTax - pctThenFlat) <= tolerance
      if (!matched) {
        return { changedProduct, mismatch: true }
      }
      const discountAmount = baseList - preTax
      return {
        changedProduct,
        mismatch: false,
        resolvedEvent: {
          ...event,
          list: baseList,
          taxAmount,
          netAmount: preTax,
          discountAmount,
          due: preTax + taxAmount,
          hasDiscount: event.discountRules.length > 0 || discountAmount > 0,
        },
      }
    }

    return { changedProduct, mismatch: false }
  },
  afterPaymentStatements(db, event, order, payment) {
    if (!event.portalLoginHash) return []
    return [
      sql(db, `INSERT OR IGNORE INTO starter_dodo_portal_authorizations
        SELECT o.id FROM starter_orders o JOIN starter_users u ON u.id = o.buyer_id
        WHERE o.id = ? AND o.customer_ref = ? AND u.login_hash = ?
          AND EXISTS (SELECT 1 FROM starter_charges WHERE order_id = o.id AND payment_ref = ?)`,
      order.id, event.customer ?? null, event.portalLoginHash, payment),
    ]
  },
}
registerProviderPolicy('dodo', dodoPolicy)

export function dodoAdapter(mode: Mode, apiKey: string, secret: string, business: string, env: BillingEnv): PaymentAdapter {
  const base = mode === 'test' ? 'https://test.dodopayments.com' : 'https://live.dodopayments.com'
  const call = (path: string, body?: object, key?: string) => api(base, path, {
    Authorization: 'Bearer ' + apiKey,
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(key ? { 'Idempotency-Key': key } : {}),
  }, body ? { method: 'POST', body: JSON.stringify(body) } : undefined)

  async function readPayment(id: string): Promise<PaymentEvent | undefined> {
    const payment = await call('/payments/' + segment(id))
    if (payment.business_id !== business) throw invalid()
    const order = link(payment.metadata)
    const subscriptionId = str(payment.subscription_id)
    const subscription = subscriptionId ? await call('/subscriptions/' + segment(subscriptionId)) : null
    const binding = order.id ? order : link(subscription?.metadata)
    if (!binding.id) return
    if (payment.status !== 'succeeded') return
    if (payment.is_multi_subscription || payment.includes_usage) {
      return { type: 'review', order: binding, reason: 'dodo_mixed_payment' }
    }
    const cart = arr(payment.product_cart)
    const item = obj(cart[0])
    const periods = arr(payment.service_periods)
    const period = obj(periods[0])
    const starts = epoch(period.starts_at)
    const expires = epoch(period.ends_at)
    const product = str(subscription?.product_id ?? item.product_id)
    if ((subscription && (cart.length || subscription.quantity !== 1 || periods.length !== 1 ||
        period.subscription_id !== subscriptionId || Number(period.proration_factor) !== 1 ||
        !Number.isFinite(starts) || !Number.isFinite(expires) ||
        arr(subscription.addons).length || !['new', 'renewal', 'plan_change'].includes(str(payment.charge_type)))) ||
        (!subscription && (cart.length !== 1 || item.quantity !== 1 || arr(item.addons).length))) {
      return { type: 'review', order: binding, reason: 'dodo_payment_lines_or_period' }
    }
    if (subscription && nested(subscription, 'customer').customer_id !== nested(payment, 'customer').customer_id) {
      return { type: 'review', order: binding, reason: 'dodo_customer_mismatch' }
    }
    const currency = str(payment.currency).toUpperCase()
    const total = num(payment.total_amount)
    const tax = num(payment.tax ?? 0)
    const preTax = total - tax
    // Parse both percentage (basis points 0..10000) and flat (fixed minor unit) discounts for forward verification.
    const discounts = arr(payment.discounts)
    const discountRules: { kind: 'percentage' | 'flat'; amount: number }[] = []
    let discountValid = Number.isSafeInteger(total) && total >= 0 && Number.isSafeInteger(tax) && tax >= 0 && preTax >= 0
    for (const value of discounts) {
      const discount = obj(value)
      const amount = num(discount.amount)
      const kind = str(discount.type || 'percentage').toLowerCase()
      const discountCurrency = str(discount.currency).toUpperCase()
      if (discount.business_id !== business || !Number.isSafeInteger(amount) || amount < 0) {
        discountValid = false
        break
      }
      if (kind === 'percentage') {
        if (amount > 10000) { discountValid = false; break }
        discountRules.push({ kind: 'percentage', amount })
      } else if (kind === 'flat' || kind === 'fixed') {
        if (discountCurrency && discountCurrency !== currency) { discountValid = false; break }
        discountRules.push({ kind: 'flat', amount })
      } else {
        discountValid = false
        break
      }
    }

    if (!discountValid) {
      return { type: 'review', order: binding, reason: 'payment_details_mismatch' }
    }

    const explicitSubtotal = payment.subtotal !== undefined ? num(payment.subtotal) : NaN
    const recurringList = subscription ? num(subscription.recurring_pre_tax_amount) : NaN
    if (payment.subtotal !== undefined && (!Number.isSafeInteger(explicitSubtotal) || explicitSubtotal < 0)) {
      return { type: 'review', order: binding, reason: 'payment_details_mismatch' }
    }
    if (subscription && (!Number.isSafeInteger(recurringList) || recurringList < 0)) {
      return { type: 'review', order: binding, reason: 'payment_details_mismatch' }
    }

    const listExplicit = Boolean(subscription || payment.subtotal !== undefined)
    const list = subscription ? recurringList : listExplicit ? explicitSubtotal : 0
    const evidenceIncomplete = !listExplicit && preTax === 0 && discountRules.length === 0

    return {
      type: 'payment', order: binding, amount: total, list, due: total,
      taxAmount: tax, netAmount: preTax, hasDiscount: discountRules.length > 0,
      listExplicit, discountRules, evidenceIncomplete,
      currency, product, payment: id,
      cycle: subscription ? String(starts) : 'one', subscription: subscriptionId || undefined,
      starts, expires, customer: str(nested(payment, 'customer').customer_id),
      portalLoginHash: await emailFingerprint(env, nested(payment, 'customer').email),
    }
  }

  return {
    id: 'dodo',
    ...dodoPolicy,
    async create(order, binding, returnUrl) {
      const result = await call('/checkouts', {
        product_cart: [{ product_id: order.product_ref, quantity: 1 }],
        metadata: fields(binding), return_url: returnUrl, cancel_url: returnUrl, billing_currency: order.currency,
        feature_flags: { allow_discount_code: Boolean(order.allow_discount), allow_currency_selection: false },
      }, 'starter-' + order.id)
      return { id: str(result.session_id), url: str(result.checkout_url) }
    },
    async read(request, raw) {
      const eventId = await standardSignature(secret, request, raw)
      const message = envelope(raw)
      if (message.business_id !== business) throw invalid()
      const type = str(message.type)
      const data = obj(message.data)
      let event: PaymentEvent | undefined
      if (type === 'payment.succeeded') {
        event = await readPayment(str(data.payment_id))
      } else if (type === 'payment.failed' || type === 'payment.cancelled') {
        const dataLatest = await call('/payments/' + segment(str(data.payment_id)))
        if (dataLatest.business_id !== business) throw invalid()
        if (dataLatest.status !== 'succeeded') event = { type: 'failed', order: link(dataLatest.metadata), at: epoch(message.timestamp) }
      } else if (type === 'refund.succeeded') {
        const refund = await call('/refunds/' + segment(str(data.refund_id)))
        if (refund.business_id !== business) throw invalid()
        if (refund.status === 'succeeded') event = {
          type: 'refund', refund: str(refund.refund_id), payment: str(refund.payment_id), currency: str(refund.currency).toUpperCase(),
          amount: Number.isSafeInteger(refund.amount) ? num(refund.amount) : null, full: refund.is_partial === false,
        }
      } else if (type.startsWith('subscription.')) {
        const id = str(data.subscription_id)
        if (id) {
          const latest = await call('/subscriptions/' + segment(id))
          const state = str(latest.status)
          if (state) event = {
            type: 'subscription', order: link(latest.metadata), subscription: id, at: epochMs(message.timestamp),
            customer: str(nested(latest, 'customer').customer_id),
            state: ['cancelled', 'expired'].includes(state) ? 'ended'
              : state === 'on_hold' ? 'past_due' : latest.cancel_at_next_billing_date ? 'canceling' : state,
          }
        }
      }
      return { eventId, event }
    },
    async portal(order, returnUrl) {
      const result = await call('/customers/' + segment(order.customer_ref!) + '/customer-portal/session?return_url=' + segment(returnUrl), {})
      return str(result.link)
    },
  }
}
