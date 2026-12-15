import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { startAnalytics } from '../analytics'
import { installed } from '../features'
import { languageNames, translations, type Locale } from '../i18n'
import { MediaStudio } from '../media/MediaStudio'
import { mediaKinds, type MediaConfig, type MediaKind } from '../media/contracts'
import { buildHeadMeta } from '../seo'
import { labels } from '../studio/liveWords'
import { officialDemo, siteSeo, testProtection } from '../studio/site'
import { Brand, Language } from '../studio/ui'

export const Route = createFileRoute('/media')({
  head: () => buildHeadMeta({
    title: `Media Studio · ${siteSeo.siteName || 'Launch Studio'}`,
    description: siteSeo.description,
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/media',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: LiveMedia,
})

const installedKinds = mediaKinds.filter(installed)

// Existing projects can add media without replacing a customized home route.
function LiveMedia() {
  const [analytics, setAnalytics] = useState<string>()
  const [config, setConfig] = useState<MediaConfig | null>()
  const [kind, setKind] = useState<MediaKind>(installedKinds[0] ?? 'launch-assistant')
  const [locale, setLocale] = useState<Locale>('en')
  const text = translations[locale]
  const names = { 'launch-assistant': text.workspace, image: text.image, video: text.video, tts: text.voice, 'agent-api': text.agent }

  useEffect(() => {
    if (officialDemo) {
      location.replace('/#studio')
      return
    }
    try {
      const value = new URLSearchParams(location.search).get('lang') || localStorage.getItem('starter.language') || navigator.language.split('-')[0]
      if (Object.hasOwn(languageNames, value)) setLocale(value as Locale)
    } catch { /* Optional. */ }
    const stop = new AbortController()
    fetch('/api/config', { signal: stop.signal }).then(response => response.ok ? response.json() : null)
      .then(value => {
        if (stop.signal.aborted) return
        setConfig(value?.media ?? null)
        if (value?.analytics && sessionStorage.getItem('starter.analyticsSkipped') !== 'true') {
          startAnalytics(value.analytics)
          setAnalytics(value.analytics.siteKey)
        }
      }).catch(() => { if (!stop.signal.aborted) setConfig(null) })
    return () => stop.abort()
  }, [])

  useEffect(() => { document.documentElement.lang = locale }, [locale])
  return <>
    <header className="homebar">
      <Brand official={officialDemo} />
      <Language locale={locale} change={value => {
        setLocale(value)
        try { localStorage.setItem('starter.language', value) } catch { /* Optional. */ }
      }} />
    </header>
    <main className="main-content">
      {!officialDemo && config?.requested && installedKinds.length ? <>
        {!config.ownerFirstRun && <nav className="mode-nav" aria-label={text.examples}>
          {installedKinds.map(name => <button key={name} type="button" aria-pressed={name === kind}
            onClick={() => setKind(name)}>{names[name]}</button>)}
        </nav>}
        <MediaStudio config={config} kind={config.ownerFirstRun ? 'launch-assistant' : kind} locale={locale} analytics={analytics} />
      </> : <p role="status">{config === undefined ? labels[locale].loading : labels[locale].closed}</p>}
    </main>
  </>
}
