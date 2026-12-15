export interface SiteSeoConfig {
  siteName?: string
  title?: string
  description?: string
  siteUrl?: string
  ogImage?: string
  twitterCard?: 'summary' | 'summary_large_image'
}

export interface RobotsFlags {
  officialDemo?: boolean
  testProtection?: boolean
}

export interface PageMetaInput {
  title: string
  description?: string
  siteName?: string
  siteUrl?: string
  canonicalPath?: string
  ogImage?: string
  ogType?: 'website' | 'article'
  twitterCard?: 'summary' | 'summary_large_image'
  robots?: RobotsFlags
  noindex?: boolean
}

export interface SitemapEntry {
  path: string
  lastmod?: string
  changefreq?: 'daily' | 'weekly' | 'monthly' | 'yearly'
  priority?: string
}

export function shouldNoIndex(flags?: RobotsFlags): boolean {
  return flags?.officialDemo === true || flags?.testProtection === true
}

export function robotsDirective(flags?: RobotsFlags, forceNoIndex = false): 'noindex, nofollow' | 'index, follow' {
  return forceNoIndex || shouldNoIndex(flags) ? 'noindex, nofollow' : 'index, follow'
}

export function normalizeOrigin(raw?: string | null): string | null {
  if (!raw?.trim()) return null
  const value = raw.trim().replace(/\/+$/, '')
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return null
    return url.origin
  } catch {
    return null
  }
}

export function resolvePublicOrigin(options: {
  siteUrl?: string
  analyticsDomain?: string
  requestOrigin: string
}): string {
  return (
    normalizeOrigin(options.siteUrl) ??
    normalizeOrigin(options.analyticsDomain) ??
    options.requestOrigin.replace(/\/+$/, '')
  )
}

function absoluteUrl(origin: string | null, pathOrUrl?: string): string | undefined {
  if (!pathOrUrl) return undefined
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl
  if (!origin) return undefined
  const path = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`
  return origin + path
}

export function buildHeadMeta(input: PageMetaInput) {
  const origin = normalizeOrigin(input.siteUrl)
  const canonicalUrl = input.noindex || !input.canonicalPath
    ? undefined
    : absoluteUrl(origin, input.canonicalPath)
  const imageUrl = absoluteUrl(origin, input.ogImage) ?? input.ogImage
  const description = input.description?.trim()
  const siteName = input.siteName?.trim() || input.title
  const card = input.twitterCard ?? 'summary_large_image'
  const ogType = input.ogType ?? 'website'

  const meta: Array<Record<string, string>> = [
    { name: 'robots', content: robotsDirective(input.robots, input.noindex === true) },
    { title: input.title },
    ...(description ? [{ name: 'description', content: description }] : []),
    { property: 'og:type', content: ogType },
    { property: 'og:site_name', content: siteName },
    { property: 'og:title', content: input.title },
    ...(description ? [{ property: 'og:description', content: description }] : []),
    ...(canonicalUrl ? [{ property: 'og:url', content: canonicalUrl }] : []),
    ...(imageUrl ? [{ property: 'og:image', content: imageUrl }] : []),
    { name: 'twitter:card', content: card },
    { name: 'twitter:title', content: input.title },
    ...(description ? [{ name: 'twitter:description', content: description }] : []),
    ...(imageUrl ? [{ name: 'twitter:image', content: imageUrl }] : []),
  ]

  const links: Array<Record<string, string>> = canonicalUrl
    ? [{ rel: 'canonical', href: canonicalUrl }]
    : []

  return { meta, links }
}

export function renderRobotsTxt(origin: string, flags?: RobotsFlags): string {
  if (shouldNoIndex(flags)) {
    return 'User-agent: *\nDisallow: /\n'
  }
  const cleanOrigin = origin.replace(/\/+$/, '')
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Disallow: /admin',
    'Disallow: /starter-owner',
    'Disallow: /owner/directory',
    '',
    `Sitemap: ${cleanOrigin}/sitemap.xml`,
    '',
  ].join('\n')
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function renderSitemapXml(origin: string, entries: SitemapEntry[]): string {
  const cleanOrigin = origin.replace(/\/+$/, '')
  const seen = new Set<string>()
  const rows: string[] = []
  for (const entry of entries) {
    const normalizedPath = entry.path.startsWith('/') ? entry.path : `/${entry.path}`
    if (seen.has(normalizedPath)) continue
    seen.add(normalizedPath)
    const loc = escapeXml(cleanOrigin + normalizedPath)
    const parts = [`    <loc>${loc}</loc>`]
    if (entry.lastmod) parts.push(`    <lastmod>${escapeXml(entry.lastmod)}</lastmod>`)
    if (entry.changefreq) parts.push(`    <changefreq>${escapeXml(entry.changefreq)}</changefreq>`)
    if (entry.priority) parts.push(`    <priority>${escapeXml(entry.priority)}</priority>`)
    rows.push(`  <url>\n${parts.join('\n')}\n  </url>`)
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...rows,
    '</urlset>',
    '',
  ].join('\n')
}
