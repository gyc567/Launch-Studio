import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { writeFile, rm } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'

const port = Number(process.env.COMMERCE_SMOKE_PORT ?? 48741)
const profile = process.env.STARTER_CF_PROFILE ?? 'default'
const origin = 'http://localhost:' + port
const dbId = randomUUID()
const raw = randomBytes(32).toString('hex')
const hashed = createHash('sha256').update(raw).digest('hex')
const env = { ...process.env, STARTER_COMMERCE_DB_ID: dbId, STARTER_COMMERCE_ORIGIN: origin,
  STARTER_COMMERCE_MODE: 'test', STARTER_COMMERCE_ACTIVE: 'true', STARTER_COMMERCE_TEAMS: 'true' }
function cf(...args) {
  const result = spawnSync('pnpm', ['exec', 'cf', ...args, '--profile', profile], { env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr.split('\n')[0])
  return result.stdout
}

const bootstrap = ['COMMERCE_AUTH_SECRET', 'DEMO_ACCESS_CODE', 'SESSION_SECRET']
  .map(name => name + '=' + randomBytes(40).toString('hex')).join('\n')
await writeFile('.dev.vars', bootstrap + '\n', { flag: 'wx', mode: 0o600 })
let server
try {
  const migrations = ['--dir', 'commerce/migrations', '--local']
  const pending = cf('d1', 'migrations', 'list', dbId, ...migrations)
  assert.match(pending, /0001_identity.sql/)
  assert.match(pending, /0002_billing.sql/)
  assert.match(pending, /0003_dodo_portal.sql/)
  assert.match(pending, /0004_account_settings.sql/)
  assert.match(pending, /0005_resources.sql/)
  assert.match(pending, /0006_auth_and_audit.sql/)
  assert.match(pending, /0007_integrity_and_verification.sql/)
  assert.match(pending, /0008_consistency_and_hardening.sql/)
  cf('d1', 'migrations', 'apply', dbId, ...migrations)
  assert.equal(cf('d1', 'migrations', 'apply', dbId, ...migrations).trim(), '[]')
  const local = (...args) => cf('d1', 'raw', dbId, '--local', ...args)
  local('--batch', JSON.stringify([
    { sql: "INSERT OR IGNORE INTO starter_environment VALUES (1, ?, 'test')", params: [origin] },
    { sql: "INSERT INTO starter_login_links VALUES (?, 'synthetic-login', unixepoch() + 300, NULL)", params: [hashed] },
  ]))
  server = spawn('pnpm', ['exec', 'cf', 'dev', '--profile', profile, '--', '--port', String(port), '--strictPort'], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let startup = ''
  const capture = chunk => { startup = (startup + chunk.toString()).slice(-12000) }
  server.stdout.on('data', capture)
  server.stderr.on('data', capture)
  let status
  let healthy = false
  for (let attempts = 0; attempts < 400 && !healthy; attempts++) {
    try {
      status = (await fetch(origin + '/api/commerce/account')).status
      healthy = status === 401
    } catch {}
    if (!healthy) await setTimeout(300)
  }
  if (!healthy) {
    console.error(startup.split('\n').filter(line => /Error|Missing|required|VITE|Local:/.test(line)).slice(-8).join('\n'))
  }
  assert.ok(healthy, 'isolated Worker did not start with its simulated D1 database (HTTP ' + status + ')')
  const post = (path, form, cookie, scope) => fetch(origin + '/api/commerce/' + path, {
    method: 'POST', body: JSON.stringify(form), headers: {
      Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}),
      ...(scope ? { 'X-Account-Scope': scope } : {}),
    },
  })
  const redeemed = await post('redeem', { token: raw })
  assert.equal(redeemed.status, 200)
  const cookie = redeemed.headers.get('set-cookie').split(';')[0]
  assert.equal((await post('redeem', { token: raw })).status, 401)
  const account = await (await fetch(origin + '/api/commerce/account', { headers: { Cookie: cookie } })).json()
  assert.equal(account.kind, 'personal')
  const scope = account.accountId + ':' + account.scopeVersion
  const readSettings = async () => {
    const result = await fetch(origin + '/api/commerce/account?settings=1', { headers: { Cookie: cookie } })
    assert.equal(result.status, 200)
    return (await result.json()).settings
  }
  const settings = await readSettings()
  assert.equal(settings.sessions.length, 1)
  assert.equal(settings.sessions[0].current, true)
  const preferences = { name: 'Preview', lowBalance: true, revision: 0 }
  assert.equal((await post('profile', preferences, cookie, scope)).status, 200)
  assert.equal((await post('profile', preferences, cookie, scope)).status, 409)
  assert.deepEqual((await readSettings()).profile, { ...preferences, revision: 1 })
  const plan = await (await fetch(origin + '/api/commerce/billing', {
    headers: { Cookie: cookie, 'X-Account-Scope': scope },
  })).json()
  assert.deepEqual(plan.channels, { stripe: 'disabled', dodo: 'disabled', waffo: 'disabled' })
  const team = await (await post('team', { key: randomBytes(32).toString('hex') }, cookie, scope)).json()
  assert.equal((await post('switch', { accountId: team.team }, cookie, scope)).status, 200)
  assert.equal((await fetch(origin + '/api/commerce/entitlements',
    { headers: { Cookie: cookie, 'X-Account-Scope': scope } })).status, 409)
  assert.equal((await readSettings()).profile.name, 'Preview')
  assert.equal((await post('profile', preferences, cookie, scope)).status, 409)
  assert.equal((await fetch(origin + '/account')).status, 200)
  assert.equal((await fetch(origin + '/')).status, 200)
  console.log('Verified cf D1 migrations and replay, Worker sign-in and replay rejection, preferences, sessions, account scope switching, disabled providers and both pages.')
} finally {
  if (server?.pid) {
    try { process.kill(-server.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') console.error(error) }
  }
  await rm('.dev.vars', { force: true })
}
