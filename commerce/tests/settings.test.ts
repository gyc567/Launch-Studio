import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createAgentToken, resolveAccount } from '../../src/commerce/accounts.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { fixture, origin, request, seedIdentity } from './fixture.ts'
import type { Settings } from '../../src/commerce/settings.ts'

type Fixture = ReturnType<typeof fixture>

async function emailLogin(f: Fixture, email: string, returnTo = '/account#orders') {
  const sent = await commerce(request('login', { email, language: 'zh', returnTo }), f.env)
  assert.equal(sent.status, 202)
  const link = new URL(f.passwordless.at(-1)!.text.split('\n\n')[1])
  assert.equal(link.origin, origin)
  assert.equal(link.searchParams.get('returnTo'), returnTo === '/account#orders' ? returnTo : null)
  const login = await commerce(request('redeem', { token: link.hash.slice(7) }), f.env)
  assert.equal(login.status, 200)
  return login.headers.get('set-cookie')!.split(';')[0]
}

async function settings(f: Fixture, cookie: string) {
  const response = await commerce(request('account?settings=1', undefined, cookie), f.env)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Cache-Control')!, /no-store/)
  const account = await response.json()
  return { ...account.settings as Settings, scope: account.accountId + ':' + account.scopeVersion, marker: account.session }
}

test('legacy session migration is repeatable and retains identities without guessing a creation time', async () => {
  const f = fixture()
  const migration = readFileSync(new URL('../migrations/0004_account_settings.sql', import.meta.url), 'utf8')
  f.sqlite.exec('DROP TRIGGER starter_session_created; DROP TABLE starter_session_details')
  const { cookie, context } = await seedIdentity(f.sqlite, 'old')
  f.sqlite.exec(migration)
  const before = await settings(f, cookie)
  f.sqlite.exec(migration)
  assert.deepEqual(await settings(f, cookie), before)
  assert.equal(before.sessions[0].started, null)
  assert.equal(before.sessions[0].current, true)
  assert.ok(!JSON.stringify(before).includes(context.credential))
})

test('profiles survive a new login, roll back errors and reject stale writes without sending notifications', async () => {
  const f = fixture()
  const address = 'inbox@example.test'
  const cookie = await emailLogin(f, address, '//external.invalid')
  const initial = await settings(f, cookie)
  assert.deepEqual(initial.profile, { name: '', lowBalance: false, revision: 0 })
  const update = { name: ' Studio ', lowBalance: true, revision: 0 }
  const save = (form: object) => commerce(request('profile', form, cookie, initial.scope), f.env)
  assert.equal((await save(update)).status, 200)
  assert.equal((await save(update)).status, 409)
  assert.equal((await save({ ...update, name: 'a'.repeat(61) })).status, 400)
  f.sqlite.exec("CREATE TRIGGER fail_save BEFORE UPDATE ON starter_preferences BEGIN SELECT RAISE(ABORT, 'offline'); END;")
  assert.equal((await save({ name: 'Changed', lowBalance: false, revision: 1 })).status, 503)
  assert.equal(f.passwordless.length, 1)
  const next = await emailLogin(f, address)
  assert.deepEqual((await settings(f, next)).profile, { name: 'Studio', lowBalance: true, revision: 1 })
  const stale = request('profile', update, next, initial.scope)
  stale.headers.set('X-Account-Session', initial.marker)
  assert.equal((await commerce(stale, f.env)).status, 409)
  assert.equal((await settings(f, await emailLogin(f, 'second@example.test'))).profile.name, '')
})

test('revocation only applies to another active browser of the same user, never an agent or a stranger', async () => {
  const f = fixture()
  const first = await emailLogin(f, 'inbox@example.test')
  const other = await emailLogin(f, 'inbox@example.test')
  const stranger = await emailLogin(f, 'second@example.test')
  const { scope, sessions } = await settings(f, first)
  const revoke = (id: string) => commerce(request('revoke-session', { id }, first, scope), f.env)
  assert.equal(sessions.length, 2)
  assert.equal((await revoke(sessions[0].id)).status, 404)
  assert.equal((await revoke((await settings(f, stranger)).sessions[0].id)).status, 404)
  const auth = await resolveAccount(request('account', undefined, first), f.env)
  const bearer = await createAgentToken(f.db, auth)
  const agent = request('revoke-session', { id: sessions[1].id })
  agent.headers.set('Authorization', 'Bearer ' + bearer)
  assert.equal((await commerce(agent, f.env)).status, 403)
  assert.equal((await revoke(sessions[1].id)).status, 200)
  assert.equal((await commerce(request('account', undefined, other), f.env)).status, 401)
  assert.equal((await settings(f, first)).sessions.length, 1)
  assert.equal((await settings(f, stranger)).sessions.length, 1)
})

test('order totals and actual charges are distinct, scoped, redacted and free of unconfigured portal links', async () => {
  const f = fixture()
  const { context, cookie } = await seedIdentity(f.sqlite, 'orders')
  const other = await seedIdentity(f.sqlite, 'other')
  f.sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku,
    product_ref, kind, units, minor_amount, currency, status, created, customer_ref)
    VALUES ('example', ?, ?, 'private', 'stripe', 'test', 'pack', 'private', 'pack', 50, 1000, 'USD', 'paid', unixepoch(), 'private')`)
    .run(context.accountId, context.userId)
  f.sqlite.exec(`INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
    VALUES ('internal', 'example', 'stripe', 'test', 'private', 'private', 750, 'USD', 50)`)
  const read = async (path: string, user = { context, cookie }) => (await commerce(request(path, undefined, user.cookie,
    user.context.accountId + ':0'), f.env)).json()
  const { orders } = await read('billing')
  assert.equal(orders[0].amount, 1000)
  assert.equal(orders[0].canManage, false)
  const charges = await read('charges?id=example')
  assert.equal(charges[0].amount, 750)
  assert.doesNotMatch(JSON.stringify({ charges, orders }), /private|internal|invoice|payment_ref/)
  assert.deepEqual(await read('charges?id=example', other), [])
  assert.deepEqual((await read('billing', other)).orders, [])
})

test('official build and protected demo refuse sign-in and checkout even with configured bindings', async () => {
  const f = fixture()
  const flags = globalThis as typeof globalThis & { __OFFICIAL_DEMO__?: boolean }
  try {
    flags.__OFFICIAL_DEMO__ = true
    assert.equal((await (await commerce(request('status'), f.env)).json()).status, 'protected_demo')
    const disabled = await commerce(request('account'), f.env)
    assert.equal(disabled.status, 503)
    assert.deepEqual(await disabled.json(), { error: 'commerce_unavailable' })
    for (const path of ['login', 'google', 'checkout', 'portal', 'local-sign-in']) {
      assert.equal((await commerce(request(path, {}), f.env)).status, 503)
    }
  } finally { delete flags.__OFFICIAL_DEMO__ }
  assert.equal((await commerce(request('checkout', {}), { ...f.env, TEST_PROTECTION: 'true' })).status, 503)
  assert.equal(f.passwordless.length, 0)
})
