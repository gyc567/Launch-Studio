import { defaultStudioPath, MarketingLayout, normalizeStudioPath, useMarketingLocale } from './MarketingLayout'

/**
 * Reusable localized landing page view.
 * Mounted at `/landing` by default so an existing studio homepage at `/` stays untouched.
 * To make this your homepage, render `<LandingView />` from `src/routes/index.tsx`;
 * the interactive studio remains reachable at `/studio` (or your custom `studioPath`).
 */
export function LandingView({ studioPath = defaultStudioPath }: { studioPath?: string } = {}) {
  const { locale, chooseLocale, copy } = useMarketingLocale()
  const suffix = `?lang=${locale}`
  const studioHref = normalizeStudioPath(studioPath) + suffix

  return (
    <MarketingLayout
      active="landing"
      locale={locale}
      chooseLocale={chooseLocale}
      copy={copy}
      studioPath={studioPath}
    >
      <section className="mkt-hero">
        <div className="mkt-container">
          <span className="mkt-eyebrow">{copy.hero.eyebrow}</span>
          <h1>{copy.hero.title}</h1>
          <p className="mkt-lead">{copy.hero.subtitle}</p>
          <div className="mkt-actions">
            <a className="mkt-btn mkt-btn-primary" href={studioHref}>
              <span>{copy.hero.primaryCta}</span>
            </a>
            <a className="mkt-btn" href={`/pricing${suffix}`}>
              {copy.hero.secondaryCta}
            </a>
          </div>
        </div>
      </section>

      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-section-head">
            <h2>{copy.featuresTitle}</h2>
            <p>{copy.featuresSubtitle}</p>
          </div>
          <div className="mkt-grid">
            {copy.features.map(item => (
              <article className="mkt-card" key={item.title}>
                <h3>{item.title}</h3>
                <p>{item.description}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-section-head">
            <h2>{copy.workflowTitle}</h2>
            <p>{copy.workflowSubtitle}</p>
          </div>
          <div className="mkt-grid">
            {copy.workflow.map(item => (
              <article className="mkt-card" key={item.step}>
                <span className="mkt-step-num">{item.step}</span>
                <h3>{item.title}</h3>
                <p>{item.description}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-section-head">
            <h2>{copy.faqTitle}</h2>
          </div>
          <div className="mkt-faq">
            {copy.faq.map(item => (
              <details key={item.q}>
                <summary>{item.q}</summary>
                <p>{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-banner">
            <h2>{copy.ctaBanner.title}</h2>
            <p>{copy.ctaBanner.subtitle}</p>
            <div className="mkt-actions">
              <a className="mkt-btn mkt-btn-primary" href={`/waitlist?source=landing&lang=${locale}`}>
                <span>{copy.ctaBanner.primary}</span>
              </a>
              <a className="mkt-btn" href={studioHref}>
                {copy.ctaBanner.secondary}
              </a>
            </div>
          </div>
        </div>
      </section>
    </MarketingLayout>
  )
}
