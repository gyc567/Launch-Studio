export interface TurnstileEnv {
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  TURNSTILE_HOSTNAMES?: string
}

export interface TurnstileVerifyOptions {
  token: unknown
  expectedAction: string
  allowLocalDev?: boolean
  fetchImpl?: typeof fetch
}

export type TurnstileVerifyResult =
  | { ok: true }
  | { ok: false; code: string; status: 403 }

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function trimNonEmpty(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Turnstile is strictly opt-in: enabled only when site key, secret key, and
 * hostname allowlist are all configured. Unconfigured deployments pass through
 * cleanly so zero-config local previews and existing tests stay unaffected.
 */
export function isTurnstileEnabled(env: TurnstileEnv): boolean {
  return Boolean(
    trimNonEmpty(env.TURNSTILE_SITE_KEY) &&
      trimNonEmpty(env.TURNSTILE_SECRET_KEY) &&
      trimNonEmpty(env.TURNSTILE_HOSTNAMES),
  )
}

export function turnstilePublicSiteKey(env: TurnstileEnv): string | undefined {
  return isTurnstileEnabled(env) ? trimNonEmpty(env.TURNSTILE_SITE_KEY) : undefined
}

export function parseAllowedHostnames(
  raw: string | undefined,
  options?: { allowLocalDev?: boolean },
): Set<string> {
  const allowed = new Set<string>()
  const allowLocalDev = options?.allowLocalDev === true
  for (const part of trimNonEmpty(raw).split(',')) {
    const host = part.trim().toLowerCase()
    if (!host) continue
    if (!allowLocalDev && LOOPBACK_HOSTS.has(host)) continue
    allowed.add(host)
  }
  return allowed
}

interface SiteverifyPayload {
  success?: unknown
  action?: unknown
  hostname?: unknown
}

export async function verifyTurnstileToken(
  request: Request,
  env: TurnstileEnv,
  options: TurnstileVerifyOptions,
): Promise<TurnstileVerifyResult> {
  if (!isTurnstileEnabled(env)) {
    return { ok: true }
  }

  const responseToken = typeof options.token === 'string' ? options.token.trim() : ''
  if (!responseToken || responseToken.length > 2048) {
    return { ok: false, code: 'turnstile_token_missing', status: 403 }
  }

  const allowedHostnames = parseAllowedHostnames(env.TURNSTILE_HOSTNAMES, {
    allowLocalDev: options.allowLocalDev,
  })
  if (allowedHostnames.size === 0) {
    return { ok: false, code: 'turnstile_hostname_mismatch', status: 403 }
  }

  const payload: Record<string, string> = {
    secret: trimNonEmpty(env.TURNSTILE_SECRET_KEY),
    response: responseToken,
    idempotency_key: crypto.randomUUID(),
  }
  const remoteIp = request.headers.get('CF-Connecting-IP')?.trim()
  if (remoteIp) {
    payload.remoteip = remoteIp
  }

  const fetchImpl = options.fetchImpl ?? fetch
  let data: SiteverifyPayload | null = null
  try {
    const response = await fetchImpl(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      return { ok: false, code: 'turnstile_verification_failed', status: 403 }
    }
    data = (await response.json()) as SiteverifyPayload
  } catch {
    return { ok: false, code: 'turnstile_verification_failed', status: 403 }
  }

  if (data?.success !== true) {
    return { ok: false, code: 'turnstile_failed', status: 403 }
  }
  if (typeof data.action !== 'string' || data.action !== options.expectedAction) {
    return { ok: false, code: 'turnstile_action_mismatch', status: 403 }
  }
  const hostname = typeof data.hostname === 'string' ? data.hostname.trim().toLowerCase() : ''
  if (!hostname || !allowedHostnames.has(hostname)) {
    return { ok: false, code: 'turnstile_hostname_mismatch', status: 403 }
  }

  return { ok: true }
}
