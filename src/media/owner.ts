import { checkRateLimit, rateLimitResponse } from '../rate-limit'
import { configuration, ownerEnvironment, secureOrigin } from './config'
import { digest, MediaError, type AccountContext, type Commerce, type D1, type MediaEnv, type ReservationState } from './contracts'
import { safeIssue } from './http'

const owner = { userId: 'site-owner', accountId: 'site-owner-media', scopeVersion: 1 } as const
const cookieName = '__Host-starter-media-owner'
const ttl = 30 * 24 * 60 * 60
const hex = /^[a-f0-9]{64}$/
const valid = (value: unknown): value is string => typeof value === 'string' && hex.test(value)
const owned = (scope: AccountContext) => scope.userId === owner.userId && scope.accountId === owner.accountId
const withheld = (code: string) => Object.assign(new Error(code), { code })
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }

type Run = { taskId: string; taskKey: string; inputHash: string; state: ReservationState }
const select = 'SELECT task_id AS taskId, task_key AS taskKey, input_hash AS inputHash, state FROM starter_media_owner_run WHERE '

function cookie(token: string, seconds: number) {
  return `${cookieName}=${token}; Max-Age=${seconds}; Path=/; Secure; HttpOnly; SameSite=Strict`
}

function sessionToken(request: Request) {
  return request.headers.get('Cookie')?.split(';').map(field => field.trim())
    .find(field => field.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
}

async function finish(db: D1, taskId: string, state: ReservationState) {
  await db.prepare("UPDATE starter_media_owner_run SET state = ? WHERE task_id = ? AND state = 'held'")
    .bind(state, taskId).run()
  return (await db.prepare(select + 'task_id = ?').bind(taskId).first<Run>())?.state ?? null
}

export const ownerEntitlement: Commerce = {
  async resolveAccount(request, source) {
    const env = source as MediaEnv
    const token = sessionToken(request)
    if (!env.MEDIA_OWNER_DB || request.headers.has('Authorization') || !valid(token) || !valid(env.MEDIA_OWNER_LOGIN_HASH)) return null
    const session = await env.MEDIA_OWNER_DB.prepare(`SELECT session_hash AS session FROM starter_media_owner_sessions
      WHERE login_hash = ? AND session_hash = ? AND expires_at > ?`)
      .bind(env.MEDIA_OWNER_LOGIN_HASH, await digest(token), Date.now()).first<{ session: string }>()
    return session ? { ...owner, scopeVersion: session.session } : null
  },

  async reserveTask(db, scope, request) {
    if (!owned(scope) || request.units !== 1) throw withheld('authorization_revoked')
    const taskId = crypto.randomUUID()
    await db.prepare(`INSERT INTO starter_media_owner_run (task_id, task_key, input_hash, state)
      VALUES (?, ?, ?, 'held') ON CONFLICT DO NOTHING`)
      .bind(taskId, request.taskKey, request.inputHash).run()
    const found = await db.prepare(select + 'task_key = ?').bind(request.taskKey).first<Run>()
    if (!found) throw withheld('owner_task_pending')
    if (found.inputHash !== request.inputHash) throw withheld('task_key_conflict')
    return { taskId: found.taskId }
  },

  async recoverTaskReservation(db, scope, request) {
    if (!owned(scope) || request.units !== 1) return null
    const found = await db.prepare(select + 'task_key = ? AND input_hash = ?')
      .bind(request.taskKey, request.inputHash).first<Run>()
    return found && { taskId: found.taskId }
  },

  async taskOwner(db, taskId, scope) {
    const found = await db.prepare(select + 'task_id = ?').bind(taskId).first<Run>()
    return found && { accountId: owner.accountId, authorized: owned(scope), state: found.state }
  },

  async canReadTask(db, taskId, scope) {
    return owned(scope) && Boolean(await db.prepare(select + `task_id = ? AND EXISTS (
      SELECT 1 FROM starter_media_owner_sessions WHERE session_hash = ? AND expires_at > ?
    )`).bind(taskId, scope.scopeVersion, Date.now()).first<Run>())
  },

  settleTask: (db, taskId) => finish(db, taskId, 'spent'),
  releaseTask: (db, taskId) => finish(db, taskId, 'released'),
  async availableCredits(db, scope) {
    return owned(scope) && !await db.prepare(select + "state = 'held'").first<Run>() ? 1 : 0
  },
}

export async function ownerSession(request: Request, env: MediaEnv,
  installed: (kind: string) => boolean, read: (request: Request) => Promise<Record<string, unknown> | null>) {
  try {
    const mode = configuration(env, ownerEntitlement, installed)
    const url = new URL(request.url)
    if (!mode.ownerFirstRun || !mode.units['launch-assistant'] || !env.MEDIA_OWNER_DB || !valid(env.MEDIA_OWNER_LOGIN_HASH)) {
      throw new MediaError('not_found', 404)
    }
    if (url.origin !== secureOrigin(env.MEDIA_OWNER_ORIGIN) || request.headers.get('Origin') !== url.origin ||
        request.headers.has('Authorization')) throw new MediaError('forbidden', 403)
    if (!await ownerEnvironment(env)) throw new MediaError('media_unavailable', 503)
    const db = env.MEDIA_OWNER_DB
    if (request.method === 'DELETE') {
      const token = sessionToken(request)
      if (valid(token)) {
        await db.prepare('UPDATE starter_media_owner_sessions SET session_hash = NULL WHERE login_hash = ? AND session_hash = ?')
          .bind(env.MEDIA_OWNER_LOGIN_HASH, await digest(token)).run()
      }
      return new Response(null, { status: 204, headers: { ...headers, 'Set-Cookie': cookie('', 0) } })
    }
    if (request.method !== 'POST') throw new MediaError('method_not_allowed', 405)
    const limit = await checkRateLimit(request, 'owner_session', env, { scope: env.MEDIA_OWNER_LOGIN_HASH })
    if (!limit.allowed) return rateLimitResponse(limit)
    const code = (await read(request))?.code
    if (!valid(code) || await digest(code) !== env.MEDIA_OWNER_LOGIN_HASH) throw new MediaError('owner_code_invalid', 401)
    const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '')
    const result = await db.prepare(`INSERT INTO starter_media_owner_sessions (login_hash, session_hash, expires_at)
      VALUES (?, ?, ?) ON CONFLICT(login_hash) DO NOTHING`)
      .bind(env.MEDIA_OWNER_LOGIN_HASH, await digest(token), Date.now() + ttl * 1000).run()
    if (result.meta.changes !== 1) throw new MediaError('owner_code_used', 409)
    return new Response(null, { status: 204, headers: { ...headers, 'Set-Cookie': cookie(token, ttl) } })
  } catch (error) {
    const issue = safeIssue(error)
    return Response.json({ error: issue.code }, { status: issue.status, headers })
  }
}
