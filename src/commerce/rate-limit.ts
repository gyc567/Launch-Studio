import { bytes, CommerceError, hex, mac, now, sql, type Database } from './db.ts'

export interface RateLimitRule {
  scope: string
  windowSeconds: number
  ipLimit: number
  subjectLimit?: number
}

export interface RateLimitEnv {
  COMMERCE_AUTH_SECRET?: string
}

export const RATE_LIMITS = {
  checkout: { scope: 'checkout', windowSeconds: 60, ipLimit: 20, subjectLimit: 10 },
  passwordAuth: { scope: 'auth-password', windowSeconds: 300, ipLimit: 20, subjectLimit: 8 },
  keys: { scope: 'keys', windowSeconds: 60, ipLimit: 30, subjectLimit: 15 },
  ownerDirectoryRead: { scope: 'owner-dir-read', windowSeconds: 60, ipLimit: 60, subjectLimit: 40 },
  ownerDirectoryWrite: { scope: 'owner-dir-write', windowSeconds: 60, ipLimit: 30, subjectLimit: 20 },
  googleStart: { scope: 'google-start', windowSeconds: 900, ipLimit: 30 },
  accountMutation: { scope: 'account-mutation', windowSeconds: 300, ipLimit: 20, subjectLimit: 10 },
  emailVerification: { scope: 'email-verify', windowSeconds: 900, ipLimit: 20, subjectLimit: 3 },
} as const satisfies Record<string, RateLimitRule>

export function clientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim()
  if (cfIp) return cfIp
  const forwarded = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim()
  return forwarded || 'local'
}

async function bucketHash(secret: string, key: string) {
  return hex(await mac(bytes(secret), `rl:${key}`))
}

interface DimensionSpec {
  currentBucket: string
  previousBucket: string
  limit: number
  windowSeconds: number
  elapsed: number
  weight: number
  expires: number
}

async function prepareDimension(
  secret: string,
  scope: string,
  dimension: string,
  identifier: string,
  limit: number,
  windowSeconds: number,
  currentEpoch: number,
): Promise<DimensionSpec> {
  const windowIndex = Math.floor(currentEpoch / windowSeconds)
  const elapsed = currentEpoch - windowIndex * windowSeconds
  const weight = (windowSeconds - elapsed) / windowSeconds
  const expires = (windowIndex + 2) * windowSeconds
  const [currentBucket, previousBucket] = await Promise.all([
    bucketHash(secret, `${scope}:${dimension}:${windowIndex}:${identifier}`),
    bucketHash(secret, `${scope}:${dimension}:${windowIndex - 1}:${identifier}`),
  ])
  return { currentBucket, previousBucket, limit, windowSeconds, elapsed, weight, expires }
}

/**
 * Single-statement atomic conditional counter update.
 * Eliminates the read-then-write race window under concurrent requests:
 * - Inserts hits=1 if the current bucket does not exist and weighted previous hits < limit.
 * - Atomically increments hits (or resets an expired row to 1) only while weighted sliding count < limit.
 * - Returns true iff this request atomically claimed a slot (meta.changes > 0).
 */
async function tryClaimSlot(db: Database, spec: DimensionSpec, currentEpoch: number): Promise<boolean> {
  const result = await sql(
    db,
    `INSERT INTO starter_login_rate(bucket, hits, expires)
     SELECT ?, 1, ?
      WHERE COALESCE((SELECT hits FROM starter_login_rate WHERE bucket = ? AND expires > ?), 0) * ? < ?
     ON CONFLICT(bucket) DO UPDATE
        SET hits = CASE WHEN starter_login_rate.expires <= ? THEN 1 ELSE starter_login_rate.hits + 1 END,
            expires = MAX(starter_login_rate.expires, excluded.expires)
      WHERE (CASE WHEN starter_login_rate.expires <= ? THEN 0 ELSE starter_login_rate.hits END)
            + COALESCE((SELECT hits FROM starter_login_rate WHERE bucket = ? AND expires > ?), 0) * ? < ?`,
    spec.currentBucket,
    spec.expires,
    spec.previousBucket,
    currentEpoch,
    spec.weight,
    spec.limit,
    currentEpoch,
    currentEpoch,
    spec.previousBucket,
    currentEpoch,
    spec.weight,
    spec.limit,
  ).run()
  return result.meta.changes > 0
}

async function computeRetryAfter(db: Database, spec: DimensionSpec, currentEpoch: number): Promise<number> {
  const [prevRow, currRow] = await Promise.all([
    sql(db, 'SELECT hits FROM starter_login_rate WHERE bucket = ? AND expires > ?', spec.previousBucket, currentEpoch)
      .first<{ hits: number }>(),
    sql(db, 'SELECT hits FROM starter_login_rate WHERE bucket = ? AND expires > ?', spec.currentBucket, currentEpoch)
      .first<{ hits: number }>(),
  ])
  const prevHits = prevRow?.hits ?? 0
  const currHits = currRow?.hits ?? 0
  let retryAfter = Math.max(1, spec.windowSeconds - spec.elapsed)
  if (prevHits > 0 && currHits < spec.limit) {
    const neededWeight = Math.max(0, (spec.limit - currHits - 0.001) / prevHits)
    const waitForPrev = Math.ceil((spec.weight - neededWeight) * spec.windowSeconds)
    if (waitForPrev > 0) retryAfter = Math.min(retryAfter, waitForPrev)
  }
  return Math.max(1, retryAfter)
}

/**
 * Enforce an atomic approximate sliding-window rate limit across subject and IP dimensions.
 * Evaluates and claims subject before IP so a subject-level rejection never burns shared IP quota;
 * if IP subsequently rejects, the subject increment is compensated immediately.
 * Throws CommerceError('rate_limited', 429, retryAfter) when exceeded.
 */
export async function enforceRateLimit(
  db: Database,
  env: RateLimitEnv,
  request: Request,
  rule: RateLimitRule,
  subject?: string,
  currentEpoch = now(),
): Promise<void> {
  const secret = env.COMMERCE_AUTH_SECRET
  if (!secret || secret.length < 32) throw new CommerceError('commerce_unavailable', 503)
  const ip = clientIp(request)
  const ipSpec = await prepareDimension(secret, rule.scope, 'ip', ip, rule.ipLimit, rule.windowSeconds, currentEpoch)
  const subjectSpec = subject && rule.subjectLimit
    ? await prepareDimension(secret, rule.scope, 'sub', subject, rule.subjectLimit, rule.windowSeconds, currentEpoch)
    : undefined

  // Opportunistic cleanup of expired buckets does not interfere with atomic claims.
  await sql(db, 'DELETE FROM starter_login_rate WHERE expires <= ?', currentEpoch).run()

  if (subjectSpec) {
    const claimedSubject = await tryClaimSlot(db, subjectSpec, currentEpoch)
    if (!claimedSubject) {
      throw new CommerceError('rate_limited', 429, await computeRetryAfter(db, subjectSpec, currentEpoch))
    }
  }

  const claimedIp = await tryClaimSlot(db, ipSpec, currentEpoch)
  if (!claimedIp) {
    if (subjectSpec) {
      await sql(
        db,
        'UPDATE starter_login_rate SET hits = MAX(0, hits - 1) WHERE bucket = ? AND hits > 0',
        subjectSpec.currentBucket,
      ).run()
    }
    throw new CommerceError('rate_limited', 429, await computeRetryAfter(db, ipSpec, currentEpoch))
  }
}
