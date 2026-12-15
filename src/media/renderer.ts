import { DurableObject } from 'cloudflare:workers'

interface RendererState {
  waitUntil(promise: Promise<unknown>): void
  container?: {
    running: boolean
    start(options?: { enableInternet: boolean }): void
    monitor(): Promise<void>
    setInactivityTimeout(ms: number): Promise<void>
    getTcpPort(port: number): { fetch(url: string, init?: RequestInit): Promise<Response> }
  }
}

const unavailable = (reason = 'unavailable', extra?: Record<string, string>) => new Response(null, {
  status: 503, headers: { 'X-Renderer-Status': reason, ...extra },
})
const maxRequestBytes = 17 * 1024 * 1024
const defaultReadyBudgetMs = 15_000
const maxReadyBudgetMs = 32_000

function parseReadyBudget(request: Request): number {
  const raw = request.headers.get('X-Renderer-Budget-Ms')
  if (!raw || !/^\d+$/.test(raw.trim())) return defaultReadyBudgetMs
  const parsed = Number(raw.trim())
  if (!Number.isSafeInteger(parsed)) return defaultReadyBudgetMs
  return Math.max(500, Math.min(maxReadyBudgetMs, parsed))
}

export class MediaRenderer extends DurableObject {
  private busy = false
  private starting?: Promise<boolean>
  private monitoring?: Promise<void>
  private exit?: string

  constructor(private state: RendererState, env: unknown) { super(state, env) }

  private async ready(container: NonNullable<RendererState['container']>, budgetMs: number) {
    if (!container.running) container.start({ enableInternet: false })
    if (!this.monitoring) {
      this.exit = undefined
      this.monitoring = container.monitor().then(() => { this.exit = 'stopped' }, error => {
        const code = String(error).match(/exit code:\s*(\d{1,3})/i)?.[1]
        this.exit = code ? `exit-${code}` : 'startup-failed'
      }).finally(() => { this.monitoring = undefined })
      this.state.waitUntil(this.monitoring)
    }
    await container.setInactivityTimeout(100_000)
    const port = container.getTcpPort(8789)
    const deadline = Date.now() + budgetMs
    while (Date.now() < deadline && !this.exit) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        const status = await port.fetch('http://container/health', {
          signal: AbortSignal.timeout(Math.min(1500, remaining)),
        })
        await status.body?.cancel()
        if (status.ok) return true
      } catch { /* The network endpoint can lag the start request. */ }
      const pause = Math.min(400, Math.max(0, deadline - Date.now()))
      if (pause <= 0) break
      await new Promise(resolve => setTimeout(resolve, pause))
    }
    return false
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    const render = path === '/render' && request.method === 'POST'
    if (!render && !(path === '/health' && request.method === 'GET')) return new Response(null, { status: 404 })
    const container = this.state.container
    if (!container) return unavailable('unavailable')
    if (render && this.busy) return unavailable('busy', { 'Retry-After': '5' })
    if (render && Number(request.headers.get('content-length')) > maxRequestBytes) return new Response(null, { status: 422 })
    if (render) this.busy = true
    try {
      const budgetMs = parseReadyBudget(request)
      this.starting ??= this.ready(container, budgetMs).finally(() => { this.starting = undefined })
      if (!await this.starting) return unavailable(this.exit ?? 'readiness-timeout')
      if (!render) return new Response(null, { status: 204, headers: { 'X-Renderer-Busy': this.busy ? '1' : '0' } })
      // The HTTP server consumes a fixed Content-Length. Retry probes only, never an encode.
      const body = await request.arrayBuffer()
      if (body.byteLength > maxRequestBytes) return new Response(null, { status: 422 })
      return await container.getTcpPort(8789).fetch('http://container/render', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: request.signal,
      })
    } catch {
      return unavailable(this.exit)
    } finally {
      if (render) this.busy = false
    }
  }
}
