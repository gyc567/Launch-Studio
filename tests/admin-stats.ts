// Local Stats API double. This file is never imported by a Worker.
export const host = 'studio.example.test'
export const registration = { id: 'st_Mixed', domain: host, timezone: 'Asia/Tokyo' }

export function statsDouble(variant = '', inspect?: (url: URL, init?: RequestInit) => void): typeof fetch {
  return async (input, init) => {
    const url = new URL(input.toString())
    inspect?.(url, init)
    const { pathname, searchParams: params } = url
    const respond = (data: unknown, meta?: unknown) => Response.json({ data, meta })
    const status = Number(variant)
    if (status >= 400 || variant === 'partial' && params.get('dim') === 'device') {
      return new Response('private error', { status: status || 503, headers: { 'Retry-After': '11' } })
    }
    if (pathname === '/api/sites') {
      const sites = [registration, { ...registration, domain: 'another.example.test', id: 'st_Other' }]
      if (variant === 'duplicate') sites.push({ ...registration, id: 'st_Ambiguous' })
      if (variant === 'wrongHost') sites[0] = { ...registration, domain: 'other.' + host }
      return respond(sites)
    }
    const from = params.get('from')!, to = params.get('to')!
    const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1
    const day = (d: number) => new Date(Date.parse(from) + d*86400000).toISOString().slice(0,10)
    const daily = variant === 'daily', empty = variant === 'empty'
    const meta = { siteId: registration.id, timezone: registration.timezone, range: { from,to },
      source: daily ? 'daily' : 'events', dailyOnly: daily, rawFrom: null, hasRevenue: variant === 'revenue',
      previousRange: { from: day(-days), to: day(-1) } }
    if (variant === 'wrongSite' && params.get('dim') === 'country') meta.siteId = 'st_Other'
    if (variant === 'wrongTime') meta.timezone = 'UTC'
    if (variant === 'wrongDate') meta.range.to = day(-2)
    const filters = params.getAll('filter')
    const base = empty ? 0 : days
    const channel = filters.find(x => x.startsWith('channel:'))?.split(':')[2]
    const metric = params.get('metric')
    const activity = filters.includes('event:is:asset_download_success')
    const points = Array.from({ length: days }, (_, i) => ({
      t: day(i), human: empty ? 0 : metric === 'events' ?
        (activity ? channel ? (channel === 'direct' ? 14 : 3) : 17 : filters.length === 1 ? 40 : 2) :
        Math.round((metric === 'visitors' ? 187 : 300) * (1 + Math.sin(i * 2) * .19)),
      ai: empty || metric === 'events' ? 0 : 25 + 2*i,
    }))
    if (variant === 'deliveriesOnly' && filters.includes('event:is:demo_sample_ready')) {
      for (const point of points) point.human = 0
    }
    if (variant === 'missing' && metric === 'events') points.shift()
    if (pathname.endsWith('/timeseries')) return respond(points, meta)
    if (pathname.endsWith('/top')) {
      const total = { visitors: activity ? (variant === 'conflict' ? 150 : 12) * base : 146 * base,
        pageviews: activity ? 0 : points.reduce((sum, p) => sum + p.human,0),
        aiVisits: activity ? 0 : points.reduce((sum, p) => sum + p.ai,0),
        aiReferredVisitors: 5*base, revenueUsd: 423.2, private: 'forbidden' }
      return respond({ ...total, previous: { ...total, visitors: 121*base, pageviews: 271*base } }, meta)
    }
    if (pathname.endsWith('/ai-readers')) return respond([
      { class: 'bot', visits: 4*base, agent: 'forbidden' }, { class: 'ai_agent', visits: 2*base },
    ], meta)
    const keys: Record<string,string[]> = { channel:['search','direct'], country:['JP','US'], device:['mobile','desktop'],
      page:['/','/media','/forbidden'], entry_page:[channel === 'search' ? '/' : '/media'] }
    return respond(empty ? [] : keys[params.get('dim')!].map((key,i) => ({
      key, visitors:(params.get('dim') === 'entry_page' ? channel === 'search' ? 67 : 39 : [94,52,1][i])*days, pageviews:[183,109,1][i]*days, private:'forbidden',
    })),meta)
  }
}
