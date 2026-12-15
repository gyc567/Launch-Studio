import { createFileRoute } from '@tanstack/react-router'
import { LegalPage } from '../legal/LegalPage'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/privacy')({
  head: () => buildHeadMeta({
    title: `Privacy Policy · ${siteSeo.siteName || 'Launch Studio'}`,
    description: 'Privacy Policy and data handling practices.',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/privacy',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: () => <LegalPage kind="privacy" />,
})
