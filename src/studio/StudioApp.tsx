import { useEffect, useRef, useState, type FormEvent } from 'react'
import { recordDownload, recordSample, startAnalytics } from '../analytics'
import { assets, modes, type Asset, type StudioConfig, type StudioMode, type StudioResult } from '../catalog'
import { installed } from '../features'
import { translations, type Locale, type Messages } from '../i18n'
import { MediaStudio } from '../media/MediaStudio'
import { ownerCopy } from '../media/owner-copy'
import { ClipPanel } from './ClipPanel'
import { labels as liveCopy } from './liveWords'
import { TrendLab } from './TrendLab'
import { initialLocale, supportedLanguage } from './locale'
import { Preview } from './Preview'
import { officialDemo, officialLaunchLink } from './site'
import { Brand, Dialog, Icon, ImportBrief, Language } from './ui'
import { StartLinks, Wish } from './Wish'
import { growth, ownerLogin, words } from './words'

const available = modes.filter(installed)
const tabKey = { 'launch-assistant': 'workspace', image: 'image', video: 'video', tts: 'voice', 'agent-api': 'agent' } as const

/**
 * 是否显示 A7s 相关的引导入口（顶部「Connect A7s.ai」、侧栏行为分析预览、底部分析卡片）。
 * 本项目已接入 A7s.ai，页面上不该再引导用户去连接或看演示 —— 默认关掉。
 */
const SHOW_A7S_LINKS = false
const assetKeys = { bundle: 'bundle', copy: 'copy', image: 'image', voice: 'voice', captions: 'captions', film: 'film', clean: 'clean' } as const

async function readConfig() {
  const response = await fetch('/api/config')
  if (!response.ok) throw new Error('Config unavailable')
  return response.json() as Promise<StudioConfig>
}

export function StudioApp() {
  const [interactive, setInteractive] = useState(false)
  const [growthRequested, setGrowthRequested] = useState(false)
  const [studio, setStudio] = useState(!officialDemo)
  const [collapsed, setCollapsed] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [recent, setRecent] = useState<{ result: StudioResult; kind: StudioMode; intro: string }[]>([])
  const [showSample, setShowSample] = useState(false)
  const [locale, setLocale] = useState<Locale>(initialLocale)
  const [kind, setKind] = useState<StudioMode>(available[0] ?? 'launch-assistant')
  const [clipMode, setClipMode] = useState(false)
  const [trendMode, setTrendMode] = useState(false)
  const [intro, setIntro] = useState('')
  const [code, setCode] = useState('')
  const [config, setConfig] = useState<StudioConfig | null>(null)
  const [current, setCurrent] = useState<StudioResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [exporting, setExporting] = useState<Asset | null>(null)
  const [error, setError] = useState<keyof Messages | null>(null)
  const [status, setStatus] = useState<keyof Messages | null>(null)
  const [exportStatus, setExportStatus] = useState<'downloaded' | 'downloadError' | 'downloadCanceled' | null>(null)
  const [skipAnalytics, setSkipAnalytics] = useState(false)
  const reported = useRef(new Set<string>())
  const reportedSamples = useRef(new Set<string>())
  const generating = useRef(false)
  const downloadInFlight = useRef<AbortController | null>(null)
  const text = translations[locale]
  const introInput = useRef<HTMLTextAreaElement>(null)
  const ui = words[locale]
  const hasLive = Boolean(!officialDemo && config?.media?.requested)
  const ownerMedia = config?.media?.ownerFirstRun === true
  const live = hasLive && !showSample && (!ownerMedia || kind === 'launch-assistant')
  const locked = Boolean(busy || exporting)
  const allowTools = Boolean(config?.signedIn && (!officialDemo ||
    (config.protected && config.access === 'code' && config.mode === 'demo' && !config.media?.requested)))
  const growthAvailable = officialLaunchLink && installed('a7s')
  const home = officialDemo && !(studio && allowTools)
  const resultArea = useRef<HTMLElement>(null)
  const configRequest = useRef(0)
  const sessionEpoch = useRef(0)

  function discard() {
    sessionEpoch.current++
    downloadInFlight.current?.abort()
    setRecent([])
    setCurrent(null)
    setIntro('')
    setCode('')
    setStatus(null)
    setExportStatus(null)
    setDrawer(false)
    reported.current.clear()
    reportedSamples.current.clear()
  }

  async function refresh() {
    const id = ++configRequest.current
    try {
      const settings = await readConfig()
      if (id !== configRequest.current) return
      if (!settings.signedIn) discard()
      setConfig(settings)
    } catch {
      if (id !== configRequest.current) return
      setConfig(null)
      discard()
      setError('error')
    }
  }

  function enter() {
    if (!config && error) void refresh()
    location.hash = 'studio'
    setStudio(true)
  }

  function leave() {
    setGrowthRequested(false)
    setStudio(false)
    setCode('')
    setError(null)
    history.replaceState(null, '', location.pathname + location.search)
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only browser initialization
  useEffect(() => {
    try {
      const requested = supportedLanguage(new URLSearchParams(location.search).get('lang'))
      const preferred = requested ?? supportedLanguage(window.localStorage.getItem('starter.language'))
      if (preferred) setLocale(preferred)
      setSkipAnalytics(window.sessionStorage.getItem('starter.analyticsSkipped') === 'true')
    } catch { /* Optional preference. */ }
    setShowSample(new URLSearchParams(location.search).get('sample') === '1')
    setInteractive(true)
    void refresh()
    const navigate = () => {
      if (officialDemo) setStudio(location.hash === '#studio')
      setCode('')
      if (location.hash !== '#studio') setError(null)
      setDrawer(false)
    }
    const resume = () => { if (document.visibilityState === 'visible') void refresh() }
    const wide = matchMedia('(min-width: 861px)')
    const resize = () => { if (wide.matches) setDrawer(false) }
    navigate()
    window.addEventListener('hashchange', navigate)
    document.addEventListener('visibilitychange', resume)
    wide.addEventListener('change', resize)
    return () => {
      configRequest.current++
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('hashchange', navigate)
      wide.removeEventListener('change', resize)
    }
  }, [])

  useEffect(() => {
    if (current) resultArea.current?.focus()
  }, [current])

  useEffect(() => { document.documentElement.lang = locale }, [locale])

  useEffect(() => {
    if (growthAvailable && growthRequested && allowTools) {
      window.location.assign(`/analytics-preview?lang=${locale}`)
    }
  }, [growthAvailable, growthRequested, allowTools, locale])
  useEffect(() => () => downloadInFlight.current?.abort(), [])

  useEffect(() => {
    if (config?.analytics && !skipAnalytics) startAnalytics(config.analytics)
  }, [config?.analytics, skipAnalytics])

  function changeKind(next: StudioMode) {
    setCurrent(null)
    setKind(next)
    setClipMode(false)
    setTrendMode(false)
    setError(null)
    setStatus(null)
    setExportStatus(null)
  }

  function openClip() {
    setCurrent(null)
    setClipMode(true)
    setTrendMode(false)
    setError(null)
    setStatus(null)
    setExportStatus(null)
  }

  function openTrend() {
    setCurrent(null)
    setClipMode(false)
    setTrendMode(true)
    setError(null)
    setStatus(null)
    setExportStatus(null)
  }

  async function login(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const response = await fetch('/api/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      })
      if (response.status === 401) setError('badCode')
      else if (!response.ok) setError('unavailable')
      else {
        setCode('')
        await refresh()
      }
    } catch { setError('error') }
    finally { setBusy(false) }
  }

  async function logout() {
    try {
      const response = await fetch('/api/session', { method: 'DELETE' })
      if (!response.ok) throw new Error('Logout failed')
      discard()
      if (officialDemo) leave()
      await refresh()
      setIntro('')
      changeKind(kind)
    } catch { setError('error') }
  }

  async function generate(event: FormEvent) {
    event.preventDefault()
    if (!allowTools || !intro.trim() || generating.current || exporting) return
    const epoch = sessionEpoch.current
    generating.current = true
    setBusy(true)
    setError(null)
    setStatus(null)
    setExportStatus(null)
    try {
      const response = await fetch('/api/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, intro }),
      })
      if (response.status === 401) await refresh()
      if (!response.ok) throw new Error('Generation failed')
      const result: StudioResult = await response.json()
      if (epoch !== sessionEpoch.current) return
      if (result.mode !== 'demo' || !result.id || !Array.isArray(result.assets)) throw new Error()
      setRecent(items => [{ result, intro, kind }, ...items].slice(0, 12))
      setCurrent(result)
      setStatus('ready')
      if (config?.analytics && !skipAnalytics && result.mode === 'demo' && result.id && !reportedSamples.current.has(result.id)) {
        reportedSamples.current.add(result.id)
        recordSample(kind)
      }
    } catch { setError('error') }
    finally { generating.current = false; setBusy(false) }
  }

  async function save(asset: Asset) {
    if (!current?.assets.includes(asset) || downloadInFlight.current) return
    const controller = new AbortController()
    downloadInFlight.current = controller
    setExporting(asset)
    setError(null)
    setExportStatus(null)
    try {
      const response = await fetch(`/api/assets/${asset}`, { signal: controller.signal })
      if (response.status === 401) await refresh()
      if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== assets[asset].type.split(';')[0]) {
        throw new Error('Invalid download response')
      }
      const file = await response.blob()
      controller.signal.throwIfAborted()
      const length = response.headers.get('Content-Length')
      const encoding = response.headers.get('Content-Encoding')
      if (!file.size || (length && (!encoding || encoding === 'identity') && file.size !== Number(length))) throw new Error('Incomplete response')
      const url = URL.createObjectURL(file)
      const link = document.createElement('a')
      link.href = url
      link.download = assets[asset].file
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
      if (config?.analytics && !skipAnalytics && !reported.current.has(`${current.id}/${asset}`)) {
        reported.current.add(`${current.id}/${asset}`)
        recordDownload(asset)
      }
      setExportStatus('downloaded')
    } catch { setExportStatus(controller.signal.aborted ? 'downloadCanceled' : 'downloadError') }
    finally {
      setExporting(null)
      downloadInFlight.current = null
    }
  }

  function chooseLocale(next: Locale) {
    setLocale(next)
    const url = new URL(location.href)
    if (url.searchParams.has('lang')) {
      url.searchParams.set('lang', next)
      history.replaceState(history.state, '', url)
    }
    try { window.localStorage.setItem('starter.language', next) } catch { /* Optional preference. */ }
  }

  const language = <Language locale={locale} change={chooseLocale} />
  const ownerEntry = !officialDemo && installed('a7s') && (config?.canAdmin === true || config?.adminSignIn === true)
    ? <a className="side-link" href={`/admin?lang=${locale}`}><Icon name="admin" />
        {config.canAdmin === true ? ui.admin : ownerLogin[locale]}
      </a> : null
  const signOut = config?.signedIn && config.access === 'code' &&
    <button type="button" className="text-button" disabled={locked} onClick={logout}>{text.signOut}</button>
  const loginPanel = <div className="login-panel">
    <h2>{text.login}</h2>
    {!config ? error ? <button type="button" className="chip" onClick={() => { setError(null); void refresh() }}>{ui.retry}</button>
      : <p role="status">{ui.loading}</p>
      : config.access === 'code' && (!officialDemo || config.protected && !config.media?.requested) ?
        <form onSubmit={login}>
          <p>{officialDemo ? ui.loginHint : text.unlock}</p>
          <label htmlFor="access-code">{text.code}</label>
          <input id="access-code" type="password" value={code} autoComplete="current-password"
            onChange={event => setCode(event.target.value)} maxLength={256} required />
          <button type="submit" className="primary" disabled={busy || !code.trim()}>{text.login}<Icon name="open" /></button>
        </form> : <p role="status">{text.unavailable}</p>}
    {error && <p role="alert" className="error">{text[error]}</p>}
  </div>

  if (home) return <>
    <header className="homebar">
      <Brand official />
      <StartLinks locale={locale} />
      {language}
      <button type="button" className="primary" disabled={!interactive} onClick={enter}>{allowTools ? text.workspace : text.login}</button>
    </header>
    <Wish locale={locale} enter={enter} interactive={interactive}
      openGrowth={growthAvailable ? () => setGrowthRequested(true) : undefined} />
    {(studio || growthRequested && !allowTools) && <Dialog locale={locale} title={text.login} close={leave}>{loginPanel}</Dialog>}
  </>

  function reset() {
    changeKind(kind)
    setIntro('')
    setDrawer(false)
    requestAnimationFrame(() => introInput.current?.focus())
  }
  const sidebar = <>
    <Brand official={officialDemo} />
    {officialDemo && <button type="button" className="side-link" onClick={leave} disabled={locked}><Icon name="open" />{ui.return}</button>}
    {live && <button type="button" className="side-link" onClick={() => { setDrawer(false); location.hash = 'tasks' }}>
      <Icon name="history" />{liveCopy[locale].current}
    </button>}
    {allowTools && !live && <button type="button" className="side-link new-task" onClick={reset} disabled={locked}>
      <Icon name="edit" />{ui.newTask}
    </button>}
    {SHOW_A7S_LINKS && installed('a7s') && config?.signedIn && <a className="side-link" href={`/analytics-preview?lang=${locale}`}>
      <Icon name="chart" />{growth[locale]}
    </a>}
    {ownerEntry}
    {ownerMedia && <a className="side-link" href={`/media?lang=${locale}`}><Icon name="edit" />{ownerCopy(locale).title}</a>}
    {allowTools && !live && <>
      <h2><Icon name="history" />{ui.recent}</h2>
      {recent.length === 0 && <p>{ui.empty}</p>}
      {recent.map(item => <button type="button" key={item.result.id} disabled={locked} className="side-link"
        aria-current={current?.id === item.result.id ? 'true' : undefined} onClick={() => {
          changeKind(item.kind)
          setIntro(item.intro)
          setCurrent(item.result)
          setStatus('ready')
          setDrawer(false)
        }}><Icon name={item.kind} /><span>{item.intro}</span></button>)}
    </>}
  </>
  return <div className={`studio${collapsed || !allowTools && !live ? ' compact' : ''}`}>
    {(allowTools || live) && !collapsed && !drawer && <aside className="sidebar">{sidebar}</aside>}
    {drawer && <Dialog drawer close={() => setDrawer(false)} locale={locale} title={ui.menu}>{sidebar}</Dialog>}
    <div className="desk">
      <header className="topbar">
        {allowTools || live ? <>
          <button type="button" className="icon-btn desktop-menu" onClick={() => setCollapsed(!collapsed)}
            aria-label={ui.menu} aria-expanded={!collapsed}><Icon name="panel" /></button>
          <button type="button" className="icon-btn mobile-menu" onClick={() => setDrawer(true)}
            aria-label={ui.menu} aria-expanded={drawer}><Icon name="menu" /></button>
          <span className="mode-label">{live ? ui.live : text.tag}</span>
        </> : <Brand official={officialDemo} />}
        <div id="account-tools" />
        {SHOW_A7S_LINKS && installed('a7s') && config?.ownerSetup && !officialDemo &&
          <a className="text-button owner-link" href={`/starter-owner?lang=${locale}`}>{text.analytics}</a>}
        {language}{signOut}
      </header>
      <main className={`main-content${current && !live ? ' has-result' : ''}`}>
        {!available.length ? <section className="hero"><h1>{text.blankTitle}</h1><p>{text.blankHint}</p></section>
          : !allowTools && !live ? <>
            <section className="hero"><h1>{text[tabKey[kind]]}</h1></section>
            {hasLive && <button type="button" className="text-button media-toggle" onClick={() => setShowSample(false)}>{ui.backToLive}</button>}
            {loginPanel}
            {ownerEntry && <div className="owner-login">{ownerEntry}</div>}
          </> : <>
            <section className="hero">
              <h1>{trendMode ? text.trend : clipMode ? text.clip : kind === 'launch-assistant' ? <>{text.title}{text.accent && ` ${text.accent}`}</> : text[tabKey[kind]]}</h1>
              {trendMode ? <p>{text.trendTagline}</p> : clipMode ? <p>{text.clipTagline}</p> : kind === 'launch-assistant' && <p>{text.subtitle}</p>}
            </section>
            <div className="mode-tabs">
              <nav className="mode-nav" aria-label={text.examples}>
                {available.map(mode => <button type="button" key={mode} onClick={() => changeKind(mode)}
                  disabled={locked} aria-pressed={kind === mode && !clipMode && !trendMode}><Icon name={mode} />{text[tabKey[mode]]}</button>)}
              </nav>
              <button type="button" className="mode-tab" onClick={openClip} disabled={locked} aria-pressed={clipMode}>
                <Icon name="scissors" />{text.clip}
              </button>
              <button type="button" className="mode-tab" onClick={openTrend} disabled={locked} aria-pressed={trendMode}>
                <Icon name="chart" />{text.trend}
              </button>
            </div>
            {hasLive && <button type="button" className="text-button media-toggle" disabled={locked}
              onClick={() => { if (ownerMedia && !live) setKind('launch-assistant'); setShowSample(live) }}>{live ? ui.tryDemo : ui.backToLive}</button>}
            {hasLive && config?.media && <div hidden={!live}>
              <MediaStudio config={config.media} kind={kind} locale={locale} analytics={skipAnalytics ? undefined : config.analytics?.siteKey} />
            </div>}
            {!live && (trendMode
              ? <TrendLab locale={locale} locked={locked} showSubscribe={config?.showSubscribe !== false} />
              : clipMode
                ? <ClipPanel locale={locale} locked={locked} showSubscribe={config?.showSubscribe !== false} />
                : <>
              <form className="composer" onSubmit={generate}>
                <label htmlFor="brief">{text.brief}</label>
                <textarea ref={introInput} id="brief" value={intro} onChange={event => setIntro(event.target.value)}
                  onKeyDown={event => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing)
                      event.currentTarget.form?.requestSubmit()
                  }} maxLength={500} required placeholder={text.placeholder} disabled={busy} rows={3} />
                <div className="tools">
                  <ImportBrief locale={locale} limit={500} disabled={busy}
                    change={value => { setIntro(value); introInput.current?.focus() }} />
                  <button type="button" className="text-button" disabled={busy}
                    onClick={() => { setIntro(text.samplePrompt); introInput.current?.focus() }}>{text.useExample}</button>
                  <span className="count">{intro.length} / 500</span>
                  <button type="submit" className="primary" disabled={locked || !intro.trim()} aria-busy={busy}>
                    {busy ? text.generating : text.generate}<Icon name="send" />
                  </button>
                </div>
              </form>
              <p className="sample-notice">{text.sampleNotice} {ui.noCost}</p>
              {error && <p role="alert" className="error">{text[error]}</p>}
              {current && <section className="result" aria-label={text.preview} ref={resultArea} tabIndex={-1}>
                <div className="result-top">
                  <span role="status"><Icon name="tick" />{status && text[status]}</span>
                  <button type="button" className="text-button" disabled={locked} onClick={() => changeKind(kind)}>{text.clear}</button>
                </div>
                <div className="media"><Preview key={current.id} kind={kind} text={text}
                  guidePublic={Boolean(config?.agentGuidePublic && !hasLive)} /></div>
                <div className="result-top">
                  <h2>{text.sampleTitle} <small>{text.sample}</small></h2>
                  {current.assets.includes('bundle') && <button type="button" className="primary" disabled={locked}
                    aria-busy={exporting === 'bundle'} onClick={() => save('bundle')}>{text.bundle} <Icon name="download" /></button>}
                </div>
                <div className="asset-grid">
                  {current.assets.filter(asset => asset !== 'bundle').map(asset => <button type="button" key={asset}
                    aria-label={`${text.download} ${text[assetKeys[asset]]}`} disabled={locked} aria-busy={exporting === asset}
                    onClick={() => save(asset)}>{text[assetKeys[asset]]} <Icon name="download" /></button>)}
                </div>
                <div className="download-feedback">
                  <p role="status">{exporting ? text.downloading : exportStatus && exportStatus !== 'downloadError' ? text[exportStatus] : null}</p>
                  {exporting && <button type="button" className="text-button" onClick={() => downloadInFlight.current?.abort()}>
                    {text.cancelDownload}
                  </button>}
                  {exportStatus === 'downloadError' && <p className="error" role="alert">{text.downloadError}</p>}
                </div>
              </section>}
              {SHOW_A7S_LINKS && current && installed('a7s') && !officialDemo && config?.ownerSetup && !config.analytics && !skipAnalytics &&
                <aside className="analytics-card">
                  <h2>{text.analytics} <small>{text.optional}</small></h2><p>{text.analyticsHint}</p>
                  <a href={`/starter-owner?lang=${locale}`}>{text.connect} ↗</a>
                  <button type="button" className="text-button" onClick={() => {
                    setSkipAnalytics(true)
                    try { window.sessionStorage.setItem('starter.analyticsSkipped', 'true') } catch { /* Optional preference. */ }
                  }}>{text.skip}</button>
                </aside>}
            </>)}
          </>}
      </main>
    </div>
  </div>
}
