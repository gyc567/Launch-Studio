import { createFileRoute } from '@tanstack/react-router'
import { LegalPage } from '../legal/LegalPage'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/refund')({
  head: () => buildHeadMeta({
    title: `Refund Policy · ${siteSeo.siteName || 'Launch Studio'}`,
    description: 'Refund policy for subscriptions, credit packs, and one-time purchases.',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/refund',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: () => <LegalPage kind="refund" />,
})
