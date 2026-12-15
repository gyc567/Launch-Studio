import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { now, token } from '../../src/commerce/db.ts'
import { clearGoogleJwksCache } from '../../src/commerce/google.ts'
import { commerce } from '../../src/commerce/worker.ts'
import { fixture, origin, request } from './fixture.ts'

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

test('optional Google code exchange uses a browser-bound one-use flow, JWKS cache, and a signed local identity', async t => {
  clearGoogleJwksCache()
  const f = fixture()
  const id = crypto.randomUUID()
  const env = { ...f.env, COMMERCE_GOOGLE_ID: id, COMMERCE_GOOGLE_SECRET: token(), COMMERCE_EMAIL: undefined }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = { ...publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'test' }
  const { privateKey: rotatedPriv, publicKey: rotatedPub } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const rotatedKey = { ...rotatedPub.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'rotated-kid' }
  const client = (path: string, data?: object, cookie?: string) => commerce(request(path, data, cookie), env)
  assert.equal((await commerce(request('google', {}), f.env)).status, 401)
  assert.deepEqual(await (await client('status')).json(), { status: 'ready', canEmail: false, canGoogle: true })
  let authorization: URL
  let patch: Record<string, unknown> = {}
  let badSignature = false
  let useRotated = false
  let exchanges = 0
  let jwksFetches = 0
  const code = token()
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      jwksFetches++
      return Response.json(
        { keys: useRotated ? [key, rotatedKey] : [key] },
        { headers: { 'Cache-Control': 'public, max-age=120' } },
      )
    }
    assert.equal(url, 'https://oauth2.googleapis.com/token')
    assert.equal(init.method, 'POST')
    const body = init.body as URLSearchParams
    assert.ok(body.get('code') === code && body.get('client_secret') === env.COMMERCE_GOOGLE_SECRET)
    assert.equal(body.get('redirect_uri'), origin + '/api/commerce/google/callback')
    assert.ok(createHash('sha256').update(body.get('code_verifier')!).digest('base64url') === authorization.searchParams.get('code_challenge'))
    exchanges++
    const activeKey = useRotated ? rotatedKey : key
    const activePriv = useRotated ? rotatedPriv : privateKey
    const claims = { aud: id, iss: 'https://accounts.google.com', sub: 'example', email_verified: true,
      exp: now() + 300, iat: now(), nonce: authorization.searchParams.get('nonce'), ...patch }
    const input = encoded({ alg: activeKey.alg, kid: activeKey.kid }) + '.' + encoded(claims)
    const signature = sign('RSA-SHA256', Buffer.from(input), activePriv).toString('base64url')
    return Response.json({ id_token: input + '.' + (badSignature ? 'AAAA' : signature) })
  })
  const start = async () => {
    const result = await client('google', { language: 'ja', returnTo: '/' })
    authorization = new URL((await result.json()).url)
    assert.equal(authorization.origin, 'https://accounts.google.com')
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
    const path = 'google/callback?' + new URLSearchParams({ code, state: authorization.searchParams.get('state')! })
    const cookie = result.headers.get('set-cookie')!.split(';')[0]
    return { finish: () => client(path, undefined, cookie), unbound: () => client(path) }
  }
  const failed = (response: Response) => {
    assert.equal(new URL(response.headers.get('location')!).searchParams.get('auth'), 'failed')
    assert.ok(!response.headers.get('set-cookie')?.includes('starter_account='))
  }
  const session = async () => {
    const flow = await start()
    failed(await flow.unbound())
    const result = await flow.finish()
    assert.equal(result.status, 303)
    const location = new URL(result.headers.get('location')!)
    assert.equal(location.searchParams.get('auth'), 'complete')
    assert.equal(location.searchParams.get('returnTo'), '/')
    assert.equal(location.searchParams.get('lang'), 'ja')
    failed(await flow.finish())
    const cookie = result.headers.getSetCookie().find(item => item.startsWith('starter_account='))!.split(';')[0]
    return (await client('account?settings=1', undefined, cookie)).json()
  }
  const first = await session()
  assert.equal(first.settings.method, 'google')
  assert.equal((await session()).accountId, first.accountId)
  assert.equal(exchanges, 2)
  // Two consecutive callbacks hit cached JWKS -> only 1 upstream certs fetch!
  assert.equal(jwksFetches, 1)

  // Key rotation (unknown kid) forces a single JWKS refresh and succeeds.
  useRotated = true
  assert.equal((await session()).accountId, first.accountId)
  assert.equal(jwksFetches, 2)
  // Subsequent callback with rotated kid uses the newly cached JWKS.
  assert.equal((await session()).accountId, first.accountId)
  assert.equal(jwksFetches, 2)

  useRotated = false
  for (patch of [{ aud: 'another' }, { iss: 'another' }, { exp: now() - 10 }, { nonce: 'other' }, { email_verified: false }]) {
    failed(await (await start()).finish())
  }
  patch = {}
  badSignature = true
  failed(await (await start()).finish())
  assert.equal(f.passwordless.length, 0)
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM starter_sessions').get()!.count, 4)
})

test('verified same-email OAuth linking merges into the email account while unverified OAuth never auto-merges', async t => {
  clearGoogleJwksCache()
  const f = fixture()
  const id = crypto.randomUUID()
  const env = { ...f.env, COMMERCE_GOOGLE_ID: id, COMMERCE_GOOGLE_SECRET: token() }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = { ...publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'link-kid' }
  const email = 'founder@example.test'
  const code = token()
  let authorization: URL
  let claimedEmail = email
  const claimedSub = 'google-sub-founder'

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [key] }, { headers: { 'Cache-Control': 'max-age=300' } })
    }
    const claims = {
      aud: id, iss: 'https://accounts.google.com', sub: claimedSub, email: claimedEmail, email_verified: true,
      exp: now() + 300, iat: now(), nonce: authorization.searchParams.get('nonce'),
    }
    const input = encoded({ alg: key.alg, kid: key.kid }) + '.' + encoded(claims)
    const sig = sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')
    return Response.json({ id_token: input + '.' + sig })
  })

  // 1. User signs in via verified email magic link first.
  assert.equal((await commerce(request('login', { email, language: 'en' }), env)).status, 202)
  const link = new URL(f.passwordless.at(-1)!.text.split('\n\n')[1])
  const redeem = await commerce(request('redeem', { token: link.hash.slice('#login='.length) }), env)
  const emailCookie = redeem.headers.get('set-cookie')!.split(';')[0]
  const emailAccount = await (await commerce(request('account?settings=1', undefined, emailCookie), env)).json()
  const scope = emailAccount.accountId + ':' + emailAccount.scopeVersion

  // 2. Without explicit linking, a Google sign-in claiming the same email must NOT auto-merge (anti-takeover).
  const unlinkedStart = await commerce(request('google', { language: 'en' }), env)
  authorization = new URL((await unlinkedStart.json()).url)
  const unlinkedRes = await commerce(
    request('google/callback?' + new URLSearchParams({ code, state: authorization.searchParams.get('state')! }),
      undefined, unlinkedStart.headers.get('set-cookie')!.split(';')[0]),
    env,
  )
  const unlinkedCookie = unlinkedRes.headers.getSetCookie().find(c => c.startsWith('starter_account='))!.split(';')[0]
  const standaloneGoogleAccount = await (await commerce(request('account', undefined, unlinkedCookie), env)).json()
  assert.notEqual(standaloneGoogleAccount.accountId, emailAccount.accountId)

  // 3. Wrong email supplied to link start is rejected (403 email_mismatch).
  const badStart = await commerce(request('auth/google/link', { email: 'other@example.test', language: 'en' }, emailCookie, scope), env)
  assert.equal(badStart.status, 403)

  // 4. Signed-in email user starts verified Google link, but Google returns a different email -> link_mismatch.
  claimedEmail = 'different@example.test'
  const mismatchStart = await commerce(request('auth/google/link', { email, language: 'en' }, emailCookie, scope), env)
  assert.equal(mismatchStart.status, 200)
  authorization = new URL((await mismatchStart.json()).url)
  const mismatchCb = await commerce(
    request('google/callback?' + new URLSearchParams({ code, state: authorization.searchParams.get('state')! }),
      undefined, mismatchStart.headers.get('set-cookie')!.split(';')[0]),
    env,
  )
  assert.equal(new URL(mismatchCb.headers.get('location')!).searchParams.get('auth'), 'link_mismatch')

  // 5. Verified same-email Google linking succeeds and merges unused standalone stub into the email account.
  claimedEmail = email
  const okStart = await commerce(request('auth/google/link', { email, language: 'en' }, emailCookie, scope), env)
  assert.equal(okStart.status, 200)
  authorization = new URL((await okStart.json()).url)
  const okCb = await commerce(
    request('google/callback?' + new URLSearchParams({ code, state: authorization.searchParams.get('state')! }),
      undefined, okStart.headers.get('set-cookie')!.split(';')[0]),
    env,
  )
  assert.equal(new URL(okCb.headers.get('location')!).searchParams.get('auth'), 'linked')

  // 6. Future standard Google sign-in now resolves directly to the same personal account!
  const futureStart = await commerce(request('google', { language: 'en' }), env)
  authorization = new URL((await futureStart.json()).url)
  const futureCb = await commerce(
    request('google/callback?' + new URLSearchParams({ code, state: authorization.searchParams.get('state')! }),
      undefined, futureStart.headers.get('set-cookie')!.split(';')[0]),
    env,
  )
  const linkedCookie = futureCb.headers.getSetCookie().find(c => c.startsWith('starter_account='))!.split(';')[0]
  const resolved = await (await commerce(request('account?settings=1', undefined, linkedCookie), env)).json()
  assert.equal(resolved.accountId, emailAccount.accountId)
  assert.equal(resolved.settings.linkedGoogle, true)
})
