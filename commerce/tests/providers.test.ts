import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import { checkout, entitlements, paymentProof, providers, registerProviderPolicy, type Order, type PaymentAdapter, type Product } from '../../src/commerce/billing.ts'
import { now } from '../../src/commerce/db.ts'
import { adapters, registerPaymentProvider } from '../../src/commerce/providers/index.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { fixture, origin, request as commerceRequest, seedIdentity, setting } from './fixture.ts'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const dodoKey = Buffer.alloc(32, 27)
const signingKey = 'whsec_synthetic_fixture'
const business = 'business_fixture'
const store = 'STO_' + 'S'.repeat(22)
const merchantId = 'MER_' + 'M'.repeat(22)

test('all 9 provider/product contracts reach the actual signed callback and grant once using local transport doubles', async t => {
  for (const provider of providers) {
    for (const kind of ['pack', 'feature', 'subscription'] as const) {
      await t.test(`${provider}/${kind}`, async t => {
        const { db, env, sqlite } = fixture()
        const { context } = await seedIdentity(sqlite, 'buyer')
        const recurring = kind === 'subscription'
        const product: Product = setting({ sku: kind, kind, units: kind === 'feature' ? 0 : 100,
          feature: kind === 'pack' ? undefined : 'watermark_free',
          refs: { stripe: 'price_fixture', dodo: 'pdt_fixture', waffo: 'PROD_' + 'P'.repeat(22) } })
        const productRef = product.refs[provider]
        const starts = now() - 300
        const expires = now() + 86400
        const date = (seconds: number) => new Date(seconds * 1000).toISOString()
        const checkoutId = 'session_fixture'
        const paymentId = 'payment_fixture'
        const subscriptionId = 'subscription_fixture'
        const customer = { customer_id: 'customer_fixture' }
        const appUrl = 'https://checkout.example.test/'
        const metadata: Record<string, string> = {}
        let creates = 0

        Object.assign(env, {
          COMMERCE_CATALOG: JSON.stringify({ defaultProvider: provider, products: [product] }),
          STRIPE_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: signingKey,
          DODO_ENABLED: 'true', DODO_API_KEY: 'synthetic_fixture', DODO_WEBHOOK_SECRET: 'whsec_' + dodoKey.toString('base64'),
          DODO_BUSINESS_ID: business, WAFFO_ENABLED: 'true', WAFFO_STORE_ID: store,
          WAFFO_MERCHANT_ID: merchantId, WAFFO_PRIVATE_KEY: privatePem, WAFFO_WEBHOOK_PUBLIC_KEY: publicPem,
        })

        t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
          const url = new URL(target)
          const headers = new Headers(init?.headers)
          const path = url.pathname
          const reply = (data: object) => Response.json(data)
          function jsonBody() { return JSON.parse(String(init?.body)) }
          const intent = { id: paymentId, status: 'succeeded', amount_received: 1000 }
          if (url.hostname === 'api.stripe.com') {
            if (path === '/v1/checkout/sessions') {
              creates++
              assert.ok(headers.get('Idempotency-Key'))
              const form = new URLSearchParams(String(init?.body))
              assert.equal(form.get('line_items[0][price]'), productRef)
              assert.equal(form.get('mode'), recurring ? 'subscription' : 'payment')
              metadata.starter_order = form.get('metadata[starter_order]')!
              metadata.starter_proof = form.get('metadata[starter_proof]')!
              return reply({ id: checkoutId, livemode: false, url: appUrl })
            }
            if (path === '/v1/checkout/sessions/' + checkoutId) return reply({
              livemode: false, metadata, mode: 'payment', payment_status: 'paid', currency: 'usd', amount_total: 1000,
              line_items: { data: [{ quantity: 1, amount_subtotal: 1000, price: { id: productRef } }] },
              payment_intent: intent, customer: 'customer_fixture', total_details: { amount_tax: 0, amount_discount: 0 },
            })
            if (path === '/v1/invoices/invoice_fixture') return reply({
              livemode: false, amount_paid: 1000, status: 'paid', currency: 'usd', customer: 'customer_fixture',
              payment_intent: intent, subscription: { id: subscriptionId, metadata }, lines: { data: [
                { quantity: 1, type: 'subscription', amount: 1000, price: { id: productRef }, period: { start: starts, end: expires } },
              ] },
            })
          }
          if (url.hostname === 'test.dodopayments.com') {
            if (path === '/checkouts') {
              creates++
              assert.ok(headers.get('Idempotency-Key'))
              const data = jsonBody()
              assert.equal(data.product_cart[0].product_id, productRef)
              Object.assign(metadata, data.metadata)
              return reply({ session_id: checkoutId, checkout_url: appUrl })
            }
            if (path === '/payments/' + paymentId) return reply({
              business_id: business, metadata, status: 'succeeded', total_amount: 1000, tax: 0, currency: 'USD', customer,
              subscription_id: recurring ? subscriptionId : null,
              charge_type: recurring ? 'new' : null,
              product_cart: recurring ? null : [{ quantity: 1, product_id: productRef }],
              service_periods: recurring ? [{ subscription_id: subscriptionId, proration_factor: '1',
                starts_at: date(starts), ends_at: date(expires) }] : [],
            })
            if (path === '/subscriptions/' + subscriptionId) return reply({
              status: 'active', metadata, quantity: 1, recurring_pre_tax_amount: 1000, customer, product_id: productRef,
            })
          }
          if (url.hostname === 'api.waffo.ai') {
            if (path.endsWith('/issue-session-token')) {
              assert.equal(jsonBody().buyerIdentity, context.accountId)
              return reply({ data: { token: 'synthetic_buyer_token' } })
            }
            if (path.endsWith('/create-session')) {
              creates++
              const input = jsonBody()
              assert.ok(headers.get('X-Idempotency-Key'))
              assert.equal(input.productId, productRef)
              assert.equal(input.orderMerchantExternalId, input.metadata.starter_order)
              Object.assign(metadata, input.metadata)
              return reply({ data: { sessionId: checkoutId, checkoutUrl: appUrl } })
            }
          }
          throw new Error('unexpected_transport_request')
        })

        assert.deepEqual(Object.keys(adapters({ ...env, DEMO_MODE: 'true' })), [])
        assert.deepEqual(Object.keys(adapters({ ...env, COMMERCE_ORIGIN: 'http://localhost:5173' })), [])
        const result = await checkout(db, env, adapters(env), context, kind, 'checkout-request-000001', 'zh')
        assert.equal((await checkout(db, env, adapters(env), context, kind, 'checkout-request-000001', 'en')).order, result.order)
        assert.equal(creates, 1)
        assert.equal((await entitlements(db, context)).units, 0)
        assert.equal(sqlite.prepare('SELECT provider FROM starter_orders').get()?.provider, provider)

        const deliver = async (type: string, wrongMode = false, invalidSignature = false) => {
          let raw: string
          const signatures: Record<string, string> = {}
          if (provider === 'stripe') {
            const id = recurring ? 'invoice_fixture' : checkoutId
            raw = JSON.stringify({ id: 'evt_fixture', type, livemode: wrongMode, data: { object: { id } } })
            const stamp = now()
            signatures['Stripe-Signature'] = `t=${stamp},v1=` +
              createHmac('sha256', invalidSignature ? 'invalid' : signingKey).update(stamp + '.' + raw).digest('hex')
          } else if (provider === 'dodo') {
            const id = 'evt_fixture'
            const stamp = now()
            raw = JSON.stringify({ business_id: wrongMode ? 'wrong' : business, type, data: { payment_id: paymentId } })
            signatures['webhook-id'] = id
            signatures['webhook-timestamp'] = String(stamp)
            signatures['webhook-signature'] = 'v1,' + createHmac('sha256', invalidSignature ? Buffer.alloc(32) : dodoKey)
              .update(`${id}.${stamp}.${raw}`).digest('base64')
          } else {
            const stamp = Date.now()
            raw = JSON.stringify({ id: paymentId, eventType: type, eventId: paymentId, mode: wrongMode ? 'prod' : 'test',
              timestamp: date(now()), storeId: store, data: {
                orderMetadata: metadata, productMetadata: { starter_sku: kind }, orderMerchantExternalId: result.order,
                merchantProvidedBuyerIdentity: context.accountId, orderId: subscriptionId,
                currency: 'USD', paymentId, paymentStatus: 'succeeded', chargedAmount: '10.00', periodNumber: 1,
                currentPeriodStart: date(starts), currentPeriodEnd: date(expires),
                listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
              } })
            signatures['X-Waffo-Signature'] = invalidSignature ? 'malformed' :
              't=' + stamp + ',v1=' + sign('RSA-SHA256', Buffer.from(stamp + '.' + raw), privateKey).toString('base64')
          }
          return (await commerce(new Request(origin + '/api/commerce/webhooks/' + provider, {
            method: 'POST', body: raw, headers: signatures,
          }), env)).status
        }
        const event = provider === 'stripe' ? (recurring ? 'invoice.paid' : 'checkout.session.completed')
          : provider === 'dodo' ? 'payment.succeeded'
          : recurring ? 'subscription.payment_succeeded' : 'order.completed'

        assert.equal(await deliver(event, true), 401)
        assert.equal(await deliver(event, false, true), 401)
        assert.equal(await deliver(event), 200)
        if (provider === 'waffo' && recurring) {
          assert.equal((await entitlements(db, context)).units, 0)
          assert.equal(await deliver('subscription.activated'), 200)
        }
        assert.equal(await deliver(event), 200)
        const ent = await entitlements(db, context)
        assert.equal(ent.units, product.units)
        assert.deepEqual(ent.features, product.feature ? [product.feature] : [])
        assert.deepEqual(ent.subscriptions, recurring ? [result.order] : [])
        assert.equal(sqlite.prepare('SELECT count(*) AS count FROM starter_charges').get()?.count, 1)
      })
    }
  }
})

test('Stripe standard subscription cycles fulfill cleanly while proration upgrades, downgrades, overlapping periods and multi-sub anomalies route to review', async t => {
  const { db, env, sqlite } = fixture()
  const { context } = await seedIdentity(sqlite, 'stripe-proration')
  const starter = setting({ sku: 'starter-monthly', kind: 'subscription', amount: 1000, units: 100, feature: 'starter', refs: { stripe: 'price_starter' } })
  const pro = setting({ sku: 'pro-monthly', kind: 'subscription', amount: 3000, units: 400, feature: 'pro', refs: { stripe: 'price_pro' } })
  Object.assign(env, {
    COMMERCE_CATALOG: JSON.stringify({ defaultProvider: 'stripe', products: [starter, pro] }),
    STRIPE_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: signingKey,
  })
  const starts = now() - 60
  const expires = now() + 86400 * 30
  const metadata: Record<string, string> = {}
  const subId = 'sub_proration_1'

  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
    const url = new URL(target)
    if (url.pathname === '/v1/checkout/sessions') {
      const form = new URLSearchParams(String(init?.body))
      metadata.starter_order = form.get('metadata[starter_order]')!
      metadata.starter_proof = form.get('metadata[starter_proof]')!
      return Response.json({ id: 'cs_proration', livemode: false, url: 'https://checkout.example.test/stripe' })
    }
    if (url.pathname === '/v1/invoices/inv_base_cycle') {
      return Response.json({
        livemode: false, status: 'paid', currency: 'usd', customer: 'cus_proration',
        subtotal: 1000, amount_paid: 1000,
        payment_intent: { id: 'pi_base_1', status: 'succeeded', amount_received: 1000 },
        subscription: { id: subId, metadata },
        lines: {
          has_more: false,
          data: [
            { type: 'subscription', proration: false, subscription: subId, quantity: 1, amount: 1000, price: { id: 'price_starter' }, period: { start: starts, end: expires } },
          ],
        },
      })
    }
    if (url.pathname === '/v1/invoices/inv_upgrade_with_cycle') {
      // Combined new cycle line ($30) + proration credit (-$5) -> must route to manual review.
      return Response.json({
        livemode: false, status: 'paid', currency: 'usd', customer: 'cus_proration',
        subtotal: 2500, amount_paid: 2500,
        payment_intent: { id: 'pi_upgrade_1', status: 'succeeded', amount_received: 2500 },
        subscription: { id: subId, metadata },
        lines: {
          has_more: false,
          data: [
            { type: 'invoiceitem', proration: true, subscription: subId, quantity: 1, amount: -500, price: { id: 'price_starter' }, period: { start: starts, end: expires } },
            { type: 'subscription', proration: false, subscription: subId, quantity: 1, amount: 3000, price: { id: 'price_pro' }, period: { start: starts, end: expires } },
          ],
        },
      })
    }
    if (url.pathname === '/v1/invoices/inv_midcycle_proration_only') {
      // Mid-cycle immediate upgrade: -$4 unused starter + $15 prorated pro = $11 -> must route to review, zero double-grant.
      return Response.json({
        livemode: false, status: 'paid', currency: 'usd', customer: 'cus_proration',
        subtotal: 1100, amount_paid: 1100,
        payment_intent: { id: 'pi_upgrade_2', status: 'succeeded', amount_received: 1100 },
        subscription: { id: subId, metadata },
        lines: {
          has_more: false,
          data: [
            { type: 'invoiceitem', proration: true, subscription: subId, quantity: 1, amount: -400, price: { id: 'price_starter', unit_amount: 1000 }, period: { start: starts + 10, end: expires } },
            { type: 'invoiceitem', proration: true, subscription: subId, quantity: 1, amount: 1500, price: { id: 'price_pro', unit_amount: 3000 }, period: { start: starts + 10, end: expires } },
          ],
        },
      })
    }
    if (url.pathname === '/v1/invoices/inv_downgrade_negative') {
      // Mid-cycle downgrade credit invoice -> must route to review.
      return Response.json({
        livemode: false, status: 'paid', currency: 'usd', customer: 'cus_proration',
        subtotal: -800, amount_paid: 0,
        subscription: { id: subId, metadata },
        lines: {
          has_more: false,
          data: [
            { type: 'invoiceitem', proration: true, subscription: subId, quantity: 1, amount: -1500, price: { id: 'price_pro' }, period: { start: starts + 20, end: expires } },
            { type: 'invoiceitem', proration: true, subscription: subId, quantity: 1, amount: 700, price: { id: 'price_starter' }, period: { start: starts + 20, end: expires } },
          ],
        },
      })
    }
    if (url.pathname === '/v1/invoices/inv_multi_sub_anomaly') {
      return Response.json({
        livemode: false, status: 'paid', currency: 'usd', customer: 'cus_proration',
        subtotal: 4000, amount_paid: 4000,
        payment_intent: { id: 'pi_anomaly', status: 'succeeded', amount_received: 4000 },
        subscription: { id: subId, metadata },
        lines: {
          has_more: false,
          data: [
            { type: 'subscription', proration: false, subscription: subId, quantity: 1, amount: 3000, price: { id: 'price_pro' }, period: { start: starts + 20, end: expires } },
            { type: 'subscription', proration: false, subscription: 'sub_other_999', quantity: 1, amount: 1000, price: { id: 'price_starter' }, period: { start: starts + 20, end: expires } },
          ],
        },
      })
    }
    if (url.pathname === '/v1/refunds/re_base_full') {
      return Response.json({
        id: 're_base_full', status: 'succeeded', currency: 'usd', amount: 1000, payment_intent: 'pi_base_1',
        charge: { livemode: false, currency: 'usd', refunded: true, amount_captured: 1000, payment_intent: 'pi_base_1' },
      })
    }
    throw new Error(`unexpected_stripe_path:${url.pathname}`)
  })

  await checkout(db, env, adapters(env), context, 'starter-monthly', 'stripe-proration-req-01', 'en')
  const sendStripe = async (eventId: string, type: string, objectId: string) => {
    const raw = JSON.stringify({ id: eventId, type, livemode: false, data: { object: { id: objectId } } })
    const stamp = now()
    const sig = `t=${stamp},v1=${createHmac('sha256', signingKey).update(`${stamp}.${raw}`).digest('hex')}`
    return commerce(new Request(`${origin}/api/commerce/webhooks/stripe`, {
      method: 'POST', body: raw, headers: { 'Stripe-Signature': sig },
    }), env)
  }

  // 1) Normal base subscription cycle grants 100 credits cleanly (and replay is idempotent).
  assert.equal((await sendStripe('evt_base_1', 'invoice.paid', 'inv_base_cycle')).status, 200)
  assert.equal((await sendStripe('evt_base_1', 'invoice.paid', 'inv_base_cycle')).status, 200)
  const afterBase = await entitlements(db, context)
  assert.equal(afterBase.units, 100)
  assert.deepEqual(afterBase.features, ['starter'])

  // 2) Combined proration + cycle invoice routes to review, zero extra credits granted.
  assert.equal((await sendStripe('evt_pro_cycle', 'invoice.paid', 'inv_upgrade_with_cycle')).status, 200)
  assert.equal((await entitlements(db, context)).units, 100)
  assert.equal(
    (sqlite.prepare("SELECT reason FROM starter_billing_reviews WHERE event_ref = 'evt_pro_cycle'").get() as { reason: string } | undefined)?.reason,
    'proration_requires_review',
  )

  // 3) Mid-cycle proration-only upgrade routes to review (never double-grants 400+100).
  assert.equal((await sendStripe('evt_pro_midcycle', 'invoice.paid', 'inv_midcycle_proration_only')).status, 200)
  assert.equal((await entitlements(db, context)).units, 100)
  assert.equal(
    (sqlite.prepare("SELECT reason FROM starter_billing_reviews WHERE event_ref = 'evt_pro_midcycle'").get() as { reason: string } | undefined)?.reason,
    'proration_requires_review',
  )

  // 4) Negative-net downgrade proration routes to review.
  assert.equal((await sendStripe('evt_downgrade_neg', 'invoice.paid', 'inv_downgrade_negative')).status, 200)
  assert.equal((await entitlements(db, context)).units, 100)
  assert.equal(
    (sqlite.prepare("SELECT reason FROM starter_billing_reviews WHERE event_ref = 'evt_downgrade_neg'").get() as { reason: string } | undefined)?.reason,
    'proration_requires_review',
  )

  // 5) Multi-subscription anomaly routes to review.
  assert.equal((await sendStripe('evt_multi_sub', 'invoice.paid', 'inv_multi_sub_anomaly')).status, 200)
  assert.equal((await entitlements(db, context)).units, 100)
  const reviewRow = sqlite.prepare("SELECT reason FROM starter_billing_reviews WHERE event_ref = 'evt_multi_sub'").get() as { reason: string } | undefined
  assert.equal(reviewRow?.reason, 'stripe_plan_change_or_multiple_lines')

  // 6) Full refund on the base cycle reclaims 100 credits cleanly.
  assert.equal((await sendStripe('evt_refund_base', 'refund.succeeded', 're_base_full')).status, 200)
  assert.equal((await sendStripe('evt_refund_base_upd', 'refund.updated', 're_base_full')).status, 200)
  assert.equal((await entitlements(db, context)).units, 0)
})

test('Dodo Payments forward-verifies flat, percentage rounding, stacked discounts without subtotal and strips tax from discount eligibility (I2 & I3)', async t => {
  const { db, env, sqlite } = fixture()
  const { context } = await seedIdentity(sqlite, 'dodo-flat')
  const pack = setting({ sku: 'pack-flat', kind: 'pack', amount: 1000, units: 100, discount: true, refs: { dodo: 'pdt_flat' } })
  const oddPack = setting({ sku: 'pack-odd', kind: 'pack', amount: 999, units: 90, discount: true, refs: { dodo: 'pdt_odd' } })
  const noDiscountPack = setting({ sku: 'pack-nodisc', kind: 'pack', amount: 1000, units: 100, discount: false, refs: { dodo: 'pdt_nodisc' } })
  Object.assign(env, {
    COMMERCE_CATALOG: JSON.stringify({ defaultProvider: 'dodo', products: [pack, oddPack, noDiscountPack] }),
    DODO_ENABLED: 'true', DODO_API_KEY: 'synthetic_fixture',
    DODO_WEBHOOK_SECRET: `whsec_${dodoKey.toString('base64')}`, DODO_BUSINESS_ID: business,
  })
  const metadataByKey: Record<string, Record<string, string>> = {}
  let checkoutCount = 0

  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
    const url = new URL(target)
    if (url.pathname === '/checkouts') {
      const body = JSON.parse(String(init?.body))
      const ref = body.product_cart[0].product_id
      checkoutCount++
      metadataByKey[`${ref}:${checkoutCount}`] = body.metadata
      return Response.json({ session_id: `dodo_cs_${ref}_${checkoutCount}`, checkout_url: 'https://checkout.example.test/dodo' })
    }
    if (url.pathname === '/payments/pay_flat_300') {
      // $10.00 list - $3.00 flat coupon = $7.00 paid (no subtotal field)
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_flat:1'], status: 'succeeded',
        total_amount: 700, tax: 0, currency: 'USD', customer: { customer_id: 'cus_dodo_1' },
        product_cart: [{ quantity: 1, product_id: 'pdt_flat' }],
        discounts: [{ business_id: business, type: 'flat', amount: 300, currency: 'USD' }],
      })
    }
    if (url.pathname === '/payments/pay_odd_50pct') {
      // I3: $9.99 list with 50% discount -> forward Math.round(999 * 0.5) = 500 paid without subtotal.
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_odd:2'], status: 'succeeded',
        total_amount: 500, tax: 0, currency: 'USD', customer: { customer_id: 'cus_dodo_odd' },
        product_cart: [{ quantity: 1, product_id: 'pdt_odd' }],
        discounts: [{ business_id: business, type: 'percentage', amount: 5000 }],
      })
    }
    if (url.pathname === '/payments/pay_stacked_flat_pct') {
      // I3: $10.00 list, -$1.00 flat then 20% off -> (1000 - 100) * 0.8 = 720 paid without subtotal.
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_flat:3'], status: 'succeeded',
        total_amount: 720, tax: 0, currency: 'USD', customer: { customer_id: 'cus_dodo_stack' },
        product_cart: [{ quantity: 1, product_id: 'pdt_flat' }],
        discounts: [
          { business_id: business, type: 'flat', amount: 100, currency: 'USD' },
          { business_id: business, type: 'percentage', amount: 2000 },
        ],
      })
    }
    // I2: Three regression cases on discount=false SKU (list=1000, flat discount=50):
    // tax < discount (tax=30 -> paid=980), tax == discount (tax=50 -> paid=1000), tax > discount (tax=80 -> paid=1030).
    if (url.pathname === '/payments/pay_tax_lt_disc') {
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_nodisc:4'], status: 'succeeded',
        total_amount: 980, tax: 30, currency: 'USD', customer: { customer_id: 'cus_dodo_t1' },
        product_cart: [{ quantity: 1, product_id: 'pdt_nodisc' }],
        discounts: [{ business_id: business, type: 'flat', amount: 50, currency: 'USD' }],
      })
    }
    if (url.pathname === '/payments/pay_tax_eq_disc') {
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_nodisc:5'], status: 'succeeded',
        total_amount: 1000, tax: 50, currency: 'USD', customer: { customer_id: 'cus_dodo_t2' },
        product_cart: [{ quantity: 1, product_id: 'pdt_nodisc' }],
        discounts: [{ business_id: business, type: 'flat', amount: 50, currency: 'USD' }],
      })
    }
    if (url.pathname === '/payments/pay_tax_gt_disc') {
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_nodisc:6'], status: 'succeeded',
        total_amount: 1030, tax: 80, currency: 'USD', customer: { customer_id: 'cus_dodo_t3' },
        product_cart: [{ quantity: 1, product_id: 'pdt_nodisc' }],
        discounts: [{ business_id: business, type: 'flat', amount: 50, currency: 'USD' }],
      })
    }
    if (url.pathname === '/payments/pay_tax_only_valid') {
      // Valid taxed purchase with NO discount on discount=false SKU: list=1000, tax=80, paid=1080.
      return Response.json({
        business_id: business, metadata: metadataByKey['pdt_nodisc:7'], status: 'succeeded',
        total_amount: 1080, tax: 80, currency: 'USD', customer: { customer_id: 'cus_dodo_t4' },
        product_cart: [{ quantity: 1, product_id: 'pdt_nodisc' }],
        discounts: [],
      })
    }
    throw new Error(`unexpected_dodo_path:${url.pathname}`)
  })

  await checkout(db, env, adapters(env), context, 'pack-flat', 'dodo-flat-req-00001', 'en')
  await checkout(db, env, adapters(env), context, 'pack-odd', 'dodo-odd-req-000002', 'en')
  await checkout(db, env, adapters(env), context, 'pack-flat', 'dodo-stack-req-0003', 'en')
  await checkout(db, env, adapters(env), context, 'pack-nodisc', 'dodo-nodisc-req-0004', 'en')
  await checkout(db, env, adapters(env), context, 'pack-nodisc', 'dodo-nodisc-req-0005', 'en')
  await checkout(db, env, adapters(env), context, 'pack-nodisc', 'dodo-nodisc-req-0006', 'en')
  await checkout(db, env, adapters(env), context, 'pack-nodisc', 'dodo-nodisc-req-0007', 'en')

  const deliverDodo = async (eventId: string, paymentId: string) => {
    const stamp = now()
    const raw = JSON.stringify({ business_id: business, type: 'payment.succeeded', data: { payment_id: paymentId } })
    const sig = `v1,${createHmac('sha256', dodoKey).update(`${eventId}.${stamp}.${raw}`).digest('base64')}`
    return commerce(new Request(`${origin}/api/commerce/webhooks/dodo`, {
      method: 'POST', body: raw,
      headers: { 'webhook-id': eventId, 'webhook-timestamp': String(stamp), 'webhook-signature': sig },
    }), env)
  }

  // Flat, 999 50%-off rounding, and flat+percentage stacked discounts without subtotal all succeed!
  assert.equal((await deliverDodo('evt_dodo_flat_ok', 'pay_flat_300')).status, 200)
  assert.equal((await entitlements(db, context)).units, 100)
  assert.equal((await deliverDodo('evt_dodo_odd_ok', 'pay_odd_50pct')).status, 200)
  assert.equal((await entitlements(db, context)).units, 190)
  assert.equal((await deliverDodo('evt_dodo_stack_ok', 'pay_stacked_flat_pct')).status, 200)
  assert.equal((await entitlements(db, context)).units, 290)

  // Tax < discount, tax == discount, tax > discount on allow_discount=false MUST all be rejected to review!
  for (const [evt, pay] of [
    ['evt_tax_lt', 'pay_tax_lt_disc'],
    ['evt_tax_eq', 'pay_tax_eq_disc'],
    ['evt_tax_gt', 'pay_tax_gt_disc'],
  ]) {
    assert.equal((await deliverDodo(evt, pay)).status, 200)
    assert.equal((await entitlements(db, context)).units, 290)
    const rev = sqlite.prepare('SELECT reason FROM starter_billing_reviews WHERE event_ref = ?').get(evt) as { reason: string } | undefined
    assert.equal(rev?.reason, 'payment_details_mismatch')
  }

  // Valid taxed order with zero discount succeeds cleanly.
  assert.equal((await deliverDodo('evt_tax_only_ok', 'pay_tax_only_valid')).status, 200)
  assert.equal((await entitlements(db, context)).units, 390)
})

test('SOLID OCP: custom payment provider plugs into billing without modifying core orchestration', async () => {
  const { db, env, sqlite } = fixture()
  const { context } = await seedIdentity(sqlite, 'ocp-provider')
  const customProduct = setting({ sku: 'custom-pack', provider: 'custompay', units: 250, amount: 1500, refs: { custompay: 'item_250' } })
  env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'custompay', products: [customProduct] })

  const customAdapter: PaymentAdapter = {
    id: 'custompay',
    checkoutEnabled: true,
    async create(order) { return { id: 'cp_sess_' + order.id, url: 'https://custompay.example.test/pay/' + order.id } },
    async read(_req, raw) {
      const payload = JSON.parse(raw)
      return { eventId: payload.id, event: payload.event }
    },
    async portal() { return 'https://custompay.example.test/portal' },
  }
  registerProviderPolicy('custompay', customAdapter)
  registerPaymentProvider('custompay', () => customAdapter)

  const ordered = await checkout(db, env, adapters(env), context, 'custom-pack', 'custom-ocp-req-0001', 'en')
  const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(ordered.order) as unknown as Order
  const proof = await paymentProof(env, order)
  const webhookRes = await commerce(new Request(origin + '/api/commerce/webhooks/custompay', {
    method: 'POST',
    body: JSON.stringify({
      id: 'cp_evt_1',
      event: {
        type: 'payment', order: { id: order.id, proof }, payment: 'cp_pay_1', cycle: 'one',
        product: 'item_250', currency: 'USD', amount: 1500, list: 1500, due: 1500, customer: 'cp_cus_1',
      },
    }),
  }), env)
  assert.equal(webhookRes.status, 200)
  assert.equal((await entitlements(db, context)).units, 250)
})

test('a7s_visitor_id zero-code revenue attribution passes valid 32-hex IDs to Stripe, Dodo, and Waffo and strips invalid or PII values silently', async t => {
  const validVisitorId = '0123456789abcdef0123456789abcdef'
  const invalidValues: unknown[] = [
    undefined,
    '',
    'buyer@example.com',
    '0123456789ABCDEF0123456789ABCDEF',
    '0123456789abcdef0123456789abcde',
    '0123456789abcdef0123456789abcdef0',
    'not-hex-zzzzzzzzzzzzzzzzzzzzzzzz',
    { id: validVisitorId },
  ]

  for (const provider of providers) {
    for (const kind of ['pack', 'subscription', 'feature'] as const) {
      await t.test(`${provider}/${kind}`, async t => {
        const { db, env, sqlite } = fixture()
        const { context } = await seedIdentity(sqlite, `a7s-${provider}-${kind}`)
        const product: Product = setting({
          sku: `a7s-${kind}`,
          kind,
          units: kind === 'feature' ? 0 : 100,
          feature: kind === 'feature' ? 'watermark_removal' : kind === 'subscription' ? 'pro' : undefined,
          refs: { stripe: 'price_a7s', dodo: 'pdt_a7s', waffo: 'PROD_' + 'A'.repeat(22) },
        })
        Object.assign(env, {
          COMMERCE_CATALOG: JSON.stringify({ defaultProvider: provider, products: [product] }),
          STRIPE_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: signingKey,
          DODO_ENABLED: 'true', DODO_API_KEY: 'synthetic_fixture', DODO_WEBHOOK_SECRET: 'whsec_' + dodoKey.toString('base64'),
          DODO_BUSINESS_ID: business, WAFFO_ENABLED: 'true', WAFFO_STORE_ID: store,
          WAFFO_MERCHANT_ID: merchantId, WAFFO_PRIVATE_KEY: privatePem, WAFFO_WEBHOOK_PUBLIC_KEY: publicPem,
        })

        const captured: Array<{ sessionMeta: Record<string, string | null>; nestedMeta?: Record<string, string | null> }> = []
        let seq = 0
        t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
          const url = new URL(target)
          const path = url.pathname
          if (url.hostname === 'api.stripe.com' && path === '/v1/checkout/sessions') {
            const form = new URLSearchParams(String(init?.body))
            const prefix = kind === 'subscription' ? 'subscription_data' : 'payment_intent_data'
            captured.push({
              sessionMeta: {
                starter_order: form.get('metadata[starter_order]'),
                starter_proof: form.get('metadata[starter_proof]'),
                a7s_visitor_id: form.get('metadata[a7s_visitor_id]'),
              },
              nestedMeta: {
                starter_order: form.get(`${prefix}[metadata][starter_order]`),
                starter_proof: form.get(`${prefix}[metadata][starter_proof]`),
                a7s_visitor_id: form.get(`${prefix}[metadata][a7s_visitor_id]`),
              },
            })
            return Response.json({ id: `cs_a7s_${++seq}`, livemode: false, url: 'https://checkout.example.test/stripe' })
          }
          if (url.hostname === 'test.dodopayments.com' && path === '/checkouts') {
            const body = JSON.parse(String(init?.body))
            captured.push({ sessionMeta: body.metadata })
            return Response.json({ session_id: `dodo_a7s_${++seq}`, checkout_url: 'https://checkout.example.test/dodo' })
          }
          if (url.hostname === 'api.waffo.ai') {
            if (path.endsWith('/issue-session-token')) {
              return Response.json({ data: { token: 'synthetic_buyer_token' } })
            }
            if (path.endsWith('/create-session')) {
              const body = JSON.parse(String(init?.body))
              captured.push({ sessionMeta: body.metadata })
              return Response.json({ data: { sessionId: `waffo_a7s_${++seq}`, checkoutUrl: 'https://checkout.example.test/waffo' } })
            }
          }
          throw new Error(`unexpected_transport_request: ${target}`)
        })

        // 1. Valid 32-char lowercase hex visitor ID is attached cleanly.
        await checkout(db, env, adapters(env), context, product.sku, `a7s-valid-key-${provider}-${kind}`, 'en', validVisitorId)
        assert.equal(captured.length, 1)
        assert.equal(captured[0].sessionMeta.a7s_visitor_id, validVisitorId)
        assert.ok(captured[0].sessionMeta.starter_order)
        assert.ok(captured[0].sessionMeta.starter_proof)
        if (provider === 'stripe') {
          assert.equal(captured[0].nestedMeta?.a7s_visitor_id, validVisitorId)
        }

        // 2. Invalid / PII / uppercase / empty values are silently stripped without blocking checkout.
        for (let i = 0; i < invalidValues.length; i++) {
          await checkout(db, env, adapters(env), context, product.sku, `a7s-invalid-${provider}-${kind}-${i}-pad`, 'en', invalidValues[i])
          const latest = captured.at(-1)!
          if (provider === 'stripe') {
            assert.equal(latest.sessionMeta.a7s_visitor_id, null)
            assert.equal(latest.nestedMeta?.a7s_visitor_id, null)
          } else {
            assert.equal('a7s_visitor_id' in latest.sessionMeta, false)
          }
        }
      })
    }
  }
})

test('HTTP POST /api/commerce/checkout forwards a7sVisitorId and a7s_visitor_id and ignores PII silently', async t => {
  const { env, sqlite } = fixture()
  const { cookie, context } = await seedIdentity(sqlite, 'http-a7s-checkout')
  const product: Product = setting({
    sku: 'http-pack',
    kind: 'pack',
    units: 50,
    refs: { dodo: 'pdt_http_a7s' },
  })
  Object.assign(env, {
    COMMERCE_CATALOG: JSON.stringify({ defaultProvider: 'dodo', products: [product] }),
    DODO_ENABLED: 'true', DODO_API_KEY: 'synthetic_fixture', DODO_WEBHOOK_SECRET: 'whsec_' + dodoKey.toString('base64'),
    DODO_BUSINESS_ID: business,
  })
  const seenMetadata: Array<Record<string, unknown>> = []
  let n = 0
  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
    const url = new URL(target)
    if (url.hostname === 'test.dodopayments.com' && url.pathname === '/checkouts') {
      seenMetadata.push(JSON.parse(String(init?.body)).metadata)
      return Response.json({ session_id: `dodo_http_${++n}`, checkout_url: 'https://checkout.example.test/dodo' })
    }
    throw new Error(`unexpected_transport_request: ${target}`)
  })

  const scope = context.accountId + ':0'
  const postCheckout = (payload: Record<string, unknown>) =>
    commerce(commerceRequest('checkout', payload, cookie, scope), env)

  const vid1 = 'abcdef0123456789abcdef0123456789'
  const vid2 = 'fedcba9876543210fedcba9876543210'
  assert.equal((await postCheckout({ sku: 'http-pack', key: 'http-a7s-key-000001', language: 'en', a7sVisitorId: vid1 })).status, 200)
  assert.equal((await postCheckout({ sku: 'http-pack', key: 'http-a7s-key-000002', language: 'en', a7s_visitor_id: vid2 })).status, 200)
  assert.equal((await postCheckout({ sku: 'http-pack', key: 'http-a7s-key-000003', language: 'en', a7sVisitorId: 'secret@pii.example' })).status, 200)

  assert.equal(seenMetadata[0].a7s_visitor_id, vid1)
  assert.equal(seenMetadata[1].a7s_visitor_id, vid2)
  assert.equal('a7s_visitor_id' in seenMetadata[2], false)
})

test('P1-1: retrying same requestKey after lost upstream response locks first checkout snapshot (a7s_visitor_id & locale) byte-for-byte across Stripe, Dodo, and Waffo', async t => {
  const lateVisitorId = '0123456789abcdef0123456789abcdef'
  for (const provider of providers) {
    await t.test(`${provider} retry locks initial snapshot and idempotency key`, async t => {
      const { db, env, sqlite } = fixture()
      const { context } = await seedIdentity(sqlite, `p1-1-retry-${provider}`)
      const product: Product = setting({
        sku: `p1-1-${provider}`,
        kind: 'pack',
        units: 100,
        refs: { stripe: 'price_retry', dodo: 'pdt_retry', waffo: 'PROD_' + 'R'.repeat(22) },
      })
      Object.assign(env, {
        COMMERCE_CATALOG: JSON.stringify({ defaultProvider: provider, products: [product] }),
        STRIPE_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: signingKey,
        DODO_ENABLED: 'true', DODO_API_KEY: 'synthetic_fixture', DODO_WEBHOOK_SECRET: 'whsec_' + dodoKey.toString('base64'),
        DODO_BUSINESS_ID: business, WAFFO_ENABLED: 'true', WAFFO_STORE_ID: store,
        WAFFO_MERCHANT_ID: merchantId, WAFFO_PRIVATE_KEY: privatePem, WAFFO_WEBHOOK_PUBLIC_KEY: publicPem,
      })

      const outbound: Array<{ url: string; idempotencyKey: string | null; body: string }> = []
      let failAttempt = true
      t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
        const url = new URL(target)
        const headers = new Headers(init?.headers)
        if (url.hostname === 'api.waffo.ai' && url.pathname.endsWith('/issue-session-token')) {
          return Response.json({ data: { token: 'synthetic_buyer_token' } })
        }
        const idempotencyHeader = provider === 'waffo' ? 'x-idempotency-key' : 'idempotency-key'
        outbound.push({
          url: target,
          idempotencyKey: headers.get(idempotencyHeader),
          body: String(init?.body ?? ''),
        })
        if (failAttempt) throw new Error('simulated_lost_response_after_upstream_accept')
        if (provider === 'stripe') {
          return Response.json({ id: 'cs_retry_ok', livemode: false, url: 'https://checkout.example.test/stripe' })
        }
        if (provider === 'dodo') {
          return Response.json({ session_id: 'dodo_retry_ok', checkout_url: 'https://checkout.example.test/dodo' })
        }
        return Response.json({ data: { sessionId: 'waffo_retry_ok', checkoutUrl: 'https://checkout.example.test/waffo' } })
      })

      const reqKey = `p1-1-same-key-${provider}-0001`
      // First attempt: tracker not ready (undefined) and locale 'en'; upstream accepted but response lost before checkout_url stored.
      await assert.rejects(
        () => checkout(db, env, adapters(env), context, product.sku, reqKey, 'en', undefined),
        /provider_retry/,
      )
      const firstOutboundCount = outbound.length
      assert.ok(firstOutboundCount >= 1)
      const midOrder = sqlite.prepare('SELECT id, checkout_url, checkout_lock, checkout_locked_until FROM starter_orders WHERE request_key = ?')
        .get(reqKey) as { id: string; checkout_url: string | null; checkout_lock: string | null; checkout_locked_until: number | null }
      assert.equal(midOrder.checkout_url, null)
      assert.equal(midOrder.checkout_locked_until, null)
      assert.equal(midOrder.checkout_lock, 'snap:v1:en:')

      // Also simulate a crash takeover where an expired lease still embeds the initial snapshot.
      sqlite.prepare('UPDATE starter_orders SET checkout_lock = ?, checkout_locked_until = ? WHERE id = ?')
        .run('lease:crashed_worker_token|snap:v1:en:', 1, midOrder.id)

      // Second attempt: tracker is now ready with valid visitor ID and caller passes a different locale ('zh').
      failAttempt = false
      const res = await checkout(db, env, adapters(env), context, product.sku, reqKey, 'zh', lateVisitorId)
      assert.equal(res.order, midOrder.id)
      assert.equal(outbound.length, firstOutboundCount + 1)
      const retryReq = outbound.at(-1)!
      const expectedIdempotencyKey = `starter-${midOrder.id}`
      assert.equal(retryReq.url, outbound[0].url)
      assert.equal(outbound[0].idempotencyKey, expectedIdempotencyKey, `${provider} first attempt must send non-empty idempotency key`)
      assert.equal(retryReq.idempotencyKey, expectedIdempotencyKey, `${provider} retry attempt must reuse exact idempotency key`)
      assert.equal(retryReq.body, outbound[0].body, `${provider} retry outbound payload must match first attempt byte-for-byte`)
      assert.doesNotMatch(retryReq.body, new RegExp(lateVisitorId))

      const finalOrder = sqlite.prepare('SELECT checkout_lock, checkout_locked_until, checkout_url FROM starter_orders WHERE id = ?')
        .get(midOrder.id) as { checkout_lock: string | null; checkout_locked_until: number | null; checkout_url: string | null }
      assert.equal(finalOrder.checkout_lock, null)
      assert.equal(finalOrder.checkout_locked_until, null)
      assert.ok(finalOrder.checkout_url?.startsWith('https://checkout.example.test/'))
    })
  }
})
