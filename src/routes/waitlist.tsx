import { createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { recordWaitlistSignup } from '../analytics'
import { MarketingLayout, useMarketingLocale } from '../marketing/MarketingLayout'
import { normalizeEmail, normalizeWaitlistSource } from '../marketing/waitlist-api'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/waitlist')({
  head: () => buildHeadMeta({
    title: `Waitlist · ${siteSeo.siteName || 'Launch Studio'}`,
    description: 'Join the waitlist and receive product launch updates.',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/waitlist',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: WaitlistPage,
})

function WaitlistPage() {
  const { locale, chooseLocale, copy } = useMarketingLocale()
  const [email, setEmail] = useState('')
  const [company, setCompany] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [previewNotice, setPreviewNotice] = useState<string | null>(null)
  const [isError, setIsError] = useState(false)
  const w = copy.waitlist
  const suffix = `?lang=${locale}`

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (!email.trim() || busy) return
    const normalizedEmail = normalizeEmail(email)
    if (!normalizedEmail) {
      setIsError(true)
      setPreviewNotice(null)
      setMessage(w.invalidEmail)
      return
    }
    setBusy(true)
    setMessage(null)
    setPreviewNotice(null)
    setIsError(false)
    try {
      const params = new URLSearchParams(location.search)
      const source = normalizeWaitlistSource(params.get('plan') || params.get('source'))
      const response = await fetch('/api/marketing/waitlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: normalizedEmail,
          company,
          source,
          locale,
        }),
      })
      const data = await response.json().catch(() => null) as {
        ok?: boolean
        status?: string
        source?: string
        storage?: 'd1' | 'memory_preview'
        error?: string
      } | null
      if (response.status === 429) {
        setIsError(true)
        setMessage(w.rateLimited)
        return
      }
      if (response.status === 400 && data?.error === 'invalid_email') {
        setIsError(true)
        setMessage(w.invalidEmail)
        return
      }
      if (response.status === 503 && data?.error === 'waitlist_storage_unconfigured') {
        setIsError(true)
        setMessage(w.storageUnconfigured)
        return
      }
      if (response.status === 503 && data?.error === 'waitlist_storage_unavailable') {
        setIsError(true)
        setMessage(w.storageUnavailable)
        return
      }
      if (!response.ok || !data?.ok) {
        setIsError(true)
        setMessage(w.genericError)
        return
      }
      if (data.storage === 'memory_preview') {
        setPreviewNotice(w.memoryPreviewNotice)
      }
      if (data.status === 'already_subscribed') {
        setMessage(w.duplicate)
      } else if (data.status === 'subscribed') {
        setMessage(w.success)
        setEmail('')
        const recordedSource = normalizeWaitlistSource(data.source ?? source)
        // Emit privacy-safe conversion signal only after confirmed persistence and owner authorization.
        recordWaitlistSignup(recordedSource)
      } else {
        setIsError(true)
        setMessage(w.genericError)
      }
    } catch {
      setIsError(true)
      setMessage(w.genericError)
    } finally {
      setBusy(false)
    }
  }

  return (
    <MarketingLayout active="waitlist" locale={locale} chooseLocale={chooseLocale} copy={copy}>
      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-waitlist-card">
            <h1>{w.title}</h1>
            <p style={{ opacity: 0.78, lineHeight: 1.6 }}>{w.subtitle}</p>
            <form className="mkt-waitlist-form" onSubmit={onSubmit} noValidate>
              <label htmlFor="waitlist-email">{w.emailLabel}</label>
              <input
                id="waitlist-email"
                type="email"
                required
                autoComplete="email"
                placeholder={w.emailPlaceholder}
                value={email}
                disabled={busy}
                onChange={event => setEmail(event.target.value)}
              />
              <div className="mkt-honeypot" aria-hidden="true">
                <label htmlFor="waitlist-company">Company</label>
                <input
                  id="waitlist-company"
                  type="text"
                  tabIndex={-1}
                  autoComplete="off"
                  value={company}
                  onChange={event => setCompany(event.target.value)}
                />
              </div>
              <button className="mkt-btn mkt-btn-primary" type="submit" disabled={busy || !email.trim()}>
                <span>{busy ? w.submitting : w.submit}</span>
              </button>
            </form>
            {message && (
              <p className="mkt-status" role={isError ? 'alert' : 'status'}>
                {message}
              </p>
            )}
            {previewNotice && (
              <p className="mkt-status" role="status" style={{ opacity: 0.78 }}>
                {previewNotice}
              </p>
            )}
            <p className="mkt-status" style={{ opacity: 0.7 }}>
              {w.privacyLead}
              <a href={`/privacy${suffix}`}>{w.privacyLink}</a>.
            </p>
          </div>
        </div>
      </section>
    </MarketingLayout>
  )
}
