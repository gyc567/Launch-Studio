import { createFileRoute } from '@tanstack/react-router'
import { LandingView } from '../marketing/LandingView'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/landing')({
  head: () => buildHeadMeta({
    title: `${siteSeo.siteName || 'Launch Studio'} · Overview`,
    description: siteSeo.description || 'Edge-native AI product storefront and interactive studio.',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/landing',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: LandingView,
})
