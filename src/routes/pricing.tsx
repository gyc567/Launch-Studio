import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { hasCommerceModule, MarketingLayout, useMarketingLocale } from '../marketing/MarketingLayout'
import { derivePricingMetaDescription, derivePricingView, publicPricingConfig } from '../marketing/pricing-config'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/pricing')({
  head: () => buildHeadMeta({
    title: `Pricing · ${siteSeo.siteName || 'Launch Studio'}`,
    description: derivePricingMetaDescription(publicPricingConfig),
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/pricing',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: PricingPage,
})

function PricingPage() {
  const { locale, chooseLocale, copy } = useMarketingLocale()
  const [interval, setInterval] = useState<'monthly' | 'yearly'>('monthly')
  const p = copy.pricing
  const { offers, catalogConfigured } = publicPricingConfig
  const derived = derivePricingView(publicPricingConfig, p, locale)
  const yearlyOffer = derived.yearlyOffer
  const effectiveInterval = yearlyOffer ? interval : 'monthly'
  const liveCheckoutEnabled = hasCommerceModule && catalogConfigured
  const subscriptionOffer = offers.subscription
  const creditsOffer = offers.credits
  const featureOffer = offers.feature
  const subscriptionSku = subscriptionOffer
    ? (effectiveInterval === 'yearly' && yearlyOffer
        ? yearlyOffer.sku
        : subscriptionOffer.sku)
    : ''
  const subscriptionPrice = subscriptionOffer
    ? (effectiveInterval === 'yearly' && yearlyOffer
        ? yearlyOffer.monthlyDisplay
        : subscriptionOffer.priceDisplay)
    : ''

  const offerHref = (sku: string) =>
    liveCheckoutEnabled
      ? `/account?sku=${encodeURIComponent(sku)}&lang=${locale}`
      : `/waitlist?plan=${encodeURIComponent(sku)}&lang=${locale}`

  return (
    <MarketingLayout active="pricing" locale={locale} chooseLocale={chooseLocale} copy={copy}>
      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-section-head">
            {!liveCheckoutEnabled && <span className="mkt-pill">{p.sampleBadge}</span>}
            <h1>{p.title}</h1>
            <p>{derived.subtitle}</p>
            {!liveCheckoutEnabled && (
              <p className="mkt-status" style={{ opacity: 0.78, marginTop: '0.75rem' }}>
                {p.sampleNotice}
              </p>
            )}
          </div>

          {derived.showIntervalToggle && (
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <fieldset className="mkt-billing-toggle" aria-label="Billing interval" style={{ border: 0, margin: 0 }}>
                <button
                  type="button"
                  aria-pressed={effectiveInterval === 'monthly'}
                  onClick={() => setInterval('monthly')}
                >
                  {p.monthly}
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveInterval === 'yearly'}
                  onClick={() => setInterval('yearly')}
                >
                  {derived.saveBadge ? `${p.yearly} · ${derived.saveBadge}` : p.yearly}
                </button>
              </fieldset>
            </div>
          )}

          <div className="mkt-pricing-grid">
            {derived.visibleOffers.subscription && subscriptionOffer && (
              <article className="mkt-price-card featured">
                <span className="mkt-pill">
                  {p.subscriptionTag}{!liveCheckoutEnabled ? ` · ${p.sampleBadge}` : ''}
                </span>
                <h3>{p.subscriptionName}</h3>
                <p>{p.subscriptionDesc}</p>
                <div className="mkt-price-amount">
                  <span>{subscriptionPrice}</span>
                  <small>{p.perMonth}{effectiveInterval === 'yearly' ? ` · ${p.billedYearly}` : ''}</small>
                </div>
                <ul className="mkt-feature-list">
                  {derived.subscriptionFeatures.map(item => <li key={item}>{item}</li>)}
                </ul>
                <a className="mkt-btn mkt-btn-primary" href={offerHref(subscriptionSku)}>
                  <span>{liveCheckoutEnabled ? p.subscriptionCta : p.sampleWaitlistCta}</span>
                </a>
              </article>
            )}

            {derived.visibleOffers.credits && creditsOffer && (
              <article className="mkt-price-card">
                <span className="mkt-pill">
                  {p.creditsTag}{!liveCheckoutEnabled ? ` · ${p.sampleBadge}` : ''}
                </span>
                <h3>{derived.creditsName}</h3>
                <p>{p.creditsDesc}</p>
                <div className="mkt-price-amount">
                  <span>{creditsOffer.priceDisplay}</span>
                  <small>{derived.creditsLabel}</small>
                </div>
                <ul className="mkt-feature-list">
                  {derived.creditsFeatures.map(item => <li key={item}>{item}</li>)}
                </ul>
                <a className="mkt-btn" href={offerHref(creditsOffer.sku)}>
                  {liveCheckoutEnabled ? p.creditsCta : p.sampleWaitlistCta}
                </a>
              </article>
            )}

            {derived.visibleOffers.feature && featureOffer && (
              <article className="mkt-price-card">
                <span className="mkt-pill">
                  {p.featureTag}{!liveCheckoutEnabled ? ` · ${p.sampleBadge}` : ''}
                </span>
                <h3>{p.featureName}</h3>
                <p>{p.featureDesc}</p>
                <div className="mkt-price-amount">
                  <span>{featureOffer.priceDisplay}</span>
                  <small>{p.oneTime}</small>
                </div>
                <ul className="mkt-feature-list">
                  {derived.featureFeatures.map(item => <li key={item}>{item}</li>)}
                </ul>
                <a className="mkt-btn" href={offerHref(featureOffer.sku)}>
                  {liveCheckoutEnabled ? p.featureCta : p.sampleWaitlistCta}
                </a>
              </article>
            )}
          </div>

          <p className="mkt-status" style={{ textAlign: 'center', marginTop: '2rem', opacity: 0.75 }}>
            {liveCheckoutEnabled ? p.commerceReadyNote : p.commercePendingNote}
          </p>
        </div>
      </section>
    </MarketingLayout>
  )
}
