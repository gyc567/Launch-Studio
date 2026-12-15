import { checkRateLimit, rateLimitResponse, type RateLimitEnv } from '../rate-limit'
import { digest, MediaError, object, type AccountContext, type MediaConfig } from './contracts'
import type { MediaService } from './service'

export const webBase = '/api/media'
export const restBase = '/api/v1/media'

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
const respond = (value: unknown, status = 200) => Response.json(value, { status, headers })

export function safeIssue(error: unknown) {
  return error instanceof MediaError ? { status: error.status, code: error.code }
    : { status: 503, code: 'media_unavailable' }
}

export async function scopeTag(context: AccountContext) {
  return digest(JSON.stringify([context.userId, context.accountId, context.scopeVersion]))
}

export async function mediaHttp(request: Request, service: MediaService | null,
  read: (request: Request) => Promise<Record<string, unknown> | null>, rateLimitEnv?: RateLimitEnv) {
  const url = new URL(request.url)
  const external = url.pathname === restBase || url.pathname.startsWith(restBase + '/')
  const base = external ? restBase : webBase
  const path = url.pathname.slice(base.length)
  const origin = request.headers.get('Origin')
  try {
    if (!service) throw new MediaError(external ? 'not_found' : 'media_unavailable', external ? 404 : 503)
    if ((origin && origin !== url.origin) || (!external && request.method === 'POST' && origin !== url.origin)) {
      throw new MediaError('forbidden', 403)
    }
    if (external) {
      const limit = await checkRateLimit(request, 'media_api', rateLimitEnv ?? service.rateLimitEnv)
      if (!limit.allowed) return rateLimitResponse(limit)
    }
    const account = await service.account(request, external)
    if (account.permission === 'read' && request.method === 'POST') throw new MediaError('forbidden', 403)
    const scope = await scopeTag(account)
    if (!external && (request.method === 'POST' || request.headers.has('X-Media-Scope')) &&
        request.headers.get('X-Media-Scope') !== scope) {
      throw new MediaError('scope_changed', 409)
    }
    if (path === '/usage' && request.method === 'GET') return respond(await service.usage(account))
    if (path === '/tasks' && request.method === 'POST') {
      return respond(service.view(await service.submit(account, await read(request)), base), 202)
    }
    if (path === '/tasks' && request.method === 'GET') {
      const key = url.searchParams.get('taskKey')
      if (key !== null) return respond(service.view(await service.find(account, { taskKey: key }), base))
      const tasks = await service.store.history(account.accountId)
      return respond({ tasks: tasks.map(job => service.view(job, base)), scope })
    }
    const task = /^\/tasks\/([A-Za-z0-9_-]+)(?:\/(cancel|assets\/([a-z]+)))?$/.exec(path)
    if (task) {
      const [, taskId, action, asset] = task
      const job = await service.find(account, { taskId })
      if (!action && request.method === 'GET') return respond(service.view(job, base))
      if (action === 'cancel' && request.method === 'POST') return respond(service.view(await service.cancel(job), base), 202)
      if (asset && (request.method === 'GET' || request.method === 'HEAD')) return await service.asset(job, asset, request, account)
    }
    throw new MediaError('not_found', 404)
  } catch (error) {
    const issue = safeIssue(error)
    return respond({ error: issue.code }, issue.status)
  }
}

export async function mediaHook(request: Request, service: MediaService | null, read: (request: Request) => Promise<unknown>) {
  const path = /^\/api\/media-hooks\/([a-f0-9-]{36})\/([a-f0-9-]{36})$/.exec(new URL(request.url).pathname)
  if (!path || !service || request.method !== 'POST') return respond({ error: 'not_found' }, 404)
  try {
    const body = object(await read(request))
    if (!await service.callback(path[1], path[2], body?.id)) return respond({ error: 'not_found' }, 404)
    return new Response(null, { status: 204, headers })
  } catch { return respond({ error: 'media_unavailable' }, 503) }
}

const string = { type: 'string' }
const input = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
})

export function liveTools(service: MediaService, user: AccountContext) {
  const submit = 'submit_media'
  const lookup = 'get_media_task'
  const usage = 'get_media_usage'
  const cancel = 'cancel_media_task'
  const taskKey = { type: 'string', pattern: '^[A-Za-z0-9_-]{12,96}$' }
  return {
    name: 'starter-media',
    tools: [
      { name: submit, description: 'Reserve the confirmed credit cost and submit or recover a media task.',
        inputSchema: input({ taskKey, kind: { enum: Object.keys(service.config.units) },
          intro: { type: 'string', minLength: 1, maxLength: 500 }, music: { type: 'boolean' },
          confirmUnits: { type: 'integer', minimum: 1 },
        }, ['taskKey', 'kind', 'intro', 'confirmUnits']), annotations: { idempotentHint: true } },
      { name: lookup, description: 'Get progress and authenticated download paths by taskId or original taskKey.',
        inputSchema: input({ taskId: string, taskKey }), annotations: { readOnlyHint: true } },
      { name: usage, description: 'Get media usage and available credits in the current account.',
        inputSchema: input({}), annotations: { readOnlyHint: true } },
      { name: cancel, description: 'Cancel unfinished media work and release reserved credits.',
        inputSchema: input({ taskId: string }, ['taskId']), annotations: { idempotentHint: true } },
    ].filter(tool => user.permission !== 'read' || tool.name === lookup || tool.name === usage),
    async call(name: string, arguments_: Record<string, unknown>) {
      try {
        if (user.permission === 'read' && (name === submit || name === cancel)) throw new MediaError('forbidden', 403)
        if (name === submit) return { value: service.view(await service.submit(user, arguments_), restBase) }
        if (name === lookup) return { value: service.view(await service.find(user, arguments_), restBase) }
        if (name === usage) return { value: await service.usage(user) }
        if (name === cancel) {
          const job = await service.find(user, arguments_)
          return { value: service.view(await service.cancel(job), restBase) }
        }
        return { value: { error: 'unknown_tool' }, error: true }
      } catch (error) { return { value: { error: safeIssue(error).code }, error: true } }
    },
  }
}

export function liveGuide(config: MediaConfig) {
  const prices = Object.entries(config.units)
  const [kind, units] = prices[0]!
  const example = JSON.stringify({ taskKey: 'starter-example-001', kind, intro: 'One product sentence', confirmUnits: units })
  return `# a7S Builder Media API

## Authorization

Create a revocable Agent token from your signed-in account settings. Select the
personal or team account that owns the work before issuing the token. Set
Authorization: Bearer <your account token> on each API request and download.

## Installed media and credit costs

${prices.map(([feature, price]) => '- ' + feature + ' · ' + price + ' credits per success').join('\n')}

Each new request reserves the confirmed credit amount. Success settles it once.
Failure or cancellation releases it. A task under review can retain its hold
until reconciled or canceled. Optional music is ${config.services.music ? 'configured' : 'disabled'}.

## REST

Use Content-Type: application/json and POST ${restBase}/tasks with

\`\`\`json
${example}
\`\`\`

Keep the same taskKey and input after a timeout. Look up
GET ${restBase}/tasks?taskKey=starter-example-001 before replaying the submission.
Use GET ${restBase}/tasks/{taskId} for progress and follow the returned asset
paths with the same token. Use GET ${restBase}/usage for account usage.
Cancel unfinished work with POST ${restBase}/tasks/{taskId}/cancel.

## MCP

Configure /mcp as a Streamable HTTP endpoint. Pass the Authorization header and
Accept: application/json, text/event-stream. Initialize with protocol 2025-11-25
and continue with MCP-Protocol-Version: 2025-11-25. Call tools/list, then call
submit_media with the REST example arguments. Use get_media_task,
get_media_usage and cancel_media_task with the same account.
`
}
