import { createFileRoute } from '@tanstack/react-router'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'
import { StudioApp } from '../studio/StudioApp'

const defaultTitle = officialDemo ? 'a7S Builder' : (siteSeo.title || 'Launch Studio')

export const Route = createFileRoute('/')({
  head: () => buildHeadMeta({
    title: defaultTitle,
    siteName: officialDemo ? 'a7S Builder' : (siteSeo.siteName || defaultTitle),
    description: siteSeo.description,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: StudioApp,
  headers: () => ({ 'Cache-Control': 'private, no-store', Vary: 'Accept-Language' }),
})
