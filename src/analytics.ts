import { eventName, sampleEventName, type Asset, type StudioConfig, type StudioMode } from './catalog'

type Tracker = ((...args:
  | [typeof eventName, { mode: 'demo'; asset: Asset }]
  | [typeof sampleEventName, { mode: 'demo'; feature: StudioMode }]
  | ['studio_render_completed', { real_completion_v1: true }]
  | ['waitlist_signup', { source: string }]
) => void) & { q?: unknown[][] }

declare global {
  interface Window { a7s?: Tracker }
}

let ownedScript: HTMLScriptElement | null = null
let ownedTracker: Tracker | undefined

export function isAnalyticsSkipped(): boolean {
  try {
    return typeof window !== 'undefined' && window.sessionStorage?.getItem('starter.analyticsSkipped') === 'true'
  } catch {
    return false
  }
}

export function startAnalytics(config: NonNullable<StudioConfig['analytics']>) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (isAnalyticsSkipped()) return
  if (window.a7s || document.querySelector('script[data-starter-a7s], script[src*="//a7s.ai/js/a7s"]')) return
  const queue: Tracker = (...args) => {
    if (!queue.q) queue.q = []
    queue.q.push(args)
  }
  window.a7s ??= queue
  const script = document.createElement('script')
  script.src = 'https://a7s.ai/js/a7s.js'
  script.defer = true
  script.dataset.site = config.siteKey
  script.dataset.starterA7s = ''
  if (config.cookieless) script.dataset.cookieless = ''
  ownedScript = script
  ownedTracker = queue
  script.addEventListener('load', () => { ownedTracker = window.a7s }, { once: true })
  document.head.append(script)
}

export async function initAnalytics(options?: {
  fetcher?: typeof fetch
  signal?: AbortSignal
}): Promise<NonNullable<StudioConfig['analytics']> | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null
  if (isAnalyticsSkipped()) return null
  if (window.a7s || document.querySelector('script[data-starter-a7s], script[src*="//a7s.ai/js/a7s"]')) return null
  const get = options?.fetcher ?? fetch
  try {
    const response = await get('/api/config', options?.signal ? { signal: options.signal } : undefined)
    if (!response.ok) return null
    const data = await response.json() as Partial<StudioConfig> | null
    const config = data?.analytics
    if (!config?.siteKey) return null
    if (options?.signal?.aborted || isAnalyticsSkipped()) return null
    startAnalytics(config)
    return config
  } catch {
    return null
  }
}

function activeTracker() {
  return ownedScript?.isConnected && window.a7s === ownedTracker ? ownedTracker : undefined
}

export function recordDownload(asset: Asset) {
  try { activeTracker()?.(eventName, { mode: 'demo', asset }) }
  catch { /* Export stays available when analytics is blocked. */ }
}

export function recordSample(feature: StudioMode) {
  try { activeTracker()?.(sampleEventName, { mode: 'demo', feature }) }
  catch { /* Preview stays available when analytics is blocked. */ }
}

export function recordRealCompletion(siteKey: string) {
  const tracker = activeTracker()
  if (!tracker || ownedScript?.dataset.site !== siteKey) return false
  try {
    tracker('studio_render_completed', { real_completion_v1: true })
    return true
  } catch { return false }
}

export function recordWaitlistSignup(source: string): boolean {
  const tracker = activeTracker()
  if (!tracker || isAnalyticsSkipped()) return false
  try {
    tracker('waitlist_signup', { source })
    return true
  } catch {
    return false
  }
}

export function resetAnalyticsForTest() {
  ownedScript?.remove?.()
  ownedScript = null
  ownedTracker = undefined
  if (typeof window !== 'undefined') {
    delete window.a7s
  }
}
