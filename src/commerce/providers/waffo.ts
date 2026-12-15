import { WaffoPancake, verifyWebhook, type CashierLanguage } from '@waffo/pancake-ts'
import { registerProviderPolicy, validPeriod, type Mode, type PaymentAdapter, type PaymentEvent, type ProviderPolicy } from '../billing.ts'
import { CommerceError, sql } from '../db.ts'
import { epoch, epochMs, fields, invalid, link, num, obj, retry, str } from './http.ts'

const cashierLanguage: Record<string, CashierLanguage> = {
  en: 'en', zh: 'zh-Hans', ja: 'ja-JP', ko: 'ko-KR', es: 'es-MX', pt: 'pt-BR',
}

export const waffoPolicy: ProviderPolicy = {
  validateSubscription(event, order, products) {
    const replacement = Boolean(
      event.replacementSku && event.customer === order.account_id &&
      event.currency === order.currency && validPeriod(event.starts, event.expires) &&
      products.some(p => p.kind === 'subscription' && p.sku === event.replacementSku &&
        p.currency === order.currency && p.refs.waffo),
    )
    if (order.kind !== 'subscription' || !Number.isSafeInteger(event.at) || event.at <= 0 ||
        event.customer !== order.account_id ||
        (event.replacementSku && !replacement) ||
        (order.subscription_ref && order.subscription_ref !== event.subscription && !replacement) ||
        (order.customer_ref && event.customer && order.customer_ref !== event.customer)) {
      return { valid: false }
    }
    return { valid: true, replacement }
  },
  resolvePayment(event, order, products) {
    const changedProduct = order.kind === 'subscription' && event.productSku !== order.sku
      ? products.find(p => p.kind === 'subscription' && p.currency === order.currency &&
          p.sku === event.productSku && p.refs.waffo)
      : undefined
    const mismatch = event.customer !== order.account_id ||
      event.product !== order.product_ref ||
      event.productSku !== (changedProduct?.sku ?? order.sku)
    return { changedProduct, mismatch }
  },
  async beforePaymentApply(db, event, order, changedProduct) {
    if (event.subscription && order.subscription_ref && order.subscription_ref !== event.subscription &&
        changedProduct && event.starts === undefined) {
      // A signed replacement event identifies the new subscription before paid periods are granted.
      const linked = await sql(db, 'SELECT 1 FROM starter_subscription_periods WHERE order_id = ? AND subscription_ref = ?',
        order.id, event.subscription).first()
      if (!linked) throw new CommerceError('subscription_link_pending', 503)
    }
  },
}
registerProviderPolicy('waffo', waffoPolicy)

// Convert the documented decimal strings using the currency's decimal places.
function minor(value: unknown, currency: string) {
  if (!/^[A-Z]{3}$/.test(currency)) return NaN
  const places = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  const parts = /^(\d{1,12})(?:\.(\d+))?$/.exec(str(value))
  if (!parts || (parts[2]?.slice(places).replace(/0/g, '') ?? '')) return NaN
  const result = Number(parts[1]) * 10 ** places + Number((parts[2] ?? '').slice(0, places).padEnd(places, '0'))
  return Number.isSafeInteger(result) ? result : NaN
}

export function waffoAdapter(mode: Mode, merchantId: string, privateKey: string, storeId: string, publicKey?: string): PaymentAdapter {
  const environment = mode === 'test' ? 'test' : 'prod'
  const client = () => new WaffoPancake({
    merchantId, privateKey, environment,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12000) }),
  })
  const urlMode = (value: string) => {
    const url = new URL(value)
    if (environment === 'test') url.searchParams.set('test', 'true')
    return url.href
  }
  return {
    id: 'waffo',
    ...waffoPolicy,
    async create(order, binding, returnUrl, language) {
      try {
        const session = await client().checkout.authenticated.create({
          productId: order.product_ref,
          currency: order.currency,
          buyerIdentity: order.account_id,
          successUrl: returnUrl,
          expiresInSeconds: 1800,
          withTrial: order.kind === 'subscription' ? false : undefined,
          allowPromotionCodes: Boolean(order.allow_discount),
          language: cashierLanguage[language],
          metadata: { ...fields(binding), starter_product: order.product_ref },
          orderMerchantExternalId: order.id,
        }, { idempotencyKey: 'starter-' + order.id })
        return { id: session.sessionId, url: urlMode(session.checkoutUrl) }
      } catch {
        throw retry()
      }
    },
    async read(request, raw) {
      let message: ReturnType<typeof verifyWebhook<Record<string, unknown>>>
      try {
        message = verifyWebhook(raw, request.headers.get('X-Waffo-Signature'), { environment, publicKey })
      } catch {
        throw invalid()
      }
      if (message.mode !== environment || message.storeId !== storeId) throw invalid()
      const { eventType: type, data } = message
      const eventId = `${type}:${message.eventId}`
      const order = link(data.orderMetadata)
      if (!order.id && !type.startsWith('refund.')) return { eventId }
      const currency = str(data.currency)
      const externalOrder = str(data.orderMerchantExternalId)
      const customer = str(data.merchantProvidedBuyerIdentity)
      const orderRef = str(data.orderId)
      const subscribed = type === 'subscription.payment_succeeded'
      const period = num(data.periodNumber)
      const cycle = period > 0 ? `${orderRef}:${period}` : undefined
      let event: PaymentEvent | undefined
      if (type === 'order.completed' || subscribed) {
        if (externalOrder !== order.id || !customer || (subscribed && !cycle)) {
          event = { type: 'review', order, reason: 'waffo_order_or_period_missing' }
        } else if (data.paymentStatus === 'succeeded') {
          const list = obj(data.listPrice)
          const listAmount = minor(list.subtotal ?? data.subtotal, currency)
          const due = minor(list.total ?? data.total, currency)
          const listTotal = minor(list.listTotal ?? list.total ?? data.total, currency)
          const discount = minor(list.discountAmount ?? '0', currency)
          const rawTax = list.taxAmount ?? data.taxAmount
          const taxAmount = rawTax !== undefined ? minor(rawTax, currency) : listTotal - listAmount
          const netAmount = listAmount - discount
          const validBreakdown =
            Number.isSafeInteger(listAmount) &&
            Number.isSafeInteger(due) &&
            Number.isSafeInteger(discount) &&
            discount >= 0 &&
            Number.isSafeInteger(taxAmount) &&
            taxAmount >= 0 &&
            netAmount >= 0 &&
            listTotal - discount === due &&
            netAmount + taxAmount === due
          if (!validBreakdown) event = { type: 'review', order, reason: 'waffo_discount_mismatch' }
          else {
            const eventAtMs = epochMs(message.timestamp)
            event = {
              type: 'payment', order, product: str(obj(data.orderMetadata).starter_product),
              productSku: str(obj(data.productMetadata).starter_sku), payment: str(data.paymentId), cycle: subscribed ? cycle! : 'one', currency,
              amount: minor(data.chargedAmount, currency), list: listAmount, due,
              discountAmount: discount, taxAmount, netAmount, hasDiscount: discount > 0,
              subscription: subscribed ? orderRef : undefined, customer,
              ...(Number.isSafeInteger(eventAtMs) && eventAtMs > 0 ? { at: eventAtMs } : {}),
            }
          }
        }
      } else if (type === 'refund.succeeded') {
        const amount = minor(data.refundedAmount, currency)
        const original = minor(data.originalChargedAmount, currency)
        event = {
          type: 'refund', refund: message.eventId, payment: str(data.paymentId), currency,
          amount: Number.isSafeInteger(amount) ? amount : null,
          full: data.refundStatus === 'succeeded' && amount > 0 && amount === original,
        }
      } else if (type.startsWith('subscription.') && customer && externalOrder === order.id) {
        const states: Record<string, string> = {
          activated: 'active', renewed: 'active', recovered: 'active', canceling: 'canceling',
          uncanceled: 'active', canceled: 'ended', past_due: 'past_due', paused: 'paused', plan_changed: 'active',
        }
        const state = states[type.slice('subscription.'.length)]
        if (state) event = {
          type: 'subscription', order, subscription: orderRef, customer, state,
          at: epochMs(message.timestamp), cycle,
          replacementSku: type === 'subscription.plan_changed' ? str(obj(data.productMetadata).starter_sku) : undefined,
          currency,
          starts: epoch(data.currentPeriodStart), expires: epoch(data.currentPeriodEnd),
        }
        if (type === 'subscription.plan_changed' && !str(obj(data.productMetadata).starter_sku)) {
          event = { type: 'review', order, reason: 'waffo_replacement_sku_missing' }
        }
      }
      return { eventId, event }
    },
    async portal(order) {
      try {
        const result = await client().auth.createCustomerPortalLink({ storeId, buyerIdentity: order.account_id })
        return urlMode(result.portalUrl)
      } catch {
        throw retry()
      }
    },
  }
}
