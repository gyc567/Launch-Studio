import { useEffect, useState, type ReactNode } from 'react'
import { initAnalytics } from '../analytics'
import { languageNames, type Locale } from '../i18n'
import { initialLocale, supportedLanguage } from '../studio/locale'
import { siteSeo } from '../studio/site'
import { marketingCopy, type MarketingCopy } from './i18n'
import './marketing.css'

const commerceModules = import.meta.glob('../commerce/navigation.tsx', { eager: true })
export const hasCommerceModule = Object.keys(commerceModules).length > 0
export const defaultStudioPath = '/studio'

export function normalizeStudioPath(path?: string): string {
  if (!path) return defaultStudioPath
  const trimmed = path.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return defaultStudioPath
  return trimmed
}

export function useMarketingLocale() {
  const [locale, setLocale] = useState<Locale>(initialLocale)

  useEffect(() => {
    try {
      const requested = supportedLanguage(new URLSearchParams(location.search).get('lang'))
      const preferred = requested ?? supportedLanguage(window.localStorage.getItem('starter.language'))
      if (preferred) setLocale(preferred)
    } catch { /* Optional browser preference. */ }
  }, [])

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  function chooseLocale(next: Locale) {
    setLocale(next)
    const url = new URL(location.href)
    url.searchParams.set('lang', next)
    history.replaceState(history.state, '', url)
    try {
      window.localStorage.setItem('starter.language', next)
    } catch { /* Optional browser preference. */ }
  }

  return { locale, chooseLocale, copy: marketingCopy(locale) }
}

export function MarketingLayout({
  active,
  locale,
  chooseLocale,
  copy,
  studioPath = defaultStudioPath,
  children,
}: {
  active: 'landing' | 'pricing' | 'blog' | 'changelog' | 'waitlist'
  locale: Locale
  chooseLocale: (next: Locale) => void
  copy: MarketingCopy
  studioPath?: string
  children: ReactNode
}) {
  const suffix = `?lang=${locale}`
  const brandName = siteSeo.siteName || 'Launch Studio'
  const studioHref = normalizeStudioPath(studioPath) + suffix

  useEffect(() => {
    const controller = new AbortController()
    void initAnalytics({ signal: controller.signal })
    return () => controller.abort()
  }, [])

  return (
    <div className="mkt-page">
      <header className="mkt-header">
        <div className="mkt-container mkt-header-inner">
          <a className="mkt-brand" href={`/landing${suffix}`}>{brandName}</a>
          <nav className="mkt-nav" aria-label="Marketing navigation">
            <a href={`/landing${suffix}`} aria-current={active === 'landing' ? 'page' : undefined}>{copy.nav.landing}</a>
            <a href={`/pricing${suffix}`} aria-current={active === 'pricing' ? 'page' : undefined}>{copy.nav.pricing}</a>
            <a href={`/blog${suffix}`} aria-current={active === 'blog' ? 'page' : undefined}>{copy.nav.blog}</a>
            <a href={`/changelog${suffix}`} aria-current={active === 'changelog' ? 'page' : undefined}>{copy.nav.changelog}</a>
            <a href={`/waitlist${suffix}`} aria-current={active === 'waitlist' ? 'page' : undefined}>{copy.nav.waitlist}</a>
          </nav>
          <div className="mkt-header-actions">
            <select
              aria-label="Language"
              value={locale}
              onChange={event => chooseLocale(event.target.value as Locale)}
            >
              {Object.entries(languageNames).map(([code, label]) => (
                <option key={code} value={code}>{label}</option>
              ))}
            </select>
            {hasCommerceModule && (
              <a className="mkt-btn" href={`/account${suffix}`}>{copy.nav.account}</a>
            )}
            <a className="mkt-btn mkt-btn-primary" href={studioHref}>
              <span>{copy.nav.studio}</span>
            </a>
          </div>
        </div>
      </header>

      <main className="mkt-main">{children}</main>

      <footer className="mkt-footer">
        <div className="mkt-container mkt-footer-inner">
          <span>{copy.footer.tagline}</span>
          <nav className="mkt-nav" aria-label="Legal links">
            <a href={`/privacy${suffix}`}>{copy.footer.privacy}</a>
            <a href={`/terms${suffix}`}>{copy.footer.terms}</a>
            <a href={`/refund${suffix}`}>{copy.footer.refund}</a>
          </nav>
        </div>
      </footer>
    </div>
  )
}
