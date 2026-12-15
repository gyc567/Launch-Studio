import { registerProviderPolicy, type Mode, type PaymentAdapter, type PaymentEvent, type ProviderPolicy } from '../billing.ts'
import { api, arr, envelope, fields, invalid, link, nested, num, obj, ref, retry, segment, str, stripeSignature } from './http.ts'

export const stripeVersion = '2025-02-24.acacia'

export const stripePolicy: ProviderPolicy = {}
registerProviderPolicy('stripe', stripePolicy)

export function stripeAdapter(mode: Mode, apiKey: string, signingSecret: string): PaymentAdapter {
  const call = (path: string, form?: Record<string, string>, idempotency?: string) => api('https://api.stripe.com/v1', path, {
    Authorization: 'Bearer ' + apiKey,
    'Stripe-Version': stripeVersion,
    ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
    ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
  }, form ? { method: 'POST', body: new URLSearchParams(form) } : undefined)
  const expectedLive = mode === 'live'
  const paymentUrl = (id: string) => '/payment_intents/' + segment(id)

  async function sessionPayment(id: string): Promise<PaymentEvent | undefined> {
    const session = await call('/checkout/sessions/' + segment(id) + '?expand[]=line_items&expand[]=payment_intent')
    const order = link(session.metadata)
    if (session.livemode !== expectedLive || !order.id || session.mode !== 'payment') return
    if (!['paid', 'no_payment_required'].includes(str(session.payment_status))) return
    const intent = obj(session.payment_intent)
    if (session.payment_status === 'paid' && (intent.status !== 'succeeded' || intent.amount_received !== session.amount_total)) throw retry()
    const items = arr(nested(session, 'line_items').data)
    const line = obj(items[0])
    if (items.length !== 1 || line.quantity !== 1) return { type: 'review', order, reason: 'stripe_line_items_mismatch' }
    const details = nested(session, 'total_details')
    const list = num(line.amount_subtotal)
    const discountAmount = num(details.amount_discount)
    const taxAmount = num(details.amount_tax)
    const netAmount = list - discountAmount
    if (!Number.isSafeInteger(list) || !Number.isSafeInteger(discountAmount) || discountAmount < 0 ||
        !Number.isSafeInteger(taxAmount) || taxAmount < 0 || netAmount < 0) {
      return { type: 'review', order, reason: 'payment_details_mismatch' }
    }
    const hasDiscount = discountAmount > 0 || arr(nested(details, 'breakdown').discounts).length > 0
    return {
      type: 'payment', order, payment: ref(intent) || id, cycle: 'one', customer: ref(session.customer) || undefined,
      product: ref(line.price), currency: str(session.currency).toUpperCase(), amount: num(session.amount_total),
      list, due: netAmount + taxAmount, discountAmount, taxAmount, netAmount, hasDiscount,
    }
  }

  async function invoicePayment(id: string): Promise<PaymentEvent | undefined> {
    const invoice = await call('/invoices/' + segment(id) + '?expand[]=payment_intent&expand[]=subscription')
    const subscription = obj(invoice.subscription)
    const subscriptionId = ref(subscription)
    const order = link(nested(invoice, 'subscription_details').metadata ?? subscription.metadata)
    if (invoice.livemode !== expectedLive || invoice.status !== 'paid' || !order.id || !subscriptionId) return
    const intent = obj(invoice.payment_intent)
    const amount = num(invoice.amount_paid)
    if (invoice.paid_out_of_band === true || (amount > 0 && (intent.status !== 'succeeded' || intent.amount_received !== amount))) {
      return { type: 'review', order, reason: 'stripe_payment_evidence_missing' }
    }
    const lines = nested(invoice, 'lines')
    const items = arr(lines.data).map(entry => obj(entry))
    if (lines.has_more || !items.length || items.length > 10) {
      return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
    }
    // Reject multi-subscription invoices or non-proration ad-hoc invoice items.
    for (const line of items) {
      const lineSub = ref(line.subscription)
      if (lineSub && lineSub !== subscriptionId) {
        return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
      }
      if (!line.proration && line.type !== 'subscription') {
        return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
      }
      if (!Number.isSafeInteger(num(line.amount))) {
        return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
      }
    }

    const regularLines = items.filter(line => !line.proration && line.type === 'subscription')
    const prorationLines = items.filter(line => Boolean(line.proration))
    const discounts = arr(invoice.total_discount_amounts).reduce<number>((total, value) => total + num(obj(value).amount), 0)
    const taxes = arr(invoice.total_taxes ?? invoice.total_tax_amounts).reduce<number>((total, value) => {
      const tax = obj(value)
      return total + (tax.inclusive === true ? 0 : num(tax.amount))
    }, 0)
    if (!Number.isSafeInteger(discounts) || discounts < 0 || !Number.isSafeInteger(taxes) || taxes < 0) {
      return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
    }

    // Route all proration adjustment invoices (combined or mid-cycle proration-only, positive or negative net)
    // to manual review so overlapping periods can never double-grant full cycle credits.
    if (prorationLines.length > 0) {
      return { type: 'review', order, reason: 'proration_requires_review' }
    }

    // Standard single-line subscription invoice (new or renewal).
    if (regularLines.length === 1 && prorationLines.length === 0) {
      const item = regularLines[0]
      if (item.quantity !== 1) return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
      const starts = num(nested(item, 'period').start)
      const expires = num(nested(item, 'period').end)
      const list = num(item.amount)
      const netAmount = list - discounts
      if (!Number.isSafeInteger(list) || netAmount < 0) {
        return { type: 'review', order, reason: 'payment_details_mismatch' }
      }
      const hasDiscount = discounts > 0 || arr(invoice.discounts).length > 0
      return {
        type: 'payment', order, payment: ref(intent) || id, cycle: String(starts), customer: ref(invoice.customer),
        subscription: subscriptionId, product: ref(item.price), currency: str(invoice.currency).toUpperCase(),
        amount, list, due: netAmount + taxes, discountAmount: discounts, taxAmount: taxes, netAmount, hasDiscount,
        starts, expires,
      }
    }

    return { type: 'review', order, reason: 'stripe_plan_change_or_multiple_lines' }
  }

  return {
    id: 'stripe',
    ...stripePolicy,
    async create(order, binding, returnUrl) {
      const subscription = order.kind === 'subscription'
      const prefix = subscription ? 'subscription_data' : 'payment_intent_data'
      const metadata = fields(binding)
      const result = await call('/checkout/sessions', {
        mode: subscription ? 'subscription' : 'payment',
        success_url: returnUrl,
        cancel_url: returnUrl,
        expires_at: String(order.created + 3600),
        'line_items[0][price]': order.product_ref,
        'line_items[0][quantity]': '1',
        allow_promotion_codes: String(Boolean(order.allow_discount)),
        'metadata[starter_order]': metadata.starter_order,
        'metadata[starter_proof]': metadata.starter_proof,
        ...(metadata.a7s_visitor_id ? { 'metadata[a7s_visitor_id]': metadata.a7s_visitor_id } : {}),
        [prefix + '[metadata][starter_order]']: metadata.starter_order,
        [prefix + '[metadata][starter_proof]']: metadata.starter_proof,
        ...(metadata.a7s_visitor_id ? { [prefix + '[metadata][a7s_visitor_id]']: metadata.a7s_visitor_id } : {}),
        ...(subscription ? {} : { customer_creation: 'always' }),
      }, 'starter-' + order.id)
      if (result.livemode !== expectedLive) throw retry()
      return { id: str(result.id), url: str(result.url) }
    },
    async read(request, raw) {
      await stripeSignature(signingSecret, raw, request.headers.get('Stripe-Signature') ?? '')
      const message = envelope(raw)
      if (message.livemode !== expectedLive) throw invalid()
      const eventId = str(message.id)
      const data = nested(message.data, 'object')
      const id = str(data.id)
      const type = str(message.type)
      let event: PaymentEvent | undefined
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(type)) {
        event = await sessionPayment(id)
      } else if (type === 'invoice.paid') {
        event = await invoicePayment(id)
      } else if (['refund.created', 'refund.updated'].includes(type)) {
        const refund = await call('/refunds/' + segment(id) + '?expand[]=charge')
        if (refund.status === 'succeeded') {
          const charge = obj(refund.charge)
          if (charge.livemode !== expectedLive) throw invalid()
          const currency = str(refund.currency).toUpperCase()
          const payment = ref(refund.payment_intent) || ref(charge.payment_intent)
          if (!payment || charge.currency !== refund.currency) throw retry()
          event = { type: 'refund', refund: id, payment, currency, amount: num(refund.amount),
            full: charge.refunded === true && refund.amount === charge.amount_captured }
        }
      } else if (['checkout.session.expired', 'checkout.session.async_payment_failed', 'payment_intent.payment_failed'].includes(type)) {
        const latest = type.startsWith('checkout') ? await call('/checkout/sessions/' + segment(id)) : await call(paymentUrl(id))
        if (!['paid', 'succeeded'].includes(str(latest.payment_status ?? latest.status))) {
          event = { type: 'failed', order: link(latest.metadata), at: num(message.created) }
        }
      } else if (type.startsWith('customer.subscription.')) {
        const latest = await call('/subscriptions/' + segment(id))
        if (latest.livemode !== expectedLive) throw invalid()
        const state = ['canceled', 'incomplete_expired'].includes(str(latest.status)) ? 'ended'
          : latest.pause_collection || latest.status === 'paused' ? 'paused'
          : latest.cancel_at_period_end ? 'canceling' : str(latest.status)
        if (state) event = {
          type: 'subscription', order: link(latest.metadata), customer: ref(latest.customer),
          subscription: id, state, at: num(message.created),
        }
      }
      return { eventId, event }
    },
    async portal(order, returnUrl) {
      const result = await call('/billing_portal/sessions', { customer: order.customer_ref!, return_url: returnUrl })
      return str(result.url)
    },
  }
}
