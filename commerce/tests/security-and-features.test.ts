import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentToken, createTeam, emailFingerprint, removeMember, resolveAccount, switchAccount } from '../../src/commerce/accounts.ts'
import { entitlements } from '../../src/commerce/billing.ts'
import { CommerceError, now, token } from '../../src/commerce/db.ts'
import { directory } from '../../src/commerce/directory.ts'
import { escapeHtml, renderMailTemplate, resolveMailProvider } from '../../src/commerce/mail/index.ts'
import { locales } from '../../src/commerce/messages.ts'
import { hashPassword, PBKDF2_ITERATIONS, verifyPassword } from '../../src/commerce/password.ts'
import { enforceRateLimit } from '../../src/commerce/rate-limit.ts'
import { reserveTask, settleTask } from '../../src/commerce/tasks.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { assertLocalSimulationSafe, buildLocalGrantSimulation, buildLocalRefundSimulation } from '../local.mjs'
import { fixture, origin, request, seedIdentity } from './fixture.ts'

test('sliding-window rate limiter enforces IP + subject limits with 429 Retry-After and recovers after window elapses', async () => {
  const { db, env, sqlite } = fixture()
  const rule = { scope: 'test-window', windowSeconds: 60, ipLimit: 3, subjectLimit: 2 }
  const req = new Request(origin + '/api/commerce/checkout', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
  })
  const t0 = 1_700_000_000
  await enforceRateLimit(db, env, req, rule, 'acct-1', t0)
  await enforceRateLimit(db, env, req, rule, 'acct-1', t0 + 5)
  // 3rd request for same subject within window must trigger 429 with positive Retry-After.
  await assert.rejects(
    () => enforceRateLimit(db, env, req, rule, 'acct-1', t0 + 10),
    (err: unknown) => err instanceof CommerceError && err.status === 429 && (err.retryAfter ?? 0) >= 1,
  )
  // Different subject from same IP succeeds once (IP hit 3), then 4th IP hit triggers IP limit.
  await enforceRateLimit(db, env, req, rule, 'acct-2', t0 + 12)
  await assert.rejects(
    () => enforceRateLimit(db, env, req, rule, 'acct-3', t0 + 15),
    (err: unknown) => err instanceof CommerceError && err.status === 429 && (err.retryAfter ?? 0) >= 1,
  )
  // After sliding window passes (t0 + 125), requests recover cleanly.
  await enforceRateLimit(db, env, req, rule, 'acct-1', t0 + 125)

  // End-to-end HTTP 429 + Retry-After on POST /api/commerce/keys
  const { context, cookie } = await seedIdentity(sqlite, 'rl-keys')
  const scope = context.accountId + ':0'
  let saw429 = false
  for (let i = 0; i < 20; i++) {
    const res = await commerce(request('keys', { label: 'key-' + i, permission: 'read' }, cookie, scope), env)
    if (res.status === 429) {
      saw429 = true
      assert.ok(Number(res.headers.get('Retry-After')) >= 1)
      break
    }
    assert.equal(res.status, 201)
  }
  assert.equal(saw429, true)

  // End-to-end HTTP 429 + Retry-After on POST /api/owner/directory/ban
  const admin = await seedIdentity(sqlite, 'rl-owner')
  const ownerEmail = 'rl-owner@example.test'
  sqlite.prepare('UPDATE starter_users SET login_hash = ? WHERE id = ?')
    .run((await emailFingerprint(env, ownerEmail))!, admin.context.userId)
  const adminEnv = { ...env, A7S_ADMIN_AUTH: 'account', A7S_DOMAIN: new URL(origin).host, A7S_OWNER_EMAIL: ownerEmail }
  let sawOwner429 = false
  for (let i = 0; i < 25; i++) {
    const res = await directory(new Request(origin + '/api/owner/directory/ban', {
      method: 'POST',
      headers: { Cookie: admin.cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'non-existent', action: 'ban', reason: 'rate test', confirm: 'BAN' }),
    }), adminEnv, '', '')
    if (res.status === 429) {
      sawOwner429 = true
      assert.ok(Number(res.headers.get('Retry-After')) >= 1)
      break
    }
  }
  assert.equal(sawOwner429, true)
})

test('multi-channel MailProvider supports Cloudflare, Resend, and SMTP Relay with strict 8-locale HTML escaping', async () => {
  // 1) Resend HTTP API adapter
  const resendCalls: { url: string; auth: string | null; body: Record<string, unknown> }[] = []
  const resendProvider = resolveMailProvider({
    COMMERCE_MAIL_PROVIDER: 'resend',
    COMMERCE_EMAIL_FROM: 'builder@a7s.ai',
    COMMERCE_RESEND_API_KEY: 're_test_key',
  }, async (url, init) => {
    resendCalls.push({
      url: String(url),
      auth: new Headers(init?.headers).get('Authorization'),
      body: JSON.parse(String(init?.body)),
    })
    return Response.json({ id: 'email_1' })
  })
  assert.equal(resendProvider?.channel, 'resend')
  await resendProvider!.send({ from: 'builder@a7s.ai', to: 'user@example.test', subject: 'Hello', text: 'Body', html: '<p>Body</p>' })
  assert.equal(resendCalls.length, 1)
  assert.equal(resendCalls[0].url, 'https://api.resend.com/emails')
  assert.equal(resendCalls[0].auth, 'Bearer re_test_key')
  assert.deepEqual(resendCalls[0].body.to, ['user@example.test'])

  // 2) SMTP Relay HTTP Webhook bridge
  const relayCalls: { url: string; auth: string | null }[] = []
  const relayProvider = resolveMailProvider({
    COMMERCE_MAIL_PROVIDER: 'smtp_relay',
    COMMERCE_EMAIL_FROM: 'builder@a7s.ai',
    COMMERCE_SMTP_RELAY_URL: 'https://relay.example.test/send',
    COMMERCE_SMTP_RELAY_TOKEN: 'relay_secret',
  }, async (url, init) => {
    relayCalls.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') })
    return new Response('ok', { status: 202 })
  })
  assert.equal(relayProvider?.channel, 'smtp_relay')
  await relayProvider!.send({ from: 'builder@a7s.ai', to: 'user@example.test', subject: 'Hi', text: 'Plain' })
  assert.equal(relayCalls[0].url, 'https://relay.example.test/send')
  assert.equal(relayCalls[0].auth, 'Bearer relay_secret')

  // 3) Misconfigured explicit channel throws clear CommerceError
  assert.throws(
    () => resolveMailProvider({ COMMERCE_MAIL_PROVIDER: 'resend', COMMERCE_EMAIL_FROM: 'builder@a7s.ai' }),
    (err: unknown) => err instanceof CommerceError && err.code === 'mail_provider_misconfigured',
  )
  assert.throws(
    () => resolveMailProvider({ COMMERCE_MAIL_PROVIDER: 'smtp_relay', COMMERCE_EMAIL_FROM: 'builder@a7s.ai', COMMERCE_SMTP_RELAY_URL: 'http://insecure.example.test/send' }),
    (err: unknown) => err instanceof CommerceError && err.code === 'mail_provider_misconfigured',
  )

  // 4) 8-locale HTML + plain-text templates and HTML injection defense
  const xss = '<script>alert("xss")</script>&\''
  assert.equal(escapeHtml(xss), '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&amp;&#39;')
  for (const kind of ['login', 'password_reset', 'email_verify', 'team_invite'] as const) {
    for (const lang of locales) {
      const rendered = renderMailTemplate(kind, lang, {
        actionUrl: origin + '/account?lang=' + lang + '#login=abc',
        code: kind === 'team_invite' ? '<b>code</b>' : undefined,
        actorLabel: xss,
      })
      assert.ok(rendered.subject.trim().length > 0)
      assert.ok(rendered.text.includes(origin + '/account'))
      assert.ok(!rendered.html.includes('<script>'))
      assert.ok(!rendered.html.includes('<b>code</b>'))
      assert.ok(rendered.html.includes('&lt;script&gt;'))
    }
  }
})

test('optional email + password PBKDF2-SHA256 auth: register, login, forgot/reset, change password and rate limiting', async () => {
  const f = fixture()
  const env = { ...f.env, COMMERCE_PASSWORD_AUTH: 'true' }
  assert.equal((await (await commerce(request('status'), env)).json()).canPassword, true)

  // Verify PBKDF2-SHA256 parameters directly
  const hashed = await hashPassword('StrongPass123!')
  assert.equal(hashed.iterations, PBKDF2_ITERATIONS)
  assert.equal(hashed.salt.length, 32)
  assert.equal(await verifyPassword('StrongPass123!', { password_hash: hashed.hash, salt: hashed.salt, iterations: hashed.iterations }), true)
  assert.equal(await verifyPassword('WrongPass123!', { password_hash: hashed.hash, salt: hashed.salt, iterations: hashed.iterations }), false)

  // Weak password rejected
  assert.equal((await commerce(request('auth/password/register', { email: 'pwd@example.test', password: 'short' }), env)).status, 400)
  // Valid registration succeeds and sets session cookie
  const reg = await commerce(request('auth/password/register', { email: 'pwd@example.test', password: 'Password1234!', language: 'zh' }), env)
  assert.equal(reg.status, 201)
  const regCookie = reg.headers.get('set-cookie')!.split(';')[0]
  // Duplicate registration rejected (409)
  assert.equal((await commerce(request('auth/password/register', { email: 'pwd@example.test', password: 'Password1234!' }), env)).status, 409)

  // Wrong password rejected (401), correct password succeeds (200)
  assert.equal((await commerce(request('auth/password/login', { email: 'pwd@example.test', password: 'WrongPassword1!' }), env)).status, 401)
  const loginRes = await commerce(request('auth/password/login', { email: 'pwd@example.test', password: 'Password1234!' }), env)
  assert.equal(loginRes.status, 200)
  const loginCookie = loginRes.headers.get('set-cookie')!.split(';')[0]

  // Forgot password sends localized email with reset link
  const forgotRes = await commerce(request('auth/password/forgot', { email: 'pwd@example.test', language: 'en' }), env)
  assert.equal(forgotRes.status, 202)
  const resetMail = f.passwordless.at(-1)!
  const resetUrl = new URL(resetMail.text.split('\n\n')[1])
  const resetCode = resetUrl.hash.slice('#reset='.length)
  assert.match(resetCode, /^[a-f0-9]{64}$/)

  // Reset password updates hash and revokes ALL previous sessions
  const resetRes = await commerce(request('auth/password/reset', { token: resetCode, password: 'NewPassword5678!' }), env)
  assert.equal(resetRes.status, 200)
  assert.equal((await commerce(request('account', undefined, regCookie), env)).status, 401)
  assert.equal((await commerce(request('account', undefined, loginCookie), env)).status, 401)
  // Replaying the reset token fails (401)
  assert.equal((await commerce(request('auth/password/reset', { token: resetCode, password: 'AnotherPass999!' }), env)).status, 401)

  // Login with new password succeeds, then change password while signed in
  const afterReset = await commerce(request('auth/password/login', { email: 'pwd@example.test', password: 'NewPassword5678!' }), env)
  assert.equal(afterReset.status, 200)
  const activeCookie = afterReset.headers.get('set-cookie')!.split(';')[0]
  const account = await (await commerce(request('account?settings=1', undefined, activeCookie), env)).json()
  assert.equal(account.settings.hasPassword, true)
  const scope = account.accountId + ':' + account.scopeVersion
  assert.equal((await commerce(request('auth/password/change', {
    currentPassword: 'WrongPassword1!', newPassword: 'ChangedPass9012!',
  }, activeCookie, scope), env)).status, 401)
  assert.equal((await commerce(request('auth/password/change', {
    currentPassword: 'NewPassword5678!', newPassword: 'ChangedPass9012!',
  }, activeCookie, scope), env)).status, 200)
  assert.equal((await commerce(request('auth/password/login', { email: 'pwd@example.test', password: 'ChangedPass9012!' }), env)).status, 200)
})

test('self-service account deletion blocks active team members, scrubs PII, revokes tokens and retains anonymous financial ledger', async () => {
  const { db, env, sqlite } = fixture()
  const ownerUser = await seedIdentity(sqlite, 'del-owner')
  const memberUser = await seedIdentity(sqlite, 'del-member')
  // Seed a paid order & ledger entry for memberUser to confirm financial records survive deletion.
  sqlite.prepare(`INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
    VALUES ('ord-keep', ?, ?, 'rk-keep', 'stripe', 'test', 'pack', 'price_pack', 'pack', 50, 500, 'USD', 'paid', ?)`)
    .run(memberUser.context.accountId, memberUser.context.userId, now())
  sqlite.exec(`INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
    VALUES ('chg-keep', 'ord-keep', 'stripe', 'test', 'pay-keep', 'one', 500, 'USD', 50);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
    SELECT 'chg-keep', account_id, 50, unixepoch() FROM starter_orders WHERE id = 'ord-keep';`)
  sqlite.prepare('INSERT INTO starter_preferences(user_id, display_name, low_balance) VALUES (?, ?, 1)')
    .run(memberUser.context.userId, 'Private Name')
  const agentKey = await createAgentToken(db, memberUser.context)

  // Put memberUser in a team -> deletion must be blocked with 409 team_membership_active.
  const teamId = await createTeam(db, ownerUser.context, token())
  sqlite.prepare("INSERT INTO starter_members VALUES (?, ?, 'member')").run(teamId, memberUser.context.userId)
  const scope = memberUser.context.accountId + ':0'
  const blocked = await commerce(request('account/delete', { confirm: 'DELETE' }, memberUser.cookie, scope), env)
  assert.equal(blocked.status, 409)
  assert.equal((await blocked.json()).error, 'team_membership_active')

  // Remove from team -> missing confirmation fails 400, valid confirmation succeeds 200.
  await switchAccount(db, ownerUser.context, teamId, true)
  const teamCtx = await resolveAccount(request('account', undefined, ownerUser.cookie), env)
  await removeMember(db, teamCtx, memberUser.context.userId)
  assert.equal((await commerce(request('account/delete', { confirm: 'NOPE' }, memberUser.cookie, scope), env)).status, 400)
  const deleted = await commerce(request('account/delete', { confirm: 'DELETE' }, memberUser.cookie, scope), env)
  assert.equal(deleted.status, 200)
  assert.match(deleted.headers.get('Set-Cookie') ?? '', /Max-Age=0/)

  // Sessions & agent keys revoked; personal preferences scrubbed; login_hash anonymized; financial ledger intact.
  assert.equal((await commerce(request('account', undefined, memberUser.cookie), env)).status, 401)
  assert.equal((await commerce(new Request(origin + '/api/commerce/account', { headers: { Authorization: 'Bearer ' + agentKey } }), env)).status, 401)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM starter_preferences WHERE user_id = ?').get(memberUser.context.userId)?.n, 0)
  const userRow = sqlite.prepare('SELECT login_hash FROM starter_users WHERE id = ?').get(memberUser.context.userId) as { login_hash: string }
  assert.match(userRow.login_hash, /^deleted:/)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM starter_orders WHERE id = 'ord-keep'").get()?.n, 1)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM starter_credit_ledger WHERE batch_id = 'chg-keep' AND action = 'grant'").get()?.n, 1)
})

test('local payment simulation switch executes grant -> spend -> full refund locally and enforces strict safety blocks', async () => {
  // 1) Multi-layer safety blocks
  assert.doesNotThrow(() => assertLocalSimulationSafe({ site: {}, env: { NODE_ENV: 'development' }, origin: 'http://127.0.0.1:5173' }))
  assert.throws(() => assertLocalSimulationSafe({ site: { officialDemo: true }, env: {}, origin: 'http://127.0.0.1:5173' }), /official demo/)
  assert.throws(() => assertLocalSimulationSafe({ site: {}, env: { OFFICIAL_DEMO: 'true' }, origin: 'http://127.0.0.1:5173' }), /official demo/)
  assert.throws(() => assertLocalSimulationSafe({ site: {}, env: { NODE_ENV: 'production' }, origin: 'http://127.0.0.1:5173' }), /production/)
  assert.throws(() => assertLocalSimulationSafe({ site: {}, env: { STARTER_COMMERCE_MODE: 'live' }, origin: 'http://127.0.0.1:5173' }), /live/)
  assert.throws(() => assertLocalSimulationSafe({ site: { testProtection: true }, env: {}, origin: 'http://127.0.0.1:5173' }), /unprotected/)
  assert.throws(() => assertLocalSimulationSafe({ site: {}, env: {}, origin: 'https://prod.example.test' }), /127\.0\.0\.1/)

  // 2) Full local loop: simulate grant -> spend 40 -> simulate full refund -> reclaim 60
  const { db, sqlite } = fixture()
  const grantSim = buildLocalGrantSimulation({ units: 100, sku: 'credits-100' })
  for (const stmt of grantSim.statements) {
    sqlite.prepare(stmt.sql).run(...stmt.params)
  }
  const user = sqlite.prepare("SELECT u.id AS userId, a.id AS accountId FROM starter_users u JOIN starter_accounts a ON a.personal_user = u.id WHERE u.login_hash = 'starter-local-preview-user'")
    .get() as { userId: string; accountId: string }
  const sessionHash = 'sim-session-hash'
  sqlite.prepare('INSERT INTO starter_sessions VALUES (?, ?, ?, 0, unixepoch() + 3600)').run(sessionHash, user.userId, user.accountId)
  const ctx = { userId: user.userId, accountId: user.accountId, credential: sessionHash, scopeVersion: 0, kind: 'personal' as const, role: 'owner' as const, source: 'session' as const }
  assert.equal((await entitlements(db, ctx)).units, 100)

  const task = await reserveTask(db, ctx, { taskKey: 'local-sim-task-001', inputHash: 'a'.repeat(64), units: 40 })
  await settleTask(db, task.task.id)
  assert.equal((await entitlements(db, ctx)).units, 60)

  const refundSim = buildLocalRefundSimulation({ orderId: 'latest' })
  for (const stmt of refundSim.statements) {
    sqlite.prepare(stmt.sql).run(...stmt.params)
  }
  assert.equal((await entitlements(db, ctx)).units, 0)
  assert.equal(sqlite.prepare("SELECT units FROM starter_credit_ledger WHERE action = 'reclaim'").get()?.units, 60)
  assert.equal(sqlite.prepare('SELECT status FROM starter_orders WHERE id = ?').get(grantSim.orderId)?.status, 'refunded')
})

test('commerceBindings symmetrically enables Cloudflare Email when STARTER_COMMERCE_MAIL_PROVIDER=cloudflare or STARTER_COMMERCE_EMAIL=true', async () => {
  const { commerceBindings } = await import('../bindings.ts')
  const saved = { ...process.env }
  const baseEnv = {
    STARTER_COMMERCE_ACTIVE: 'true',
    STARTER_COMMERCE_DB_ID: '11111111-2222-3333-4444-555555555555',
    STARTER_COMMERCE_ORIGIN: 'https://product.example',
    STARTER_COMMERCE_MODE: 'test',
  }
  const clearMailKeys = () => {
    for (const key of [
      'STARTER_COMMERCE_EMAIL',
      'STARTER_COMMERCE_MAIL_PROVIDER',
      'STARTER_COMMERCE_RESEND',
      'STARTER_COMMERCE_SMTP_RELAY',
      'STARTER_COMMERCE_SMTP_RELAY_AUTH',
    ]) {
      delete process.env[key]
    }
  }
  try {
    // 1) Explicit STARTER_COMMERCE_MAIL_PROVIDER=cloudflare alone binds COMMERCE_EMAIL + COMMERCE_EMAIL_FROM
    Object.assign(process.env, baseEnv)
    clearMailKeys()
    process.env.STARTER_COMMERCE_MAIL_PROVIDER = 'cloudflare'
    const byProvider = commerceBindings()
    assert.ok('COMMERCE_EMAIL' in byProvider, 'expected COMMERCE_EMAIL binding for STARTER_COMMERCE_MAIL_PROVIDER=cloudflare')
    assert.ok('COMMERCE_EMAIL_FROM' in byProvider, 'expected COMMERCE_EMAIL_FROM secret')
    assert.equal('COMMERCE_RESEND_API_KEY' in byProvider, false)

    // 2) STARTER_COMMERCE_EMAIL=true without explicit provider binds COMMERCE_EMAIL
    clearMailKeys()
    process.env.STARTER_COMMERCE_EMAIL = 'true'
    const byFlag = commerceBindings()
    assert.ok('COMMERCE_EMAIL' in byFlag, 'expected COMMERCE_EMAIL binding for STARTER_COMMERCE_EMAIL=true')
    assert.ok('COMMERCE_EMAIL_FROM' in byFlag)

    // 3) Explicit STARTER_COMMERCE_MAIL_PROVIDER=resend does not bind COMMERCE_EMAIL
    clearMailKeys()
    process.env.STARTER_COMMERCE_EMAIL = 'true'
    process.env.STARTER_COMMERCE_MAIL_PROVIDER = 'resend'
    const byResend = commerceBindings()
    assert.equal('COMMERCE_EMAIL' in byResend, false)
    assert.ok('COMMERCE_RESEND_API_KEY' in byResend)
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key]
    }
    Object.assign(process.env, saved)
  }
})

test('Turnstile focuses on sign-up and sign-in (magic-link login, password register, password login) while keeping forgot/reset frictionless', async t => {
  const f = fixture()
  const host = new URL(origin).hostname
  const turnstileEnv = {
    ...f.env,
    COMMERCE_PASSWORD_AUTH: 'true',
    TURNSTILE_SITE_KEY: '0x4AAAAAA_login_signup_site',
    TURNSTILE_SECRET_KEY: '0x4AAAAAA_login_signup_secret',
    TURNSTILE_HOSTNAMES: host,
  }

  const origFetch = globalThis.fetch
  const siteverifyCalls: Array<{ response: string; secret: string }> = []
  const tokenPolicy: Record<string, { success: boolean; action: string; hostname: string }> = {
    'tok-login-ok-1': { success: true, action: 'login', hostname: host },
    'tok-login-ok-2': { success: true, action: 'login', hostname: host },
    'tok-signup-ok-1': { success: true, action: 'signup', hostname: host },
    'tok-wrong-action-signup': { success: true, action: 'signup', hostname: host },
    'tok-wrong-action-login': { success: true, action: 'login', hostname: host },
    'tok-invalid': { success: false, action: 'login', hostname: host },
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { response: string; secret: string }
      siteverifyCalls.push({ response: payload.response, secret: payload.secret })
      const verdict = tokenPolicy[payload.response] ?? { success: false, action: '', hostname: host }
      return Response.json(verdict)
    }
    return origFetch(input, init)
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  // 1) Status exposes public Turnstile site key when enabled
  const status = await (await commerce(request('status'), turnstileEnv)).json()
  assert.equal(status.turnstileSiteKey, '0x4AAAAAA_login_signup_site')

  // 2) Magic-link login/sign-up email send requires Turnstile action "login"
  const magicMissing = await commerce(request('login', { email: 'magic@example.test', language: 'en' }), turnstileEnv)
  assert.equal(magicMissing.status, 403)
  assert.equal((await magicMissing.json()).error, 'turnstile_token_missing')

  const magicInvalid = await commerce(request('login', { email: 'magic@example.test', language: 'en', turnstileToken: 'tok-invalid' }), turnstileEnv)
  assert.equal(magicInvalid.status, 403)
  assert.equal((await magicInvalid.json()).error, 'turnstile_failed')

  const magicWrongAction = await commerce(request('login', { email: 'magic@example.test', language: 'en', turnstileToken: 'tok-wrong-action-signup' }), turnstileEnv)
  assert.equal(magicWrongAction.status, 403)
  assert.equal((await magicWrongAction.json()).error, 'turnstile_action_mismatch')

  const magicOk = await commerce(request('login', { email: 'magic@example.test', language: 'en', turnstileToken: 'tok-login-ok-1' }), turnstileEnv)
  assert.equal(magicOk.status, 202)
  assert.equal(f.passwordless.length, 1)

  // 3) Password registration requires Turnstile action "signup"
  const regMissing = await commerce(request('auth/password/register', { email: 'ts-user@example.test', password: 'Password1234!' }), turnstileEnv)
  assert.equal(regMissing.status, 403)
  assert.equal((await regMissing.json()).error, 'turnstile_token_missing')

  const regWrongAction = await commerce(request('auth/password/register', {
    email: 'ts-user@example.test',
    password: 'Password1234!',
    turnstileToken: 'tok-wrong-action-login',
  }), turnstileEnv)
  assert.equal(regWrongAction.status, 403)
  assert.equal((await regWrongAction.json()).error, 'turnstile_action_mismatch')

  const regOk = await commerce(request('auth/password/register', {
    email: 'ts-user@example.test',
    password: 'Password1234!',
    language: 'en',
    turnstileToken: 'tok-signup-ok-1',
  }), turnstileEnv)
  assert.equal(regOk.status, 201)

  // 4) Password login requires Turnstile action "login"
  const loginMissing = await commerce(request('auth/password/login', { email: 'ts-user@example.test', password: 'Password1234!' }), turnstileEnv)
  assert.equal(loginMissing.status, 403)
  assert.equal((await loginMissing.json()).error, 'turnstile_token_missing')

  const loginWrongAction = await commerce(request('auth/password/login', {
    email: 'ts-user@example.test',
    password: 'Password1234!',
    turnstileToken: 'tok-wrong-action-signup',
  }), turnstileEnv)
  assert.equal(loginWrongAction.status, 403)
  assert.equal((await loginWrongAction.json()).error, 'turnstile_action_mismatch')

  const loginOk = await commerce(request('auth/password/login', {
    email: 'ts-user@example.test',
    password: 'Password1234!',
    turnstileToken: 'tok-login-ok-2',
  }), turnstileEnv)
  assert.equal(loginOk.status, 200)

  // 5) Password forgot/reset do NOT require Turnstile and never call siteverify
  const callsBeforeForgot = siteverifyCalls.length
  const forgotRes = await commerce(request('auth/password/forgot', { email: 'ts-user@example.test', language: 'en' }), turnstileEnv)
  assert.equal(forgotRes.status, 202)
  const resetMail = f.passwordless.at(-1)!
  const resetCode = new URL(resetMail.text.split('\n\n')[1]).hash.slice('#reset='.length)
  const resetRes = await commerce(request('auth/password/reset', { token: resetCode, password: 'NewPassword5678!' }), turnstileEnv)
  assert.equal(resetRes.status, 200)
  assert.equal(siteverifyCalls.length, callsBeforeForgot, 'forgot/reset must not invoke Turnstile siteverify')

  // 6) Unconfigured Turnstile stays completely frictionless on sign-up and sign-in
  const plainEnv = { ...f.env, COMMERCE_PASSWORD_AUTH: 'true' }
  assert.equal((await (await commerce(request('status'), plainEnv)).json()).turnstileSiteKey, undefined)
  assert.equal((await commerce(request('login', { email: 'plain@example.test', language: 'en' }), plainEnv)).status, 202)
  assert.equal((await commerce(request('auth/password/login', { email: 'ts-user@example.test', password: 'NewPassword5678!' }), plainEnv)).status, 200)
})
