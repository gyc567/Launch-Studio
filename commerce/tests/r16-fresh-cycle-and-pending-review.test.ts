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
const waffoStore = 'STO_' + 'R'.repeat(22)
const waffoMerchant = 'MER_' + 'R'.repeat(22)
const waffoProduct = 'PROD_' + 'R'.repeat(22)
const inputHash = 'e'.repeat(64)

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

async function setupR16Harness(
  key: string,
  baseSec: number,
  overrides: {
    rType?: string
    rMs?: number
    rExpires?: number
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
    zMs?: number
    zExpires?: number
    eMs?: number
    jMs?: number
    wMs?: number
  } = {},
) {
  const tStart = baseSec - 100
  const longEnd = tStart + 86400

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
    A: ['subscription.activated', 10, period(1, tStart, overrides.rExpires ?? longEnd)],
    P: ['subscription.payment_succeeded', 20, pay(`wpay_${key}_1`, 1)],
    E: ['subscription.canceled', overrides.eMs ?? 30, {}],
    R: [`subscription.${overrides.rType ?? 'renewed'}`, overrides.rMs ?? 50, period(1, tStart, overrides.rExpires ?? tStart + 120)],
    J: ['subscription.canceled', overrides.jMs ?? 60, {}],
    H: ['subscription.activated', overrides.hMs ?? 75, period(2, overrides.hStarts ?? tStart + 400, overrides.hExpires ?? longEnd)],
    Q: ['subscription.payment_succeeded', overrides.qMs ?? 80, pay(`wpay_${key}_2`, 2)],
    Y: [`subscription.${overrides.yType ?? 'activated'}`, overrides.yMs ?? 70, period(1, tStart, overrides.yExpires ?? tStart + 450)],
    X: [`subscription.${overrides.xType ?? 'renewed'}`, overrides.xMs ?? 70, period(1, tStart, overrides.xExpires ?? tStart + 300)],
    Z: ['subscription.renewed', overrides.zMs ?? 80, period(1, tStart, overrides.zExpires ?? tStart + 300)],
    W: ['subscription.recovered', overrides.wMs ?? 120, {}],
    D: ['refund.succeeded', 150, refundPayload(`wpay_${key}_1`)],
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

  const pickRef = (eventRef: string, end?: number, expectedRef = eventRef, overrideDb: Database = db) =>
    postResolve({
      kind: 'exception',
      provider: 'waffo',
      ref: eventRef,
      note: end ? `Select interval ending ${end}` : 'Generic owner resolution',
      confirm: 'RESOLVE_REVIEW',
      ...(end ? { selectedStarts: tStart, selectedExpires: end, expectedConflictEventRef: expectedRef } : {}),
    }, overrideDb)

  const pick = (ch: string, end?: number, expected = ch, overrideDb: Database = db) =>
    pickRef(ref(ch), end, ref(expected), overrideDb)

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

  const readReviewCounts = (eventRef: string) => {
    const rv = (sqlite.prepare('SELECT count(*) AS n FROM starter_billing_reviews WHERE event_ref = ?').get(eventRef) as { n: number }).n
    const rr = (sqlite.prepare("SELECT count(*) AS n FROM starter_review_resolutions WHERE kind = 'exception' AND ref = ?").get(eventRef) as { n: number }).n
    const genericAudit = (sqlite.prepare(
      "SELECT count(*) AS n FROM starter_admin_audit WHERE action = 'review_resolve' AND target_type = 'exception' AND target_id = ?",
    ).get(`waffo:${eventRef}`) as { n: number }).n
    return { rv, rr, genericAudit }
  }

  const readOrphanResolutions = () => (sqlite.prepare(`SELECT count(*) AS n
    FROM starter_review_resolutions rr
   WHERE rr.kind = 'exception'
     AND NOT EXISTS (
       SELECT 1 FROM starter_billing_reviews r
        WHERE r.provider = rr.provider AND r.environment = rr.environment AND r.event_ref = rr.ref
     )`).get() as { n: number }).n

  const readOverlappingActiveWindows = () => (sqlite.prepare(`SELECT count(*) AS n
    FROM starter_active_service_windows a
    JOIN starter_active_service_windows b
      ON a.order_id = b.order_id AND a.rowid < b.rowid
     AND a.status = 'active' AND b.status = 'active'
     AND a.starts_at < b.expires_at AND b.starts_at < a.expires_at`).get() as { n: number }).n

  const readWindows = () => sqlite.prepare(
    'SELECT cycle_ref, starts_at, expires_at, status FROM starter_active_service_windows WHERE order_id = ? ORDER BY starts_at ASC',
  ).all(order.id) as { cycle_ref: string; starts_at: number; expires_at: number; status: string }[]

  const readEventDetail = (ch: string) => {
    const row = sqlite.prepare('SELECT details FROM starter_payment_event_details WHERE event_ref = ?')
      .get(ref(ch)) as { details: string } | undefined
    return row ? JSON.parse(row.details) as Record<string, unknown> : null
  }

  const assertDbClean = (tag: string) => {
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [], `${key}:${tag} fk`)
    assert.equal(readOrphanResolutions(), 0, `${key}:${tag} zero orphan resolutions`)
    assert.equal(readOverlappingActiveWindows(), 0, `${key}:${tag} zero overlapping active windows`)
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
    db,
    sqlite,
    user,
    order,
    subRef,
    ev,
    send,
    ref,
    pick,
    pickRef,
    getDir,
    readPeriod,
    readOpenReviews,
    readReviewCounts,
    readOrphanResolutions,
    readWindows,
    readEventDetail,
    assertDbClean,
    expectSpend10,
    expectBlocked402,
  }
}

test('R16-1: fresh cycle with no stored period persists deferred overlap candidate and atomically promotes all 12 permutations into explicit same-ms conflict', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100

  const permutations = [
    'HQYXP', 'HQYPX', 'HQXYP', 'YHQXP', 'HYQXP', 'YXHQP',
    'RHQYXP', 'HQRYXP', 'HQYRXP', 'HQYXRP', 'HQYXPR', 'HQXYRP',
  ]

  for (const seq of permutations) {
    const h = await setupR16Harness(`r16-1-perm-${seq.toLowerCase()}`, baseSec, { rExpires: tStart + 120 })
    await h.send(seq + seq)

    const p1 = h.readPeriod(1)
    assert.ok(p1, `${seq}: cycle 1 period row exists`)
    assert.ok(
      p1.conflict_event_ref === h.ref('X') || p1.conflict_event_ref === h.ref('Y'),
      `${seq}: conflict_event_ref must point to competing same-ms event`,
    )
    const conflictChar = p1.conflict_event_ref === h.ref('X') ? 'X' : 'Y'
    const otherChar = conflictChar === 'X' ? 'Y' : 'X'

    assert.deepEqual(
      h.readOpenReviews(),
      [{ event_ref: h.ref(conflictChar), reason: 'overlapping_period_review' }],
      `${seq}: sole unresolved conflict review`,
    )
    assert.deepEqual(h.readReviewCounts(h.ref(otherChar)), { rv: 0, rr: 0, genericAudit: 0 }, `${seq}: prior deferred review cleaned cleanly`)
    await h.expectBlocked402('frozen')

    const noChoice = await h.pick(conflictChar)
    assert.equal(noChoice.status, 400, `${seq}: missing selection -> 400`)
    assert.equal(((await noChoice.json()) as { error: string }).error, 'period_selection_required')

    const badChoice = await h.pick(conflictChar, tStart + 450)
    assert.equal(badChoice.status, 409, `${seq}: overlapping choice 450 -> 409`)
    assert.equal(((await badChoice.json()) as { error: string }).error, 'overlapping_service_period')

    const okChoice = await h.pick(conflictChar, tStart + 300)
    assert.equal(okChoice.status, 200, `${seq}: valid choice 300 -> 200`)

    await h.send(seq)
    const p1After = h.readPeriod(1)
    assert.equal(p1After?.conflict_event_ref, null, `${seq}: conflict cleared`)
    assert.equal(p1After?.expires, tStart + 300, `${seq}: cycle 1 settled to 300`)
    assert.deepEqual(h.readOpenReviews(), [], `${seq}: zero open reviews`)
    assert.deepEqual(
      h.readWindows().map(w => ({ cycle: w.cycle_ref, starts: w.starts_at, expires: w.expires_at, status: w.status })),
      [
        { cycle: `${h.subRef}:1`, starts: tStart, expires: tStart + 300, status: 'active' },
        { cycle: `${h.subRef}:2`, starts: tStart + 400, expires: h.longEnd, status: 'active' },
      ],
      `${seq}: two independent active windows`,
    )
    await h.expectSpend10('after-pick')
  }

  // Protection check: HQPXY / HQXPY / HQPYX remain 0 / 402 and HQPYX preserves P's payment overlap review.
  for (const seq of ['HQPXY', 'HQXPY', 'HQPYX']) {
    const h = await setupR16Harness(`r16-1-prot-${seq.toLowerCase()}`, baseSec)
    await h.send(seq + seq)
    await h.expectBlocked402(seq)
    if (seq === 'HQPYX') {
      assert.ok(
        h.readOpenReviews().some(r => r.event_ref === h.ref('P') && r.reason === 'overlapping_period_review'),
        'HQPYX must keep P payment overlapping_period_review untouched',
      )
    }
  }

  // Control: HQYRP (no X) vs HQRYP (no X) both persist base period R(+50, 120) and keep deferred Y unresolved.
  for (const seq of ['HQYRP', 'HQRYP']) {
    const h = await setupR16Harness(`r16-1-nox-${seq.toLowerCase()}`, baseSec, { rExpires: tStart + 120 })
    await h.send(seq + seq)
    const p1 = h.readPeriod(1)
    assert.ok(p1, `${seq}: cycle 1 base period created`)
    assert.equal(p1.expires, tStart + 120, `${seq}: cycle 1 period matches R`)
    assert.equal(p1.conflict_event_ref, null, `${seq}: no conflict without X`)
    assert.equal(h.readEventDetail('Y')?.deferred_overlap_revision, true, `${seq}: Y carries deferred_overlap_revision`)
    assert.equal(h.readOpenReviews().length, 1, `${seq}: Y remains unresolved`)
    assert.equal(h.readOpenReviews()[0].event_ref, h.ref('Y'), `${seq}: open review belongs to Y`)
    h.assertDbClean(seq)
  }

  // Control: fresh cycle supersession by strictly newer Z(+80, 300) and overlapping Z(+80, 460).
  {
    const h = await setupR16Harness('r16-1-super-300', baseSec, { zMs: 80, zExpires: tStart + 300 })
    await h.send('HQYZP' + 'HQYZP')
    assert.equal(h.readPeriod(1)?.expires, tStart + 300)
    assert.equal(h.readPeriod(1)?.conflict_event_ref, null)
    assert.deepEqual(h.readReviewCounts(h.ref('Y')), { rv: 0, rr: 0, genericAudit: 0 })
    assert.deepEqual(h.readOpenReviews(), [])
    await h.expectSpend10('super-300')
  }
  {
    const h = await setupR16Harness('r16-1-super-460', baseSec, { zMs: 80, zExpires: tStart + 460 })
    await h.send('HQYZ' + 'HQYZ')
    assert.equal(h.readPeriod(1), undefined)
    assert.deepEqual(h.readReviewCounts(h.ref('Y')), { rv: 0, rr: 0, genericAudit: 0 })
    assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('Z'), reason: 'overlapping_period_review' }])
    assert.equal(h.readEventDetail('Z')?.deferred_overlap_revision, true)
    h.assertDbClean('super-460')
  }

  // Ended late-arrival path with no stored cycle 1 period: HQE + late Y/X (and late Y/R/X), then W recovery + P.
  for (const [tag, seq] of [['ended-yx', 'HQEYXWP'], ['ended-yex', 'HQYEXWP'], ['ended-yrx', 'HQEYRXWP']] as const) {
    const h = await setupR16Harness(`r16-1-${tag}`, baseSec, {
      eMs: 110,
      wMs: 120,
      rExpires: tStart + 120,
    })
    await h.send(seq + seq)
    const p1 = h.readPeriod(1)
    assert.equal(p1?.conflict_event_ref, h.ref('X'), `${tag}: ended path promotes X conflict`)
    assert.deepEqual(h.readReviewCounts(h.ref('Y')), { rv: 0, rr: 0, genericAudit: 0 }, `${tag}: Y review removed cleanly`)
    await h.expectBlocked402(tag)
    assert.equal((await h.pick('X')).status, 400, `${tag}: no selection 400`)
    assert.equal((await h.pick('X', tStart + 450)).status, 409, `${tag}: 450 -> 409`)
    assert.equal((await h.pick('X', tStart + 300)).status, 200, `${tag}: 300 -> 200`)
    await h.send(seq)
    await h.expectSpend10(`${tag}-after`)
  }
})

test('R16-2: pending_renewal_confirmation rejects generic resolution, binds original reason in CAS, and protects legacy resolved rows from orphan deletion or overwrite', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100

  // 1) Serial EP -> generic resolve P rejected 409 -> R / J / D cleanly remove pending row with 0 orphans.
  for (const tail of ['R', 'J', 'D'] as const) {
    const h = await setupR16Harness(`r16-2-serial-${tail.toLowerCase()}`, baseSec, { rExpires: tStart + 86400 })
    await h.send('EP')

    const rejectRes = await h.pick('P')
    assert.equal(rejectRes.status, 409, `${tail}: pending_renewal_confirmation must return 409`)
    assert.equal(((await rejectRes.json()) as { error: string }).error, 'review_pending_auto_resolution')
    assert.deepEqual(h.readReviewCounts(h.ref('P')), { rv: 1, rr: 0, genericAudit: 0 }, `${tail}: no resolution or audit written`)

    await h.send(tail + 'EP' + tail)
    assert.deepEqual(h.readReviewCounts(h.ref('P')), { rv: 0, rr: 0, genericAudit: 0 }, `${tail}: clean removal with zero orphans`)
    assert.equal(h.readOrphanResolutions(), 0, `${tail}: orphan resolutions strictly 0`)
    if (tail === 'R') {
      await h.expectSpend10('after-r')
    } else {
      await h.expectBlocked402(`after-${tail}`)
    }
  }

  // 2) Bidirectional concurrency: EP -> R vs resolve P.
  {
    const h = await setupR16Harness('r16-2-race-r-first-read', baseSec, { rExpires: tStart + 86400 })
    await h.send('EP')
    let resolveStatus = 0
    await h.send('R', interceptNextBatch(h.db, async () => {
      const res = await h.pick('P')
      resolveStatus = res.status
    }))
    assert.equal(resolveStatus, 409, 'resolve P against pending_renewal_confirmation returns 409')
    await h.send('EPR')
    assert.deepEqual(h.readReviewCounts(h.ref('P')), { rv: 0, rr: 0, genericAudit: 0 })
    await h.expectSpend10('race-r')
  }
  {
    const h = await setupR16Harness('r16-2-race-p-after-r', baseSec, { rExpires: tStart + 86400 })
    await h.send('EP')
    await h.send('R')
    assert.equal((await h.pick('P')).status, 404, 'after R removes pending review, resolve P returns 404')
    assert.deepEqual(h.readReviewCounts(h.ref('P')), { rv: 0, rr: 0, genericAudit: 0 })
    await h.expectSpend10('race-p-after-r')
  }

  // 3) Reason transition: APEQ -> resolve Q (409) -> H upgrades Q to overlapping_period_review -> resolve Q (200).
  {
    const h = await setupR16Harness('r16-2-apeq-serial', baseSec, {
      rExpires: tStart + 86400,
      hStarts: tStart + 10,
      hMs: 50,
      qMs: 40,
    })
    await h.send('APEQ')
    const beforeH = await h.pick('Q')
    assert.equal(beforeH.status, 409)
    assert.equal(((await beforeH.json()) as { error: string }).error, 'review_pending_auto_resolution')
    assert.deepEqual(h.readReviewCounts(h.ref('Q')), { rv: 1, rr: 0, genericAudit: 0 })

    await h.send('H' + 'APEQH')
    assert.deepEqual(
      h.readOpenReviews(),
      [{ event_ref: h.ref('Q'), reason: 'overlapping_period_review' }],
      'H upgrades Q to unresolved overlapping_period_review',
    )
    const afterH = await h.pick('Q')
    assert.equal(afterH.status, 200, 'owner can resolve upgraded overlapping_period_review')
    assert.deepEqual(h.readReviewCounts(h.ref('Q')), { rv: 1, rr: 1, genericAudit: 1 })
    assert.deepEqual(h.readOpenReviews(), [])
    const replay = await h.pick('Q')
    assert.equal(replay.status, 200)
    assert.equal(((await replay.json()) as { idempotent?: boolean }).idempotent, true)
    assert.deepEqual(h.readReviewCounts(h.ref('Q')), { rv: 1, rr: 1, genericAudit: 1 })
    h.assertDbClean('apeq-serial')
  }

  // 4) Bidirectional concurrency: APEQ -> H pre-read then resolve Q (409), plus CAS reason-change protection.
  {
    const h = await setupR16Harness('r16-2-apeq-race', baseSec, {
      rExpires: tStart + 86400,
      hStarts: tStart + 10,
      hMs: 50,
      qMs: 40,
    })
    await h.send('APEQ')
    let resolveStatus = 0
    await h.send('H', interceptNextBatch(h.db, async () => {
      resolveStatus = (await h.pick('Q')).status
    }))
    assert.equal(resolveStatus, 409)
    await h.send('APEQH')
    assert.deepEqual(h.readOpenReviews(), [{ event_ref: h.ref('Q'), reason: 'overlapping_period_review' }])
    assert.deepEqual(h.readReviewCounts(h.ref('Q')), { rv: 1, rr: 0, genericAudit: 0 })
    h.assertDbClean('apeq-race')
  }
  {
    // Simulate a review whose reason changes concurrently between owner pre-read and CAS batch commit.
    const h = await setupR16Harness('r16-2-reason-change-cas', baseSec, {
      rExpires: tStart + 86400,
      hStarts: tStart + 10,
      hMs: 50,
      qMs: 40,
    })
    await h.send('APEQH')
    const casErrors: string[] = []
    const racedDb = interceptNextBatch(
      h.db,
      async () => {
        h.sqlite.prepare(
          "UPDATE starter_billing_reviews SET reason = 'duplicate_cycle_review' WHERE event_ref = ?",
        ).run(h.ref('Q'))
      },
      err => { if (err instanceof Error) casErrors.push(err.message) },
    )
    const res = await h.pick('Q', undefined, 'Q', racedDb)
    assert.equal(res.status, 409, 'reason change mid-CAS must abort with 409 review_reason_changed')
    assert.equal(((await res.json()) as { error: string }).error, 'review_reason_changed')
    assert.ok(casErrors.some(m => m.includes('order_revision_conflict')), 'CAS guard rejected changed reason')
    assert.deepEqual(h.readReviewCounts(h.ref('Q')), { rv: 1, rr: 0, genericAudit: 0 })
    h.assertDbClean('reason-change-cas')
  }

  // 5) Legacy DB fixture protection: pre-existing resolved `pending_renewal_confirmation` must never be deleted (0 orphans)
  //    or overwritten on conflict upgrade (fresh unresolved `overlap:<paymentRef>` row created instead).
  for (const tail of ['R', 'J', 'D'] as const) {
    const h = await setupR16Harness(`r16-2-legacy-${tail.toLowerCase()}`, baseSec, { rExpires: tStart + 86400 })
    await h.send('EP')
    h.sqlite.prepare(`INSERT INTO starter_review_resolutions(kind, provider, environment, ref, resolved_by, note, resolved_at)
      VALUES ('exception', 'waffo', 'test', ?, 'owner:legacy', 'Legacy pre-R16 confirmation', ?)`).run(h.ref('P'), now())

    await h.send(tail + 'EP' + tail)
    assert.deepEqual(h.readReviewCounts(h.ref('P')), { rv: 1, rr: 1, genericAudit: 0 }, `${tail}: legacy resolved row preserved`)
    assert.equal(h.readOrphanResolutions(), 0, `${tail}: zero orphans`)
    if (tail === 'R') {
      await h.expectSpend10('legacy-r')
    } else {
      await h.expectBlocked402(`legacy-${tail}`)
    }
  }
  {
    const h = await setupR16Harness('r16-2-legacy-apeqh', baseSec, {
      rExpires: tStart + 86400,
      hStarts: tStart + 10,
      hMs: 50,
      qMs: 40,
    })
    await h.send('APEQ')
    h.sqlite.prepare(`INSERT INTO starter_review_resolutions(kind, provider, environment, ref, resolved_by, note, resolved_at)
      VALUES ('exception', 'waffo', 'test', ?, 'owner:legacy', 'Legacy pre-R16 confirmation', ?)`).run(h.ref('Q'), now())

    await h.send('H' + 'APEQH')
    const legacyRow = h.sqlite.prepare('SELECT reason FROM starter_billing_reviews WHERE event_ref = ?')
      .get(h.ref('Q')) as { reason: string } | undefined
    assert.equal(legacyRow?.reason, 'pending_renewal_confirmation', 'legacy resolved review reason untouched')
    const fallbackRef = `overlap:wpay_r16-2-legacy-apeqh_2`
    assert.deepEqual(
      h.readOpenReviews(),
      [{ event_ref: fallbackRef, reason: 'overlapping_period_review' }],
      'fresh unresolved overlapping_period_review opened under fallback key',
    )
    assert.equal((await h.pickRef(fallbackRef)).status, 200, 'owner resolves fresh fallback exception')
    assert.deepEqual(h.readOpenReviews(), [])
    h.assertDbClean('legacy-apeqh')
  }
})

test('R16-3: superseding pendingOverlap enforces requireUnlockedCycle CAS against concurrent spend and hold', async () => {
  const baseSec = now() - 80
  const tStart = baseSec - 100

  // Primary R16-3 case: RPHQY + overlapping newer Z(+100, 1600) across before / race-spent / race-held / after.
  for (const mode of ['before', 'race-spent', 'race-held', 'after'] as const) {
    const h = await setupR16Harness(`r16-3-1600-${mode}`, baseSec, {
      rMs: 10,
      rExpires: tStart + 1000,
      hStarts: tStart + 1000,
      hExpires: tStart + 2000,
      hMs: 75,
      qMs: 80,
      yType: 'activated',
      yMs: 90,
      yExpires: tStart + 1500,
      zMs: 100,
      zExpires: tStart + 1600,
    })
    await h.send('RPHQY')

    let heldTaskId: string | null = null
    const consume10 = async () => {
      if (mode === 'race-held') {
        const res = await reserveTask(h.db, h.user.context, { taskKey: `hold_${mode}`, inputHash, units: 10 })
        heldTaskId = res.task.id
      } else {
        await h.expectSpend10(`first-${mode}`, 100)
      }
    }

    const casErrors: string[] = []
    if (mode === 'before') await consume10()
    await h.send(
      'Z',
      mode === 'race-spent' || mode === 'race-held'
        ? interceptNextBatch(h.db, consume10, err => { if (err instanceof Error) casErrors.push(err.message) })
        : h.db,
    )
    if (mode === 'after') await consume10()
    await h.send('RPHQYZ')

    if (mode === 'before' || mode === 'race-spent' || mode === 'race-held') {
      if (mode === 'race-spent' || mode === 'race-held') {
        assert.ok(casErrors.some(m => m.includes('order_revision_conflict')), `${mode}: must roll back via order_revision_conflict`)
      }
      assert.deepEqual(h.readReviewCounts(h.ref('Y')), { rv: 1, rr: 0, genericAudit: 0 }, `${mode}: Y preserved`)
      assert.equal(h.readEventDetail('Z')?.revision_block_reason, 'in_use', `${mode}: Z recorded as in_use`)
      if (mode === 'race-held' && heldTaskId) {
        assert.equal((await entitlements(h.db, h.user.context)).units, 90, 'race-held leaves 90 available')
        assert.equal((await releaseTask(h.db, heldTaskId))?.state, 'released')
        assert.equal((await entitlements(h.db, h.user.context)).units, 100, 'release restores 100')
      } else {
        await h.expectSpend10(`second-${mode}`, 90)
      }
    } else {
      assert.deepEqual(h.readReviewCounts(h.ref('Y')), { rv: 0, rr: 0, genericAudit: 0 }, 'after: Y superseded cleanly')
      assert.equal(h.readEventDetail('Z')?.revision_block_reason, 'overlapping', 'after: Z recorded as overlapping')
      await h.expectSpend10('second-after', 90)
    }
    h.assertDbClean(mode)
  }

  // Control: non-overlapping shortened Z(+100, 800) with concurrent spend also rolls back via CAS and preserves Y + Z=in_use.
  {
    const h = await setupR16Harness('r16-3-800-race', baseSec, {
      rMs: 10,
      rExpires: tStart + 1000,
      hStarts: tStart + 1000,
      hExpires: tStart + 2000,
      hMs: 75,
      qMs: 80,
      yType: 'activated',
      yMs: 90,
      yExpires: tStart + 1500,
      zMs: 100,
      zExpires: tStart + 800,
    })
    await h.send('RPHQY')
    const casErrors: string[] = []
    await h.send(
      'Z',
      interceptNextBatch(
        h.db,
        () => h.expectSpend10('first-800', 100),
        err => { if (err instanceof Error) casErrors.push(err.message) },
      ),
    )
    await h.send('RPHQYZ')
    assert.ok(casErrors.some(m => m.includes('order_revision_conflict')), '800-race: order_revision_conflict rollback')
    assert.deepEqual(h.readReviewCounts(h.ref('Y')), { rv: 1, rr: 0, genericAudit: 0 }, '800-race: Y preserved')
    assert.equal(h.readEventDetail('Z')?.revision_block_reason, 'in_use', '800-race: Z in_use')
    assert.equal(h.readPeriod(1)?.expires, tStart + 1000, '800-race: original period 1000 intact')
    await h.expectSpend10('second-800', 90)
    h.assertDbClean('800-race')
  }
})
