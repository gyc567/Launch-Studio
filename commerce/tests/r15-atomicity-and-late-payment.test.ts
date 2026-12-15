import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import * as accounts from '../../src/commerce/accounts.ts'
import { entitlements, paymentProof, type Order } from '../../src/commerce/billing.ts'
import { CommerceError, now, type Database, type Statement } from '../../src/commerce/db.ts'
import { directory } from '../../src/commerce/directory.ts'
import { releaseTask, reserveTask, settleTask } from '../../src/commerce/tasks.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { fixture, origin, seedIdentity, setting } from './fixture.ts'

const { emailFingerprint } = accounts

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const waffoStore = 'STO_' + 'Q'.repeat(22)
const waffoMerchant = 'MER_' + 'Q'.repeat(22)
const waffoProduct = 'PROD_' + 'Q'.repeat(22)
const inputHash = 'd'.repeat(64)

type WaffoEventSpec = [string, number, Record<string, unknown>]

function interceptNextBatch(
  db: Database,
  onBeforeFirstBatch: () => Promise<void>,
  onBatchError?: (err: unknown) => void,
): Database {
  let intercepted = false
  return {
    prepare: query => db.prepare(query),
    async batch(statements: Statement[]) {
      if (!intercepted) {
        intercepted = true
        await onBeforeFirstBatch()
      }
      try {
        return await db.batch(statements)
      } catch (err) {
        onBatchError?.(err)
        throw err
      }
    },
  }
}

async function setupR15Harness(
  key: string,
  baseSec: number,
  overrides: {
    uExpires?: number
    hStarts?: number
    hExpires?: number
    hMs?: number
    qMs?: number
    yType?: string
    yMs?: number
    yExpires?: number
    xType?: string
    xMs?: number
    xExpires?: number
    rType?: string
    rMs?: number
    rExpires?: number
    zMs?: number
    zExpires?: number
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
  const refundPayload = (paymentId: string) => ({
    paymentId,
    refundStatus: 'succeeded',
    refundedAmount: '10.00',
    originalChargedAmount: '10.00',
  })

  const ev: Record<string, WaffoEventSpec> = {
    A: ['subscription.activated', overrides.rMs ?? 10, period(1, tStart, overrides.rExpires ?? tStart + 1000)],
    P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}_1`, 1)],
    R: [`subscription.${overrides.rType ?? 'renewed'}`, overrides.rMs ?? 50, period(1, tStart, overrides.rExpires ?? longEnd)],
    U: ['subscription.uncanceled', 50, period(1, tStart, overrides.uExpires ?? shortEnd)],
    H: ['subscription.activated', overrides.hMs ?? 75, period(2, overrides.hStarts ?? tStart + 400, overrides.hExpires ?? longEnd)],
    Q: ['subscription.payment_succeeded', overrides.qMs ?? 80, pay(`wpay_${key}_2`, 2)],
    Y: [`subscription.${overrides.yType ?? 'activated'}`, overrides.yMs ?? 70, period(1, tStart, overrides.yExpires ?? tStart + 450)],
    X: [`subscription.${overrides.xType ?? 'renewed'}`, overrides.xMs ?? 70, period(1, tStart, overrides.xExpires ?? tStart + 300)],
    Z: ['subscription.renewed', overrides.zMs ?? 100, period(1, tStart, overrides.zExpires ?? tStart + 800)],
    D: ['refund.succeeded', 150, refundPayload(`wpay_${key}_1`)],
    N: ['subscription.recovered', 120, {}],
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
      const res = await deliverWaffo(type, `${key}_${ch.toLowerCase()}`, baseSec * 1000 + ms, data, overrideDb)
      assert.equal(res.status, 200, `${key}:${ch}`)
    }
  }
  const ref = (ch: string) => `${ev[ch][0]}:${key}_${ch.toLowerCase()}`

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
      note: note ?? (end ? `Select interval ending ${end}` : 'Generic owner resolution'),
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

  const readYCounts = () => {
    const yRef = ref('Y')
    const rv = (sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE event_ref = ?').get(yRef) as { n: number }).n
    const rr = (sqlite.prepare("SELECT count(*) AS n FROM starter_review_resolutions WHERE kind = 'exception' AND ref = ?").get(yRef) as { n: number }).n
    const genericAudit = (sqlite.prepare(
      "SELECT count(*) AS n FROM starter_admin_audit WHERE action = 'review_resolve' AND target_type = 'exception' AND target_id = ?",
    ).get(`waffo:${yRef}`) as { n: number }).n
    return { rv, rr, genericAudit }
  }

  const readOrphanResolutions = () => (sqlite.prepare(`SELECT count(*) AS n
    FROM starter_review_resolutions rr
   WHERE rr.kind = 'exception'
     AND NOT EXISTS (
       SELECT 1 FROM starter_billing_reviews r
        WHERE r.provider = rr.provider AND r.environment = rr.environment AND r.event_ref = rr.ref
     )`).get() as { n: number }).n

  const readWindows = () => sqlite.prepare(
    'SELECT cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ? ORDER BY starts_at ASC',
  ).all(order.id) as { cycle_ref: string; starts_at: number; expires_at: number; status: string }[]

  const readReclaimUnits = (cycle = 1) => (sqlite.prepare(`SELECT COALESCE(SUM(l.units), 0) AS units
    FROM starter_credit_ledger l
    JOIN starter_charges c ON c.id = l.batch_id
   WHERE c.order_id = ? AND c.cycle_ref = ? AND l.action = 'reclaim'`).get(order.id, `${subRef}:${cycle}`) as { units: number }).units

  const readEventDetail = (ch: string) => {
    const row = sqlite.prepare('SELECT details FROM starter_payment_event_details WHERE event_ref = ?')
      .get(ref(ch)) as { details: string } | undefined
    return row ? JSON.parse(row.details) as Record<string, unknown> : null
  }

  const assertDbClean = (tag: string) => {
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [], `${key}:${tag} fk`)
    assert.equal(readOrphanResolutions(), 0, `${key}:${tag} zero orphan resolutions`)
  }

  const expectSpend10 = async (tag: string, expectedBefore = 100) => {
    const before = await entitlements(db, user.context)
    assert.equal(before.units, expectedBefore, `${key}:${tag} units before`)
    assert.deepEqual(before.features, ['pro'], `${key}:${tag} features`)
    const reserved = await reserveTask(db, user.context, { taskKey: `task_${key}_${tag}`, inputHash, units: 10 })
    assert.equal((await settleTask(db, reserved.task.id))?.state, 'spent', `${key}:${tag} settle`)
    const after = await entitlements(db, user.context)
    assert.equal(after.units, expectedBefore - 10, `${key}:${tag} units after`)
    assertDbClean(tag)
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
    assertDbClean(tag)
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
    send,
    ref,
    pick,
    readPeriod,
    readOpenReviews,
    readYCounts,
    readOrphanResolutions,
    readWindows,
    readReclaimUnits,
    readEventDetail,
    assertDbClean,
    expectSpend10,
    expectBlocked402,
  }
}

test('R15-1: atomic CAS cycle-lock guard prevents concurrent spend/hold from freezing in-use batches during pending-overlap promotion', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100

  const timelines = [
    {
      name: 'aphqyx',
      prefix: 'APHQY',
      full: 'APHQYX',
      opts: {
        rMs: 10,
        rExpires: tStart + 1000,
        hMs: 30,
        hStarts: tStart + 1000,
        hExpires: tStart + 2000,
        qMs: 40,
        yType: 'renewed',
        yMs: 50,
        yExpires: tStart + 1500,
        xType: 'uncanceled',
        xMs: 50,
        xExpires: tStart + 800,
      },
    },
    {
      name: 'rphqyx',
      prefix: 'RPHQY',
      full: 'RPHQYX',
      opts: {
        rType: 'renewed',
        rMs: 10,
        rExpires: tStart + 1000,
        hMs: 75,
        hStarts: tStart + 1000,
        hExpires: tStart + 2000,
        qMs: 80,
        yType: 'activated',
        yMs: 90,
        yExpires: tStart + 1500,
        xType: 'renewed',
        xMs: 90,
        xExpires: tStart + 800,
      },
    },
  ] as const

  for (const tl of timelines) {
    // 1. Spend 10 BEFORE X -> original 1000 stays active, Y overlapping + X in_use, spend another 10 -> 80, refund reclaims 80
    {
      const h = await setupR15Harness(`r151-${tl.name}-paid`, baseSec, tl.opts)
      await h.send(tl.prefix)
      const r1 = await reserveTask(h.db, h.user.context, { taskKey: `r151_paid_1_${tl.name}`, inputHash, units: 10 })
      assert.equal((await settleTask(h.db, r1.task.id))?.state, 'spent')
      await h.send('X')
      await h.send(tl.full)

      const per = h.readPeriod(1)!
      assert.equal(per.expires, tStart + 1000)
      assert.equal(per.conflict_event_ref, null)
      assert.equal(h.readWindows()[0]?.status, 'active')
      assert.deepEqual(
        h.readOpenReviews(),
        [
          { event_ref: h.ref('Y'), reason: 'period_revision_review' },
          { event_ref: h.ref('X'), reason: 'period_revision_review' },
        ],
      )
      assert.equal(h.readEventDetail('Y')?.revision_block_reason, 'overlapping')
      assert.equal(h.readEventDetail('X')?.revision_block_reason, 'in_use')
      await h.expectSpend10('second-spend', 90)
      await h.send('D')
      assert.equal(h.readReclaimUnits(1), 80)
      h.assertDbClean('paid-refund')
    }

    // 2. Concurrent reserve+settle 10 AFTER X pre-read & BEFORE X batch -> atomic CAS abort+retry -> stays active 90 -> 80 -> refund reclaims 80
    {
      const h = await setupR15Harness(`r151-${tl.name}-race-spend`, baseSec, tl.opts)
      await h.send(tl.prefix)
      let sawCasConflict = false
      const racedDb = interceptNextBatch(
        h.db,
        async () => {
          const r1 = await reserveTask(h.db, h.user.context, { taskKey: `r151_race_s_${tl.name}`, inputHash, units: 10 })
          assert.equal((await settleTask(h.db, r1.task.id))?.state, 'spent')
        },
        err => {
          if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
        },
      )
      await h.send('X', racedDb)
      assert.equal(sawCasConflict, true, `${tl.name} must trigger order_revision_conflict rollback`)
      await h.send(tl.full)

      const per = h.readPeriod(1)!
      assert.equal(per.expires, tStart + 1000)
      assert.equal(per.conflict_event_ref, null)
      assert.equal(h.readWindows()[0]?.status, 'active')
      assert.deepEqual(
        h.readOpenReviews(),
        [
          { event_ref: h.ref('Y'), reason: 'period_revision_review' },
          { event_ref: h.ref('X'), reason: 'period_revision_review' },
        ],
      )
      assert.equal(h.readEventDetail('X')?.revision_block_reason, 'in_use')
      await h.expectSpend10('after-race', 90)
      await h.send('D')
      assert.equal(h.readReclaimUnits(1), 80)
      h.assertDbClean('race-spend-refund')
    }

    // 3a. Concurrent hold-only 10 AFTER X pre-read -> settle after X -> full refund reclaims 90
    // 3b. Concurrent hold-only 10 AFTER X pre-read -> release after X -> full refund reclaims 100
    for (const afterHold of ['settle', 'release'] as const) {
      const h = await setupR15Harness(`r151-${tl.name}-race-hold-${afterHold}`, baseSec, tl.opts)
      await h.send(tl.prefix)
      let heldTaskId = ''
      let sawCasConflict = false
      const racedDb = interceptNextBatch(
        h.db,
        async () => {
          const r1 = await reserveTask(h.db, h.user.context, { taskKey: `r151_hold_${afterHold}_${tl.name}`, inputHash, units: 10 })
          heldTaskId = r1.task.id
        },
        err => {
          if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
        },
      )
      await h.send('X', racedDb)
      assert.equal(sawCasConflict, true)
      await h.send(tl.full)

      const per = h.readPeriod(1)!
      assert.equal(per.expires, tStart + 1000)
      assert.equal(per.conflict_event_ref, null)
      assert.equal(h.readWindows()[0]?.status, 'active')
      assert.equal((await entitlements(h.db, h.user.context)).units, 90)
      assert.equal(h.readEventDetail('X')?.revision_block_reason, 'in_use')

      if (afterHold === 'settle') {
        assert.equal((await settleTask(h.db, heldTaskId))?.state, 'spent')
        await h.send('D')
        assert.equal(h.readReclaimUnits(1), 90)
      } else {
        assert.equal((await releaseTask(h.db, heldTaskId))?.state, 'released')
        assert.equal((await entitlements(h.db, h.user.context)).units, 100)
        await h.send('D')
        assert.equal(h.readReclaimUnits(1), 100)
      }
      h.assertDbClean(`race-hold-${afterHold}`)
    }

    // 4. Control: no spend/hold -> normal promotion freezes {Y(1500), X(800)}, pick 800 restores 100 -> 90
    {
      const h = await setupR15Harness(`r151-${tl.name}-clean`, baseSec, tl.opts)
      await h.send(tl.full)
      await h.send(tl.full)
      assert.equal(h.readPeriod(1)?.conflict_event_ref, h.ref('X'))
      await h.expectBlocked402('clean-frozen')
      assert.equal((await h.pick('X', tStart + 800)).status, 200)
      await h.expectSpend10('clean-restored')
    }

    // 5. Control: reserve 10 then immediately release 10 before X batch -> batch unlocked -> normal promotion freezes {Y(1500), X(800)}
    {
      const h = await setupR15Harness(`r151-${tl.name}-hold-release`, baseSec, tl.opts)
      await h.send(tl.prefix)
      const racedDb = interceptNextBatch(h.db, async () => {
        const r1 = await reserveTask(h.db, h.user.context, { taskKey: `r151_hr_${tl.name}`, inputHash, units: 10 })
        assert.equal((await releaseTask(h.db, r1.task.id))?.state, 'released')
      })
      await h.send('X', racedDb)
      await h.send(tl.full)
      assert.equal(h.readPeriod(1)?.conflict_event_ref, h.ref('X'))
      await h.expectBlocked402('hr-frozen')
      assert.equal((await h.pick('X', tStart + 800)).status, 200)
      await h.expectSpend10('hr-restored')
    }
  }
})

test('R15-2: unwindowed late-payment paths persist deferred overlap revisions identically across all 3x3 cut points and pure live control', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100
  const longEnd = tStart + 86400
  const shortEnd = tStart + 120

  // All 3 x 3 = 9 late-payment sequences & cut points
  const sequences: Array<{ name: string; seq: string; cuts: Array<[string, number]> }> = [
    { name: 'RUHQYXP', seq: 'RUHQYXP', cuts: [['afterX', 6], ['afterY', 5], ['afterHQ', 4]] },
    { name: 'RUHQYPX', seq: 'RUHQYPX', cuts: [['afterX', 7], ['afterY', 5], ['afterHQ', 4]] },
    { name: 'RUHQPYX', seq: 'RUHQPYX', cuts: [['afterX', 7], ['afterY', 6], ['afterHQ', 4]] },
  ]

  for (const { name, seq, cuts } of sequences) {
    for (const [cutName, cutIndex] of cuts) {
      const label = `${name}-${cutName}`
      const h = await setupR15Harness(`r152-${label}`, baseSec, {
        uExpires: shortEnd,
        hStarts: tStart + 400,
        hExpires: longEnd,
        yMs: 70,
        yExpires: tStart + 450,
        xMs: 70,
        xExpires: tStart + 300,
      })
      await h.send(seq.slice(0, cutIndex))
      assert.equal((await h.pick('U', shortEnd)).status, 200, `${label} pick U`)
      await h.send(seq.slice(cutIndex) + seq)

      const per1 = h.readPeriod(1)!
      assert.equal(per1.source_event_ref, h.ref('Y'), label)
      assert.equal(per1.observed_at, baseSec * 1000 + 70, label)
      assert.equal(per1.expires, tStart + 450, label)
      assert.equal(per1.conflict_event_ref, h.ref('X'), label)
      assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('X'), reason: 'overlapping_period_review' }], label)
      assert.equal(h.readYCounts().rv, 0, `${label} Y review deleted`)
      assert.equal(h.readYCounts().genericAudit, 0, `${label} no generic audit`)
      await h.expectBlocked402(`${label}-frozen`)

      // Operator resolves X: missing bounds -> 400, 450 -> 409, 300 -> 200 -> two active windows & 100 -> 90
      const noSel = await h.pick('X')
      assert.equal(noSel.status, 400, label)
      assert.equal(((await noSel.json()) as { error: string }).error, 'period_selection_required', label)

      const bad450 = await h.pick('X', tStart + 450)
      assert.equal(bad450.status, 409, label)
      assert.equal(((await bad450.json()) as { error: string }).error, 'overlapping_service_period', label)

      const ok300 = await h.pick('X', tStart + 300)
      assert.equal(ok300.status, 200, label)
      await h.send(seq)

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
  }

  // Pure unwindowed live control (no U): R(+50,120), HQ, Y(+70,450), X(+70,300), P(+20)
  for (const seq of ['RHQYXP', 'RHQYPX'] as const) {
    const h = await setupR15Harness(`r152-pure-${seq}`, baseSec, {
      rMs: 50,
      rExpires: shortEnd,
      hStarts: tStart + 400,
      hExpires: longEnd,
      yMs: 70,
      yExpires: tStart + 450,
      xMs: 70,
      xExpires: tStart + 300,
    })
    await h.send(seq + seq)
    const per1 = h.readPeriod(1)!
    assert.equal(per1.source_event_ref, h.ref('Y'), seq)
    assert.equal(per1.expires, tStart + 450, seq)
    assert.equal(per1.conflict_event_ref, h.ref('X'), seq)
    assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('X'), reason: 'overlapping_period_review' }], seq)
    await h.expectBlocked402(`pure-${seq}-frozen`)

    assert.equal((await h.pick('X', tStart + 450)).status, 409, seq)
    assert.equal((await h.pick('X', tStart + 300)).status, 200, seq)
    await h.send(seq)
    assert.deepEqual(
      h.readWindows().map(w => [w.starts_at - tStart, w.expires_at - tStart, w.status]),
      [[0, 300, 'active'], [400, longEnd - tStart, 'active']],
      seq,
    )
    await h.expectSpend10(`pure-${seq}-ok`)
  }

  // Single unwindowed Y (no X) stays generic-resolvable by owner (200)
  {
    const h = await setupR15Harness('r152-single-y', baseSec, {
      rMs: 50,
      rExpires: shortEnd,
      hStarts: tStart + 400,
      hExpires: longEnd,
      yMs: 70,
      yExpires: tStart + 450,
    })
    await h.send('RHQY')
    assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('Y'), reason: 'period_revision_review' }])
    assert.equal(h.readEventDetail('Y')?.deferred_overlap_revision, true)
    assert.equal((await h.pick('Y')).status, 200)
    assert.deepEqual(h.readOpenReviews(), [])
    assert.deepEqual(h.readYCounts(), { rv: 1, rr: 1, genericAudit: 1 })
    h.assertDbClean('single-y')
  }
})

test('R15-3: generic review resolution and promotion/supersession serialize atomically via order CAS with zero orphan resolutions', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100
  const baseOpts = {
    rType: 'renewed',
    rMs: 10,
    rExpires: tStart + 1000,
    hMs: 75,
    hStarts: tStart + 1000,
    hExpires: tStart + 2000,
    qMs: 80,
    yType: 'activated',
    yMs: 90,
    yExpires: tStart + 1500,
    xType: 'renewed',
    xMs: 90,
    xExpires: tStart + 800,
    zMs: 100,
    zExpires: tStart + 800,
  }

  // 1. Serial: resolve Y first, then X -> 200 / 200, rv=1/rr=1/audit=1, X/800 active, 100 -> 90
  {
    const h = await setupR15Harness('r153-serial-y-then-x', baseSec, baseOpts)
    await h.send('RPHQY')
    assert.equal((await h.pick('Y')).status, 200)
    await h.send('X')
    await h.send('RPHQYX')
    const per = h.readPeriod(1)!
    assert.equal(per.source_event_ref, h.ref('X'))
    assert.equal(per.expires, tStart + 800)
    assert.equal(per.conflict_event_ref, null)
    assert.deepEqual(h.readYCounts(), { rv: 1, rr: 1, genericAudit: 1 })
    await h.expectSpend10('serial-y-x')
  }

  // 2. Serial: X first, then resolve Y -> 200 / 404, rv=0/rr=0/audit=0, disputed X, 0 / 402
  {
    const h = await setupR15Harness('r153-serial-x-then-y', baseSec, baseOpts)
    await h.send('RPHQYX')
    const yRes = await h.pick('Y')
    assert.equal(yRes.status, 404)
    assert.equal(((await yRes.json()) as { error: string }).error, 'not_found')
    await h.send('RPHQYX')
    assert.equal(h.readPeriod(1)?.conflict_event_ref, h.ref('X'))
    assert.deepEqual(h.readYCounts(), { rv: 0, rr: 0, genericAudit: 0 })
    await h.expectBlocked402('serial-x-y')
  }

  // 3. Concurrent: X pre-reads, owner resolves Y first, then X commits -> CAS conflict retry -> identical to serial 1
  {
    const h = await setupR15Harness('r153-race-x-paused', baseSec, baseOpts)
    await h.send('RPHQY')
    let sawCasConflict = false
    const racedDb = interceptNextBatch(
      h.db,
      async () => {
        assert.equal((await h.pick('Y')).status, 200)
      },
      err => {
        if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
      },
    )
    await h.send('X', racedDb)
    assert.equal(sawCasConflict, true)
    await h.send('RPHQYX')
    const per = h.readPeriod(1)!
    assert.equal(per.source_event_ref, h.ref('X'))
    assert.equal(per.expires, tStart + 800)
    assert.equal(per.conflict_event_ref, null)
    assert.deepEqual(h.readYCounts(), { rv: 1, rr: 1, genericAudit: 1 })
    await h.expectSpend10('race-x-paused')
  }

  // 4. Concurrent: owner pre-reads Y, X commits first, then owner commits -> CAS conflict retry -> 404 & zero orphan resolutions
  {
    const h = await setupR15Harness('r153-race-y-paused', baseSec, baseOpts)
    await h.send('RPHQY')
    let sawCasConflict = false
    const racedDb = interceptNextBatch(
      h.db,
      async () => {
        await h.send('X')
      },
      err => {
        if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
      },
    )
    const yRes = await h.pick('Y', undefined, 'Y', 'Concurrent owner close Y', racedDb)
    assert.equal(sawCasConflict, true)
    assert.equal(yRes.status, 404)
    assert.equal(((await yRes.json()) as { error: string }).error, 'not_found')
    await h.send('RPHQYX')
    assert.equal(h.readPeriod(1)?.conflict_event_ref, h.ref('X'))
    assert.deepEqual(h.readYCounts(), { rv: 0, rr: 0, genericAudit: 0 })
    await h.expectBlocked402('race-y-paused')
  }

  // 5. Bidirectional concurrent race: strictly newer Z(+100, 800) superseding Y vs owner generic resolve Y
  for (const mode of ['zPaused', 'ownerPaused'] as const) {
    const h = await setupR15Harness(`r153-z-race-${mode}`, baseSec, baseOpts)
    await h.send('RPHQY')
    let sawCasConflict = false
    if (mode === 'zPaused') {
      const racedDb = interceptNextBatch(
        h.db,
        async () => {
          assert.equal((await h.pick('Y')).status, 200)
        },
        err => {
          if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
        },
      )
      await h.send('Z', racedDb)
      assert.equal(sawCasConflict, true)
      assert.deepEqual(h.readYCounts(), { rv: 1, rr: 1, genericAudit: 1 })
    } else {
      const racedDb = interceptNextBatch(
        h.db,
        async () => {
          await h.send('Z')
        },
        err => {
          if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
        },
      )
      const yRes = await h.pick('Y', undefined, 'Y', 'Owner close during Z', racedDb)
      assert.equal(sawCasConflict, true)
      assert.equal(yRes.status, 404)
      assert.deepEqual(h.readYCounts(), { rv: 0, rr: 0, genericAudit: 0 })
    }
    const per = h.readPeriod(1)!
    assert.equal(per.source_event_ref, h.ref('Z'))
    assert.equal(per.expires, tStart + 800)
    assert.equal(per.conflict_event_ref, null)
    await h.expectSpend10(`z-race-${mode}`)
  }

  // 6. Concurrent dual-owner generic resolution of the same Y -> idempotent, exactly 1 resolution & 1 audit
  {
    const h = await setupR15Harness('r153-dual-owner', baseSec, baseOpts)
    await h.send('RPHQY')
    let sawCasConflict = false
    const racedDb = interceptNextBatch(
      h.db,
      async () => {
        const inner = await h.pick('Y', undefined, 'Y', 'Owner A close')
        assert.equal(inner.status, 200)
      },
      err => {
        if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
      },
    )
    const outer = await h.pick('Y', undefined, 'Y', 'Owner B close', racedDb)
    assert.equal(sawCasConflict, true)
    assert.equal(outer.status, 200)
    const outerBody = await outer.json() as { ok: boolean; idempotent?: boolean }
    assert.equal(outerBody.ok, true)
    assert.equal(outerBody.idempotent, true)
    assert.deepEqual(h.readYCounts(), { rv: 1, rr: 1, genericAudit: 1 })
    h.assertDbClean('dual-owner')
  }

  // 7. Generic resolution of an in_use review racing against an unrelated order-advancing event retries and succeeds 200
  {
    const h = await setupR15Harness('r153-in-use-retry', baseSec, baseOpts)
    await h.send('RPHQ')
    const r1 = await reserveTask(h.db, h.user.context, { taskKey: 'r153_in_use_spend', inputHash, units: 10 })
    assert.equal((await settleTask(h.db, r1.task.id))?.state, 'spent')
    await h.send('Y')
    assert.equal(h.readEventDetail('Y')?.revision_block_reason, 'in_use')

    let sawCasConflict = false
    const racedDb = interceptNextBatch(
      h.db,
      async () => {
        await h.send('N')
      },
      err => {
        if (err instanceof Error && err.message.includes('order_revision_conflict')) sawCasConflict = true
      },
    )
    const yRes = await h.pick('Y', undefined, 'Y', 'Resolve in_use review during unrelated event', racedDb)
    assert.equal(sawCasConflict, true)
    assert.equal(yRes.status, 200)
    assert.deepEqual(h.readYCounts(), { rv: 1, rr: 1, genericAudit: 1 })
    h.assertDbClean('in-use-retry')
  }
})
