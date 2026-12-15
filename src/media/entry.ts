import starterWorker from '../server'
import { json, readJson } from '../request'
import { checkRateLimit, rateLimitResponse } from '../rate-limit'
import { installed } from '../features'
import { liveMcpResponse } from './rpc'
import { adaptCommerce } from './commerce'
import { configuration, liveRequested, ownerMode } from './config'
import { MediaError, validKey, type MediaEnv } from './contracts'
import { liveGuide, liveTools, mediaHook, mediaHttp, restBase, safeIssue, webBase } from './http'
import { MediaService, sweepCommerceFilePurges } from './service'
import { ownerEntitlement, ownerSession } from './owner'

export { MediaRenderer } from './renderer'

type Env = Parameters<typeof starterWorker.fetch>[1] & MediaEnv
const commerce = adaptCommerce(Object.values(import.meta.glob('../commerce/tasks.ts', { eager: true }))[0])
const entitlement = (env: Env) => ownerMode(env) ? ownerEntitlement : commerce
const config = (env: Env) => configuration(env, entitlement(env), installed)
const service = (env: Env) => {
  const account = entitlement(env)
  return account && config(env).accountReady ? new MediaService(env, account, installed) : null
}

async function mcp(request: Request, env: Env, url: URL) {
  try {
    const studio = service(env)
    if (!studio?.config.external) throw new MediaError('not_found', 404)
    const origin = request.headers.get('Origin')
    if (origin && origin !== url.origin) throw new MediaError('forbidden', 403)
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' })
    const limit = await checkRateLimit(request, 'mcp', env)
    if (!limit.allowed) return rateLimitResponse(limit)
    const account = await studio.account(request, true)
    const accept = request.headers.get('Accept') ?? ''
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      return json({ error: 'unsupported_accept' }, 406)
    }
    return liveMcpResponse(await readJson(request), request.headers.get('MCP-Protocol-Version'), liveTools(studio, account))
  } catch (error) {
    const issue = safeIssue(error)
    return json({ error: issue.code }, issue.status)
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    const { pathname: path } = url
    if (path === webBase + '/owner-session') return ownerSession(request, env, installed, readJson)
    if (path === webBase || path.startsWith(webBase + '/') || path === restBase || path.startsWith(restBase + '/')) {
      return mediaHttp(request, service(env), readJson, env)
    }
    if (path.startsWith('/api/media-hooks/')) return mediaHook(request, service(env), readJson)
    if (!liveRequested(env)) return starterWorker.fetch(request, env)
    if (path === '/mcp') return mcp(request, env, url)
    if (path === '/api/config' && request.method === 'GET') {
      const base = await starterWorker.fetch(request, env)
      const media = config(env)
      return json({ ...await base.json() as Record<string, unknown>, media, agentGuidePublic: media.external })
    }
    if (path === '/agent.md' && ['GET', 'HEAD'].includes(request.method)) {
      const media = config(env)
      if (!media.external) return new Response(null, { status: 404 })
      const accept = request.headers.get('Accept') ?? ''
      const type = accept.includes('text/html') && !accept.includes('text/markdown') ? 'text/plain' : 'text/markdown'
      return new Response(request.method === 'HEAD' ? null : liveGuide(media), { headers: {
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': type + '; charset=utf-8', Vary: 'Accept',
      } })
    }
    return starterWorker.fetch(request, env)
  },

  async queue(batch: { messages: { body: unknown; ack(): void; retry(options?: { delaySeconds: number }): void }[] }, env: Env) {
    const studio = service(env)
    for (const message of batch.messages) {
      if (!studio || !validKey(message.body)) {
        message.ack()
        continue
      }
      try {
        await studio.process(message.body)
        message.ack()
      } catch {
        message.retry({ delaySeconds: 60 })
      }
    }
  },

  async scheduled(_event: unknown, env: Env) {
    const studio = service(env)
    if (studio) {
      await studio.sweep().catch(() => {})
    } else {
      await sweepCommerceFilePurges(env.COMMERCE_DB, env.MEDIA_BUCKET).catch(() => {})
    }
  },
}
