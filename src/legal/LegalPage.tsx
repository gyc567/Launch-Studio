import { useEffect, useState } from 'react'
import { languageNames, type Locale } from '../i18n'
import { initialLocale, supportedLanguage } from '../studio/locale'
import { getLegalDocument, legalUi, type LegalDocumentKind } from './content'
import './legal.css'

export function LegalPage({ kind }: { kind: LegalDocumentKind }) {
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

  const ui = legalUi[locale]
  const doc = getLegalDocument(locale, kind)
  const suffix = `?lang=${locale}`

  return (
    <div className="legal-shell">
      <header className="legal-header">
        <nav className="legal-nav" aria-label="Legal navigation">
          <a href={'/' + suffix}>{ui.home}</a>
          <a href={'/privacy' + suffix} aria-current={kind === 'privacy' ? 'page' : undefined}>{ui.privacy}</a>
          <a href={'/terms' + suffix} aria-current={kind === 'terms' ? 'page' : undefined}>{ui.terms}</a>
          <a href={'/refund' + suffix} aria-current={kind === 'refund' ? 'page' : undefined}>{ui.refund}</a>
        </nav>
        <label>
          <span className="sr-only">Language</span>
          <select aria-label="Language" value={locale} onChange={event => chooseLocale(event.target.value as Locale)}>
            {Object.entries(languageNames).map(([code, label]) => (
              <option key={code} value={code}>{label}</option>
            ))}
          </select>
        </label>
      </header>

      <main className="legal-article">
        <span className="legal-badge">{ui.badge}</span>
        <h1>{doc.title}</h1>
        <p className="legal-meta">{doc.subtitle} · {doc.effectiveLabel}</p>
        <aside className="legal-notice" role="note">{doc.templateNotice}</aside>
        {doc.sections.map(section => (
          <section className="legal-section" key={section.heading}>
            <h2>{section.heading}</h2>
            {section.paragraphs.map(paragraph => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </section>
        ))}
      </main>

      <footer className="legal-footer">
        <span>{ui.footerHint}</span>
        <nav className="legal-nav" aria-label="Footer legal links">
          <a href={'/privacy' + suffix}>{ui.privacy}</a>
          <a href={'/terms' + suffix}>{ui.terms}</a>
          <a href={'/refund' + suffix}>{ui.refund}</a>
        </nav>
      </footer>
    </div>
  )
}
