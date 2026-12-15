import {
  assertUserActive, emailAddress, issueSessionForUser, loginHash, redeemLogin, scopeGuard,
  type AccountContext, type IdentityEnv,
} from './accounts.ts'
import { bytes, CommerceError, digest, now, same, sql, token, validToken, type Database } from './db.ts'
import { locale } from './messages.ts'
import { destination } from './return.ts'

const callback = '/api/commerce/google/callback'
const binding = '__Host-starter_signin'
const issuer = 'https://accounts.google.com'
const certsUrl = 'https://www.googleapis.com/oauth2/v3/certs'
const failed = () => new CommerceError('invalid_link', 401)

type GoogleJwk = JsonWebKey & { kid: string; alg?: string; use?: string }
interface JwksCacheEntry {
  keys: GoogleJwk[]
  expiresAt: number
  fetchedAt: number
}

let jwksCache: JwksCacheEntry | null = null

export function clearGoogleJwksCache() {
  jwksCache = null
}

function parseMaxAge(header: string | null): number {
  if (!header) return 300
  const match = /(?:^|,)\s*max-age=(\d+)/i.exec(header)
  const parsed = match ? Number(match[1]) : 300
  if (!Number.isSafeInteger(parsed)) return 300
  return Math.max(60, Math.min(parsed, 3600))
}

async function fetchGoogleJwks(forceRefresh = false, currentEpoch = now()): Promise<GoogleJwk[]> {
  if (!forceRefresh && jwksCache && currentEpoch < jwksCache.expiresAt) {
    return jwksCache.keys
  }
  const response = await fetch(certsUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw failed()
  const payload = await response.json() as { keys?: GoogleJwk[] }
  if (!Array.isArray(payload.keys)) throw failed()
  const ttl = parseMaxAge(response.headers.get('Cache-Control'))
  jwksCache = {
    keys: payload.keys,
    expiresAt: currentEpoch + ttl,
    fetchedAt: currentEpoch,
  }
  return jwksCache.keys
}

async function resolveGoogleKey(kid: string): Promise<GoogleJwk | undefined> {
  const matches = (keys: GoogleJwk[]) =>
    keys.find(k => k.kid === kid && k.kty === 'RSA' && k.use === 'sig' && k.alg === 'RS256')
  const cachedKeys = await fetchGoogleJwks(false)
  const hit = matches(cachedKeys)
  if (hit) return hit
  // Force-refresh once on kid miss to handle upstream key rotation seamlessly.
  const refreshedKeys = await fetchGoogleJwks(true)
  return matches(refreshedKeys)
}

export function googleEnabled(env: IdentityEnv) {
  return Boolean(env.COMMERCE_ORIGIN?.startsWith('https://') && env.COMMERCE_GOOGLE_ID?.trim() && env.COMMERCE_GOOGLE_SECRET?.trim())
}

const cookie = (secret: string) =>
  `${binding}=${secret}; Path=/; Max-Age=${secret ? 600 : 0}; Secure; HttpOnly; SameSite=Lax`

export async function beginGoogle(db: Database, env: IdentityEnv, request: Request, data: Record<string, unknown>) {
  const state = token()
  const verifier = token()
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(verifier)))))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  const url = new URL('/o/oauth2/v2/auth', issuer)
  url.search = new URLSearchParams({
    response_type: 'code', scope: 'openid email', client_id: env.COMMERCE_GOOGLE_ID!,
    redirect_uri: new URL(callback, request.url).href, state, nonce: await digest('nonce:' + verifier),
    code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
  }).toString()
  const key = await loginHash(env, 'google-rate:' + Math.floor(now() / 900) + ':' + (request.headers.get('CF-Connecting-IP') ?? 'local'))
  const results = await db.batch([
    sql(db, 'DELETE FROM starter_oauth_requests WHERE expires <= unixepoch()'),
    sql(db, 'DELETE FROM starter_login_rate WHERE expires <= unixepoch()'),
    sql(db, `INSERT INTO starter_login_rate VALUES (?, 1, unixepoch()+1800)
      ON CONFLICT(bucket) DO UPDATE SET hits = MIN(hits + 1, 31)`, key),
    sql(db, `INSERT INTO starter_oauth_requests SELECT ?, ?, unixepoch()+600, ?, ?
      WHERE (SELECT hits FROM starter_login_rate WHERE bucket = ?) <= 30`, await digest(state), await digest(verifier),
    locale(data.language), destination(data.returnTo), key),
  ]) as { meta: { changes: number } }[]
  if (!results[3].meta.changes) throw new CommerceError('rate_limited', 429, 900)
  return { url: url.href, cookie: cookie(verifier) }
}

/**
 * Start a verified same-email Google OAuth account-linking flow for an already signed-in email user.
 * Requires the caller to confirm their verified account email so unverified email claims can never merge accounts.
 */
export async function beginGoogleLink(
  db: Database,
  env: IdentityEnv,
  request: Request,
  context: AccountContext,
  data: Record<string, unknown>,
) {
  if (!googleEnabled(env)) throw new CommerceError('not_found', 404)
  if (context.source !== 'session') throw new CommerceError('forbidden', 403)
  const address = emailAddress(data.email)
  const expectedHash = await loginHash(env, 'email:' + address)
  const guard = scopeGuard(context)
  const user = await sql(db, `SELECT u.id, u.login_hash, u.email_verified FROM starter_users u
    WHERE u.id = ? AND ${guard.condition}`, context.userId, ...guard.values)
    .first<{ id: string; login_hash: string; email_verified: number }>()
  if (!user) throw new CommerceError('scope_changed', 409)
  if (user.email_verified !== 1) {
    throw new CommerceError('email_unverified', 403)
  }
  if (!same(user.login_hash, expectedHash)) {
    throw new CommerceError('email_mismatch', 403)
  }

  const state = token()
  const verifier = token()
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(verifier)))))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  const url = new URL('/o/oauth2/v2/auth', issuer)
  url.search = new URLSearchParams({
    response_type: 'code', scope: 'openid email', client_id: env.COMMERCE_GOOGLE_ID!,
    redirect_uri: new URL(callback, request.url).href, state, nonce: await digest('nonce:' + verifier),
    code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account', login_hint: address,
  }).toString()

  const stateHash = await digest(state)
  const verifierHash = await digest(verifier)
  const linkMarker = `link:${context.userId}:${expectedHash}`
  const results = await db.batch([
    sql(db, 'DELETE FROM starter_oauth_requests WHERE expires <= unixepoch()'),
    sql(db, `INSERT INTO starter_oauth_requests SELECT ?, ?, unixepoch()+600, ?, ? WHERE ${guard.condition}`,
      stateHash, verifierHash, locale(data.language), linkMarker, ...guard.values),
  ]) as { meta: { changes: number } }[]
  if (!results[1].meta.changes) throw new CommerceError('scope_changed', 409)
  return { url: url.href, cookie: cookie(verifier) }
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
}

async function googleIdentity(idToken: unknown, client: string, verifier: string): Promise<{ sub: string; email?: string }> {
  if (typeof idToken !== 'string' || idToken.length > 16384) throw failed()
  const segments = idToken.split('.')
  if (segments.length !== 3) throw failed()
  const [header, body, signature] = segments
  const parse = (segment: string) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(segment)))
  const { alg, kid, crit } = parse(header)
  if (alg !== 'RS256' || typeof kid !== 'string' || !kid || crit !== undefined) throw failed()
  const key = await resolveGoogleKey(kid)
  if (!key) throw failed()
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const imported = await crypto.subtle.importKey('jwk', key, algorithm, false, ['verify'])
  if (!await crypto.subtle.verify(algorithm, imported, decode(signature), bytes(header + '.' + body))) throw failed()
  const { iss, sub, aud, azp, exp, iat, nonce, email_verified, email } = parse(body)
  if (![issuer, 'accounts.google.com'].includes(iss) || aud !== client || (azp !== undefined && azp !== client) ||
    !Number.isSafeInteger(exp) || exp <= now() || !Number.isSafeInteger(iat) || iat > now() + 60 || iat < now() - 660 ||
    typeof sub !== 'string' || !sub || sub.length > 255 || email_verified !== true || nonce !== await digest('nonce:' + verifier)) {
    throw failed()
  }
  return { sub, email: typeof email === 'string' ? email : undefined }
}

function isMissingTable(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table: (main\\.)?${table}\\b`).test(error.message)
}

export async function finishGoogle(db: Database, env: IdentityEnv, request: Request, headers: HeadersInit) {
  const url = new URL(request.url)
  const target = new URL('/account', url)
  const result = new Headers(headers)
  result.append('Set-Cookie', cookie(''))
  try {
    const state = url.searchParams.get('state')
    const verifier = request.headers.get('Cookie')?.split(';').map(part => part.trim())
      .find(part => part.startsWith(binding + '='))?.slice(binding.length + 1)
    if (!validToken(state) || !validToken(verifier)) throw failed()
    const flow = await sql(db, `DELETE FROM starter_oauth_requests WHERE state_hash = ? AND binding_hash = ?
      AND expires > unixepoch() RETURNING language, destination`, await digest(state), await digest(verifier))
      .first<{ language: string; destination: string }>()
    if (!flow) throw failed()
    target.searchParams.set('lang', locale(flow.language))
    const isLinkFlow = flow.destination.startsWith('link:')
    if (!isLinkFlow) {
      target.searchParams.set('returnTo', destination(flow.destination))
    } else {
      target.searchParams.set('returnTo', '/account#sessions')
    }
    const code = url.searchParams.get('code')
    if (!code || code.length > 4096 || url.searchParams.has('error')) throw failed()
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        code, code_verifier: verifier, client_id: env.COMMERCE_GOOGLE_ID!, client_secret: env.COMMERCE_GOOGLE_SECRET!,
        redirect_uri: new URL(callback, url).href, grant_type: 'authorization_code',
      }),
    })
    if (!response.ok) throw failed()
    const identity = await googleIdentity((await response.json()).id_token, env.COMMERCE_GOOGLE_ID!, verifier)
    const subjectHash = await loginHash(env, 'google:' + identity.sub)

    if (isLinkFlow) {
      // Explicit verified same-email linking flow initiated by a signed-in email owner.
      const [, targetUserId, expectedEmailHash] = flow.destination.split(':')
      if (!targetUserId || !expectedEmailHash || !identity.email) throw failed()
      const googleEmailHash = await loginHash(env, 'email:' + emailAddress(identity.email))
      if (!same(googleEmailHash, expectedEmailHash)) {
        target.searchParams.set('auth', 'link_mismatch')
        result.set('Location', target.href)
        return new Response(null, { status: 303, headers: result })
      }
      await assertUserActive(db, targetUserId)
      const targetUser = await sql(db, 'SELECT id, login_hash, email_verified FROM starter_users WHERE id = ?', targetUserId)
        .first<{ id: string; login_hash: string; email_verified: number }>()
      if (!targetUser || !same(targetUser.login_hash, expectedEmailHash)) throw failed()
      if (targetUser.email_verified !== 1) {
        target.searchParams.set('auth', 'email_unverified')
        result.set('Location', target.href)
        return new Response(null, { status: 303, headers: result })
      }

      const existingLink = await sql(db, `SELECT user_id FROM starter_identities
        WHERE provider = 'google' AND subject_hash = ?`, subjectHash).first<{ user_id: string }>()
      if (existingLink && existingLink.user_id !== targetUserId) {
        target.searchParams.set('auth', 'link_conflict')
        result.set('Location', target.href)
        return new Response(null, { status: 303, headers: result })
      }
      const existingStandalone = await sql(db, 'SELECT id FROM starter_users WHERE login_hash = ?', 'google:' + subjectHash)
        .first<{ id: string }>()
      if (existingStandalone && existingStandalone.id !== targetUserId) {
        // Only allow merging an unused standalone Google stub with zero orders/tasks/teams.
        const hasActivity = await sql(db, `SELECT 1 FROM starter_orders WHERE buyer_id = ?
          UNION ALL SELECT 1 FROM starter_tasks WHERE actor = ?
          UNION ALL SELECT 1 FROM starter_members m JOIN starter_accounts a ON a.id = m.account_id WHERE m.user_id = ? AND a.kind = 'team'
          LIMIT 1`, existingStandalone.id, existingStandalone.id, existingStandalone.id).first()
        if (hasActivity) {
          target.searchParams.set('auth', 'link_conflict')
          result.set('Location', target.href)
          return new Response(null, { status: 303, headers: result })
        }
        await db.batch([
          sql(db, 'DELETE FROM starter_sessions WHERE user_id = ?', existingStandalone.id),
          sql(db, 'DELETE FROM starter_agent_tokens WHERE user_id = ?', existingStandalone.id),
          sql(db, 'UPDATE starter_users SET login_hash = ? WHERE id = ?', 'merged:' + crypto.randomUUID(), existingStandalone.id),
          sql(db, `INSERT OR REPLACE INTO starter_identities(provider, subject_hash, user_id, email_hash, created_at)
            VALUES ('google', ?, ?, ?, ?)`, subjectHash, targetUserId, expectedEmailHash, now()),
        ])
      } else {
        await sql(db, `INSERT OR REPLACE INTO starter_identities(provider, subject_hash, user_id, email_hash, created_at)
          VALUES ('google', ?, ?, ?, ?)`, subjectHash, targetUserId, expectedEmailHash, now()).run()
      }
      result.append('Set-Cookie', await issueSessionForUser(db, targetUserId, url, request))
      target.searchParams.set('auth', 'linked')
      result.set('Location', target.href)
      return new Response(null, { status: 303, headers: result })
    }

    // Standard Google sign-in: ONLY follow an explicitly verified link in starter_identities.
    // Never auto-merge based on an OAuth email claim alone.
    let linkedUser: { user_id: string } | null = null
    try {
      linkedUser = await sql(db, `SELECT user_id FROM starter_identities
        WHERE provider = 'google' AND subject_hash = ?`, subjectHash).first<{ user_id: string }>()
    } catch (error) {
      if (!isMissingTable(error, 'starter_identities')) throw error
    }

    if (linkedUser) {
      result.append('Set-Cookie', await issueSessionForUser(db, linkedUser.user_id, url, request))
      target.searchParams.set('auth', 'complete')
    } else {
      const key = 'google:' + subjectHash
      const login = token()
      await sql(db, 'INSERT INTO starter_login_links VALUES (?, ?, ?, NULL)', await digest(login), key, now() + 60).run()
      result.append('Set-Cookie', await redeemLogin(db, login, url, request))
      target.searchParams.set('auth', 'complete')
    }
  } catch {
    target.searchParams.set('auth', 'failed')
  }
  result.set('Location', target.href)
  return new Response(null, { status: 303, headers: result })
}
