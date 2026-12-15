import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { assertRequiredSchemaContract, runCommerceMigrationPreflight } from './preflight.mjs'

/**
 * Hard multi-layer safety gate for local payment simulation.
 * Must NEVER run in production, live mode, official demo, protected deployments, or non-loopback origins.
 */
export function assertLocalSimulationSafe({ site = {}, env = process.env, origin }) {
  if (site.officialDemo === true || env.OFFICIAL_DEMO === 'true') {
    throw new Error('Local payment simulation is forbidden in official demo mode.')
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('Local payment simulation is forbidden when NODE_ENV=production.')
  }
  if (env.STARTER_COMMERCE_MODE === 'live' || env.COMMERCE_MODE === 'live') {
    throw new Error('Local payment simulation is forbidden in live commerce mode.')
  }
  if (site.testProtection === true || env.TEST_PROTECTION === 'true' || site.media?.enabled === true || env.MEDIA_OWNER_MODE === 'true') {
    throw new Error('Run local payment simulation only on an unprotected local preview with live media disabled.')
  }
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    throw new Error('Local payment simulation requires an explicit loopback origin.')
  }
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw new Error('Local payment simulation is restricted to http://127.0.0.1 or http://localhost.')
  }
}

/**
 * Strict CLI-boundary parameter serializer for locked cf 1.0.0 `cf d1 raw --batch`.
 * cf 1.0.0 rejects non-string JSON numbers inside statement params with `[10001] Invalid input`.
 * Keep numeric validation inside builders, then serialize strictly at the CLI boundary.
 */
export function serializeD1Param(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid non-finite numeric SQL parameter.')
    return String(value)
  }
  throw new Error(`Unsupported D1 CLI SQL parameter type: ${typeof value}`)
}

export function serializeD1Batch(statements) {
  return statements.map(statement => ({
    sql: statement.sql,
    params: (statement.params ?? []).map(serializeD1Param),
  }))
}

/**
 * Pure SQL-statement builder for local payment grant simulation (verifiable in unit tests and D1 CLI).
 */
export function buildLocalGrantSimulation({
  units,
  sku = 'credits-100',
  amount = 500,
  currency = 'USD',
  loginHash = 'starter-local-preview-user',
  nowEpoch = Math.floor(Date.now() / 1000),
}) {
  const parsedUnits = Number(units)
  if (!Number.isSafeInteger(parsedUnits) || parsedUnits <= 0 || parsedUnits > 1_000_000) {
    throw new Error('Simulation units must be a positive integer between 1 and 1,000,000.')
  }
  if (typeof sku !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(sku)) {
    throw new Error('Simulation SKU is invalid.')
  }
  const userId = 'local-preview-' + randomUUID().slice(0, 8)
  const accountId = randomUUID()
  const orderId = 'local-ord-' + randomUUID()
  const chargeId = 'local-chg-' + randomUUID()
  const paymentRef = 'local-pay-' + randomUUID()
  const eventRef = 'local-evt-grant-' + randomUUID()
  return {
    orderId,
    chargeId,
    paymentRef,
    eventRef,
    units: parsedUnits,
    statements: [
      {
        sql: 'INSERT INTO starter_users(id, login_hash, email_verified) VALUES (?, ?, 1) ON CONFLICT(login_hash) DO NOTHING',
        params: [userId, loginHash],
      },
      {
        sql: `INSERT INTO starter_accounts(id, kind, personal_user)
          SELECT ?, 'personal', id FROM starter_users WHERE login_hash = ?
          ON CONFLICT(personal_user) DO NOTHING`,
        params: [accountId, loginHash],
      },
      {
        sql: `INSERT OR IGNORE INTO starter_members(account_id, user_id, role)
          SELECT a.id, u.id, 'owner' FROM starter_users u JOIN starter_accounts a ON a.personal_user = u.id
          WHERE u.login_hash = ?`,
        params: [loginHash],
      },
      {
        sql: `INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku,
          product_ref, kind, units, minor_amount, currency, status, created)
          SELECT ?, a.id, u.id, ?, 'stripe', 'test', ?, 'local_sim_price', 'pack', ?, ?, ?, 'paid', ?
          FROM starter_users u JOIN starter_accounts a ON a.personal_user = u.id WHERE u.login_hash = ?`,
        params: [orderId, 'local-sim-' + orderId, sku, parsedUnits, amount, currency, nowEpoch, loginHash],
      },
      {
        sql: `INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref,
          minor_amount, currency, units)
          VALUES (?, ?, 'stripe', 'test', ?, 'one', ?, ?, ?)`,
        params: [chargeId, orderId, paymentRef, amount, currency, parsedUnits],
      },
      {
        sql: `INSERT INTO starter_credit_batches(id, account_id, units, starts)
          SELECT ?, account_id, ?, ? FROM starter_orders WHERE id = ?`,
        params: [chargeId, parsedUnits, nowEpoch, orderId],
      },
      {
        sql: "INSERT INTO starter_payment_events(provider, environment, event_ref, received) VALUES ('stripe', 'test', ?, ?)",
        params: [eventRef, nowEpoch],
      },
    ],
  }
}

/**
 * Pure SQL-statement builder for local full refund simulation (triggers reclaim + review visibility).
 */
export function buildLocalRefundSimulation({
  orderId,
  nowEpoch = Math.floor(Date.now() / 1000),
}) {
  if (typeof orderId !== 'string' || !orderId.trim()) {
    throw new Error('Provide an order ID (or "latest") for local refund simulation.')
  }
  const refundRef = 'local-ref-' + randomUUID()
  const eventRef = 'local-evt-refund-' + randomUUID()
  const targetCondition = orderId === 'latest'
    ? `(SELECT id FROM starter_orders WHERE environment = 'test' AND status = 'paid' AND provider <> 'admin' ORDER BY created DESC LIMIT 1)`
    : '?'
  const targetParams = orderId === 'latest' ? [] : [orderId]
  return {
    refundRef,
    eventRef,
    statements: [
      {
        sql: `INSERT INTO starter_refunds(provider, environment, refund_ref, payment_ref, amount, currency, full_confirmed, status, created)
          SELECT c.provider, c.environment, ?, c.payment_ref, c.minor_amount, c.currency, 1, 'review', ?
          FROM starter_charges c WHERE c.order_id = ${targetCondition} AND c.refunded = 0 LIMIT 1`,
        params: [refundRef, nowEpoch, ...targetParams],
      },
      {
        sql: `UPDATE starter_charges SET refunded = 1
          WHERE order_id = ${targetCondition} AND refunded = 0
            AND EXISTS (SELECT 1 FROM starter_refunds r WHERE r.refund_ref = ? AND r.payment_ref = starter_charges.payment_ref)`,
        params: [...targetParams, refundRef],
      },
      {
        sql: `UPDATE starter_refunds SET status = 'applied'
          WHERE refund_ref = ?
            AND EXISTS (SELECT 1 FROM starter_charges c WHERE c.payment_ref = starter_refunds.payment_ref AND c.refunded = 1)`,
        params: [refundRef],
      },
      {
        sql: `UPDATE starter_orders SET status = 'refunded'
          WHERE id = ${targetCondition} AND kind <> 'subscription'
            AND EXISTS (SELECT 1 FROM starter_charges c WHERE c.order_id = starter_orders.id AND c.refunded = 1)`,
        params: [...targetParams],
      },
      {
        sql: "INSERT INTO starter_payment_events(provider, environment, event_ref, received) VALUES ('stripe', 'test', ?, ?)",
        params: [eventRef, nowEpoch],
      },
    ],
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    profile: { type: 'string', default: 'default' },
    port: { type: 'string', default: '5173' },
    'migrate-only': { type: 'boolean' },
    teams: { type: 'boolean' },
    agent: { type: 'boolean' },
    password: { type: 'boolean' },
    'simulate-grant': { type: 'string' },
    'simulate-refund': { type: 'string' },
    sku: { type: 'string', default: 'credits-100' },
  } })
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Use --port with a number between 1024 and 65535.')
  }
  const origin = 'http://127.0.0.1:' + port
  const path = '.cloudflare/commerce-preview-' + port + '.json'
  await readFile('commerce/migrations/0001_identity.sql')
  const site = JSON.parse(await readFile('site.config.json', 'utf8'))
  if (site.testProtection || site.media?.enabled) {
    throw new Error('Run this isolated preview on an unprotected project with live media disabled.')
  }
  const isSimulating = Boolean(values['simulate-grant'] || values['simulate-refund'])
  if (isSimulating) {
    assertLocalSimulationSafe({ site, env: process.env, origin })
  }
  await mkdir('.cloudflare', { recursive: true })
  const makeSecret = () => randomBytes(32).toString('hex')
  try {
    await writeFile(path, JSON.stringify({ database: randomUUID(), auth: makeSecret(), demo: makeSecret(), session: makeSecret() }),
      { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const identity = JSON.parse(await readFile(path, 'utf8'))
  if (!/^[0-9a-f-]{36}$/.test(identity.database ?? '') ||
      ![identity.auth, identity.demo, identity.session].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Invalid local preview state. Choose another port to start an isolated preview.')
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:STARTER_(?:COMMERCE|STRIPE|DODO|WAFFO)_|CLOUDFLARE_API_TOKEN$|COMMERCE_|STRIPE_|DODO_|WAFFO_|BF16_|EVOLINK_)/.test(name)))
  Object.assign(env, {
    CLOUDFLARE_CF_FETCH_ENABLED: 'false',
    STARTER_COMMERCE_ACTIVE: 'true', STARTER_COMMERCE_MODE: 'test', STARTER_COMMERCE_LOCAL_PREVIEW: 'true',
    STARTER_COMMERCE_DB_ID: identity.database, STARTER_COMMERCE_ORIGIN: origin,
    STARTER_COMMERCE_TEAMS: String(values.teams === true), STARTER_COMMERCE_AGENT: String(values.agent === true),
    STARTER_COMMERCE_PASSWORD: String(values.password === true),
    COMMERCE_AUTH_SECRET: identity.auth, DEMO_ACCESS_CODE: identity.demo, SESSION_SECRET: identity.session,
  })

  function d1(operation, args, apply = false) {
    const cli = spawnSync('pnpm', ['exec', 'cf', 'd1', ...operation, identity.database, '--profile', values.profile, '--local', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: apply ? { ...env, CI: 'true' } : env,
    })
    if (cli.error || cli.status !== 0) {
      const diagnostic = cli.stderr?.trim().split('\n').filter(Boolean).slice(0, 2).join(' ')
      throw new Error('Local cf D1 ' + operation.join(' ') + ' failed.' + (diagnostic ? ' ' + diagnostic : ''))
    }
    return JSON.parse(cli.stdout.slice(cli.stdout.indexOf('[')))
  }

  const queryLocalD1 = (query, params = []) => {
    const result = d1(['raw'], ['--sql', query, ...params.flatMap(value => ['--params', serializeD1Param(value)])])
    if (!Array.isArray(result) || !result[0]?.success || !Array.isArray(result[0].results?.rows)) {
      throw new Error('Local D1 preflight query failed.')
    }
    return result[0].results.rows
  }

  const migrations = ['--dir', 'commerce/migrations']
  const pending = d1(['migrations', 'list'], migrations)
  console.log('Local D1 pending migrations ' + (pending.map(item => item.Name ?? item.name).join(', ') || 'none'))
  if (pending.length > 0) {
    runCommerceMigrationPreflight(queryLocalD1)
  }
  d1(['migrations', 'apply'], migrations, true)
  const replay = d1(['migrations', 'apply'], migrations, true)
  if (replay.length !== 0) throw new Error('Local D1 replay still has pending migrations.')
  assertRequiredSchemaContract(queryLocalD1)
  d1(['raw'], ['--sql', "INSERT OR IGNORE INTO starter_environment VALUES (1, ?, 'test')", '--params', origin])
  const marker = d1(['raw'], ['--sql', 'SELECT origin, mode FROM starter_environment WHERE slot = 1'])
  if (marker[0]?.results?.rows?.[0]?.join(' ') !== origin + ' test') throw new Error('Local D1 is bound to another environment.')
  console.log('Local D1 migration and replay verified.')

  if (values['simulate-grant']) {
    const sim = buildLocalGrantSimulation({ units: Number(values['simulate-grant']), sku: values.sku })
    const results = d1(['raw'], ['--batch', JSON.stringify(serializeD1Batch(sim.statements))])
    if (!Array.isArray(results) || results.length !== sim.statements.length || results.some(item => !item?.success)) {
      throw new Error('Local payment grant simulation failed during D1 batch execution.')
    }
    const orderChanges = Number(results[3]?.meta?.changes ?? 0)
    const chargeChanges = Number(results[4]?.meta?.changes ?? 0)
    const batchChanges = Number(results[5]?.meta?.changes ?? 0)
    if (orderChanges < 1 || chargeChanges < 1 || batchChanges < 1) {
      throw new Error(`Local payment grant wrote unexpected row counts (order=${orderChanges}, charge=${chargeChanges}, batch=${batchChanges}).`)
    }
    const readback = d1(['raw'], ['--sql', `SELECT o.status, COALESCE(b.available, 0),
        (SELECT COALESCE(SUM(bb.available), 0) FROM starter_batch_balance bb
          JOIN starter_charges cc ON cc.id = bb.id JOIN starter_orders oo ON oo.id = cc.order_id
          WHERE bb.account_id = o.account_id AND oo.environment = 'test' AND bb.revoked = 0
            AND bb.starts <= unixepoch() AND (bb.expires IS NULL OR bb.expires > unixepoch()))
      FROM starter_orders o
      JOIN starter_charges c ON c.order_id = o.id
      JOIN starter_batch_balance b ON b.id = c.id
      WHERE o.id = ?`, '--params', sim.orderId])
    const row = readback[0]?.results?.rows?.[0]
    if (row?.[0] !== 'paid' || Number(row[1]) !== sim.units) {
      throw new Error('Local payment grant readback verification failed.')
    }
    console.log(`Simulated local payment grant: order=${sim.orderId} units=${sim.units} sku=${values.sku} status=${row[0]} balance=${row[2]}`)
    return
  }

  if (values['simulate-refund']) {
    const target = values['simulate-refund']
    const candidateQuery = target === 'latest'
      ? d1(['raw'], ['--sql', `SELECT o.id, c.id FROM starter_orders o
          JOIN starter_charges c ON c.order_id = o.id
          WHERE o.environment = 'test' AND o.status = 'paid' AND o.provider <> 'admin' AND c.refunded = 0
          ORDER BY o.created DESC, o.id DESC LIMIT 1`])
      : d1(['raw'], ['--sql', `SELECT o.id, c.id FROM starter_orders o
          JOIN starter_charges c ON c.order_id = o.id
          WHERE o.id = ? AND o.environment = 'test' AND o.provider <> 'admin' AND c.refunded = 0
          LIMIT 1`, '--params', target])
    const targetRow = candidateQuery[0]?.results?.rows?.[0]
    if (!targetRow?.[0]) {
      throw new Error(`No refundable paid test order found for target=${target}. Run --simulate-grant first or pass a valid paid order ID.`)
    }
    const resolvedOrderId = String(targetRow[0])
    const resolvedChargeId = String(targetRow[1])
    const sim = buildLocalRefundSimulation({ orderId: resolvedOrderId })
    const results = d1(['raw'], ['--batch', JSON.stringify(serializeD1Batch(sim.statements))])
    if (!Array.isArray(results) || results.length !== sim.statements.length || results.some(item => !item?.success)) {
      throw new Error('Local refund simulation failed during D1 batch execution.')
    }
    const refundChanges = Number(results[0]?.meta?.changes ?? 0)
    const chargeChanges = Number(results[1]?.meta?.changes ?? 0)
    if (refundChanges < 1 || chargeChanges < 1) {
      throw new Error(`Local refund simulation did not update expected rows (refund=${refundChanges}, charge=${chargeChanges}).`)
    }
    const readback = d1(['raw'], ['--sql', `SELECT o.status, b.revoked, COALESCE(l.units, 0), r.status,
        (SELECT COALESCE(SUM(bb.available), 0) FROM starter_batch_balance bb
          JOIN starter_charges cc ON cc.id = bb.id JOIN starter_orders oo ON oo.id = cc.order_id
          WHERE bb.account_id = o.account_id AND oo.environment = 'test' AND bb.revoked = 0
            AND bb.starts <= unixepoch() AND (bb.expires IS NULL OR bb.expires > unixepoch()))
      FROM starter_orders o
      JOIN starter_credit_batches b ON b.id = ?
      LEFT JOIN starter_credit_ledger l ON l.batch_id = b.id AND l.action = 'reclaim'
      JOIN starter_refunds r ON r.refund_ref = ?
      WHERE o.id = ?`, '--params', resolvedChargeId, '--params', sim.refundRef, '--params', resolvedOrderId])
    const row = readback[0]?.results?.rows?.[0]
    if (!row || Number(row[1]) !== 1 || row[3] !== 'applied') {
      throw new Error('Local refund readback verification failed.')
    }
    console.log(`Simulated local full refund: refund=${sim.refundRef} order=${resolvedOrderId} status=${row[0]} revoked=${row[1]} reclaimed=${row[2]} balance=${row[4]}`)
    return
  }

  if (!values['migrate-only']) {
    console.log('Open ' + origin + '/account. Local test sign-in and samples are available. Real checkout stays off.')
    const dev = spawn('pnpm', ['exec', 'cf', 'dev', '--profile', values.profile, '--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      { env, stdio: 'inherit' })
    dev.on('exit', code => { process.exitCode = code ?? 0 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
