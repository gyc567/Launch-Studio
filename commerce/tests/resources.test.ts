import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createAgentToken, createTeam, emailFingerprint, removeMember, resolveAccount, switchAccount } from '../../src/commerce/accounts.ts'
import { digest, now, token } from '../../src/commerce/db.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { directory } from '../../src/commerce/directory.ts'
import { locales } from '../../src/commerce/messages.ts'
import { resourceCopy } from '../../src/commerce/resource-copy.ts'
import { fixture, origin, request, seedIdentity } from './fixture.ts'

const migration = readFileSync(new URL('../migrations/0005_resources.sql', import.meta.url), 'utf8')
const jobs = readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8')
const agent = (value: string) => new Request(origin + '/api/commerce/account', { headers: { Authorization: 'Bearer ' + value } })

test('owner media and the official sample ignore Commerce credentials even in a combined project', async () => {
  const { env, sqlite } = fixture()
  const { context, cookie } = await seedIdentity(sqlite, 'isolated')
  const scope = context.accountId + ':0'
  const stored = await createAgentToken(env.COMMERCE_DB!, context)
  for (const flag of [{ MEDIA_OWNER_MODE: 'true' }, { OFFICIAL_DEMO: 'true' }]) {
    let accessed = false
    const settings = { ...env, ...flag, COMMERCE_DB: {
      prepare() { accessed = true; throw new Error('unexpected Commerce query') },
      batch() { accessed = true; throw new Error('unexpected Commerce write') },
    } }
    assert.equal((await (await commerce(request('status'), settings)).json()).status, 'protected_demo')
    for (const attempt of [agent(stored), request('account', undefined, cookie), request('files', undefined, cookie, scope),
      request('keys', { label: 'ignored', permission: 'media' }, cookie, scope), request('login', { email: 'test@example.test' })]) {
      assert.equal((await commerce(attempt, settings)).status, 503)
    }
    assert.equal(accessed, false)
  }
  assert.equal((await commerce(agent(stored), env)).status, 200)
})

test('upgrade and replay preserve existing keys, converge on /api/commerce/keys and retire legacy agent endpoints', async () => {
  const { db, sqlite, env } = fixture({ beforeResources: true })
  const { context, cookie } = await seedIdentity(sqlite, 'a')
  const legacy = await createAgentToken(db, context)
  assert.equal((await commerce(agent(legacy), env)).status, 200)
  sqlite.exec(migration)
  sqlite.exec(migration)
  const call = (action: string, data?: object) => commerce(request(action, data, cookie, context.accountId + ':0'), env)
  const stale = request('keys', { label: 'old view', permission: 'media' }, cookie, context.accountId + ':0')
  stale.headers.set('X-Account-Session', token())
  assert.equal((await commerce(stale, env)).status, 409)
  const mint = async (label: string, permission: string) => (await (await call('keys', { label, permission })).json()).token
  assert.equal((await call('keys', { label: ' ', permission: 'media' })).status, 400)
  assert.equal((await call('keys', { label: 'test', permission: 'root' })).status, 400)
  const first = await mint('first', 'read')
  const other = await mint('other', 'media')
  assert.equal((await resolveAccount(agent(first), env)).permission, 'read')
  assert.equal((await resolveAccount(agent(other), env)).permission, 'media')
  const list = await call('keys')
  assert.match(list.headers.get('Cache-Control')!, /no-store/)
  const safe = await list.text()
  assert.ok(!safe.includes(first) && !safe.includes(await digest(other)) && !safe.includes(legacy))
  const { items } = JSON.parse(safe)
  assert.equal(items.length, 3)
  const key = items.find((item: { label: string }) => item.label === 'first')
  assert.ok(key.lastUsed >= key.created)
  const stranger = await seedIdentity(sqlite, 'b')
  assert.equal((await commerce(request('keys/revoke', { id: key.id }, stranger.cookie,
    stranger.context.accountId + ':0'), env)).status, 404)
  assert.equal((await call('keys/revoke', { id: key.id })).status, 200)
  assert.equal((await commerce(agent(first), env)).status, 401)
  assert.equal((await commerce(agent(other), env)).status, 200)
  assert.equal((await commerce(agent(legacy), env)).status, 200)
  // Legacy /api/commerce/agent and /api/commerce/revoke-agent endpoints are retired (404).
  assert.equal((await call('agent', {})).status, 404)
  assert.equal((await call('revoke-agent', {})).status, 404)
  // Revoke remaining keys via unified /api/commerce/keys/revoke.
  for (const remaining of items.filter((item: { id: string }) => item.id !== key.id)) {
    assert.equal((await call('keys/revoke', { id: remaining.id })).status, 200)
  }
  assert.equal((await commerce(agent(other), env)).status, 401)
  assert.equal((await commerce(agent(legacy), env)).status, 401)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM starter_key_history WHERE revoked IS NOT NULL').get()?.n, 3)
  assert.equal((await (await call('files')).json()).disabled, true)
  for (const language of locales) assert.ok(Object.values(resourceCopy(language)).every(s => s.trim()))
})

test('team ownership, switch during download, removal, failed purge, archive cleanup and disabled bindings', async () => {
  const { sqlite, db, env } = fixture()
  sqlite.exec(migration + jobs)
  const a = await seedIdentity(sqlite, 'a')
  const b = await seedIdentity(sqlite, 'b')
  const team = await createTeam(db, a.context, token())
  sqlite.prepare("INSERT INTO starter_members VALUES (?, ?, 'member')").run(team, b.context.userId)
  await switchAccount(db, a.context, team, true)
  const task = crypto.randomUUID()
  const job = crypto.randomUUID()
  const prefix = 'media/' + await digest(team) + '/' + job + '/5/'
  const output = prefix + 'image.jpg'
  const archive = prefix + 'bundle'
  const details = JSON.stringify({ source: { private: 'private-payload' }, input: { intro: 'private-payload' },
    files: { image: output, bundle: archive, music: 'media/another-account/secret' } })
  sqlite.prepare(`INSERT INTO starter_tasks (id,account_id,actor,task_key,input_hash,units,state,created)
    VALUES (?,?,?,'local-key','digest',0,'spent',unixepoch())`).run(task, team, a.context.userId)
  sqlite.prepare(`INSERT INTO starter_media_jobs (id,task_id,account_id,task_key,input_hash,status,units,details,next_at,created_at)
    VALUES (?,?,?,'local-key','digest','succeeded',1,?,0,?)`).run(job, task, team, details, Date.now())
  let fail = true
  let onRead: (() => Promise<void>) | undefined
  const bucket = {
    async get(path: string) {
      assert.equal(path, output)
      await onRead?.()
      return { body: new Response('test').body, size: 4 }
    },
    async delete(paths: string[]) {
      if (fail) throw new Error('private-payload')
      assert.deepEqual(paths.sort(), [output, archive].sort())
    },
  }
  const call = (cookie: string, path: string, data?: object, scope = team + ':1') => {
    const bindings = { ...env, MEDIA_BUCKET: bucket }
    return commerce(request(path, data, cookie, scope), bindings)
  }
  const download = 'files/download?asset=image&task=' + task
  const remove = 'files/remove?asset=image&task=' + task
  assert.equal((await call(b.cookie, download)).status, 409)
  assert.equal((await call(b.cookie, download, undefined, b.context.accountId + ':0')).status, 404)
  assert.equal((await call(a.cookie, 'files/download?asset=private&task=' + task)).status, 400)
  await switchAccount(db, b.context, team, true)
  const list = await (await call(b.cookie, 'files')).text()
  assert.ok(!list.includes(prefix) && !list.includes('private-payload'))
  assert.equal(JSON.parse(list).items.length, 2)
  assert.equal((await (await call(b.cookie, 'files?asset=image')).json()).items[0].canDelete, false)
  assert.equal((await call(b.cookie, remove, {})).status, 403)
  const response = await call(b.cookie, download)
  assert.equal(await response.text(), 'test')
  assert.match(response.headers.get('Content-Disposition')!, /poster.jpg/)
  const member = await resolveAccount(request('account', undefined, b.cookie), env)
  onRead = () => switchAccount(db, member, b.context.accountId, true)
  assert.equal((await call(b.cookie, download)).status, 404)
  await switchAccount(db, await resolveAccount(request('account', undefined, b.cookie), env), team, true)
  const memberKey = await createAgentToken(db, await resolveAccount(request('account', undefined, b.cookie), env))
  const owner = await resolveAccount(request('account', undefined, a.cookie), env)
  await removeMember(db, owner, member.userId)
  assert.equal((await call(b.cookie, download, undefined, team + ':3')).status, 409)
  assert.equal((await commerce(agent(memberKey), env)).status, 401)
  assert.equal((await call(a.cookie, remove, {})).status, 503)
  assert.equal((await call(a.cookie, download)).status, 404)
  assert.ok((await (await call(a.cookie, 'files')).json()).items.every((row: { pending: boolean }) => row.pending))
  const saved = JSON.parse(String(sqlite.prepare('SELECT details FROM starter_media_jobs').get()?.details))
  assert.ok(!saved.files.image && !saved.files.bundle && saved.source.private)
  fail = false
  assert.equal((await call(a.cookie, remove, {})).status, 200)
  assert.equal((await (await call(a.cookie, 'files')).json()).items.length, 0)
  assert.equal((await call(a.cookie, remove, {})).status, 404)
  assert.equal(sqlite.prepare('SELECT state FROM starter_tasks').get()?.state, 'spent')
})

test('only the site owner can use /owner/directory for read queries and audited write operations', async () => {
  const { sqlite, db, env } = fixture()
  const admin = await seedIdentity(sqlite, 'owner')
  const buyer = await seedIdentity(sqlite, 'buyer')
  const email = 'owner@example.test'
  const target = 'buyer@example.test'
  const settings = { ...env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: email }
  for (const [who, address] of [[admin, email], [buyer, target]] as const) {
    sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?').run((await emailFingerprint(env, address))!, who.context.userId)
  }
  const call = (cookie: string, path = '/api/owner/directory', patch = {}, headers: Record<string, string> = {}, method = 'GET', payload?: object) =>
    directory(new Request(origin + path, {
      method,
      headers: { Cookie: cookie, ...(payload ? { 'Content-Type': 'application/json', Origin: origin } : {}), ...headers },
      body: payload ? JSON.stringify(payload) : undefined,
    }), { ...settings, ...patch }, '', '')

  // Old /admin/users routes must return 404 from directory handler.
  assert.equal((await call(admin.cookie, '/admin/users')).status, 404)
  assert.equal((await call(admin.cookie, '/api/admin/users')).status, 404)

  for (const path of ['/owner/directory', '/api/owner/directory']) {
    for (const cookie of ['', buyer.cookie]) assert.equal((await call(cookie, path)).status, 403)
    for (const patch of [{ DEMO_MODE: 'true' }, { TEST_PROTECTION: 'true' }, { COMMERCE_LOCAL_PREVIEW: 'true' },
      { OFFICIAL_DEMO: 'true' }, { MEDIA_OWNER_MODE: 'true' },
      { A7S_ADMIN_AUTH: undefined }, { A7S_DOMAIN: 'wrong.example.test' }]) {
      assert.equal((await call(admin.cookie, path, patch)).status, 403)
    }
    assert.equal((await call(admin.cookie, path, {}, { Authorization: 'Bearer ' + token() })).status, 403)
    assert.equal((await call(admin.cookie, path, {}, {}, 'POST')).status, 405)
    assert.equal((await call(admin.cookie, path)).status, 200)
  }
  assert.equal((await call(admin.cookie, undefined, {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  sqlite.prepare(`INSERT INTO starter_orders
    (id,account_id,buyer_id,request_key,provider,environment,sku,product_ref,kind,units,minor_amount,currency,created,status)
    VALUES ('ord',?,?,'private-request','stripe','test','pack','private-product','pack',20,200,'USD',?,'refunded')`)
    .run(buyer.context.accountId, buyer.context.userId, now())
  sqlite.exec(`
    INSERT INTO starter_charges (id,order_id,provider,environment,payment_ref,cycle_ref,minor_amount,currency,units)
      VALUES ('charge','ord','stripe','test','private-payment','cycle',200,'USD',20);
    INSERT INTO starter_credit_batches (id,account_id,units,starts) SELECT 'charge',account_id,20,0 FROM starter_orders;
    INSERT INTO starter_tasks (id,account_id,actor,task_key,input_hash,units,created)
      SELECT 'task',account_id,buyer_id,'private-key','private-input',5,unixepoch() FROM starter_orders;
    UPDATE starter_tasks SET state='spent', completed=unixepoch();
    UPDATE starter_charges SET refunded=1;
    INSERT INTO starter_refunds VALUES ('stripe','test','private-refund','private-payment',200,'USD',1,'applied',unixepoch());
    INSERT INTO starter_billing_reviews VALUES ('stripe','test','private-event','ord','private-message',unixepoch());
  `)
  sqlite.prepare('INSERT INTO starter_preferences (user_id, display_name, low_balance) VALUES (?,?,0)')
    .run(buyer.context.userId, 'Local Studio')
  const before = sqlite.prepare('SELECT total_changes() AS n').get()?.n
  const found = await call(admin.cookie, '/api/owner/directory', {}, { 'X-Directory-Search': 'local%20studio' })
  assert.equal((await found.json()).items[0].name, 'Local Studio')
  const linked = await call(admin.cookie, '/api/owner/directory?view=reviews', {}, { 'X-Directory-Search': 'task' })
  assert.equal((await linked.json()).items[0].spent, 5)
  for (const view of ['users','orders','tasks','reviews']) {
    const response = await call(admin.cookie, '/api/owner/directory?view=' + view, {}, { 'X-Directory-Search': encodeURIComponent(target) })
    assert.equal(response.status, 200)
    const safe = await response.text()
    assert.ok(!safe.includes('private-request') && !safe.includes('private-product') && !safe.includes('private-payment') && !safe.includes(target))
    const { items } = JSON.parse(safe)
    assert.equal(items.length, view === 'reviews' ? 3 : 1)
    assert.equal(items[0].person, buyer.context.userId)
    if (view === 'users') assert.equal(items[0].balance, 0)
    if (view === 'reviews') assert.ok(items.some((row: { spent: number; reclaimed: number }) =>
      row.spent === 5 && row.reclaimed === 15))
  }
  // Read queries must remain strictly read-only.
  assert.equal(sqlite.prepare('SELECT total_changes() AS n').get()?.n, before)

  // --- Owner audited write operations ---
  // 1) Manual credit adjustment (+50, then -20, reject negative -50).
  assert.equal((await call(admin.cookie, '/api/owner/directory/credits', {}, {}, 'POST', {
    accountId: buyer.context.accountId, delta: 50, reason: 'Compensation', confirm: 'WRONG',
  })).status, 400)
  const grantRes = await call(admin.cookie, '/api/owner/directory/credits', {}, {}, 'POST', {
    accountId: buyer.context.accountId, delta: 50, reason: 'Service outage compensation', confirm: 'ADJUST_CREDITS',
  })
  assert.equal(grantRes.status, 200)
  assert.equal((await grantRes.json()).balanceAfter, 50)
  assert.equal((await call(admin.cookie, '/api/owner/directory/credits', {}, {}, 'POST', {
    accountId: buyer.context.accountId, delta: -60, reason: 'Over-deduct attempt', confirm: 'ADJUST_CREDITS',
  })).status, 409)
  const deductRes = await call(admin.cookie, '/api/owner/directory/credits', {}, {}, 'POST', {
    accountId: buyer.context.accountId, delta: -20, reason: 'Correction', confirm: 'ADJUST_CREDITS',
  })
  assert.equal(deductRes.status, 200)
  assert.equal((await deductRes.json()).balanceAfter, 30)
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM starter_credit_ledger WHERE action = 'admin_adjust'").get()?.n,
    2,
  )

  // 2) Resolve billing review item.
  const resolveRes = await call(admin.cookie, '/api/owner/directory/reviews/resolve', {}, {}, 'POST', {
    kind: 'exception', provider: 'stripe', ref: 'private-event', note: 'Verified with merchant', confirm: 'RESOLVE_REVIEW',
  })
  assert.equal(resolveRes.status, 200)
  const reviewsAfter = await (await call(admin.cookie, '/api/owner/directory?view=reviews', {}, { 'X-Directory-Search': encodeURIComponent(target) })).json()
  assert.ok(reviewsAfter.items.some((item: { ref?: string; resolutionNote?: string }) =>
    item.ref === 'private-event' && item.resolutionNote === 'Verified with merchant'))

  // 3) Ban / unban user: cannot ban self; banning immediately revokes sessions & agent keys and blocks API.
  assert.equal((await call(admin.cookie, '/api/owner/directory/ban', {}, {}, 'POST', {
    userId: admin.context.userId, action: 'ban', reason: 'Self ban test', confirm: 'BAN',
  })).status, 400)
  const buyerKey = await createAgentToken(db, buyer.context)
  assert.equal((await commerce(agent(buyerKey), settings)).status, 200)
  const banRes = await call(admin.cookie, '/api/owner/directory/ban', {}, {}, 'POST', {
    userId: buyer.context.userId, action: 'ban', reason: 'Abuse detected', confirm: 'BAN',
  })
  assert.equal(banRes.status, 200)
  assert.equal((await commerce(request('account', undefined, buyer.cookie), settings)).status, 401)
  assert.equal((await commerce(agent(buyerKey), settings)).status, 401)
  // New sign-in attempt by banned user is blocked with 403 account_suspended.
  const freshLogin = token()
  const buyerHash = (sqlite.prepare('SELECT login_hash FROM starter_users WHERE id = ?').get(buyer.context.userId) as { login_hash: string }).login_hash
  sqlite.prepare('INSERT INTO starter_login_links VALUES (?, ?, unixepoch() + 60, NULL)').run(await digest(freshLogin), buyerHash)
  assert.equal((await commerce(request('redeem', { token: freshLogin }), settings)).status, 403)
  // Unban restores ability to sign in.
  assert.equal((await call(admin.cookie, '/api/owner/directory/ban', {}, {}, 'POST', {
    userId: buyer.context.userId, action: 'unban', reason: 'Appeal approved', confirm: 'UNBAN',
  })).status, 200)
  assert.equal((await commerce(request('redeem', { token: freshLogin }), settings)).status, 200)

  // 4) Immutable audit log records all 5 write operations.
  const auditRes = await call(admin.cookie, '/api/owner/directory?view=audit')
  assert.equal(auditRes.status, 200)
  const audit = await auditRes.json()
  assert.equal(audit.items.length, 5)
  assert.deepEqual(
    audit.items.map((item: { action: string }) => item.action).sort(),
    ['admin_adjust', 'admin_adjust', 'review_resolve', 'user_ban', 'user_unban'],
  )

  const team = await createTeam(db, admin.context, token())
  await switchAccount(db, admin.context, team, true)
  assert.equal((await call(admin.cookie)).status, 403)
})
