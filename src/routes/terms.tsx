import { createFileRoute } from '@tanstack/react-router'
import { LegalPage } from '../legal/LegalPage'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/terms')({
  head: () => buildHeadMeta({
    title: `Terms of Service · ${siteSeo.siteName || 'Launch Studio'}`,
    description: 'Terms of Service and acceptable use.',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/terms',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: () => <LegalPage kind="terms" />,
})
