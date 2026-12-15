import { createFileRoute } from '@tanstack/react-router'
import { languageNames, type Locale } from '../i18n'
import { loadBlogPosts } from '../marketing/content'
import { MarketingLayout, useMarketingLocale } from '../marketing/MarketingLayout'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

const posts = loadBlogPosts()

function languageBadge(lang: string): string {
  return Object.hasOwn(languageNames, lang) ? languageNames[lang as Locale] : lang.toUpperCase()
}

export const Route = createFileRoute('/blog/')({
  head: () => buildHeadMeta({
    title: `Blog · ${siteSeo.siteName || 'Launch Studio'}`,
    description: 'Markdown-powered product updates, guides, and engineering notes.',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/blog',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: BlogIndexPage,
})

function BlogIndexPage() {
  const { locale, chooseLocale, copy } = useMarketingLocale()
  const suffix = `?lang=${locale}`
  const orderedPosts = [...posts].sort((a, b) => {
    const aMatch = a.lang === locale ? 0 : 1
    const bMatch = b.lang === locale ? 0 : 1
    if (aMatch !== bMatch) return aMatch - bMatch
    return b.date.localeCompare(a.date)
  })
  const hasForeignSamples = orderedPosts.some(post => post.lang !== locale)

  return (
    <MarketingLayout active="blog" locale={locale} chooseLocale={chooseLocale} copy={copy}>
      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-section-head">
            <h1>{copy.blog.title}</h1>
            <p>{copy.blog.subtitle}</p>
            {hasForeignSamples && (
              <p className="mkt-status" style={{ opacity: 0.72, marginTop: '0.5rem' }}>
                {copy.blog.sampleLanguageHint}
              </p>
            )}
          </div>
          <div className="mkt-grid">
            {orderedPosts.map(post => (
              <article className="mkt-card" key={post.slug} lang={post.lang}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                  <span className="mkt-step-num">{post.date} · {post.readingTime}</span>
                  <span className="mkt-pill" title={`${copy.blog.languageLabel}: ${languageBadge(post.lang)}`}>
                    {languageBadge(post.lang)}
                  </span>
                </div>
                <h3>{post.title}</h3>
                <p>{post.summary}</p>
                <a className="mkt-btn" style={{ alignSelf: 'flex-start', marginTop: 'auto' }} href={`/blog/${post.slug}${suffix}`}>
                  {copy.blog.readMore}
                </a>
              </article>
            ))}
          </div>
        </div>
      </section>
    </MarketingLayout>
  )
}
