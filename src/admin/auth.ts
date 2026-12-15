export interface AdminEnv {
  MEDIA_OWNER_MODE?: string
  OFFICIAL_DEMO?: string
  TEST_PROTECTION?: string
  COMMERCE_LOCAL_PREVIEW?: string
  A7S_DOMAIN?: string
  A7S_ADMIN_AUTH?: string
  COMMERCE_DB?: unknown
  COMMERCE_AUTH_SECRET?: string
  COMMERCE_MODE?: string
  COMMERCE_ORIGIN?: string
  A7S_ACCESS_TEAM?: string
  A7S_ACCESS_AUD?: string
  A7S_OWNER_EMAIL?: string
  A7S_SITE_ID?: string
  A7S_STATS_API_KEY?: string
  A7S_LIVE_VERIFIED_FROM?: string
  DEMO_MODE?: string
}

function bytes(part: string) {
  return Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
}

function decode(part: string) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes(part)))
}

type Key = JsonWebKey & { kid: string }
let certificates: { issuer: string; keys: Key[]; until: number } | undefined

async function signingKey(issuer: string, kid: string, get: typeof fetch) {
  if (!certificates || certificates.issuer !== issuer || Date.now() >= certificates.until) {
    const res = await get(issuer + '/cdn-cgi/access/certs', {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) return
    const { keys } = await res.json() as { keys: Key[] }
    if (!Array.isArray(keys)) return
    certificates = { issuer, keys, until: Date.now() + 60_000 }
  }
  const key = certificates.keys.find(k => k.kid === kid && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256'))
  if (key) return crypto.subtle.importKey('jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
}

// Access protects the two private paths. Outside those paths (e.g. /api/config)
// its cookie may be present without the assertion header. Verify either in full.
export async function isOwner(request: Request, env: AdminEnv, accounts?: unknown, get = fetch) {
  if (env.OFFICIAL_DEMO === 'true') return false
  const { A7S_ACCESS_TEAM: team, A7S_ACCESS_AUD: aud, A7S_OWNER_EMAIL: email, A7S_DOMAIN: domain } = env
  const url = new URL(request.url)
  if (!domain || url.origin !== 'https://' + domain || !domain.includes('.') ||
      !email || !/^[^@\s]+@[^@\s]+$/.test(email)) return false
  if (env.A7S_ADMIN_AUTH === 'account') {
    if (env.MEDIA_OWNER_MODE === 'true' || env.COMMERCE_LOCAL_PREVIEW === 'true' || env.TEST_PROTECTION === 'true') return false
    return accountOwner(request, env, accounts as Accounts | undefined, email)
  }
  if (env.A7S_ADMIN_AUTH !== 'access' || !team || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(team) ||
      !aud || !/^[\da-f]{64}$/i.test(aud)) return false
  const token = request.headers.get('Cf-Access-Jwt-Assertion') ??
    request.headers.get('Cookie')?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  if (!token || token.length > 16384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return false
  try {
    const [header, payload, signature] = token.split('.')
    const { alg, kid } = decode(header)
    const claims = decode(payload)
    const issuer = 'https://' + team + '.cloudflareaccess.com'
    const now = Date.now() / 1000
    if (alg !== 'RS256' || !kid || typeof kid !== 'string' || claims.iss !== issuer ||
        claims.type !== 'app' || !Array.isArray(claims.aud) || !claims.aud.includes(aud) ||
        typeof claims.email !== 'string' || claims.email.toLowerCase() !== email.toLowerCase() ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
        (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now))) return false
    const key = await signingKey(issuer, kid, get)
    return !!key && await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytes(signature),
      new TextEncoder().encode(header + '.' + payload)) && claims.exp > Date.now() / 1000
  } catch {
    return false
  }
}

interface Accounts {
  resolveAccount(request: Request, env: AdminEnv): Promise<{
    source: string
    kind: string
    role: string
    userId?: string
    emailVerified?: boolean
  }>
  reviewAuthorized(db: unknown, env: AdminEnv, context: unknown, reviewer: string): Promise<boolean>
}

interface OwnerDb {
  prepare(sql: string): {
    bind(...params: (string | number | null)[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>
    }
  }
}

async function hasUnverifiedEmailColumn(db: OwnerDb, userId: string): Promise<boolean> {
  try {
    const row = await db
      .prepare('SELECT email_verified FROM starter_users WHERE id = ?')
      .bind(userId)
      .first<{ email_verified?: number | boolean | null }>()
    if (!row) return false
    return row.email_verified === 0 || row.email_verified === false
  } catch (error) {
    // Gracefully allow pre-0007 schemas that do not yet have email_verified; fail closed on any other DB error.
    if (/no such column:\s*email_verified/i.test(String(error))) return false
    return true
  }
}

async function accountOwner(request: Request, env: AdminEnv, accounts: Accounts | undefined, email: string) {
  if (env.DEMO_MODE !== 'false' || !accounts || request.headers.has('Authorization') || !env.COMMERCE_DB ||
      !request.headers.get('Cookie')?.match(/(?:^|;\s*)starter_account=/) ||
      env.COMMERCE_ORIGIN !== new URL(request.url).origin || !['test', 'live'].includes(env.COMMERCE_MODE ?? '') ||
      (env.COMMERCE_AUTH_SECRET?.length ?? 0) < 32) return false
  try {
    const db = env.COMMERCE_DB as OwnerDb
    const binding = await db
      .prepare('SELECT origin, mode FROM starter_environment WHERE slot = ?')
      .bind(1)
      .first<{ origin: string; mode: string }>()
    if (binding?.origin !== env.COMMERCE_ORIGIN || binding?.mode !== env.COMMERCE_MODE) return false
    const context = await accounts.resolveAccount(request, env)
    if (context.source !== 'session' || context.kind !== 'personal' || context.role !== 'owner') return false
    if (context.emailVerified === false) return false
    if (context.userId && await hasUnverifiedEmailColumn(db, context.userId)) return false
    return await accounts.reviewAuthorized(db, env, context, email) === true
  } catch { return false }
}
