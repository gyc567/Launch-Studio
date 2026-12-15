import {
  acceptInvite, confirmEmailVerification, createTeam, deleteSelfAccount, dissolveTeam, inviteMemberWithDelivery,
  listAccounts, listMembers, logout, redeemLogin, removeMember, requestEmailVerification,
  requireCurrentScope, resolveAccount, reviewAuthorized, sendLogin, switchAccount, transferTeamOwnership,
} from './accounts.ts'
import { applyEvent, catalog, checkout, entitlements, mode, portal, providers, type Adapters, type BillingEnv } from './billing.ts'
import { CommerceError, digest, now, sql, token, type Database } from './db.ts'
import { beginGoogle, beginGoogleLink, finishGoogle, googleEnabled } from './google.ts'
import { mailEnabled } from './mail/index.ts'
import { locale } from './messages.ts'
import { chargeHistory, history } from './order-history.ts'
import {
  changePassword, loginWithPassword, passwordAuthEnabled, registerWithPassword,
  requestPasswordReset, resetPasswordWithToken,
} from './password.ts'
import { adapters } from './providers/index.ts'
import { enforceRateLimit, RATE_LIMITS } from './rate-limit.ts'
import { resources, type ResourcesEnv } from './resources.ts'
import { readSettings, revokeSession, savePreferences } from './settings.ts'
import { readTask } from './tasks.ts'
import { turnstilePublicSiteKey, verifyTurnstileToken, type TurnstileEnv } from '../turnstile.ts'

declare const __OFFICIAL_DEMO__: boolean

const headers = {
  'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
}
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...headers, ...extra } })

async function readText(request: Request, max: number) {
  const reader = request.body?.getReader()
  if (!reader) throw new CommerceError('invalid_request')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  let text = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return text + decoder.decode()
      length += value.byteLength
      if (length > max) {
        await reader.cancel()
        throw new CommerceError('body_too_large', 413)
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

async function body(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new CommerceError('invalid_request')
  try {
    const value: unknown = JSON.parse(await readText(request, 8192))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof CommerceError) throw error
  }
  throw new CommerceError('invalid_request')
}

export function localPreview(request: Request, env: BillingEnv) {
  const url = new URL(request.url)
  return Boolean(import.meta.env?.DEV && env.COMMERCE_LOCAL_PREVIEW === 'true' && mode(env) === 'test' &&
    env.OFFICIAL_DEMO !== 'true' && (typeof __OFFICIAL_DEMO__ === 'undefined' || !__OFFICIAL_DEMO__) &&
    env.COMMERCE_ORIGIN === url.origin && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))
}

export function localSimulateAllowed(request: Request, env: BillingEnv) {
  return localPreview(request, env) && env.COMMERCE_LOCAL_SIMULATE === 'true'
}

export async function bindEnvironment(request: Request, env: BillingEnv) {
  const environment = mode(env)
  const origin = new URL(request.url).origin
  const db = env.COMMERCE_DB
  if (!db || !environment || env.COMMERCE_ORIGIN !== origin || (env.COMMERCE_AUTH_SECRET?.length ?? 0) < 32 ||
      (!origin.startsWith('https://') && !(environment === 'test' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)))) {
    throw new CommerceError('commerce_unavailable', 503)
  }
  const row = await sql(db, 'SELECT origin, mode FROM starter_environment WHERE slot = 1').first<{ origin: string; mode: string }>()
  if (row?.origin !== origin || row.mode !== environment) throw new CommerceError('commerce_unavailable', 503)
  return { db, environment }
}

async function reviews(db: Database) {
  const refunds = await sql(db, `SELECT r.provider, r.refund_ref, r.status,
    c.order_id, COALESCE(b.spent, 0) AS spent, COALESCE(l.units, 0) AS reclaimed
    FROM starter_refunds r LEFT JOIN starter_charges c ON c.provider = r.provider AND c.environment = r.environment AND c.payment_ref = r.payment_ref
    LEFT JOIN starter_batch_balance b ON b.id = c.id
    LEFT JOIN starter_credit_ledger l ON l.batch_id = b.id AND l.action = 'reclaim'
    ORDER BY r.created DESC LIMIT 100`).all()
  const usage = await sql(db, `SELECT c.order_id, t.id AS task_id, h.units
    FROM starter_charges c JOIN starter_holds h ON h.batch_id = c.id
    JOIN starter_tasks t ON t.id = h.task_id WHERE c.refunded = 1 AND t.state = 'spent'
    ORDER BY t.completed DESC LIMIT 250`).all()
  const exceptions = await sql(db, `SELECT r.provider, r.event_ref, r.order_id, r.reason, r.created, ped.details
    FROM starter_billing_reviews r
    LEFT JOIN starter_payment_event_details ped
      ON ped.provider = r.provider AND ped.environment = r.environment AND ped.event_ref = r.event_ref
    ORDER BY r.created DESC LIMIT 100`).all()
  return { refunds: refunds.results, usage: usage.results, exceptions: exceptions.results }
}

export async function commerce(request: Request, env: BillingEnv & ResourcesEnv & TurnstileEnv, makeAdapters: (env: BillingEnv) => Adapters = adapters) {
  try {
    const url = new URL(request.url)
    const action = url.pathname.slice('/api/commerce/'.length)
    const method = request.method
    if (!['GET', 'POST'].includes(method)) return json({ error: 'method_not_allowed' }, 405)
    if (env.OFFICIAL_DEMO === 'true' || env.MEDIA_OWNER_MODE === 'true' ||
        (typeof __OFFICIAL_DEMO__ !== 'undefined' && __OFFICIAL_DEMO__)) {
      return action === 'status' && method === 'GET'
        ? json({ status: 'protected_demo' }) : json({ error: 'commerce_unavailable' }, 503)
    }
    if (action === 'status' && method === 'GET') {
      if (env.TEST_PROTECTION === 'true') return json({ status: 'protected_demo' })
      try {
        await bindEnvironment(request, env)
        const turnstileSiteKey = turnstilePublicSiteKey(env)
        return json({
          status: localPreview(request, env) ? 'local' : 'ready',
          ...(googleEnabled(env) ? { canGoogle: true } : {}),
          ...(passwordAuthEnabled(env) ? { canPassword: true } : {}),
          ...(turnstileSiteKey ? { turnstileSiteKey } : {}),
          canEmail: mailEnabled(env),
        })
      } catch {
        return json({ status: 'setup' })
      }
    }
    const { db, environment } = await bindEnvironment(request, env)
    const channels = makeAdapters(env)
    if (action.startsWith('webhooks/') && method === 'POST') {
      const provider = action.slice('webhooks/'.length)
      const adapter = provider ? channels[provider] : undefined
      if (!provider || !adapter) return json({ error: 'provider_unavailable' }, 409)
      const event = await adapter.read(request, await readText(request, 256 * 1024))
      await applyEvent(db, env, provider, environment, event.eventId, event.event, adapter)
      return json({ received: true })
    }
    if (method === 'POST' && request.headers.get('origin') !== url.origin) throw new CommerceError('forbidden', 403)
    if (action === 'google' && method === 'POST' && googleEnabled(env)) {
      const start = await beginGoogle(db, env, request, await body(request))
      return json({ url: start.url }, 200, { 'Set-Cookie': start.cookie })
    }
    if (action === 'google/callback' && method === 'GET' && googleEnabled(env)) {
      return await finishGoogle(db, env, request, headers)
    }
    if (action === 'login' && method === 'POST') {
      const data = await body(request)
      const check = await verifyTurnstileToken(request, env, {
        token: data.turnstileToken ?? data['cf-turnstile-response'],
        expectedAction: 'login',
        allowLocalDev: localPreview(request, env),
      })
      if (!check.ok) throw new CommerceError(check.code, 403)
      await sendLogin(db, env, request, data.email, data.language, data.returnTo)
      return json({ accepted: true }, 202)
    }
    if (action === 'local-sign-in' && method === 'POST') {
      if (!localPreview(request, env)) throw new CommerceError('not_found', 404)
      await body(request)
      const login = token()
      await db.batch([
        sql(db, 'DELETE FROM starter_login_links WHERE login_hash = ? AND expires <= ?', 'starter-local-preview-user', now()),
        sql(db, 'INSERT INTO starter_login_links VALUES (?, ?, ?, NULL)',
          await digest(login), 'starter-local-preview-user', now() + 60),
      ])
      return json({ signedIn: true }, 200, { 'Set-Cookie': await redeemLogin(db, login, url, request) })
    }
    if (action === 'redeem' && method === 'POST') {
      const data = await body(request)
      return json({ signedIn: true }, 200, { 'Set-Cookie': await redeemLogin(db, data.token, url, request) })
    }
    // Public email + password authentication endpoints (rate limited inside password.ts; optional Turnstile on sign-up and sign-in)
    if (action === 'auth/password/register' && method === 'POST') {
      const payload = await body(request)
      const check = await verifyTurnstileToken(request, env, {
        token: payload.turnstileToken ?? payload['cf-turnstile-response'],
        expectedAction: 'signup',
        allowLocalDev: localPreview(request, env),
      })
      if (!check.ok) throw new CommerceError(check.code, 403)
      const registration = await registerWithPassword(db, env, request, payload)
      return json(
        {
          signedIn: true,
          emailVerified: registration.emailVerified,
          verificationEmailSent: registration.verificationEmailSent,
          mailConfigured: registration.mailConfigured,
        },
        201,
        { 'Set-Cookie': registration.setCookie },
      )
    }
    if (action === 'auth/password/login' && method === 'POST') {
      const payload = await body(request)
      const check = await verifyTurnstileToken(request, env, {
        token: payload.turnstileToken ?? payload['cf-turnstile-response'],
        expectedAction: 'login',
        allowLocalDev: localPreview(request, env),
      })
      if (!check.ok) throw new CommerceError(check.code, 403)
      const setCookie = await loginWithPassword(db, env, request, payload)
      return json({ signedIn: true }, 200, { 'Set-Cookie': setCookie })
    }
    if (action === 'auth/password/forgot' && method === 'POST') {
      await requestPasswordReset(db, env, request, await body(request))
      return json({ accepted: true }, 202)
    }
    if (action === 'auth/password/reset' && method === 'POST') {
      await resetPasswordWithToken(db, env, request, await body(request))
      return json({ ok: true })
    }

    const context = await resolveAccount(request, env)
    const teams = env.COMMERCE_TEAMS === 'true'
    const marker = request.headers.get('X-Account-Session')
    const session = context.source === 'session' && (marker || action === 'account')
      ? await digest('account-view:' + context.credential) : undefined
    if (marker && marker !== session) throw new CommerceError('scope_changed', 409)
    if (action === 'account' && method === 'GET') {
      const { accountId, role, kind, scopeVersion, source } = context
      const settings = source === 'session' && url.searchParams.has('settings')
        ? await readSettings(db, context, { environment, teams, adapters: channels, env })
        : undefined
      return json({ accountId, scopeVersion, session, settings, role, kind, teams, agent: env.COMMERCE_AGENT === 'true',
        ...(source === 'session' && env.MEDIA_BUCKET ? { files: true } : {}),
        accounts: source === 'session' ? (await listAccounts(db, context, teams)).results : [] })
    }
    requireCurrentScope(request, context)
    if (action === 'entitlements' && method === 'GET') return json(await entitlements(db, context))
    if (action.startsWith('tasks/') && method === 'GET') {
      const task = await readTask(db, context, action.slice('tasks/'.length))
      if (!task) throw new CommerceError('not_found', 404)
      return json({ id: task.id, state: task.state, units: task.units })
    }
    if (context.source !== 'session') throw new CommerceError('forbidden', 403)
    if (/^(files|keys)(\/|$)/.test(action)) {
      if (method === 'POST' && (action === 'keys' || action === 'keys/revoke')) {
        await enforceRateLimit(db, env, request, RATE_LIMITS.keys, context.accountId)
      }
      return await resources(db, env, context, action, url, method === 'POST' ? await body(request) : undefined, json)
    }
    if (action === 'charges' && method === 'GET') {
      return json(await chargeHistory(db, context, environment, url.searchParams.get('id')))
    }
    if (action === 'billing' && method === 'GET') {
      const settings = catalog(env)
      const allChannelKeys = Array.from(new Set([...providers, ...Object.keys(channels)]))
      return json({
        orders: await history(db, context, environment, teams, channels, env),
        products: settings.products.map(product => {
          const provider = product.provider ?? settings.defaultProvider
          return { sku: product.sku, amount: product.amount, currency: product.currency, kind: product.kind,
            units: product.units, display: product.display, interval: product.interval,
            available: Boolean(context.role === 'owner' && provider && product.refs[provider] && channels[provider] && channels[provider]?.checkoutEnabled !== false) }
        }),
        channels: Object.fromEntries(allChannelKeys.map(provider => [provider, channels[provider] ? channels[provider]?.checkoutEnabled === false ? 'existing_orders' : 'enabled' : 'disabled'])),
      })
    }
    if (action === 'reviews' && method === 'GET') {
      if (!await reviewAuthorized(db, env, context, env.COMMERCE_REVIEW_OWNER)) throw new CommerceError('forbidden', 403)
      return json(await reviews(db))
    }
    if (action === 'members' && method === 'GET' && teams && context.kind === 'team') {
      return json((await listMembers(db, context)).results)
    }
    if (method !== 'POST') return json({ error: 'not_found' }, 404)
    const data = await body(request)
    switch (action) {
      case 'profile': return json(await savePreferences(db, context, data))
      case 'revoke-session': return json(await revokeSession(db, context, data.id))
      case 'logout': return json({ signedIn: false }, 200, { 'Set-Cookie': await logout(db, context, url) })
      case 'switch': await switchAccount(db, context, data.accountId, teams); return json({ ok: true })
      case 'checkout':
        await enforceRateLimit(db, env, request, RATE_LIMITS.checkout, context.accountId)
        return json(await checkout(db, env, channels, context, data.sku, data.key, locale(data.language), data.a7sVisitorId ?? data.a7s_visitor_id))
      case 'portal': return json(await portal(db, env, channels, context, data.orderId))
      case 'auth/password/change':
        await changePassword(db, env, request, context, data)
        return json({ ok: true })
      case 'auth/google/link': {
        await enforceRateLimit(db, env, request, RATE_LIMITS.accountMutation, context.userId)
        const start = await beginGoogleLink(db, env, request, context, data)
        return json({ url: start.url }, 200, { 'Set-Cookie': start.cookie })
      }
      case 'auth/verify-email/request':
      case 'auth/verify-email/resend':
        await enforceRateLimit(db, env, request, RATE_LIMITS.emailVerification, context.userId)
        return json(await requestEmailVerification(db, env, context, data.email, data.purpose === 'bind_google' ? 'bind_google' : 'verify_email', data.language))
      case 'auth/verify-email':
      case 'auth/verify-email/confirm':
        return json(await confirmEmailVerification(db, context, data.token))
      case 'account/delete': {
        await enforceRateLimit(db, env, request, RATE_LIMITS.accountMutation, context.userId)
        const cleared = await deleteSelfAccount(db, context, url, data.confirm, env.MEDIA_BUCKET)
        return json({ deleted: true }, 200, { 'Set-Cookie': cleared })
      }
      case 'team':
        if (teams) return json({ team: await createTeam(db, context, data.key) })
        break
      case 'team/dissolve':
        if (teams) { await dissolveTeam(db, context); return json({ ok: true }) }
        break
      case 'team/transfer':
        if (teams) { await transferTeamOwnership(db, context, data.member); return json({ ok: true }) }
        break
      case 'invite':
        if (teams) return json(await inviteMemberWithDelivery(db, env, context, data.email, data.language))
        break
      case 'accept':
        if (teams) { await acceptInvite(db, context, data.invite); return json({ ok: true }) }
        break
      case 'leave':
        if (teams) { await removeMember(db, context, data.member); return json({ ok: true }) }
        break
    }
    return json({ error: 'not_found' }, 404)
  } catch (error) {
    // Provider exceptions may carry bodies, customer details and credential headers.
    if (error instanceof CommerceError) {
      return json(
        { error: error.code, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) },
        error.status,
        error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {},
      )
    }
    return json({ error: 'commerce_retry' }, 503)
  }
}
