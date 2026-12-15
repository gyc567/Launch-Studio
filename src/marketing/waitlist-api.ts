import { checkRateLimit, rateLimitResponse, type RateLimitEnv } from '../rate-limit'
import { json, readJson } from '../request'
import {
  D1WaitlistStore,
  defaultMemoryWaitlistStore,
  type WaitlistD1,
  type WaitlistStore,
} from './waitlist-store'

export interface WaitlistEnv extends RateLimitEnv {
  WAITLIST_DB?: WaitlistD1
  COMMERCE_DB?: WaitlistD1
  WAITLIST_ALLOW_MEMORY_PREVIEW?: string
}

export const WAITLIST_SOURCES = [
  'waitlist',
  'landing',
  'pricing',
  'blog',
  'changelog',
  'pro-monthly',
  'pro-yearly',
  'credits-100',
  'watermark-removal',
] as const

export type WaitlistSource = (typeof WAITLIST_SOURCES)[number]

const allowedSources = new Set<string>(WAITLIST_SOURCES)
const localPartPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized || normalized.length > 254) return null
  const at = normalized.indexOf('@')
  if (at <= 0 || at !== normalized.lastIndexOf('@')) return null
  const local = normalized.slice(0, at)
  const domain = normalized.slice(at + 1)
  if (local.length > 64 || domain.length < 3 || domain.length > 253) return null
  if (!localPartPattern.test(local) || !domainPattern.test(domain)) return null
  return normalized
}

export function normalizeWaitlistSource(raw: unknown): WaitlistSource {
  if (typeof raw !== 'string') return 'waitlist'
  const clean = raw.trim().toLowerCase()
  return allowedSources.has(clean) ? (clean as WaitlistSource) : 'waitlist'
}

export async function hashEmail(email: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

function sanitizeLocale(raw: unknown): string {
  if (typeof raw !== 'string') return 'en'
  const clean = raw.trim().toLowerCase().replace(/[^a-z-]/g, '')
  return clean ? clean.slice(0, 12) : 'en'
}

function isLocalPreviewHost(url: URL, env: WaitlistEnv): boolean {
  if (env.WAITLIST_ALLOW_MEMORY_PREVIEW === 'true') return true
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function logStorageFailure(kind: 'd1' | 'store', error: unknown) {
  const detail = error instanceof Error ? { name: error.name } : { name: 'UnknownError' }
  console.error(`[waitlist] ${kind} persistence failed`, detail)
}

export async function handleWaitlist(
  request: Request,
  env: WaitlistEnv,
  url: URL,
  options?: { store?: WaitlistStore; now?: () => number },
): Promise<Response> {
  const origin = request.headers.get('Origin')
  if (origin && origin !== url.origin) {
    return json({ error: 'forbidden' }, 403)
  }

  if (request.method !== 'POST') {
    return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
  }

  const decision = await checkRateLimit(request, 'waitlist', env, { now: options?.now })
  if (!decision.allowed) return rateLimitResponse(decision)

  const body = await readJson(request)
  // Optional honeypot field: accept silently without storing automated spam.
  if (typeof body?.company === 'string' && body.company.trim().length > 0) {
    return json({ ok: true, status: 'subscribed', source: 'waitlist' }, 200)
  }

  const email = normalizeEmail(body?.email)
  if (!email) {
    return json({ error: 'invalid_email' }, 400)
  }

  const source = normalizeWaitlistSource(body?.source)
  const entry = {
    email,
    emailHash: await hashEmail(email),
    source,
    locale: sanitizeLocale(body?.locale),
    createdAt: (options?.now ?? Date.now)(),
  }

  if (options?.store) {
    try {
      const result = await options.store.subscribe(entry)
      return json(
        { ok: true, status: result.status, source, storage: 'd1' },
        result.status === 'subscribed' ? 201 : 200,
      )
    } catch (error) {
      logStorageFailure('store', error)
      return json({ error: 'waitlist_storage_unavailable' }, 503, { 'Retry-After': '5' })
    }
  }

  const db = env.WAITLIST_DB ?? env.COMMERCE_DB
  if (db) {
    try {
      const result = await new D1WaitlistStore(db).subscribe(entry)
      return json(
        { ok: true, status: result.status, source, storage: 'd1' },
        result.status === 'subscribed' ? 201 : 200,
      )
    } catch (error) {
      logStorageFailure('d1', error)
      return json({ error: 'waitlist_storage_unavailable' }, 503, { 'Retry-After': '5' })
    }
  }

  if (!isLocalPreviewHost(url, env)) {
    return json({ error: 'waitlist_storage_unconfigured' }, 503)
  }

  const result = await defaultMemoryWaitlistStore.subscribe(entry)
  return json(
    { ok: true, status: result.status, source, storage: 'memory_preview' },
    result.status === 'subscribed' ? 201 : 200,
  )
}
