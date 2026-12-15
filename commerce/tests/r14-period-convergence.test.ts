import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import * as accounts from '../../src/commerce/accounts.ts'
import {
  dedupePeriodBounds,
  deriveDisplayNewerCandidate,
  entitlements,
  extractResolvedSameMsBounds,
  foldQueuedPeriodEvents,
  paymentProof,
  type Order,
} from '../../src/commerce/billing.ts'
import { CommerceError, now, type Database, type Statement } from '../../src/commerce/db.ts'
import { directory } from '../../src/commerce/directory.ts'
import { reserveTask, settleTask } from '../../src/commerce/tasks.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { fixture, origin, seedIdentity, setting } from './fixture.ts'

const { emailFingerprint } = accounts

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const waffoStore = 'STO_' + 'R'.repeat(22)
const waffoMerchant = 'MER_' + 'R'.repeat(22)
const waffoProduct = 'PROD_' + 'R'.repeat(22)
const inputHash = 'c'.repeat(64)

type WaffoEventSpec = [string, number, Record<string, unknown>]

function interceptNextBatch(db: Database, onBeforeFirstBatch: () => Promise<void>): Database {
  let intercepted = false
  return {
    prepare: query => db.prepare(query),
    async batch(statements: Statement[]) {
      if (!intercepted) {
        intercepted = true
        await onBeforeFirstBatch()
      }
      return db.batch(statements)
    },
  }
}

async function setupR14Harness(
  key: string,
  baseSec: number,
  overrides: {
    uExpires?: number
    xExpires?: number
    vExpires?: number
    yMs?: number
    yExpires?: number
    y2Expires?: number
    kMs?: number
    kExpires?: number
    zMs?: number
    zExpires?: number
    hStarts?: number
    hExpires?: number
    hMs?: number
    qMs?: number
  } = {},
) {
  const tStart = baseSec - 100
  const longEnd = tStart + 86400
  const shortEnd = tStart + 120

  const { db, env, sqlite } = fixture()
  const user = await seedIdentity(sqlite, key)
  const sub = setting({
    sku: 'pro-monthly',
    kind: 'subscription',
    amount: 1000,
    units: 100,
    feature: 'pro',
    provider: 'waffo',
    refs: { waffo: waffoProduct },
  })
  Object.assign(env, {
    COMMERCE_CATALOG: JSON.stringify({ defaultProvider: 'waffo', products: [sub] }),
    WAFFO_ENABLED: 'true',
    WAFFO_STORE_ID: waffoStore,
    WAFFO_MERCHANT_ID: waffoMerchant,
    WAFFO_PRIVATE_KEY: privatePem,
    WAFFO_WEBHOOK_PUBLIC_KEY: publicPem,
  })
  const orderId = `ord-${key}`
  const subRef = `sub_${key}`
  sqlite.prepare(`INSERT INTO starter_orders(
    id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units,
    feature, minor_amount, currency, status, created, customer_ref, subscription_ref,
    subscription_status, subscription_checked
  ) VALUES (?, ?, ?, ?, 'waffo', 'test', 'pro-monthly', ?, 'subscription', 100, 'pro', 1000, 'USD',
    'paid', ?, ?, ?, 'active', ?)`)
    .run(orderId, user.context.accountId, user.context.userId, `rk-${key}`, waffoProduct, now() - 7200, user.context.accountId, subRef, (baseSec - 600) * 1000)
  const order = sqlite.prepare('SELECT * FROM starter_orders WHERE id = ?').get(orderId) as unknown as Order
  const proof = await paymentProof(env, order)

  const period = (num: number, starts: number, expires: number) => ({
    periodNumber: num,
    currentPeriodStart: new Date(starts * 1000).toISOString(),
    currentPeriodEnd: new Date(expires * 1000).toISOString(),
  })
  const pay = (paymentId: string, num: number) => ({
    paymentId,
    paymentStatus: 'succeeded',
    chargedAmount: '10.00',
    periodNumber: num,
    listPrice: { subtotal: '10.00', total: '10.00', listTotal: '10.00', discountAmount: '0.00' },
  })

  const ev: Record<string, WaffoEventSpec> = {
    P: ['payment_succeeded', 20, pay(`wpay_${key}_1`, 1)],
    R: ['renewed', 50, period(1, tStart, longEnd)],
    U: ['uncanceled', 50, period(1, tStart, overrides.uExpires ?? shortEnd)],
    X: ['renewed', 70, period(1, tStart, overrides.xExpires ?? shortEnd + 5)],
    V: ['uncanceled', 70, period(1, tStart, overrides.vExpires ?? longEnd)],
    Y: ['activated', overrides.yMs ?? 50, period(1, tStart, overrides.yExpires ?? tStart + 130)],
    W: ['activated', overrides.yMs ?? 70, period(1, tStart, overrides.y2Expires ?? tStart + 480)],
    K: ['uncanceled', overrides.kMs ?? 50, period(1, tStart, overrides.kExpires ?? shortEnd)],
    Z: ['renewed', overrides.zMs ?? 80, period(1, tStart, overrides.zExpires ?? longEnd + 50)],
    H: ['activated', overrides.hMs ?? 75, period(2, overrides.hStarts ?? tStart + 400, overrides.hExpires ?? longEnd)],
    Q: ['payment_succeeded', overrides.qMs ?? 80, pay(`wpay_${key}_2`, 2)],
  }

  const deliverWaffo = async (
    eventType: string,
    eventId: string,
    timestampMs: number,
    extraData: Record<string, unknown> = {},
    overrideDb: Database = db,
  ) => {
    const stamp = Date.now()
    const raw = JSON.stringify({
      id: eventId,
      eventType,
      eventId,
      mode: 'test',
      timestamp: new Date(timestampMs).toISOString(),
      storeId: waffoStore,
      data: {
        orderMetadata: { starter_order: order.id, starter_proof: proof, starter_product: waffoProduct },
        productMetadata: { starter_sku: 'pro-monthly' },
        orderMerchantExternalId: order.id,
        merchantProvidedBuyerIdentity: user.context.accountId,
        orderId: subRef,
        currency: 'USD',
        ...extraData,
      },
    })
    const sig = 't=' + stamp + ',v1=' + sign('RSA-SHA256', Buffer.from(stamp + '.' + raw), privateKey).toString('base64')
    return commerce(new Request(origin + '/api/commerce/webhooks/waffo', {
      method: 'POST',
      body: raw,
      headers: { 'X-Waffo-Signature': sig },
    }), { ...env, COMMERCE_DB: overrideDb })
  }

  const send = async (seq: string, overrideDb: Database = db) => {
    for (const ch of seq) {
      const [type, ms, data] = ev[ch]
      const res = await deliverWaffo(`subscription.${type}`, `${key}_${ch.toLowerCase()}`, baseSec * 1000 + ms, data, overrideDb)
      assert.equal(res.status, 200, `${key}:${ch}`)
    }
  }
  const ref = (ch: string) => `subscription.${ev[ch][0]}:${key}_${ch.toLowerCase()}`

  const email = `owner-${key}@example.test`
  const ownerEnv = { ...env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: email }
  sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
    .run(await emailFingerprint(env, email), user.context.userId)
  const getDir = (path: string, overrideDb: Database = db) =>
    directory(new Request(origin + path, { headers: { Cookie: user.cookie } }), { ...ownerEnv, COMMERCE_DB: overrideDb }, '', '')
  const html = await (await getDir('/owner/directory')).text()
  const { confirmToken } = JSON.parse(html.match(/const options=(.+);/)![1]) as { confirmToken: string }
  const postResolve = (body: Record<string, unknown>, overrideDb: Database = db) =>
    directory(new Request(origin + '/api/owner/directory/reviews/resolve', {
      method: 'POST',
      headers: {
        Cookie: user.cookie,
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Owner-Confirm-Token': confirmToken,
      },
      body: JSON.stringify(body),
    }), { ...ownerEnv, COMMERCE_DB: overrideDb }, '', '')

  const pick = (ch: string, end?: number, expected = ch, note?: string, overrideDb: Database = db) =>
    postResolve({
      kind: 'exception',
      provider: 'waffo',
      ref: ref(ch),
      note: note ?? (end ? `Select interval ending ${end}` : 'Generic attempt'),
      confirm: 'RESOLVE_REVIEW',
      ...(end ? { selectedStarts: tStart, selectedExpires: end, expectedConflictEventRef: ref(expected) } : {}),
    }, overrideDb)

  const readPeriod = (cycle = 1) => sqlite.prepare(
    'SELECT starts, expires, observed_at, source_event_ref, conflict_event_ref, conflict_details FROM starter_subscription_periods WHERE order_id = ? AND cycle_ref = ?',
  ).get(order.id, `${subRef}:${cycle}`) as {
    starts: number
    expires: number
    observed_at: number
    source_event_ref: string | null
    conflict_event_ref: string | null
    conflict_details: string | null
  } | undefined

  const readOpenReviews = () => (sqlite.prepare(`SELECT r.event_ref, r.reason
    FROM starter_billing_reviews r
    LEFT JOIN starter_review_resolutions rr
      ON rr.kind = 'exception' AND rr.provider = r.provider AND rr.environment = r.environment AND rr.ref = r.event_ref
   WHERE r.order_id = ? AND rr.resolved_at IS NULL
   ORDER BY r.rowid ASC`).all(order.id) as { event_ref: string; reason: string }[])
    .map(row => ({ event_ref: row.event_ref, reason: row.reason }))

  const readAudits = () => sqlite.prepare(
    'SELECT action, detail FROM starter_admin_audit WHERE target_id = ? OR target_id LIKE ? ORDER BY rowid ASC',
  ).all(order.id, `waffo:%:${key}_%`) as { action: string; detail: string }[]

  const readWindows = () => sqlite.prepare(
    'SELECT cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ? ORDER BY starts_at ASC',
  ).all(order.id) as { cycle_ref: string; starts_at: number; expires_at: number; status: string }[]

  const expectSpend10 = async (tag: string) => {
    const before = await entitlements(db, user.context)
    assert.equal(before.units, 100, `${key}:${tag} units before`)
    assert.deepEqual(before.features, ['pro'], `${key}:${tag} features`)
    const reserved = await reserveTask(db, user.context, { taskKey: `task_${key}_${tag}`, inputHash, units: 10 })
    assert.equal((await settleTask(db, reserved.task.id))?.state, 'spent', `${key}:${tag} settle`)
    const after = await entitlements(db, user.context)
    assert.equal(after.units, 90, `${key}:${tag} units after`)
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [], `${key}:${tag} fk`)
  }

  const expectBlocked402 = async (tag: string) => {
    const ent = await entitlements(db, user.context)
    assert.equal(ent.units, 0, `${key}:${tag} units=0`)
    assert.deepEqual(ent.features, [], `${key}:${tag} features=[]`)
    await assert.rejects(
      () => reserveTask(db, user.context, { taskKey: `task_${key}_${tag}_blocked`, inputHash, units: 10 }),
      err => err instanceof CommerceError && err.code === 'insufficient_credits' && err.status === 402,
      `${key}:${tag} 402`,
    )
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [], `${key}:${tag} fk`)
  }

  return {
    tStart,
    longEnd,
    shortEnd,
    db,
    sqlite,
    user,
    order,
    subRef,
    ev,
    deliverWaffo,
    send,
    ref,
    getDir,
    postResolve,
    pick,
    readPeriod,
    readOpenReviews,
    readAudits,
    readWindows,
    expectSpend10,
    expectBlocked402,
  }
}

test('R14-1: monotonic same-ms adjudicated bounds R(t) across 4/5/7-event cut points, controls, and CAS race', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100
  const longEnd = tStart + 86400
  const shortEnd = tStart + 120

  // Pure invariants: dedupe, snapshot extraction, and strict per-ms isolation inside foldQueuedPeriodEvents
  {
    assert.deepEqual(
      dedupePeriodBounds([
        { starts: tStart, expires: longEnd },
        { starts: tStart, expires: shortEnd },
        { starts: tStart, expires: longEnd },
      ]),
      [
        { starts: tStart, expires: longEnd },
        { starts: tStart, expires: shortEnd },
      ],
    )
    const ms50 = baseSec * 1000 + 50
    const ms70 = baseSec * 1000 + 70
    const resolvedByMs = new Map([[ms50, [{ starts: tStart, expires: longEnd }, { starts: tStart, expires: shortEnd }]]])
    const foldSameMs = foldQueuedPeriodEvents({
      orderId: 'ord_r14_pure',
      subscriptionRef: 'sub_r14_pure',
      cycleRef: 'sub_r14_pure:1',
      initialStarts: tStart,
      initialExpires: longEnd,
      initialObservedAt: ms50,
      initialSourceEventRef: 'ev_r',
      queuedEvents: [
        { event_ref: 'ev_y', observed_at: ms50, starts: tStart, expires: tStart + 130, seq: 1 },
        { event_ref: 'ev_k', observed_at: ms50, starts: tStart, expires: shortEnd, seq: 2 },
      ],
      cycleCharges: [],
      allWindows: [],
      batchByChargeId: new Map(),
      unresolvedOverlapPaymentRefs: new Set(),
      isOrderActive: true,
      resolvedSameMsBoundsByMs: resolvedByMs,
    })
    assert.ok(foldSameMs.promotedConflict)
    assert.equal(foldSameMs.promotedConflict.second_event_ref, 'ev_y')
    assert.deepEqual(foldSameMs.promotedConflict.queued_events, [])
    assert.deepEqual(extractResolvedSameMsBounds(foldSameMs.promotedConflict), [
      { starts: tStart, expires: longEnd },
      { starts: tStart, expires: shortEnd },
    ])

    // Strictly newer ms (+70) MUST NOT inherit R(+50)
    const foldNewerMs = foldQueuedPeriodEvents({
      orderId: 'ord_r14_pure',
      subscriptionRef: 'sub_r14_pure',
      cycleRef: 'sub_r14_pure:1',
      initialStarts: tStart,
      initialExpires: longEnd,
      initialObservedAt: ms50,
      initialSourceEventRef: 'ev_r',
      queuedEvents: [
        { event_ref: 'ev_x', observed_at: ms70, starts: tStart, expires: tStart + 125, seq: 1 },
        { event_ref: 'ev_v', observed_at: ms70, starts: tStart, expires: shortEnd, seq: 2 },
      ],
      cycleCharges: [],
      allWindows: [],
      batchByChargeId: new Map(),
      unresolvedOverlapPaymentRefs: new Set(),
      isOrderActive: true,
      resolvedSameMsBoundsByMs: resolvedByMs,
    })
    assert.ok(foldNewerMs.promotedConflict)
    assert.equal(foldNewerMs.promotedConflict.observed_at, ms70)
    assert.equal(foldNewerMs.promotedConflict.second_event_ref, 'ev_v')
    assert.deepEqual(extractResolvedSameMsBounds(foldNewerMs.promotedConflict), [])
  }

  // 1. Shortest 4-event RUPK (2 cut points)
  for (const [label, before, after] of [
    ['rupk-before', 'RUPK', ''],
    ['rupk-after', 'RUP', 'K'],
  ] as const) {
    const h = await setupR14Harness(`r141-${label}`, baseSec)
    await h.send(before)
    assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
    await h.send(after)
    await h.send('RUPK')

    const per = h.readPeriod(1)!
    assert.equal(per.source_event_ref, h.ref('R'), label)
    assert.equal(per.observed_at, baseSec * 1000 + 50, label)
    assert.equal(per.expires, h.longEnd, label)
    assert.equal(per.conflict_event_ref, null, label)
    assert.deepEqual(h.readOpenReviews(), [], label)
    const audits = h.readAudits().filter(a => a.action === 'period_conflict_resolve')
    assert.equal(audits.length, 1, label)
    const kDetail = h.sqlite.prepare('SELECT details FROM starter_payment_event_details WHERE event_ref = ?')
      .get(h.ref('K')) as { details: string } | undefined
    assert.ok(kDetail, `${label} K details preserved`)
    if (label === 'rupk-after') {
      assert.equal((JSON.parse(kDetail.details) as { resolved_same_ms_duplicate?: boolean }).resolved_same_ms_duplicate, true)
    }
    await h.expectSpend10(label)
  }

  // 2. 5-event RUPYK & pre-windowed RPUYK (all 3 cut points x 2 prefixes = 6 orders)
  for (const prefix of ['RUP', 'RPU'] as const) {
    for (const cut of ['beforeU', 'betweenUY', 'afterY'] as const) {
      const label = `${prefix.toLowerCase()}-${cut}`
      const h = await setupR14Harness(`r141-5ev-${label}`, baseSec)
      if (cut === 'beforeU') {
        await h.send(`${prefix}YK`)
        assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
        assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
      } else if (cut === 'betweenUY') {
        await h.send(`${prefix}Y`)
        assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
        await h.send('K')
        assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
      } else {
        await h.send(`${prefix}Y`)
        assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
        assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
        await h.send('K')
      }
      await h.send(`${prefix}YK`)

      const per = h.readPeriod(1)!
      assert.equal(per.source_event_ref, h.ref('R'), label)
      assert.equal(per.observed_at, baseSec * 1000 + 50, label)
      assert.equal(per.expires, h.longEnd, label)
      assert.equal(per.conflict_event_ref, null, label)
      assert.deepEqual(h.readOpenReviews(), [], label)
      const audits = h.readAudits().filter(a => a.action === 'period_conflict_resolve')
      assert.equal(audits.length, 2, label)
      assert.ok(h.sqlite.prepare('SELECT 1 FROM starter_payment_event_details WHERE event_ref = ?').get(h.ref('K')), label)
      await h.expectSpend10(label)
    }
  }

  // 3. 7-event RUPXVYK (all 4 cut points: before U, after U, after V, after Y)
  for (const cut of ['beforeU', 'afterU', 'afterV', 'afterY'] as const) {
    const label = `7ev-${cut}`
    const h = await setupR14Harness(`r141-${label}`, baseSec, {
      vExpires: longEnd,
      yMs: 70,
      yExpires: tStart + 130,
      kMs: 70,
      kExpires: shortEnd + 5,
    })
    if (cut === 'beforeU') {
      await h.send('RUPXVYK')
      assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
      assert.equal((await h.pick('V', h.longEnd)).status, 200, label)
      assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
    } else if (cut === 'afterU') {
      await h.send('RUPXVY')
      assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
      await h.send('K')
      assert.equal((await h.pick('V', h.longEnd)).status, 200, label)
      assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
    } else if (cut === 'afterV') {
      await h.send('RUPXVY')
      assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
      assert.equal((await h.pick('V', h.longEnd)).status, 200, label)
      await h.send('K')
      assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
    } else {
      await h.send('RUPXVY')
      assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
      assert.equal((await h.pick('V', h.longEnd)).status, 200, label)
      assert.equal((await h.pick('Y', h.longEnd)).status, 200, label)
      await h.send('K')
    }
    await h.send('RUPXVYK')

    const per = h.readPeriod(1)!
    assert.equal(per.source_event_ref, h.ref('V'), label)
    assert.equal(per.observed_at, baseSec * 1000 + 70, label)
    assert.equal(per.expires, h.longEnd, label)
    assert.equal(per.conflict_event_ref, null, label)
    assert.deepEqual(h.readOpenReviews(), [], label)
    const audits = h.readAudits().filter(a => a.action === 'period_conflict_resolve')
    assert.equal(audits.length, 3, label)
    assert.ok(h.sqlite.prepare('SELECT 1 FROM starter_payment_event_details WHERE event_ref = ?').get(h.ref('K')), label)
    await h.expectSpend10(label)
  }

  // 4. Control variables (winning bound, genuinely unknown same-ms bound, strictly newer +51ms)
  for (const cut of ['beforeU', 'afterU'] as const) {
    // Control A: K = winning bound (+50, 86400) -> 100 -> 90
    {
      const h = await setupR14Harness(`r141-ctrl-win-${cut}`, baseSec, { kMs: 50, kExpires: longEnd })
      await h.send(cut === 'beforeU' ? 'RUPK' : 'RUP')
      assert.equal((await h.pick('U', h.longEnd)).status, 200)
      if (cut === 'afterU') await h.send('K')
      await h.send('RUPK')
      assert.equal(h.readPeriod(1)?.conflict_event_ref, null)
      await h.expectSpend10(`ctrl-win-${cut}`)
    }
    // Control B: K = genuinely unknown same-ms bound (+50, 150) -> opens new conflict & freezes 0 / 402
    {
      const h = await setupR14Harness(`r141-ctrl-new-${cut}`, baseSec, { kMs: 50, kExpires: tStart + 150 })
      await h.send(cut === 'beforeU' ? 'RUPK' : 'RUP')
      assert.equal((await h.pick('U', h.longEnd)).status, 200)
      if (cut === 'afterU') await h.send('K')
      await h.send('RUPK')
      assert.equal(h.readPeriod(1)?.conflict_event_ref, h.ref('K'))
      await h.expectBlocked402(`ctrl-new-${cut}`)
    }
    // Control C: K = strictly newer (+51, 120) -> advances cleanly to K/+51/120 (expired 0 / 402, no conflict)
    {
      const h = await setupR14Harness(`r141-ctrl-newer-${cut}`, baseSec, { kMs: 51, kExpires: shortEnd })
      await h.send(cut === 'beforeU' ? 'RUPK' : 'RUP')
      assert.equal((await h.pick('U', h.longEnd)).status, 200)
      if (cut === 'afterU') await h.send('K')
      await h.send('RUPK')
      const per = h.readPeriod(1)!
      assert.equal(per.source_event_ref, h.ref('K'))
      assert.equal(per.observed_at, baseSec * 1000 + 51)
      assert.equal(per.expires, shortEnd)
      assert.equal(per.conflict_event_ref, null)
      assert.deepEqual(h.readOpenReviews(), [])
      await h.expectBlocked402(`ctrl-newer-${cut}`)
    }
  }

  // 5. Bidirectional CAS race: pick(U) vs K(+50, 120)
  for (const raceMode of ['pickFirstPaused', 'kFirstPaused'] as const) {
    const h = await setupR14Harness(`r141-race-${raceMode}`, baseSec)
    await h.send('RUP')
    if (raceMode === 'pickFirstPaused') {
      const racedDb = interceptNextBatch(h.db, async () => {
        await h.send('K')
      })
      assert.equal((await h.pick('U', h.longEnd, 'U', 'Race pick U', racedDb)).status, 200)
    } else {
      const racedDb = interceptNextBatch(h.db, async () => {
        assert.equal((await h.pick('U', h.longEnd, 'U', 'Race pick U inner')).status, 200)
      })
      await h.send('K', racedDb)
    }
    await h.send('RUPK')
    const per = h.readPeriod(1)!
    assert.equal(per.source_event_ref, h.ref('R'), raceMode)
    assert.equal(per.observed_at, baseSec * 1000 + 50, raceMode)
    assert.equal(per.expires, h.longEnd, raceMode)
    assert.equal(per.conflict_event_ref, null, raceMode)
    assert.equal(h.readAudits().filter(a => a.action === 'period_conflict_resolve').length, 1, raceMode)
    await h.expectSpend10(raceMode)
  }
})

test('R14-2: overlapping-deferred revisions promote competing same-ms conflicts identically across queue-fold and live cut points', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100
  const longEnd = tStart + 86400
  const shortEnd = tStart + 120

  // 1. Main RUPYXHQ 4 cut points (+ U=500 selection & pre-windowed RPU对照)
  const mainCases: Array<[string, string, string, number]> = [
    ['cut1-RUPYXHQ-long', 'RUPYXHQ', '', longEnd],
    ['cut2-RUPYX-HQ-long', 'RUPYX', 'HQ', longEnd],
    ['cut3-RUPY-XHQ-long', 'RUPY', 'XHQ', longEnd],
    ['cut4-RUP-YXHQ-long', 'RUP', 'YXHQ', longEnd],
    ['cut1-RUPYXHQ-500', 'RUPYXHQ', '', tStart + 500],
    ['cut2-RUPYX-HQ-500', 'RUPYX', 'HQ', tStart + 500],
    ['cut1-RPUYXHQ-long', 'RPUYXHQ', '', longEnd],
    ['cut2-RPUYX-HQ-long', 'RPUYX', 'HQ', longEnd],
  ]
  for (const [label, before, after, pickUEnd] of mainCases) {
    const h = await setupR14Harness(`r142-${label}`, baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 450,
      xExpires: tStart + 300,
    })
    await h.send(before)
    if (before.includes('YX')) {
      const dirRes = await h.getDir('/api/owner/directory?view=reviews')
      const dirJson = await dirRes.json() as {
        items: { ref: string; periodConflict?: { newerCandidate: unknown; queuedEventsCount: number } }[]
      }
      const uItem = dirJson.items.find(it => it.ref === h.ref('U'))
      assert.equal(uItem?.periodConflict?.newerCandidate, null, `${label} preview null on Y/X tie`)
      assert.equal(uItem?.periodConflict?.queuedEventsCount, 2, `${label} queuedEventsCount=2`)
    }
    assert.equal((await h.pick('U', pickUEnd)).status, 200, `${label} pick U`)
    await h.send(after)
    await h.send(before + after)

    const per1 = h.readPeriod(1)!
    assert.equal(per1.source_event_ref, h.ref('Y'), label)
    assert.equal(per1.observed_at, baseSec * 1000 + 70, label)
    assert.equal(per1.expires, tStart + 450, label)
    assert.equal(per1.conflict_event_ref, h.ref('X'), label)
    const open = h.readOpenReviews()
    assert.deepEqual(open, [{ event_ref: h.ref('X'), reason: 'overlapping_period_review' }], label)
    assert.equal(open.filter(r => r.reason === 'period_revision_review').length, 0, label)
    await h.expectBlocked402(`${label}-frozen`)

    // Generic resolve -> 400, pick 450 -> 409 overlapping_service_period, pick 300 -> 200 & 100 -> 90
    const genRes = await h.pick('X')
    assert.equal(genRes.status, 400, label)
    assert.equal(((await genRes.json()) as { error: string }).error, 'period_selection_required', label)

    const bad450 = await h.pick('X', tStart + 450)
    assert.equal(bad450.status, 409, label)
    assert.equal(((await bad450.json()) as { error: string }).error, 'overlapping_service_period', label)

    const ok300 = await h.pick('X', tStart + 300)
    assert.equal(ok300.status, 200, label)
    await h.send(before + after)

    const resolvedPer1 = h.readPeriod(1)!
    assert.equal(resolvedPer1.source_event_ref, h.ref('X'), label)
    assert.equal(resolvedPer1.expires, tStart + 300, label)
    assert.equal(resolvedPer1.conflict_event_ref, null, label)
    assert.deepEqual(h.readOpenReviews(), [], label)
    assert.deepEqual(
      h.readWindows().map(w => [w.starts_at - tStart, w.expires_at - tStart, w.status]),
      [[0, 300, 'active'], [400, longEnd - tStart, 'active']],
      label,
    )
    await h.expectSpend10(`${label}-resolved`)
  }

  // 2. Cross-live cut points (U=120, HQ arrives early): RUPHQYX->pickU, RUPHQY->pickU->X, RUPHQ->pickU->YX
  for (const [label, before, after] of [
    ['live-cut1-RUPHQYX', 'RUPHQYX', ''],
    ['live-cut2-RUPHQY-X', 'RUPHQY', 'X'],
    ['live-cut3-RUPHQ-YX', 'RUPHQ', 'YX'],
  ] as const) {
    const h = await setupR14Harness(`r142-${label}`, baseSec, {
      uExpires: shortEnd,
      yMs: 70,
      yExpires: tStart + 450,
      xExpires: tStart + 300,
    })
    await h.send(before)
    assert.equal((await h.pick('U', shortEnd)).status, 200, label)
    await h.send(after)
    await h.send('RUPHQYX')

    const per1 = h.readPeriod(1)!
    assert.equal(per1.source_event_ref, h.ref('Y'), label)
    assert.equal(per1.observed_at, baseSec * 1000 + 70, label)
    assert.equal(per1.expires, tStart + 450, label)
    assert.equal(per1.conflict_event_ref, h.ref('X'), label)
    const open = h.readOpenReviews()
    assert.deepEqual(open, [{ event_ref: h.ref('X'), reason: 'overlapping_period_review' }], label)
    // Must never fabricate a generic review_resolve audit when replacing pending overlap review
    assert.equal(h.readAudits().filter(a => a.action === 'review_resolve').length, 0, label)
    await h.expectBlocked402(`${label}-frozen`)

    assert.equal((await h.pick('X', tStart + 450)).status, 409, label)
    assert.equal((await h.pick('X', tStart + 300)).status, 200, label)
    await h.send('RUPHQYX')
    assert.equal(h.readPeriod(1)?.expires, tStart + 300, label)
    assert.deepEqual(
      h.readWindows().map(w => [w.starts_at - tStart, w.expires_at - tStart, w.status]),
      [[0, 300, 'active'], [400, longEnd - tStart, 'active']],
      label,
    )
    await h.expectSpend10(`${label}-resolved`)
  }

  // 3. Variants: reverse RUPXYHQ, Y=350, RUPYHQ no-X 409, RUPYXZHQ tail Z, RUPZYXHQ Z suppresses YX, dual-overlap Y1/Y2 + Z
  // Reverse RUPXYHQ before/after HQ
  for (const [label, before, after] of [
    ['rev-beforeHQ', 'RUPXY', 'HQ'],
    ['rev-afterHQ', 'RUPXYHQ', ''],
  ] as const) {
    const h = await setupR14Harness(`r142-${label}`, baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 450,
      xExpires: tStart + 300,
    })
    await h.send(before)
    assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
    await h.send(after)
    const per1 = h.readPeriod(1)!
    assert.equal(per1.source_event_ref, h.ref('X'), label)
    assert.equal(per1.expires, tStart + 300, label)
    assert.equal(per1.conflict_event_ref, h.ref('Y'), label)
    await h.expectBlocked402(label)
    assert.equal((await h.pick('Y', tStart + 300)).status, 200, label)
    await h.expectSpend10(`${label}-ok`)
  }

  // Y=350 (non-overlapping with cycle 2 [400, 86400)) before/after HQ
  for (const [label, before, after] of [
    ['y350-beforeHQ', 'RUPYX', 'HQ'],
    ['y350-afterHQ', 'RUPYXHQ', ''],
  ] as const) {
    const h = await setupR14Harness(`r142-${label}`, baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 350,
      xExpires: tStart + 300,
    })
    await h.send(before)
    assert.equal((await h.pick('U', h.longEnd)).status, 200, label)
    await h.send(after)
    const per1 = h.readPeriod(1)!
    assert.equal(per1.source_event_ref, h.ref('Y'), label)
    assert.equal(per1.expires, tStart + 350, label)
    assert.equal(per1.conflict_event_ref, h.ref('X'), label)
    await h.expectBlocked402(label)
  }

  // RUPYHQ without X -> BOTH original candidates reject 409 & leave 0 dirty period_revision_review
  {
    const h = await setupR14Harness('r142-no-x-409', baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 450,
    })
    await h.send('RUPYHQ')
    for (const badEnd of [h.longEnd, tStart + 500]) {
      const res = await h.pick('U', badEnd)
      assert.equal(res.status, 409)
      assert.equal(((await res.json()) as { error: string }).error, 'overlapping_service_period')
    }
    assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('U'), reason: 'overlapping_period_review' }])
    assert.equal(h.readAudits().filter(a => a.action === 'period_conflict_resolve').length, 0)
  }

  // RUPYXZHQ: tail Z(+80, 320) preserved under promoted X conflict, then converges after picking X
  {
    const h = await setupR14Harness('r142-tail-z', baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 450,
      xExpires: tStart + 300,
      zMs: 80,
      zExpires: tStart + 320,
    })
    await h.send('RUPYXZHQ')
    assert.equal((await h.pick('U', h.longEnd)).status, 200)
    const perMid = h.readPeriod(1)!
    assert.equal(perMid.conflict_event_ref, h.ref('X'))
    assert.equal(deriveDisplayNewerCandidate(JSON.parse(perMid.conflict_details!))?.event_ref, h.ref('Z'))
    assert.equal((await h.pick('X', tStart + 300)).status, 200)
    const perEnd = h.readPeriod(1)!
    assert.equal(perEnd.source_event_ref, h.ref('Z'))
    assert.equal(perEnd.observed_at, baseSec * 1000 + 80)
    assert.equal(perEnd.expires, tStart + 320)
    assert.equal(perEnd.conflict_event_ref, null)
    await h.expectSpend10('tail-z')
  }

  // RUPZYXHQ: earlier-arriving Z(+80, 320) suppresses late Y(+70)/X(+70)
  {
    const h = await setupR14Harness('r142-z-first', baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 450,
      xExpires: tStart + 300,
      zMs: 80,
      zExpires: tStart + 320,
    })
    await h.send('RUPZYXHQ')
    assert.equal((await h.pick('U', h.longEnd)).status, 200)
    const perEnd = h.readPeriod(1)!
    assert.equal(perEnd.source_event_ref, h.ref('Z'))
    assert.equal(perEnd.observed_at, baseSec * 1000 + 80)
    assert.equal(perEnd.expires, tStart + 320)
    assert.equal(perEnd.conflict_event_ref, null)
    assert.deepEqual(h.readOpenReviews(), [])
    await h.expectSpend10('z-first')
  }

  // Dual-overlap same-ms Y(+70,450) & W(+70,480) followed by safe Z(+80,300) + HQ
  {
    const h = await setupR14Harness('r142-dual-overlap', baseSec, {
      uExpires: tStart + 500,
      yMs: 70,
      yExpires: tStart + 450,
      y2Expires: tStart + 480,
      zMs: 80,
      zExpires: tStart + 300,
    })
    await h.send('RUPYWZHQ')
    assert.equal((await h.pick('U', h.longEnd)).status, 200)
    const perMid = h.readPeriod(1)!
    assert.equal(perMid.source_event_ref, h.ref('Y'))
    assert.equal(perMid.conflict_event_ref, h.ref('W'))
    assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('W'), reason: 'overlapping_period_review' }])
    await h.expectBlocked402('dual-overlap-frozen')
    assert.equal((await h.pick('W', tStart + 480)).status, 200)
    const perEnd = h.readPeriod(1)!
    assert.equal(perEnd.source_event_ref, h.ref('Z'))
    assert.equal(perEnd.expires, tStart + 300)
    assert.equal(perEnd.conflict_event_ref, null)
    await h.expectSpend10('dual-overlap-ok')
  }

  // 4. R12-3 & R10-1 non-regression guards
  {
    // R12-3: Spent cycle-1 batch receiving same-ms X/V MUST keep 2 in_use reviews, 90 units, NEVER freeze!
    const h = await setupR14Harness('r142-r123-guard', baseSec, {
      xExpires: shortEnd + 5,
      vExpires: shortEnd + 10,
    })
    await h.send('RP')
    const rsv = await reserveTask(h.db, h.user.context, { taskKey: 'task_r123_guard', inputHash, units: 10 })
    assert.equal((await settleTask(h.db, rsv.task.id))?.state, 'spent')
    await h.send('UXV')
    assert.equal((await h.pick('U', h.longEnd)).status, 200)
    const per = h.readPeriod(1)!
    assert.equal(per.conflict_event_ref, null)
    assert.equal(per.expires, h.longEnd)
    assert.equal((await entitlements(h.db, h.user.context)).units, 90)
    const open = h.readOpenReviews()
    assert.equal(open.length, 2)
    assert.ok(open.every(r => r.reason === 'period_revision_review'))

    // R10-1: Adjacent 1000s windows receiving single 1500s overlapping revision keeps 100 credits + 1 generic-resolvable review
    const adj = await setupR14Harness('r142-r101-adj', baseSec, {
      uExpires: tStart + 1000,
      hStarts: tStart + 1000,
      hExpires: tStart + 2000,
    })
    assert.equal((await adj.deliverWaffo('subscription.activated', 'adj_r1', baseSec * 1000 + 10, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date((tStart + 1000) * 1000).toISOString(),
    })).status, 200)
    await adj.send('PHQ')
    assert.equal((await adj.deliverWaffo('subscription.renewed', 'adj_ext', baseSec * 1000 + 90, {
      periodNumber: 1,
      currentPeriodStart: new Date(tStart * 1000).toISOString(),
      currentPeriodEnd: new Date((tStart + 1500) * 1000).toISOString(),
    })).status, 200)
    assert.equal((await entitlements(adj.db, adj.user.context)).units, 100)
    assert.deepEqual(adj.readOpenReviews(), [{ event_ref: 'subscription.renewed:adj_ext', reason: 'period_revision_review' }])
    const genOk = await adj.postResolve({
      kind: 'exception',
      provider: 'waffo',
      ref: 'subscription.renewed:adj_ext',
      note: 'Reviewed overlapping revision',
      confirm: 'RESOLVE_REVIEW',
    })
    assert.equal(genOk.status, 200)
    assert.deepEqual(adj.readOpenReviews(), [])
  }
})
