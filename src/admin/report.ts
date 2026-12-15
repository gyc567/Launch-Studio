import type { AdminEnv } from './auth.ts'

type Problem = 'credential' | 'scope' | 'limited' | 'unavailable' | 'retention' | 'invalid'
class ReadFailure extends Error {
  reason: Problem
  retry?: number
  constructor(reason: Problem, retry?: number) {
    super(reason)
    this.reason = reason
    this.retry = retry
  }
}

type Row = Record<string, unknown>
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReadFailure('invalid')
  return value as Row
}

function rows(value: unknown) {
  if (!Array.isArray(value)) throw new ReadFailure('invalid')
  return value.map(row)
}

function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ReadFailure('invalid')
  return value
}

async function request(url: URL, key: string, get: typeof fetch, signal: AbortSignal) {
  const response = await get(url, {
    method: 'GET', headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
    redirect: 'error', signal,
  })
  if (!response.ok) {
    const after = response.headers.get('Retry-After')
    const retry = after && /^\d{1,9}$/.test(after) ? Number(after) : undefined
    switch (response.status) {
      case 401: throw new ReadFailure('credential')
      case 403: case 404: throw new ReadFailure('scope')
      case 429: throw new ReadFailure('limited', retry ?? 30)
      case 400: {
        const code = row(row(await response.json()).error).code
        throw new ReadFailure(['filters_unavailable', 'dimension_unavailable', 'interval_unavailable'].includes(String(code))
          ? 'retention' : 'invalid')
      }
      default: throw new ReadFailure('unavailable', retry)
    }
  }
  return row(await response.json())
}

function dayAt(timezone: string, when: Date) {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short' }).format(when)
  } catch { throw new ReadFailure('invalid') }
}
const shift = (day: string, n: number) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10)
type Range = { from: string; to: string }
function sameRange(value: unknown, expected: Range) {
  const actual = row(value)
  return actual.from === expected.from && actual.to === expected.to
}

const dimensions = ['channel', 'page', 'country', 'device'] as const
type Dimension = typeof dimensions[number]

// Only fixed, public labels leave the Worker. Do not forward an arbitrary
// referrer, a tenant slug, a query, or even a path that looks like a name.
const labels = {
  channel: ['direct', 'search', 'ai', 'social', 'referral', 'email', 'paid'],
  page: ['/', '/media', '/pricing', '/docs', '/about', '/blog', '/features', '/login', '/signup', '/account', '/contact'],
  device: ['desktop', 'mobile', 'tablet'],
}
function breakdown(dim: Dimension, value: unknown) {
  const data = rows(value)
  const items = data.flatMap(({ key, visitors, pageviews }) => {
    if (typeof key !== 'string') return []
    if (dim === 'country' ? !/^[A-Z]{2}$/.test(key) : !labels[dim].includes(key)) return []
    return [{ key, visitors: count(visitors), pageviews: count(pageviews) }]
  })
  return { items, limited: items.length !== data.length || data.length >= 50 }
}

function totals(value: unknown, revenue: boolean) {
  const item = row(value)
  return {
    visitors: count(item.visitors), pageviews: count(item.pageviews),
    aiVisits: count(item.aiVisits), referred: count(item.aiReferredVisitors),
    usd: revenue && typeof item.revenueUsd === 'number' && Number.isFinite(item.revenueUsd) ? item.revenueUsd : null,
  }
}

function series(value: unknown, range: Range, timezone: string) {
  const points = new Map<string, { human: number; ai: number }>()
  for (const { t, human, ai } of rows(value)) {
    if (typeof t !== 'string') throw new ReadFailure('invalid')
    const date = /^\d{4}-\d{2}-\d{2}$/.test(t) ? t :
      /T.*(Z|[+-]\d\d:\d\d)$/.test(t) ? dayAt(timezone, new Date(t)) : ''
    if (date < range.from || date > range.to || shift(date, 0) !== date || points.has(date)) {
      throw new ReadFailure('invalid')
    }
    points.set(date, { human: count(human), ai: count(ai) })
  }
  const output = []
  for (let date = range.from; date <= range.to; date = shift(date, 1)) {
    output.push({ date, value: points.get(date) ?? null })
  }
  return output
}

function occurrences(data: ReturnType<typeof series>) {
  return data.reduce((total, point) => {
    if (!point.value) throw new ReadFailure('invalid')
    return { human: count(total.human + point.value.human), ai: count(total.ai + point.value.ai) }
  }, { human: 0, ai: 0 })
}

type Context = { key: string; id: string; timezone: string; get: typeof fetch; signal: AbortSignal }
async function load(ctx: Context, period: Range, previous: Range, live: boolean) {
  const { key, id, timezone, get, signal } = ctx
  async function stats(endpoint: string, params: string[][] = [], range = period) {
    const url = new URL('/api/sites/' + encodeURIComponent(id) + '/stats/' + endpoint, 'https://a7s.ai')
    url.search = new URLSearchParams([['from', range.from], ['to', range.to], ...params]).toString()
    const { data, meta: metadata } = await request(url, key, get, signal)
    const meta = row(metadata)
    if (meta.siteId !== id || meta.timezone !== timezone || !sameRange(meta.range, range)) throw new ReadFailure('scope')
    if (meta.source !== 'events' && meta.source !== 'daily') throw new ReadFailure('invalid')
    return { data, meta, daily: meta.source === 'daily' || meta.dailyOnly === true }
  }
  const { data, meta, daily } = await stats('top', [['compare', 'previous']])
  const current = totals(data, meta.hasRevenue === true)
  const issues = new Set<Problem>()
  let retry: number | undefined
  let fatal: ReadFailure | undefined
  const sections: Record<string, unknown> = {}
  const work: [string, () => Promise<unknown>][] = []
  if (meta.previousRange && sameRange(meta.previousRange, previous) && !row(meta.previousRange).until) {
    try { sections.previous = totals(row(data).previous, meta.hasRevenue === true) }
    catch { issues.add('invalid') }
  } else issues.add('invalid')

  for (const metric of ['visitors', 'pageviews']) {
    work.push([metric, async () => {
      const result = await stats('timeseries', [['interval', 'day'], ['metric', metric]])
      if (result.daily !== daily) throw new ReadFailure('invalid')
      const points = series(result.data, period, timezone)
      if (points.some(p => !p.value)) issues.add('invalid')
      return points
    }])
  }
  for (const dim of dimensions) {
    work.push([dim, async () => {
      const result = await stats('breakdown', [['dim', dim], ['lens', 'human'], ['limit', '50'], ['orderBy', 'visitors']])
      if (result.daily !== daily) throw new ReadFailure('invalid')
      const table = breakdown(dim, result.data)
      if (dim === 'channel' && !daily) {
        for (const item of table.items.slice(0, 3)) {
          const filter = 'channel:is:' + item.key
          work.push(['downloads_' + item.key, event('asset_download_success', [filter])])
          if (item.pageviews >= 100) work.push(['entry_' + item.key, async () => {
            const result = await stats('breakdown', [['dim', 'entry_page'], ['lens', 'human'], ['filter', filter],
              ['limit', '1'], ['orderBy', 'visitors']])
            if (result.daily) throw new ReadFailure('retention')
            return breakdown('page', result.data).items[0] ?? null
          }])
        }
      }
      return table
    }])
  }
  work.push(['bots', async () => {
    const readers = rows((await stats('ai-readers')).data)
    if (readers.length >= 500 || readers.some(r => !['bot', 'ai_crawler', 'ai_fetch', 'ai_agent'].includes(String(r.class)))) {
      throw new ReadFailure('invalid')
    }
    return count(readers.filter(r => r.class === 'bot').reduce((sum, r) => sum + count(r.visits), 0))
  }])
  function event(name: string, filters: string[] = [], dates = period) {
    return async () => {
      const report = await stats('timeseries', [
        ['interval', 'day'], ['metric', 'events'], ['filter', 'event:is:' + name],
        ...filters.map(filter => ['filter', filter]),
      ], dates)
      if (report.daily) throw new ReadFailure('retention')
      return occurrences(series(report.data, dates, timezone))
    }
  }
  if (!daily) {
    work.push(['samples', event('demo_sample_ready')], ['downloads', event('asset_download_success')])
    if (live) work.push(['completed', event('studio_render_completed', ['prop_key:is:real_completion_v1', 'prop_key:is_not:mode'])])
    work.push(['recipients', async () => {
      const result = await stats('top', [['lens', 'human'], ['filter', 'event:is:asset_download_success']])
      if (result.daily) throw new ReadFailure('retention')
      return count(row(result.data).visitors)
    }])
  }
  // Bound outbound concurrency. Stop scheduling on quota or identity failures.
  async function consume() {
    while (!fatal && !issues.has('limited') && retry === undefined) {
      const job = work.shift()
      if (!job) return
      const [name, run] = job
      try { sections[name] = await run() }
      catch (error) {
        const failure = error instanceof ReadFailure ? error : new ReadFailure('unavailable')
        if (failure.reason === 'credential' || failure.reason === 'scope') fatal = failure
        if (failure.retry) retry = Math.max(retry ?? 0, failure.retry)
        issues.add(failure.reason)
      }
    }
  }
  await Promise.all([consume(), consume(), consume()])
  if (fatal) throw fatal
  const deliveries = (sections.downloads as { human: number } | undefined)?.human
  const people = sections.recipients
  if (typeof people === 'number' && (deliveries === undefined || people > deliveries ||
      people > current.visitors || (people === 0 && deliveries > 0))) {
    delete sections.recipients
    issues.add('invalid')
  }
  return { period, previous, timezone, daily, live, current, sections, issues: [...issues], retry }
}

// A bounded isolate-local cache. Never store raw responses, plaintext keys,
// or requests. Site membership is rechecked on every read, including hits.
const recent = new Map<string, { time: number; report: Awaited<ReturnType<typeof load>> }>()
export async function readReport(env: AdminEnv, days: number, get = fetch, now = new Date()) {
  const { A7S_DOMAIN: domain, A7S_SITE_ID: id, A7S_STATS_API_KEY: key, A7S_LIVE_VERIFIED_FROM: verified } = env
  if (!id || !key || !domain) return { status: 'setup' } as const
  if (!/^[a-zA-Z0-9._~-]{1,128}$/.test(id) || id === '.' || id === '..' || ![7, 14, 30].includes(days) ||
      key.startsWith('a7s_share_') || key.startsWith('a7s_sk_')) return { status: 'invalid' } as const
  try {
    const signal = AbortSignal.timeout(19_000)
    const sites = rows((await request(new URL('https://a7s.ai/api/sites'), key, get, signal)).data)
    const matches = (s: Row) => typeof s.domain === 'string' && s.domain.toLowerCase() === domain
    const candidates = sites.filter(s => s.id === id || matches(s))
    if (candidates.length !== 1 || !matches(candidates[0]) || candidates[0].id !== id) throw new ReadFailure('scope')
    const timezone = candidates[0].timezone
    if (typeof timezone !== 'string' || !timezone) throw new ReadFailure('invalid')
    const today = dayAt(timezone, now)
    const period = { from: shift(today, -days), to: shift(today, -1) }
    const previous = { from: shift(today, -2 * days), to: shift(period.from, -1) }
    const live = env.DEMO_MODE === 'false' && !!verified && /^\d{4}-\d{2}-\d{2}$/.test(verified) &&
      verified <= period.from && shift(verified, 0) === verified
    const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
    const cacheId = JSON.stringify([domain, id, timezone, period, live, [...new Uint8Array(fingerprint)]])
    const hit = recent.get(cacheId)
    if (hit && now.getTime() >= hit.time && now.getTime() - hit.time < 30_000) {
      return { status: 'ok', ...hit.report, asOf: hit.time, cached: true } as const
    }
    const report = await load({ id, key, timezone, get, signal }, period, previous, live)
    if (!report.issues.length) {
      if (recent.size >= 12) recent.delete(recent.keys().next().value!)
      recent.set(cacheId, { time: now.getTime(), report })
    }
    return { status: 'ok', ...report, asOf: now.getTime(), cached: false } as const
  } catch (error) {
    if (error instanceof ReadFailure) return { status: error.reason, retry: error.retry }
    return { status: 'unavailable' } as const
  }
}
