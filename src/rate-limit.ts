export interface CloudflareRateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface RateLimitD1Statement {
  bind(...params: (string | number | null)[]): RateLimitD1Statement
  first<T>(): Promise<T | null>
  all<T = unknown>(): Promise<{ results: T[] }>
  run(): Promise<{ meta?: { changes?: number } } | unknown>
}

export interface RateLimitD1 {
  prepare(sql: string): RateLimitD1Statement
}

export interface RateLimitEnv {
  RATE_LIMITER?: CloudflareRateLimitBinding
  RATE_LIMIT_AUTH?: CloudflareRateLimitBinding
  RATE_LIMIT_API?: CloudflareRateLimitBinding
  RATE_LIMIT_MCP?: CloudflareRateLimitBinding
  RATE_LIMIT_DB?: RateLimitD1
  RATE_LIMIT_SESSION_MAX?: string
  RATE_LIMIT_SESSION_WINDOW?: string
  RATE_LIMIT_OWNER_SESSION_MAX?: string
  RATE_LIMIT_OWNER_SESSION_WINDOW?: string
  RATE_LIMIT_MEDIA_API_MAX?: string
  RATE_LIMIT_MEDIA_API_WINDOW?: string
  RATE_LIMIT_MCP_MAX?: string
  RATE_LIMIT_MCP_WINDOW?: string
  RATE_LIMIT_WAITLIST_MAX?: string
  RATE_LIMIT_WAITLIST_WINDOW?: string
}

export type RateLimitBucket = 'session' | 'owner_session' | 'media_api' | 'mcp' | 'waitlist'

export interface RateLimitPolicy {
  bucket: RateLimitBucket
  limit: number
  windowSeconds: number
}

export interface RateLimitDecision {
  allowed: boolean
  limit: number
  remaining: number
  retryAfterSeconds: number
  source: 'binding' | 'd1' | 'memory'
  dimension?: string
}

export interface RateLimitStore {
  consume(key: string, policy: RateLimitPolicy, nowMs: number): Promise<RateLimitDecision>
}

export const defaultRateLimits: Record<RateLimitBucket, RateLimitPolicy> = {
  session: { bucket: 'session', limit: 20, windowSeconds: 60 },
  owner_session: { bucket: 'owner_session', limit: 10, windowSeconds: 60 },
  media_api: { bucket: 'media_api', limit: 60, windowSeconds: 60 },
  mcp: { bucket: 'mcp', limit: 60, windowSeconds: 60 },
  waitlist: { bucket: 'waitlist', limit: 5, windowSeconds: 60 },
}

const maxMemoryKeys = 4096

/**
 * Process-local sliding window store intended for local previews or single-isolate fallback.
 * In production multi-isolate deployments, bind Cloudflare Rate Limiting (`RATE_LIMIT_*`)
 * or a shared D1 database (`RATE_LIMIT_DB`) with `migrations/0001_rate_limits.sql`.
 */
export class MemorySlidingWindowStore implements RateLimitStore {
  private readonly hits = new Map<string, number[]>()

  async consume(key: string, policy: RateLimitPolicy, nowMs: number): Promise<RateLimitDecision> {
    const windowMs = policy.windowSeconds * 1000
    const cutoff = nowMs - windowMs
    const existing = this.hits.get(key)
    const active = existing ? existing.filter(ts => ts > cutoff) : []

    if (active.length >= policy.limit) {
      this.hits.set(key, active)
      const oldest = active[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000))
      return { allowed: false, limit: policy.limit, remaining: 0, retryAfterSeconds, source: 'memory' }
    }

    active.push(nowMs)
    if (!this.hits.has(key) && this.hits.size >= maxMemoryKeys) {
      this.prune(nowMs)
      if (this.hits.size >= maxMemoryKeys) {
        const firstKey = this.hits.keys().next().value
        if (firstKey !== undefined) this.hits.delete(firstKey)
      }
    }
    this.hits.set(key, active)
    return {
      allowed: true,
      limit: policy.limit,
      remaining: Math.max(0, policy.limit - active.length),
      retryAfterSeconds: 0,
      source: 'memory',
    }
  }

  clear() {
    this.hits.clear()
  }

  private prune(nowMs: number) {
    // Evict stale entries older than 10 minutes as a safety bound.
    const oldestAllowed = nowMs - 600_000
    for (const [key, timestamps] of this.hits) {
      if (!timestamps.length || timestamps[timestamps.length - 1]! <= oldestAllowed) {
        this.hits.delete(key)
      }
    }
  }
}

function readChanges(result: unknown): number {
  if (result && typeof result === 'object' && 'meta' in result) {
    const meta = (result as { meta?: { changes?: unknown } }).meta
    if (meta && typeof meta.changes === 'number') return meta.changes
  }
  return 0
}

/**
 * Shared atomic conditional-counter store backed by D1 (`starter_rate_limits`).
 * Uses a single atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE hit_count < ?` statement
 * so concurrent requests can never bypass the quota limit.
 */
export class D1SlidingWindowStore implements RateLimitStore {
  private readonly db: RateLimitD1

  constructor(db: RateLimitD1) {
    this.db = db
  }

  async consume(key: string, policy: RateLimitPolicy, nowMs: number): Promise<RateLimitDecision> {
    const windowMs = policy.windowSeconds * 1000
    const windowStart = Math.floor(nowMs / windowMs) * windowMs
    const expiresAt = windowStart + windowMs

    // Best-effort cleanup of expired buckets for this key before atomic increment.
    await this.db
      .prepare('DELETE FROM starter_rate_limits WHERE rate_key = ? AND expires_at <= ?')
      .bind(key, nowMs)
      .run()

    const write = await this.db
      .prepare(
        `INSERT INTO starter_rate_limits (rate_key, window_start, hit_count, expires_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(rate_key, window_start) DO UPDATE
           SET hit_count = hit_count + 1
           WHERE hit_count < ?`,
      )
      .bind(key, windowStart, expiresAt, policy.limit)
      .run()

    if (readChanges(write) !== 1) {
      const retryAfterSeconds = Math.max(1, Math.ceil((expiresAt - nowMs) / 1000))
      return { allowed: false, limit: policy.limit, remaining: 0, retryAfterSeconds, source: 'd1' }
    }

    const row = await this.db
      .prepare('SELECT hit_count FROM starter_rate_limits WHERE rate_key = ? AND window_start = ?')
      .bind(key, windowStart)
      .first<{ hit_count: number }>()
    const used = Number(row?.hit_count ?? 1)
    return {
      allowed: true,
      limit: policy.limit,
      remaining: Math.max(0, policy.limit - used),
      retryAfterSeconds: 0,
      source: 'd1',
    }
  }
}

const defaultMemoryStore = new MemorySlidingWindowStore()

export function resetRateLimitStore() {
  defaultMemoryStore.clear()
}

function positiveInt(raw: string | undefined, fallback: number, min = 1, max = 100_000) {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
}

export function resolveRateLimitPolicy(bucket: RateLimitBucket, env?: RateLimitEnv): RateLimitPolicy {
  const base = defaultRateLimits[bucket]
  if (!env) return base
  const envMap: Record<RateLimitBucket, [string | undefined, string | undefined]> = {
    session: [env.RATE_LIMIT_SESSION_MAX, env.RATE_LIMIT_SESSION_WINDOW],
    owner_session: [env.RATE_LIMIT_OWNER_SESSION_MAX, env.RATE_LIMIT_OWNER_SESSION_WINDOW],
    media_api: [env.RATE_LIMIT_MEDIA_API_MAX, env.RATE_LIMIT_MEDIA_API_WINDOW],
    mcp: [env.RATE_LIMIT_MCP_MAX, env.RATE_LIMIT_MCP_WINDOW],
    waitlist: [env.RATE_LIMIT_WAITLIST_MAX, env.RATE_LIMIT_WAITLIST_WINDOW],
  }
  const [rawMax, rawWindow] = envMap[bucket]
  return {
    bucket,
    limit: positiveInt(rawMax, base.limit),
    windowSeconds: positiveInt(rawWindow, base.windowSeconds, 1, 86_400),
  }
}

function selectBinding(bucket: RateLimitBucket, env?: RateLimitEnv): CloudflareRateLimitBinding | undefined {
  if (!env) return undefined
  if (bucket === 'session' || bucket === 'owner_session') return env.RATE_LIMIT_AUTH ?? env.RATE_LIMITER
  if (bucket === 'mcp') return env.RATE_LIMIT_MCP ?? env.RATE_LIMIT_API ?? env.RATE_LIMITER
  return env.RATE_LIMIT_API ?? env.RATE_LIMITER
}

async function shortHash(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes).subarray(0, 8), b => b.toString(16).padStart(2, '0')).join('')
}

function extractClientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP')?.trim() ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    request.headers.get('X-Real-IP')?.trim() ||
    'local'
  )
}

/**
 * Returns independent rate-limit dimension keys so IP, API credential, and explicit scope
 * are each enforced independently instead of merged into one composite key.
 */
export async function clientDimensions(request: Request, scope?: string): Promise<string[]> {
  const dimensions = [`ip:${extractClientIp(request)}`]
  const auth = request.headers.get('Authorization')?.trim()
  if (auth) dimensions.push(`auth:${await shortHash(auth)}`)
  if (scope) dimensions.push(`scope:${await shortHash(scope)}`)
  return dimensions
}

export async function clientIdentifier(request: Request, scope?: string) {
  return (await clientDimensions(request, scope)).join('|')
}

async function evaluateKey(
  key: string,
  dimension: string,
  policy: RateLimitPolicy,
  env: RateLimitEnv | undefined,
  binding: CloudflareRateLimitBinding | undefined,
  nowMs: number,
  customStore?: RateLimitStore,
): Promise<RateLimitDecision> {
  if (binding && typeof binding.limit === 'function') {
    const result = await binding.limit({ key })
    return {
      allowed: result.success === true,
      limit: policy.limit,
      remaining: result.success ? Math.max(0, policy.limit - 1) : 0,
      retryAfterSeconds: result.success ? 0 : policy.windowSeconds,
      source: 'binding',
      dimension,
    }
  }

  if (customStore) {
    const decision = await customStore.consume(key, policy, nowMs)
    return { ...decision, dimension }
  }

  if (env?.RATE_LIMIT_DB) {
    try {
      const decision = await new D1SlidingWindowStore(env.RATE_LIMIT_DB).consume(key, policy, nowMs)
      return { ...decision, dimension }
    } catch {
      // Fall back to process-local sliding window if the optional D1 table is not yet migrated.
    }
  }

  const decision = await defaultMemoryStore.consume(key, policy, nowMs)
  return { ...decision, dimension }
}

export async function checkRateLimit(
  request: Request,
  bucket: RateLimitBucket,
  env?: RateLimitEnv,
  options?: { scope?: string; now?: () => number; store?: RateLimitStore },
): Promise<RateLimitDecision> {
  const policy = resolveRateLimitPolicy(bucket, env)
  const dimensions = await clientDimensions(request, options?.scope)
  const binding = selectBinding(bucket, env)
  const nowMs = (options?.now ?? Date.now)()

  let tightest: RateLimitDecision | null = null
  for (const dimension of dimensions) {
    const key = `${bucket}:${dimension}`
    const decision = await evaluateKey(key, dimension, policy, env, binding, nowMs, options?.store)
    if (!decision.allowed) return decision
    if (!tightest || decision.remaining < tightest.remaining) {
      tightest = decision
    }
  }

  return tightest ?? {
    allowed: true,
    limit: policy.limit,
    remaining: Math.max(0, policy.limit - 1),
    retryAfterSeconds: 0,
    source: 'memory',
  }
}

export function rateLimitResponse(decision: RateLimitDecision): Response {
  const retryAfter = Math.max(1, decision.retryAfterSeconds)
  return Response.json(
    { error: 'rate_limited', retryAfter },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(decision.limit),
        'X-RateLimit-Remaining': String(decision.remaining),
      },
    },
  )
}
