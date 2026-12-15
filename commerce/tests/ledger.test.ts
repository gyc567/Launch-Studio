import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentToken, createTeam, inviteMember, removeMember, resolveAccount, switchAccount, acceptInvite } from '../../src/commerce/accounts.ts'
import { applyEvent, checkout, entitlements, paymentProof, portal, type Adapter, type Order, type PaymentEvent, type Provider } from '../../src/commerce/billing.ts'
import { digest, now, token } from '../../src/commerce/db.ts'
import { locales, messages } from '../../src/commerce/messages.ts'
import { claimTask, readTask, recoverTaskReservation, releaseTask, reserveTask, settleTask, taskFilePrefix } from '../../src/commerce/tasks.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { fixture, origin, request, seedIdentity, setting } from './fixture.ts'

const providerDouble: Adapter = {
  async create(order) { return { id: 'session_' + order.id, url: 'https://payments.example.test/' + order.id } },
  async read() { throw new Error('send_normalized_fixture') },
  async portal() { return 'https://payments.example.test/portal' },
}

async function buyPack(f: ReturnType<typeof fixture>, suffix: string, provider: Provider = 'stripe') {
  const { db, env, sqlite } = f
  const user = await seedIdentity(sqlite, suffix)
  env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: provider, products: [setting()] })
  const ordered = await checkout(db, env, { [provider]: providerDouble }, user.context, 'pack', 'request-key-0000001', 'en')
  const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(ordered.order) as unknown as Order
  const event = {
    type: 'payment', order: { id: order.id, proof: await paymentProof(env, order) }, payment: 'charge_' + suffix,
    cycle: 'one', currency: 'USD', product: order.product_ref, amount: 1000, list: 1000, due: 1000, customer: 'customer_' + suffix,
  } satisfies PaymentEvent
  return { ...user, order, event }
}

test('eight localized sign-in requests complete the passwordless and account restoration path', async () => {
  const f = fixture()
  const { db, env, passwordless } = f
  for (const language of locales) {
    const destination = 'synthetic-' + language + '@example.test'
    assert.equal((await commerce(request('login', { email: destination, language }), env)).status, 202)
    const captured = passwordless.at(-1)!
    assert.equal(captured.subject, messages[language].emailSubject)
    const link = new URL(captured.text.split('\n\n')[1])
    assert.equal(link.origin, origin)
    assert.equal(link.searchParams.get('lang'), language)
    const secret = link.hash.slice('#login='.length)
    const redeem = await commerce(request('redeem', { token: secret }), env)
    const cookie = redeem.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    assert.equal(redeem.status, 200)
    assert.match(redeem.headers.get('Set-Cookie') ?? '', /HttpOnly; SameSite=Strict; Secure/)
    const profile = await commerce(request('account', undefined, cookie), env)
    const account = await profile.json()
    assert.equal(account.kind, 'personal')
    assert.equal((await commerce(request('redeem', { token: secret }), env)).status, 401)
    const scope = account.accountId + ':0'
    assert.equal((await commerce(request('logout', {}, cookie, scope), env)).status, 200)
    assert.equal((await commerce(request('account', undefined, cookie), env)).status, 401)
    assert.equal((await commerce(request('login', { email: destination, language }), env)).status, 202)
    const newSecret = new URL(passwordless.at(-1)!.text.split('\n\n')[1]).hash.slice('#login='.length)
    const restoration = await commerce(request('redeem', { token: newSecret }), env)
    const recovered = await resolveAccount(request('account', undefined, restoration.headers.get('Set-Cookie')!.split(';')[0]), env)
    assert.equal(recovered.accountId, account.accountId)
  }
  assert.equal((await db.prepare('SELECT count(*) AS count FROM starter_users').bind().first<{ count: number }>())?.count, 8)
  assert.equal((await commerce(request('login', { email: 'sample@example.test' }), { ...env, DEMO_MODE: 'true' })).status, 503)
})

test('shared REST/MCP intent reserves once and refunds only the original batch with consumed tasks exposed for review', async () => {
  const f = fixture()
  const { db, env, sqlite } = f
  const { context, order, event } = await buyPack(f, 'member')
  assert.deepEqual(await entitlements(db, context), { units: 0, features: [], subscriptions: [] })
  await Promise.all([
    applyEvent(db, env, 'stripe', 'test', 'evt_charge_first', event),
    applyEvent(db, env, 'stripe', 'test', 'evt_charge_first', event),
    applyEvent(db, env, 'stripe', 'test', 'evt_secondary_delivery', event),
  ])
  const inputHash = await digest('normalized-input')
  const payload = { taskKey: 'shared-request-901', inputHash, units: 60 }
  const [one, two] = await Promise.all([reserveTask(db, context, payload), reserveTask(db, context, payload)])
  assert.equal(one.task.id, two.task.id)
  assert.equal(Number(one.created) + Number(two.created), 1)
  assert.equal((await entitlements(db, context)).units, 40)
  await assert.rejects(reserveTask(db, context, { ...payload, units: 61 }), /idempotency_conflict/)
  await assert.rejects(reserveTask(db, context, { ...payload, taskKey: 'new-request-0000', units: 41 }), /insufficient_credits/)
  const claim = await claimTask(db, one.task.id)
  assert.ok(claim)
  assert.equal(await claimTask(db, one.task.id), null)
  assert.equal((await settleTask(db, one.task.id, claim.lease))?.state, 'spent')
  assert.equal((await releaseTask(db, one.task.id, claim.lease))?.state, 'spent')

  const partial: PaymentEvent = { type: 'refund', refund: 'refund_partial', payment: event.payment, amount: 300, full: false, currency: 'USD' }
  await applyEvent(db, env, 'stripe', 'test', 'evt_partial', partial)
  assert.equal((await entitlements(db, context)).units, 40)
  const held = await reserveTask(db, context, { taskKey: 'held-request-0000', inputHash, units: 10 })
  const refund: PaymentEvent = { ...partial, refund: 'refund_full', amount: 1000, full: true }
  await applyEvent(db, env, 'stripe', 'test', 'evt_full', refund)
  await applyEvent(db, env, 'stripe', 'test', 'evt_full_repeat', refund)
  assert.equal((await entitlements(db, context)).units, 0)
  assert.equal((await settleTask(db, held.task.id))?.state, 'released')
  assert.equal(sqlite.prepare("SELECT units FROM starter_credit_ledger WHERE action = 'reclaim'").get()?.units, 40)
  assert.equal(sqlite.prepare("SELECT units FROM starter_credit_ledger WHERE action = 'spend'").get()?.units, 60)
  assert.equal(sqlite.prepare('SELECT status FROM starter_orders WHERE id = ?').get(order.id)?.status, 'refunded')
  assert.equal(sqlite.prepare("SELECT status FROM starter_refunds WHERE refund_ref = 'refund_partial'").get()?.status, 'review')
  await applyEvent(db, env, 'stripe', 'test', 'evt_late_paid', event)
  assert.equal((await entitlements(db, context)).units, 0)
})

test('team removal fences stale sessions and tokens, and narrowly recovers a stranded reservation', async () => {
  const f = fixture()
  const { db, env, sqlite } = f
  const alice = await buyPack(f, 'alice')
  const bob = await seedIdentity(sqlite, 'bob')
  const teamId = await createTeam(db, alice.context, token())
  await switchAccount(db, alice.context, teamId, true)
  const current = await resolveAccount(request('account', undefined, alice.cookie), env)
  const code = await inviteMember(db, env, current, 'test@example.test')
  const inviteHash = sqlite.prepare('SELECT login_hash FROM starter_team_invites').get()?.login_hash
  sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?').run(String(inviteHash), bob.context.userId)
  await acceptInvite(db, bob.context, code)
  await assert.rejects(acceptInvite(db, bob.context, code), /invalid_link/)
  await switchAccount(db, bob.context, teamId, true)
  const team = await resolveAccount(request('account', undefined, bob.cookie), env)
  const bearer = await createAgentToken(db, team)
  const agentRequest = new Request(origin, { headers: { Authorization: 'Bearer ' + bearer } })
  const agent = await resolveAccount(agentRequest, env)
  assert.equal(agent.accountId, teamId)
  assert.equal((await commerce(request('account', undefined, bob.cookie), { ...env, COMMERCE_TEAMS: 'false' })).status, 401)

  // Personal funds cannot be spent while working in the team.
  await applyEvent(db, env, 'stripe', 'test', 'evt_alice', alice.event)
  const inputHash = await digest('same normalized input')
  const payload = { taskKey: 'compensation-001', inputHash, units: 25 }
  await assert.rejects(reserveTask(db, agent, payload), /insufficient_credits/)
  const ordered = await checkout(db, env, { stripe: providerDouble }, current, 'pack', 'team-checkout-000001', 'en')
  const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(ordered.order) as unknown as Order
  const paid = { ...alice.event, payment: 'team_charge', order: { id: order.id, proof: await paymentProof(env, order) } }
  await applyEvent(db, env, 'stripe', 'test', 'evt_team', paid)
  const stranded = await reserveTask(db, team, payload)
  const spent = await reserveTask(db, team, { ...payload, taskKey: 'compensation-002' })
  await settleTask(db, spent.task.id)
  assert.match(taskFilePrefix(stranded.task), new RegExp('^accounts/' + teamId + '/tasks/'))
  assert.equal((await entitlements(db, current)).units, 50)

  await removeMember(db, current, team.userId)
  await assert.rejects(resolveAccount(agentRequest, env), /sign_in_required/)
  await assert.rejects(reserveTask(db, team, payload), /scope_changed/)
  const fallback = await resolveAccount(request('account', undefined, bob.cookie), env)
  assert.equal(fallback.kind, 'personal')
  assert.equal(await readTask(db, fallback, stranded.task.id), null)
  assert.equal(await recoverTaskReservation(db, { ...fallback, ...payload }), null)
  assert.equal(await recoverTaskReservation(db, { ...team, ...payload, userId: current.userId }), null)
  assert.equal(await recoverTaskReservation(db, { ...team, ...payload, units: 24 }), null)
  const rehydrated = await recoverTaskReservation(db, { ...team, ...payload })
  assert.equal(rehydrated?.id, stranded.task.id)
  assert.equal((await releaseTask(db, rehydrated!.id))?.state, 'released')
  assert.equal((await releaseTask(db, rehydrated!.id))?.state, 'released')
  assert.equal((await settleTask(db, rehydrated!.id))?.state, 'released')
  assert.equal((await releaseTask(db, spent.task.id))?.state, 'spent')
  assert.equal((await entitlements(db, current)).units, 75)
})

test('refund before charge, subscription period ordering and independent dispatch by product', async () => {
  const f = fixture()
  const { db, env, sqlite } = f
  const user = await buyPack(f, 'renewal')
  const { context, event } = user
  await applyEvent(db, env, 'stripe', 'test', 'evt_refunded_first', {
    type: 'refund', refund: 'early', payment: event.payment, amount: 1000, full: true, currency: 'USD',
  })
  await applyEvent(db, env, 'stripe', 'test', 'evt_paid_late', event)
  assert.equal((await entitlements(db, context)).units, 0)
  const sub = setting({ sku: 'pro', kind: 'subscription', feature: 'pro', units: 70, provider: 'waffo',
    refs: { waffo: 'PROD_pro' } })
  env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'stripe', products: [sub] })
  await assert.rejects(checkout(db, env, { stripe: providerDouble }, context, 'pro', 'subscription-0001', 'en'), /provider_unavailable/)
  const ordered = await checkout(db, env, { stripe: providerDouble, waffo: providerDouble }, context, 'pro', 'subscription-0001', 'en')
  env.COMMERCE_CATALOG = JSON.stringify({ defaultProvider: 'dodo', products: [sub] })
  assert.equal((await checkout(db, env, { waffo: providerDouble }, context, 'pro', 'subscription-0001', 'en')).order, ordered.order)
  const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(ordered.order) as unknown as Order
  const ref = { id: order.id, proof: await paymentProof(env, order) }
  const payment = { ...event, order: ref, payment: 'PAY_renewal', cycle: '2', product: 'PROD_pro',
    productSku: 'pro', subscription: 'ORD_renewal', customer: context.accountId }
  await applyEvent(db, env, 'waffo', 'test', 'subscription.payment_succeeded:PAY_renewal', payment)
  assert.equal((await entitlements(db, context)).units, 0)
  const period: PaymentEvent = { type: 'subscription', order: ref, subscription: payment.subscription,
    customer: context.accountId, state: 'active', at: now(), cycle: '2', starts: now() - 3, expires: now() + 3600 }
  await applyEvent(db, env, 'waffo', 'test', 'subscription.renewed:ORD_renewal', period)
  assert.equal((await entitlements(db, context)).units, 70)
  await applyEvent(db, env, 'waffo', 'test', 'subscription.paused:ORD_renewal', { ...period, state: 'paused', at: now() + 2 })
  assert.equal((await entitlements(db, context)).units, 0)
  await applyEvent(db, env, 'waffo', 'test', 'subscription.late:ORD_renewal', { ...period, state: 'active', at: now() + 1 })
  assert.equal((await entitlements(db, context)).units, 0)
  await applyEvent(db, env, 'waffo', 'test', 'subscription.recovered:ORD_renewal', { ...period, state: 'active', at: now() + 3 })
  assert.equal((await entitlements(db, context)).units, 70)
})

test('Dodo portal links require the verified payer on the original personal account', async () => {
  const f = fixture()
  const { db, env } = f
  const { context, order, event } = await buyPack(f, 'portal', 'dodo')
  env.COMMERCE_TEAMS = 'false'
  await applyEvent(db, env, 'dodo', 'test', 'evt_portal_payment', { ...event, portalLoginHash: 'different-mailbox' })
  assert.equal((await entitlements(db, context)).units, 100)
  await assert.rejects(portal(db, env, { dodo: providerDouble }, context, order.id), /provider_portal_scope/)
  await applyEvent(db, env, 'dodo', 'test', 'evt_portal_verified', { ...event, portalLoginHash: 'hash-portal' })
  assert.match((await portal(db, env, { dodo: providerDouble }, context, order.id)).url, /portal$/)
  await assert.rejects(portal(db, { ...env, COMMERCE_TEAMS: 'true' }, { dodo: providerDouble }, context, order.id), /provider_portal_scope/)
})

test('account readiness and localized catalog keep checkout and preview sign-in closed when unconfigured', async () => {
  const { env, sqlite } = fixture()
  const { context, cookie } = await seedIdentity(sqlite, 'ui')
  assert.deepEqual(await (await commerce(request('status'), env)).json(), { status: 'ready', canEmail: true })
  assert.deepEqual(await (await commerce(request('status'), { ...env, TEST_PROTECTION: 'true' })).json(),
    { status: 'protected_demo' })
  assert.deepEqual(await (await commerce(request('status'), { ...env, COMMERCE_DB: undefined })).json(), { status: 'setup' })
  assert.equal((await commerce(request('local-sign-in', {}), { ...env, COMMERCE_LOCAL_PREVIEW: 'true' })).status, 404)
  assert.equal((await commerce(request('account', undefined, cookie), { ...env, TEST_PROTECTION: 'true' })).status, 503)
  const display = { en: { name: 'Monthly Pro' }, zh: { name: '专业版月付', description: '按月发放积分' } }
  const products = [setting({ sku: 'pro-monthly', kind: 'subscription', interval: 'monthly', display })]
  const billing = await commerce(request('billing', undefined, cookie, context.accountId + ':' + context.scopeVersion),
    { ...env, COMMERCE_CATALOG: JSON.stringify({ products }) })
  assert.equal(billing.status, 200)
  const profile = await billing.json()
  assert.deepEqual(profile.products, [{
    sku: 'pro-monthly', amount: 1000, currency: 'USD', kind: 'subscription', units: 100, display, interval: 'monthly', available: false,
  }])
  assert.deepEqual(profile.channels, { stripe: 'disabled', dodo: 'disabled', waffo: 'disabled' })
  assert.deepEqual(profile.orders, [])
})

test('cross-batch mixed hold + single-batch full refund preserves exact ledger conservation with zero double-recording', async () => {
  const f = fixture()
  const { db, env, sqlite } = f
  const user = await seedIdentity(sqlite, 'cross-batch')
  env.COMMERCE_CATALOG = JSON.stringify({
    defaultProvider: 'stripe',
    products: [
      setting({ sku: 'pack-a', units: 60, amount: 600, refs: { stripe: 'price_pack_a' } }),
      setting({ sku: 'pack-b', units: 50, amount: 500, refs: { stripe: 'price_pack_b' } }),
    ],
  })
  const orderA = await checkout(db, env, { stripe: providerDouble }, user.context, 'pack-a', 'cross-batch-order-a01', 'en')
  const orderB = await checkout(db, env, { stripe: providerDouble }, user.context, 'pack-b', 'cross-batch-order-b02', 'en')
  const rowA = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderA.order) as unknown as Order
  const rowB = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderB.order) as unknown as Order
  // Give batch A an earlier start timestamp so FIFO allocation consumes batch A first, then spills into batch B.
  sqlite.prepare('UPDATE starter_orders SET created = created - 100 WHERE id = ?').run(rowA.id)

  await applyEvent(db, env, 'stripe', 'test', 'evt_cross_a', {
    type: 'payment', order: { id: rowA.id, proof: await paymentProof(env, rowA) }, payment: 'chg_cross_a',
    cycle: 'one', currency: 'USD', product: rowA.product_ref, amount: 600, list: 600, due: 600, customer: 'cus_cross',
  })
  await applyEvent(db, env, 'stripe', 'test', 'evt_cross_b', {
    type: 'payment', order: { id: rowB.id, proof: await paymentProof(env, rowB) }, payment: 'chg_cross_b',
    cycle: 'one', currency: 'USD', product: rowB.product_ref, amount: 500, list: 500, due: 500, customer: 'cus_cross',
  })
  assert.equal((await entitlements(db, user.context)).units, 110)

  const batchA = (sqlite.prepare('SELECT id FROM starter_charges WHERE payment_ref = ?').get('chg_cross_a') as { id: string }).id
  const batchB = (sqlite.prepare('SELECT id FROM starter_charges WHERE payment_ref = ?').get('chg_cross_b') as { id: string }).id

  // Task 1 settles 20 credits from Batch A (Batch A now has 40 available, 20 spent).
  const inputHash = await digest('cross-batch-input')
  const settled = await reserveTask(db, user.context, { taskKey: 'cross-task-settled-01', inputHash, units: 20 })
  await settleTask(db, settled.task.id)
  assert.equal((await entitlements(db, user.context)).units, 90)

  // Task 2 holds 70 credits spanning Batch A (40) + Batch B (30).
  const spanning = await reserveTask(db, user.context, { taskKey: 'cross-task-span-02', inputHash, units: 70 })
  assert.equal((await entitlements(db, user.context)).units, 20)
  const holds = (sqlite.prepare('SELECT batch_id, units FROM starter_holds WHERE task_id = ? ORDER BY units DESC').all(spanning.task.id) as { batch_id: string; units: number }[])
    .map(row => ({ batch_id: row.batch_id, units: row.units }))
  assert.deepEqual(holds, [
    { batch_id: batchA, units: 40 },
    { batch_id: batchB, units: 30 },
  ])

  // Full refund on Batch A must reclaim Batch A's 40 held units, release Task 2, restore Batch B's 30 units,
  // and NEVER write a duplicate 'release' entry for revoked Batch A.
  await applyEvent(db, env, 'stripe', 'test', 'evt_cross_refund_a', {
    type: 'refund', refund: 'ref_cross_a', payment: 'chg_cross_a', currency: 'USD', amount: 600, full: true,
  })
  assert.equal((await entitlements(db, user.context)).units, 50)
  assert.equal((await readTask(db, user.context, spanning.task.id))?.state, 'released')

  const ledgerByBatch = (batchId: string) =>
    Object.fromEntries(
      (sqlite.prepare('SELECT action, SUM(units) AS total FROM starter_credit_ledger WHERE batch_id = ? GROUP BY action').all(batchId) as { action: string; total: number }[])
        .map(row => [row.action, row.total]),
    )
  const ledgerA = ledgerByBatch(batchA)
  const ledgerB = ledgerByBatch(batchB)

  // Batch A: grant(60) = available(0) + spend(20) + reclaim(40); zero release!
  assert.equal(ledgerA.grant, 60)
  assert.equal(ledgerA.spend, 20)
  assert.equal(ledgerA.reclaim, 40)
  assert.equal(ledgerA.release ?? 0, 0)
  assert.equal(ledgerA.grant, 0 + ledgerA.spend + ledgerA.reclaim + (ledgerA.release ?? 0))

  // Batch B: grant(50) = available(50) + spend(0) + reclaim(0); hold(30) === release(30)!
  assert.equal(ledgerB.grant, 50)
  assert.equal(ledgerB.hold, 30)
  assert.equal(ledgerB.release, 30)
  assert.equal(ledgerB.reclaim ?? 0, 0)
  assert.equal(ledgerB.spend ?? 0, 0)

  // Global conservation check: total granted (110) === available (50) + spent (20) + reclaimed (40)
  const totals = sqlite.prepare(`SELECT action, SUM(units) AS total FROM starter_credit_ledger GROUP BY action`).all() as { action: string; total: number }[]
  const map = Object.fromEntries(totals.map(r => [r.action, r.total]))
  const available = (await entitlements(db, user.context)).units
  assert.equal(map.grant, available + (map.spend ?? 0) + (map.reclaim ?? 0))
  // Net held accounting: hold(90) === spend(20) + release(30) + reclaimed_from_held(40)
  assert.equal(map.hold, (map.spend ?? 0) + (map.release ?? 0) + 40)
})

test('team invitation automatically sends localized invite email when mail channel is configured', async () => {
  const f = fixture()
  const { db, env, sqlite, passwordless } = f
  const ownerUser = await seedIdentity(sqlite, 'team-mail-owner')
  const teamId = await createTeam(db, ownerUser.context, token())
  await switchAccount(db, ownerUser.context, teamId, true)
  const teamCtx = await resolveAccount(request('account', undefined, ownerUser.cookie), env)
  const invite = await inviteMember(db, env, teamCtx, 'teammate@example.test', 'zh')
  assert.match(invite, /^[a-f0-9]{64}$/)
  assert.equal(passwordless.length, 1)
  assert.equal(passwordless[0].to, 'teammate@example.test')
  assert.match(passwordless[0].text, new RegExp(invite))
  assert.match(passwordless[0].html ?? '', /#invite=/)
})
