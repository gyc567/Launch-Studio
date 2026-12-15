import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { intervalLabel, locale, locales, messages } from '../commerce/messages.ts'
import { AccountSlot, hasFiles, hasKeys } from '../commerce/account-slot.tsx'
import { announceChange, monitorSpace, onOtherTabChange, viewKey } from '../commerce/account-events.ts'
import { destination } from '../commerce/return.ts'
import { resolveRequestedSku } from '../commerce/offer-selection.ts'
import { settingsCopy } from '../commerce/settings-copy.ts'
import type { Preferences, Settings } from '../commerce/settings.ts'
import type { Charge, OrderSummary } from '../commerce/order-history.ts'
import { OrderCard } from '../commerce/order-card.tsx'
import { TurnstileWidget } from '../components/TurnstileWidget.tsx'
import '../commerce/account.css'

export const Route = createFileRoute('/account')({ component: Account })
declare const __OFFICIAL_DEMO__: boolean
declare const __SITE_SEO__: { siteName?: string; title?: string } | undefined
const official = typeof __OFFICIAL_DEMO__ !== 'undefined' && __OFFICIAL_DEMO__
const siteBrand = typeof __SITE_SEO__ !== 'undefined' ? (__SITE_SEO__?.siteName || __SITE_SEO__?.title || '').trim() : ''

type Language = ReturnType<typeof locale>
type Service = { status: 'local' | 'ready' | 'setup' | 'protected_demo'; canEmail?: boolean; canGoogle?: boolean; canPassword?: boolean; turnstileSiteKey?: string }
type Space = { id: string; kind: 'personal' | 'team'; role: 'owner' | 'member' }
type AccountState = Omit<Space, 'id'> & {
  accountId: string; scopeVersion: number; session?: string; teams: boolean; agent: boolean; files?: boolean; accounts: Space[]; settings?: Settings
}
type Access = { units: number; features: string[]; subscriptions: string[] }
type Billing = {
  orders: OrderSummary[]
  products: {
    sku: string; amount: number; currency: string; available: boolean; kind: 'pack' | 'subscription' | 'feature'
    units: number; interval?: string; display?: Record<string, { name: string; description?: string }>
  }[]
}
type Member = { id: string; role: string }
type Dashboard = { space: AccountState; access: Access; billing: Billing; memberRows: Member[] }
type Options = { form?: object; scope?: string; signal?: AbortSignal; session?: string }
type Notice = keyof typeof messages.en
type BannerKey =
  | 'emailVerifiedDone'
  | 'emailVerifyInvalid'
  | 'emailVerifySignInFirst'
  | 'verificationSent'
  | 'linkMismatch'
  | 'linkConflict'
  | 'linkEmailUnverified'
  | 'linkSuccess'
  | 'deleteTeamFirst'

function isBlockingSubscription(order: OrderSummary): boolean {
  if (order.kind !== 'subscription') return false
  if (order.subscriptionStatus === 'ended') return false
  return order.status === 'paid' || order.subscriptionStatus !== null
}

function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), number => number.toString(16).padStart(2, '0')).join('')
}

async function api<T>(path: string, config: Options = {}) {
  const result = await fetch('/api/commerce/' + path, {
    method: config.form ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      ...(config.form ? { 'Content-Type': 'application/json' } : {}),
      ...(config.scope ? { 'X-Account-Scope': config.scope } : {}),
      ...(config.session ? { 'X-Account-Session': config.session } : {}),
    },
    body: config.form ? JSON.stringify(config.form) : undefined,
    signal: config.signal, cache: 'no-store',
  })
  const value = await result.json()
  config.signal?.throwIfAborted()
  if (!result.ok) throw new Error(value.error)
  return value as T
}

function noticeFor(error: unknown): Notice {
  const code = error instanceof Error ? error.message : ''
  return code === 'invalid_link' ? 'invalid' : ['scope_changed', 'sign_in_required'].includes(code) ? 'changed'
    : code === 'checkout_pending' ? 'pending' : code === 'commerce_unavailable' || code === 'mail_unavailable' ? 'unavailable' : 'error'
}

function Account() {
  const [language, setLanguage] = useState<Language>('en')
  const [service, setService] = useState<Service>()
  const [dashboard, setDashboard] = useState<Dashboard>()
  const [login, setLogin] = useState('')
  const [resetToken, setResetToken] = useState('')
  const [verifyToken, setVerifyToken] = useState('')
  const [pendingInvite, setPendingInvite] = useState('')
  const [requestedSku, setRequestedSku] = useState('')
  const [passwordMode, setPasswordMode] = useState<'login' | 'register' | 'forgot'>('login')
  const [emailTurnstileToken, setEmailTurnstileToken] = useState('')
  const [emailTurnstileReset, setEmailTurnstileReset] = useState(0)
  const [passwordTurnstileToken, setPasswordTurnstileToken] = useState('')
  const [passwordTurnstileReset, setPasswordTurnstileReset] = useState(0)
  const [notice, setNotice] = useState<Notice>()
  const [banner, setBanner] = useState<BannerKey>()
  const [checking, setChecking] = useState(true)
  const [busy, setBusy] = useState(false)
  const focused = useRef<AbortController | null>(null)
  const copy = messages[language]
  const words = settingsCopy[language]

  async function refresh(message?: Notice) {
    focused.current?.abort()
    const controller = new AbortController()
    focused.current = controller
    const signal = controller.signal
    setBusy(false)
    setChecking(true)
    setDashboard(undefined)
    setService(undefined)
    setNotice(message)
    try {
      const readiness = official ? { status: 'protected_demo' as const } : await api<Service>('status', { signal })
      if (signal.aborted) return
      setService(readiness)
      if (readiness.status === 'setup' || readiness.status === 'protected_demo') return
      const space = await api<AccountState>('account?settings=1', { signal })
      const options = { signal, scope: space.accountId + ':' + space.scopeVersion, session: space.session }
      const [access, billing, memberRows] = await Promise.all([
        api<Access>('entitlements', options), api<Billing>('billing', options),
        space.kind === 'team' && space.role === 'owner' ? api<Member[]>('members', options) : Promise.resolve([]),
      ])
      if (!signal.aborted) setDashboard({ space, access, billing, memberRows })
    } catch (error) {
      if (!signal.aborted && !(error instanceof Error && error.message === 'sign_in_required')) {
        setService(undefined)
        setNotice(noticeFor(error))
      }
    } finally {
      if (!signal.aborted) setChecking(false)
    }
  }

  function reset() {
    setLogin('')
    setEmailTurnstileToken('')
    setPasswordTurnstileToken('')
    setEmailTurnstileReset(value => value + 1)
    setPasswordTurnstileReset(value => value + 1)
    void refresh()
  }

  function switchPasswordMode(next: 'login' | 'register' | 'forgot') {
    setPasswordMode(next)
    setPasswordTurnstileToken('')
    setPasswordTurnstileReset(value => value + 1)
    setNotice(undefined)
  }

  const refreshRef = useRef(refresh)
  const resetRef = useRef(reset)
  refreshRef.current = refresh
  resetRef.current = reset

  const identity = dashboard && viewKey(dashboard.space)
  useEffect(() => {
    if (identity) return monitorSpace(identity, () => resetRef.current())
  }, [identity])

  useEffect(() => {
    if (!checking && dashboard && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView()
  }, [checking, dashboard])

  useEffect(() => {
    const url = new URL(location.href)
    let preferred = navigator.language
    try { preferred = localStorage.getItem('starter.language') || preferred } catch { /* Optional. */ }
    setLanguage(locale(url.searchParams.get('lang') ?? preferred))
    const hashParams = new URLSearchParams(url.hash.slice(1))
    const secret = hashParams.get('login')
    const resetCode = hashParams.get('reset')
    const verifyCode = hashParams.get('verify-email')
    const inviteParam = hashParams.get('invite')
    const skuParam = url.searchParams.get('sku')?.trim() ?? ''
    const result = url.searchParams.get('auth')
    if (skuParam) setRequestedSku(skuParam)
    if (secret) {
      setLogin(secret)
      url.hash = ''
    }
    if (resetCode) {
      setResetToken(resetCode)
      url.hash = ''
    }
    if (verifyCode) {
      setVerifyToken(verifyCode)
      url.hash = ''
    }
    if (inviteParam) {
      setPendingInvite(inviteParam)
      url.hash = '#teams'
    }
    if (secret || resetCode || verifyCode || inviteParam || result) {
      url.searchParams.delete('auth')
      history.replaceState(history.state, '', url.pathname + url.search + (inviteParam ? '#teams' : ''))
    }
    if (result === 'link_mismatch') setBanner('linkMismatch')
    else if (result === 'link_conflict') setBanner('linkConflict')
    else if (result === 'email_unverified') setBanner('linkEmailUnverified')
    else if (result === 'linked') setBanner('linkSuccess')
    if ((result === 'complete' || result === 'linked') && !official) {
      announceChange()
      const path = destination(url.searchParams.get('returnTo'))
      if (path === '/') {
        try { localStorage.setItem('starter.language', locale(url.searchParams.get('lang') ?? preferred)) } catch { /* Optional. */ }
        location.replace('/')
        return
      }
      if (path.includes('#')) history.replaceState(history.state, '', url.pathname + url.search + '#' + path.split('#')[1])
    }
    void refreshRef.current(result === 'failed' ? 'invalid' : undefined)
    const unsubscribe = onOtherTabChange(() => resetRef.current())
    const receiveLink = () => {
      const current = new URL(location.href)
      const params = new URLSearchParams(current.hash.slice(1))
      const code = params.get('login')
      const nextVerify = params.get('verify-email')
      const nextReset = params.get('reset')
      const nextInvite = params.get('invite')
      if ((!code && !nextVerify && !nextReset && !nextInvite) || official) return
      if (code) setLogin(code)
      if (nextVerify) setVerifyToken(nextVerify)
      if (nextReset) setResetToken(nextReset)
      if (nextInvite) setPendingInvite(nextInvite)
      history.replaceState(history.state, '', current.pathname + current.search + (nextInvite ? '#teams' : ''))
      void refreshRef.current()
    }
    window.addEventListener('hashchange', receiveLink)
    const resumed = () => { if (document.visibilityState === 'visible') void refreshRef.current() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) resetRef.current() }
    document.addEventListener('visibilitychange', resumed)
    window.addEventListener('pageshow', restored)
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', resumed)
      window.removeEventListener('hashchange', receiveLink)
      window.removeEventListener('pageshow', restored)
      focused.current?.abort()
    }
  }, [])

  function changeLanguage(value: string) {
    const language = locale(value)
    setLanguage(language)
    const url = new URL(location.href)
    url.searchParams.set('lang', language)
    try { localStorage.setItem('starter.language', language) } catch { /* Optional preference. */ }
    history.replaceState(history.state, '', url.pathname + url.search + url.hash)
  }
  useEffect(() => { document.documentElement.lang = language }, [language])

  useEffect(() => {
    if (!verifyToken || checking) return
    if (!dashboard) {
      setBanner('emailVerifySignInFirst')
      return
    }
    const signal = focused.current?.signal
    if (!signal) return
    const scope = `${dashboard.space.accountId}:${dashboard.space.scopeVersion}`
    let active = true
    setBusy(true)
    void api('auth/verify-email', {
      form: { token: verifyToken },
      scope,
      session: dashboard.space.session,
      signal,
    }).then(() => {
      if (!active || signal.aborted) return
      setVerifyToken('')
      setBanner('emailVerifiedDone')
      announceChange()
      return refreshRef.current()
    }).catch(() => {
      if (!active || signal.aborted) return
      setVerifyToken('')
      setBanner('emailVerifyInvalid')
    }).finally(() => {
      if (active && !signal.aborted) setBusy(false)
    })
    return () => { active = false }
  }, [verifyToken, checking, dashboard])

  async function signIn(action: 'redeem' | 'local-sign-in' | 'login' | 'google', email?: string) {
    const signal = focused.current?.signal
    if (busy || !signal) return
    setBusy(true)
    setNotice(undefined)
    const url = new URL(location.href)
    const returnTo = destination(url.searchParams.get('returnTo') || '/account' + url.hash)
    try {
      const form = action === 'redeem'
        ? { token: login }
        : {
          email,
          language,
          returnTo,
          ...(action === 'login' && emailTurnstileToken ? { turnstileToken: emailTurnstileToken } : {}),
        }
      const result = await api<{ url?: string }>(action, { form, signal })
      if (action === 'login') return setNotice('sent')
      if (action === 'google' && result.url) return location.assign(result.url)
      announceChange()
      setLogin('')
      if (returnTo === '/') {
        try { localStorage.setItem('starter.language', language) } catch { /* Optional. */ }
        return location.replace('/')
      }
      url.hash = returnTo.split('#')[1] ?? ''
      history.replaceState(history.state, '', url.pathname + url.search + url.hash)
      await refresh()
    } catch (error) {
      if (signal.aborted) return
      if (noticeFor(error) === 'invalid') setLogin('')
      setNotice(noticeFor(error))
    } finally {
      if (!signal.aborted) {
        setBusy(false)
        if (action === 'login' && service?.turnstileSiteKey) {
          setEmailTurnstileToken('')
          setEmailTurnstileReset(value => value + 1)
        }
      }
    }
  }

  const eyebrow = siteBrand ? `${siteBrand} · ${copy.title}` : copy.title
  const folio = <aside className="commerce-folio" aria-label={copy.navigation}>
    <div className="commerce-folio-art" aria-hidden="true">
      <svg viewBox="0 0 420 220" fill="none" aria-hidden="true" focusable="false">
        <line x1="0" y1="44" x2="420" y2="44" stroke="currentColor" strokeOpacity="0.12" />
        <line x1="0" y1="110" x2="420" y2="110" stroke="currentColor" strokeOpacity="0.12" />
        <line x1="0" y1="176" x2="420" y2="176" stroke="currentColor" strokeOpacity="0.12" />
        <line x1="110" y1="0" x2="110" y2="220" stroke="currentColor" strokeOpacity="0.1" />
        <line x1="260" y1="0" x2="260" y2="220" stroke="currentColor" strokeOpacity="0.1" />
        <circle cx="190" cy="110" r="84" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1" />
        <circle cx="190" cy="110" r="54" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" strokeDasharray="3 5" />
        <path d="M56 176 Q190 28 356 154" stroke="currentColor" strokeOpacity="0.34" strokeWidth="1.2" />
        <rect x="334" y="28" width="22" height="22" rx="2" className="commerce-seal-mark" />
        <path d="M341 35h8M345 35v8M340 43h10" stroke="#FAF8F3" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    </div>
    <div className="commerce-folio-body">
      <span className="commerce-eyebrow">{eyebrow}</span>
      <h2>{copy.navigation}</h2>
      <p>{words.signUp}</p>
      <ul className="commerce-folio-list">
        <li><span>01</span><div><strong>{copy.credits}</strong><small>{words.balance}</small></div></li>
        <li><span>02</span><div><strong>{copy.teamAccess}</strong><small>{copy.personal} · {copy.team}</small></div></li>
        <li><span>03</span><div><strong>{words.sessions}</strong><small>{words.method}</small></div></li>
      </ul>
    </div>
  </aside>
  const help = (hint: string) => <div className="commerce-hint"><p>{hint}</p>
    <a href={'/account/setup?lang=' + language}>{copy.setup} →</a></div>
  return <main className="starter-account" lang={language} aria-busy={checking || busy}>
    <header>
      <a className="commerce-return" href="/" onClick={() => {
        try { localStorage.setItem('starter.language', language) } catch { /* Optional. */ }
      }}>← {copy.back}</a>
      <select aria-label={copy.language} value={language} onChange={event => changeLanguage(event.target.value)}>
        {locales.map(key => <option key={key} value={key}>{new Intl.DisplayNames([key], { type: 'language' }).of(key)}</option>)}
      </select>
    </header>
    {checking ? <p className="commerce-loading" role="status">{copy.checking}</p> : <>
      {banner && <p className="commerce-note" role="status">{words[banner]}</p>}
      {notice && <p className="commerce-note" role="status">{copy[notice]}
        {['error', 'unavailable', 'changed'].includes(notice) && <button type="button" disabled={busy}
          onClick={() => void refresh()}>{words.retry}</button>}
      </p>}
      {!service ? null : service.status === 'protected_demo' ? <p>{copy.unavailable}</p>
        : service.status === 'setup' ? help(copy.setupLocal)
        : resetToken ? <div className="commerce-auth-spread"><section className="commerce-login">
          <span className="commerce-eyebrow">{eyebrow}</span>
          <h1>{words.resetPassword}</h1>
          <form onSubmit={async event => {
            event.preventDefault()
            const signal = focused.current?.signal
            if (busy || !signal) return
            setBusy(true)
            setNotice(undefined)
            try {
              const pwd = String(new FormData(event.currentTarget).get('password') ?? '')
              await api('auth/password/reset', {
                form: { token: resetToken, password: pwd },
                signal,
              })
              setResetToken('')
              setNotice('saved' in copy ? 'sent' : undefined)
              await refresh()
            } catch (error) {
              if (!signal.aborted) setNotice(noticeFor(error))
            } finally {
              if (!signal.aborted) setBusy(false)
            }
          }}>
            <label>{words.newPassword}<input type="password" name="password" required minLength={10} maxLength={128} autoComplete="new-password" /></label>
            <button type="submit" className="commerce-primary" disabled={busy}>{words.resetPassword}</button>
          </form>
        </section>{folio}</div>
        : login || !dashboard ? <div className="commerce-auth-spread"><section className="commerce-login">
          <span className="commerce-eyebrow">{eyebrow}</span>
          <h1>{copy.loginHeading}</h1>
          {login ? <button type="button" className="commerce-primary" disabled={busy} onClick={() => void signIn('redeem')}>{copy.open}</button>
            : <>
              {(service.canGoogle || service.canEmail || service.canPassword) && <p>{words.signUp}</p>}
              {service.canGoogle && <button type="button" className="commerce-oauth" disabled={busy} onClick={() => void signIn('google')}>{words.google}</button>}
              {service.canEmail && <form onSubmit={event => {
                event.preventDefault()
                void signIn('login', String(new FormData(event.currentTarget).get('email')))
              }}>
                <label>{copy.email}<input type="email" name="email" required maxLength={254} autoComplete="email" /></label>
                <TurnstileWidget
                  siteKey={service.turnstileSiteKey}
                  action="login"
                  resetKey={emailTurnstileReset}
                  onToken={setEmailTurnstileToken}
                />
                <button type="submit" className="commerce-primary" disabled={busy}>{copy.send}</button>
              </form>}
              {service.canPassword && <form onSubmit={async event => {
                event.preventDefault()
                const signal = focused.current?.signal
                if (busy || !signal) return
                setBusy(true)
                setNotice(undefined)
                try {
                  const fd = new FormData(event.currentTarget)
                  const emailVal = String(fd.get('email') ?? '')
                  const pwdVal = String(fd.get('password') ?? '')
                  if (passwordMode === 'forgot') {
                    await api('auth/password/forgot', {
                      form: { email: emailVal, language },
                      signal,
                    })
                    setNotice('sent')
                    return
                  }
                  const endpoint = passwordMode === 'register' ? 'auth/password/register' : 'auth/password/login'
                  await api(endpoint, {
                    form: {
                      email: emailVal,
                      password: pwdVal,
                      language,
                      ...(passwordTurnstileToken ? { turnstileToken: passwordTurnstileToken } : {}),
                    },
                    signal,
                  })
                  announceChange()
                  await refresh()
                } catch (error) {
                  if (!signal.aborted) setNotice(noticeFor(error))
                } finally {
                  if (!signal.aborted) {
                    setBusy(false)
                    if (service.turnstileSiteKey && passwordMode !== 'forgot') {
                      setPasswordTurnstileToken('')
                      setPasswordTurnstileReset(value => value + 1)
                    }
                  }
                }
              }}>
                <label>{copy.email}<input type="email" name="email" required maxLength={254} autoComplete="email" /></label>
                {passwordMode !== 'forgot' && <label>{words.password}
                  <input type="password" name="password" required minLength={passwordMode === 'register' ? 10 : 1} maxLength={128}
                    autoComplete={passwordMode === 'register' ? 'new-password' : 'current-password'} />
                </label>}
                {passwordMode !== 'forgot' && (
                  <TurnstileWidget
                    siteKey={service.turnstileSiteKey}
                    action={passwordMode === 'register' ? 'signup' : 'login'}
                    resetKey={passwordTurnstileReset}
                    onToken={setPasswordTurnstileToken}
                  />
                )}
                <button type="submit" className="commerce-primary" disabled={busy}>
                  {passwordMode === 'register' ? words.passwordSignUp : passwordMode === 'forgot' ? words.forgotPassword : words.passwordSignIn}
                </button>
                <div className="commerce-auth-links">
                  {passwordMode !== 'login' && <button type="button" onClick={() => switchPasswordMode('login')}>{words.passwordSignIn}</button>}
                  {passwordMode !== 'register' && <button type="button" onClick={() => switchPasswordMode('register')}>{words.passwordSignUp}</button>}
                  {passwordMode !== 'forgot' && service.canEmail && <button type="button" onClick={() => switchPasswordMode('forgot')}>{words.forgotPassword}</button>}
                </div>
              </form>}
              {service.canGoogle && service.canEmail && <p className="commerce-footnote">{words.separate}</p>}
              {service.status === 'local' && <div className="commerce-local-auth"><p>{copy.local} · {copy.localPayments}</p>
                <button type="button" className="commerce-primary" disabled={busy} onClick={() => void signIn('local-sign-in')}>{copy.localSignIn}</button></div>}
              {!service.canGoogle && !service.canEmail && !service.canPassword && service.status !== 'local' && help(copy.setupMail)}
            </>}
        </section>{folio}</div>
        : <DashboardView key={identity} {...dashboard} language={language} local={service.status === 'local'}
          canEmail={Boolean(service.canEmail)} canGoogle={Boolean(service.canGoogle)}
          canPassword={Boolean(service.canPassword)} initialInvite={pendingInvite}
          requestedSku={requestedSku}
          refresh={refresh} signal={focused.current!.signal} />}
    </>}
  </main>
}

function DashboardView({ space, access, billing, memberRows, language, local, canEmail, canGoogle, canPassword, initialInvite, requestedSku, refresh, signal }: Dashboard & {
  language: Language; local: boolean; canEmail: boolean; canGoogle: boolean; canPassword: boolean; initialInvite: string; requestedSku: string; refresh: (notice?: Notice) => Promise<void>; signal: AbortSignal
}) {
  const [email, setEmail] = useState('')
  const [inviteCode, setInviteCode] = useState(initialInvite)
  const [linkEmail, setLinkEmail] = useState('')
  const [verifyEmail, setVerifyEmail] = useState('')
  const [verifySent, setVerifySent] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [output, setOutput] = useState('')
  const [notice, setNotice] = useState<Notice>()
  const [busy, setBusy] = useState(false)
  const teamKey = useRef<string | null>(null)
  const copy = messages[language]
  const words = settingsCopy[language]
  const scope = space.accountId + ':' + space.scopeVersion
  const settings = space.settings
  const [hasPassword, setHasPassword] = useState(Boolean(settings?.hasPassword))
  const [profile, setProfile] = useState(settings?.profile)
  const [draft, setDraft] = useState(profile)
  const [saved, setSaved] = useState(false)
  const [sessions, setSessions] = useState(settings?.sessions ?? [])
  const request = <T,>(path: string, config: Options = {}) => api<T>(path, { signal, scope, session: space.session, ...config })
  const changed = () => { announceChange(); return refresh() }
  const slot = { scope, session: space.session, language, role: space.role, kind: space.kind, onScopeChanged: () => void refresh('changed') }

  async function act(callback: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setNotice(undefined)
    setSaved(false)
    setOutput('')
    try {
      await callback()
    } catch (error) {
      if (signal.aborted) return
      const reason = noticeFor(error)
      if (reason === 'changed') await refresh(reason)
      else setNotice(reason)
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  function form(action: () => Promise<void>) {
    return (event: FormEvent) => { event.preventDefault(); void act(action) }
  }

  const beautifulNumber = new Intl.NumberFormat(language)
  function productName(sku: string) {
    if (sku === 'pro-monthly') return copy.proName
    if (sku === 'credits-100') return copy.packName
    if (sku === 'watermark-removal') return copy.featureName
    return sku.replace(/[-_]+/g, ' ')
  }

  function displayProduct(product: Billing['products'][number]) {
    const display = product.display?.[language] ?? product.display?.en
    const example = product.sku === 'credits-100' && product.units !== 100 ? copy.pack : productName(product.sku)
    const cadence = product.kind === 'pack' ? copy.pack : product.kind === 'feature' ? copy.oneTime
      : intervalLabel(language, product.interval ?? (product.sku === 'pro-monthly' ? 'monthly' : undefined))
    const detail = display?.description ?? (product.units ? (product.kind === 'pack' ? copy.oneTimeCredits : copy.cycleCredits)
      .replace('{units}', beautifulNumber.format(product.units)) : product.sku === 'watermark-removal' ? copy.featureDetail : undefined)
    return { name: display?.name ?? example, cadence, detail }
  }

  function readA7sVisitorId(): string | undefined {
    try {
      const w = globalThis as { a7s?: (cmd: string) => unknown }
      const id = typeof w.a7s === 'function' ? w.a7s('visitor') : undefined
      return typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) ? id : undefined
    } catch {
      return undefined
    }
  }

  type StoredCheckoutAttempt = { key: string; order?: string; language: string; a7sVisitorId: string | null }

  function clearCheckoutSnapshots(accountId?: string) {
    try {
      const prefix = accountId ? `starter-checkout:${accountId}/` : 'starter-checkout:'
      for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
        const k = sessionStorage.key(i)
        if (k?.startsWith(prefix)) sessionStorage.removeItem(k)
      }
    } catch { /* ignore storage unavailable */ }
  }

  function readCheckoutAttempt(bucket: string): StoredCheckoutAttempt | null {
    const raw = sessionStorage.getItem(bucket)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Partial<StoredCheckoutAttempt>
      if (parsed && typeof parsed.key === 'string' && typeof parsed.language === 'string') {
        const vid = typeof parsed.a7sVisitorId === 'string' && /^[a-f0-9]{32}$/.test(parsed.a7sVisitorId)
          ? parsed.a7sVisitorId : null
        return { key: parsed.key, order: typeof parsed.order === 'string' ? parsed.order : undefined, language: parsed.language, a7sVisitorId: vid }
      }
    } catch { /* legacy key:order format */ }
    const [priorKey, priorOrder] = raw.split(':')
    return priorKey ? { key: priorKey, order: priorOrder || undefined, language, a7sVisitorId: readA7sVisitorId() ?? null } : null
  }

  async function buy(sku: string) {
    const bucket = 'starter-checkout:' + space.accountId + '/' + sku
    const prior = readCheckoutAttempt(bucket)
    const completed = Boolean(prior?.order && billing.orders.some(order => order.id === prior.order && ['paid', 'refunded'].includes(order.status)))
    const attempt: StoredCheckoutAttempt = !completed && prior
      ? prior
      : { key: randomKey(), language, a7sVisitorId: readA7sVisitorId() ?? null }
    sessionStorage.setItem(bucket, JSON.stringify(attempt))
    try {
      const form = attempt.a7sVisitorId
        ? { sku, key: attempt.key, language: attempt.language, a7sVisitorId: attempt.a7sVisitorId }
        : { sku, key: attempt.key, language: attempt.language }
      const result = await request<{ order: string; url: string }>('checkout', { scope, form })
      sessionStorage.setItem(bucket, JSON.stringify({ ...attempt, order: result.order }))
      location.assign(result.url)
    } catch (error) {
      if (error instanceof Error && ['checkout_expired', 'idempotency_conflict'].includes(error.message)) {
        sessionStorage.removeItem(bucket)
      }
      throw error
    }
  }

  const controls = (children: ReactNode) => <fieldset disabled={busy}>{children}</fieldset>
  const products = billing.products.filter(product => product.available && !local)
  const hasOffers = space.role === 'owner' && products.length > 0
  const skuResolution = resolveRequestedSku(requestedSku, billing.products, local)
  const matchedSku = skuResolution.status === 'matched' ? skuResolution.sku : ''
  const blockingSubs = settings?.blockingSubscriptions ?? (space.kind === 'personal' ? billing.orders.filter(isBlockingSubscription) : [])
  const hasBlockingSubs = blockingSubs.length > 0

  useEffect(() => {
    if (!matchedSku) return
    document.getElementById('offer-' + matchedSku)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [matchedSku])
  return <>
    <div className="commerce-page-head">
      <span className="commerce-eyebrow">{copy[space.kind]} · {words[space.role]}</span>
      <h1>{copy.navigation}</h1>
    </div>
    <section className="commerce-ledger-strip" aria-label={copy.credits}>
      <div className="commerce-ledger-metric">
        <span>{copy.credits}</span>
        <strong>{beautifulNumber.format(access.units)}</strong>
        <small>{copy[space.kind]}{space.kind === 'team' ? ' ' + space.accountId.slice(0, 8) : ''} · {words[space.role]}</small>
      </div>
      <div className="commerce-account-controls">{controls(<>
        <select aria-label={copy.title} value={space.accountId} onChange={event => {
          const accountId = event.target.value
          void act(async () => {
            setEmail('')
            setInviteCode('')
            setDraft(profile)
            clearCheckoutSnapshots()
            await request('switch', { form: { accountId } })
            await changed()
          })
        }}>
          {space.accounts.map(account => <option key={account.id} value={account.id}>
            {copy[account.kind]}{account.kind === 'team' ? ' ' + account.id.slice(0, 8) : ''} · {words[account.role]}
          </option>)}
        </select>
        <button type="button" onClick={() => void act(async () => {
          clearCheckoutSnapshots()
          await request('logout', { form: {} })
          await changed()
        })}>{copy.signOut}</button>
      </>)}</div>
    </section>
    <div className="commerce-layout" aria-busy={busy}>
      <nav aria-label={copy.title}>
        {settings && <><a href="#profile">{words.profile}</a><a href="#sessions">{words.sessions}</a></>}
        <a href="#access">{copy.entitlements}</a>
        {hasOffers && <a href="#credits">{copy.topUp}</a>}
        {space.role === 'owner' && <a href="#orders">{copy.orders}</a>}
        {space.teams && <a href="#teams">{copy.teamAccess}</a>}
        {hasFiles && space.files && <a href="#files">{words.files}</a>}
        {hasKeys && space.agent && <a href="#keys">{words.keys}</a>}
        {settings && !local && <a href="#delete-account">{words.deleteAccount}</a>}
      </nav>
      <div className="commerce-panels">
        {local && <p className="commerce-local">{copy.local} · {copy.localPayments}</p>}
        {skuResolution.status === 'unavailable' && <p className="commerce-note" role="status" data-requested-sku={skuResolution.sku}>
          {words.requestedSkuUnavailable} (<code>{skuResolution.sku}</code>)
        </p>}
        {settings && settings.method === 'email' && !settings.emailVerified && <div className="commerce-note" role="alert">
          <p>{words.emailUnverifiedBanner}</p>
          {canEmail ? <form onSubmit={form(async () => {
            await request('auth/verify-email/request', { form: { email: verifyEmail, purpose: 'verify_email', language } })
            setVerifySent(true)
          })}>{controls(<>
            <label>{copy.email}<input type="email" required maxLength={254} value={verifyEmail}
              onChange={event => { setVerifySent(false); setVerifyEmail(event.target.value) }} /></label>
            <button type="submit" className="commerce-primary">{words.resendVerification}</button>
          </>)}</form> : <p>{words.mailNotConfiguredVerify}</p>}
          {verifySent && <p role="status">{words.verificationSent}</p>}
        </div>}
        {notice && <p role="alert" className="commerce-note" ref={node => { node?.scrollIntoView({ block: 'nearest' }) }}>
          {copy[notice]} <button type="button" disabled={busy} onClick={() => void refresh()}>{words.retry}</button>
        </p>}
        {settings && profile && draft && <>
          <section className="commerce-card" id="profile">
            <h2>{words.profile}</h2>
            <form onSubmit={form(async () => {
              try {
                const updated = await request<Preferences>('profile', { form: draft })
                setProfile(updated)
                setDraft(updated)
                setSaved(true)
              } catch (error) {
                setDraft(profile)
                throw error
              }
            })}>
              <fieldset disabled={busy}>
                <span className="commerce-avatar" aria-hidden="true">{Array.from(profile.name || copy.personal)[0]}</span>
                <label>{words.name}<input maxLength={60} placeholder={copy.personal} value={draft.name}
                  onChange={event => { setSaved(false); setDraft({ ...draft, name: event.target.value }) }} /></label>
                <h3>{words.notifications}</h3>
                <label className="commerce-notify"><input type="checkbox" checked={draft.lowBalance}
                  onChange={event => { setSaved(false); setDraft({ ...draft, lowBalance: event.target.checked }) }} />{words.notify}</label>
                <button type="submit" className="commerce-primary" disabled={draft === profile}>{words.save}</button>
                {saved && <p role="status">{words.saved}</p>}
              </fieldset>
            </form>
          </section>
          <section className="commerce-card" id="sessions">
            <article><div><h3>{words.method}</h3>
              <p>{settings.method === 'google' ? 'Google' : copy[settings.method]}{settings.linkedGoogle ? ' · ' + words.googleLinked : ''}</p>
            </div>
              <button type="button" disabled={busy} onClick={() => void act(async () => {
                await request('logout', { form: {} })
                await changed()
              })}>{words.switchUser}</button>
            </article>
            {canGoogle && settings.method === 'email' && !settings.linkedGoogle && (settings.emailVerified ? <form onSubmit={form(async () => {
              const result = await request<{ url: string }>('auth/google/link', { form: { email: linkEmail, language } })
              if (result.url) location.assign(result.url)
            })}>{controls(<>
              <label>{words.linkGoogle}<input type="email" required placeholder={copy.email} value={linkEmail}
                onChange={event => setLinkEmail(event.target.value)} /></label>
              <button type="submit">{words.linkGoogle}</button>
            </>)}</form> : <p className="commerce-footnote">{words.linkEmailUnverified}</p>)}
            {canPassword && settings.method === 'email' && <form onSubmit={form(async () => {
              await request('auth/password/change', { form: { currentPassword: currentPassword || undefined, newPassword } })
              setCurrentPassword('')
              setNewPassword('')
              setHasPassword(true)
              setSaved(true)
            })}>{controls(<>
              {hasPassword && <label>{words.currentPassword}<input type="password" required value={currentPassword}
                onChange={event => setCurrentPassword(event.target.value)} /></label>}
              <label>{words.newPassword}<input type="password" required minLength={10} maxLength={128} value={newPassword}
                onChange={event => setNewPassword(event.target.value)} /></label>
              <button type="submit">{words.changePassword}</button>
            </>)}</form>}
            <h2>{words.sessions}</h2>
            {sessions.map(session => <article key={session.id}>
              <div><strong>{session.browser || words.browser}</strong>
                {session.current && ' · ' + words.current}
                <p>{session.started && new Date(session.started * 1000).toLocaleString(language) + ' · '}
                  {words.expires} {new Date(session.expires * 1000).toLocaleDateString(language)}</p>
              </div>
              {!session.current && <button type="button" disabled={busy} onClick={() => void act(async () => {
                await request('revoke-session', { form: { id: session.id } })
                setSessions(list => list.filter(row => row.id !== session.id))
              })}>{words.revoke}</button>}
            </article>)}
          </section>
        </>}
        <section className="commerce-card commerce-balance" id="access">
          <h2>{copy.entitlements}</h2><p>{copy.credits} <strong>{beautifulNumber.format(access.units)}</strong></p>
          <p className="commerce-breakdown" id={space.role === 'owner' && !hasOffers ? 'credits' : undefined}>{words.balance}</p>
          {profile?.lowBalance && access.units < 10 && <p className="commerce-warning">{words.low}</p>}
          {access.features.length > 0 && <ul>{access.features.map(feature => <li key={feature}>
            {feature === 'no-watermark' || feature === 'watermark_free' ? copy.featureName : feature.replace(/[-_]+/g, ' ')}
          </li>)}</ul>}
          {access.subscriptions.length > 0 && <p>{copy.subscriptions} <strong>{beautifulNumber.format(access.subscriptions.length)}</strong></p>}
        </section>
        {space.role === 'owner' && <>
          {hasOffers && <section className="commerce-card" id="credits">
            <h2>{copy.topUp}</h2>
            {skuResolution.status === 'matched' && <p className="commerce-note" role="status">{words.selectedOffer}</p>}
            {products.map(product => {
              const money = new Intl.NumberFormat(language, { style: 'currency', currency: product.currency })
              const fraction = money.resolvedOptions().maximumFractionDigits ?? 2
              const item = displayProduct(product)
              const selected = matchedSku === product.sku
              return <article
                className={selected ? 'commerce-product commerce-product-selected' : 'commerce-product'}
                id={'offer-' + product.sku}
                data-sku={product.sku}
                data-selected={selected ? 'true' : undefined}
                key={product.sku}
              >
                <div><h3>{item.name}</h3><p>{item.cadence}{item.detail && ' · ' + item.detail}</p></div>
                <div className="commerce-price">
                  <strong>{money.format(product.amount / 10 ** fraction)}</strong>
                  <button type="button" className="commerce-primary" disabled={busy}
                    onClick={() => void act(() => buy(product.sku))}>{copy.checkout}</button>
                </div>
              </article>
            })}
          </section>}
          <section className="commerce-card" id="orders">
            <h2>{copy.orders}{billing.orders.length === 50 && ' · ' + words.recent}</h2>
            {!billing.orders.length && <p>{copy.emptyOrders}</p>}
            {billing.orders.map(order => {
              const product = billing.products.find(candidate => candidate.sku === order.sku)
              return <OrderCard key={order.id} order={order} language={language} busy={busy}
                active={access.subscriptions.includes(order.id)}
                name={product ? displayProduct(product).name : productName(order.sku)}
                load={signal => request<Charge[]>('charges?id=' + encodeURIComponent(order.id), { signal })}
                onScopeChanged={slot.onScopeChanged}
                manage={() => void act(async () => {
                  const result = await request<{ url: string }>('portal', { form: { orderId: order.id } })
                  location.assign(result.url)
                })} />
            })}
          </section>
        </>}
        {space.teams && <section className="commerce-card" id="teams">
          <h2>{copy.teamAccess}</h2>
          {controls(<>
            <button type="button" onClick={() => void act(async () => {
              teamKey.current ??= randomKey()
              await request('team', { scope, form: { key: teamKey.current } })
              teamKey.current = null
              await refresh()
            })}>{copy.create}</button>
            {space.kind === 'team' && space.role === 'member' && <button type="button" onClick={() => void act(async () => {
              await request('leave', { form: {} }); await changed()
            })}>{copy.leave}</button>}
          </>)}
          <form onSubmit={form(async () => {
            await request('accept', { scope, form: { invite: inviteCode } })
            setInviteCode('')
            await refresh()
          })}>{controls(<>
            <label>{copy.accept}<input value={inviteCode} required onChange={event => setInviteCode(event.target.value)} /></label>
            <button type="submit">{copy.accept}</button>
          </>)}</form>
          {space.kind === 'team' && space.role === 'owner' && <>
            <form onSubmit={form(async () => {
              const result = await request<{ invite: string; emailed?: boolean }>('invite', { scope, form: { email, language } })
              setEmail('')
              setOutput(result.emailed ? `${words.inviteEmailed} ${result.invite}` : result.invite)
            })}>{controls(<>
              <label>{copy.email}<input type="email" required value={email} onChange={event => setEmail(event.target.value)} /></label>
              <button type="submit">{copy.invite}</button>
            </>)}</form>
            {memberRows.filter(member => member.role === 'member').map(member => <article key={member.id}>
              <code>{member.id.slice(0, 8)}</code>
              <div className="commerce-account-controls">
                <button type="button" disabled={busy} onClick={() => void act(async () => {
                  await request('team/transfer', { scope, form: { member: member.id } }); await refresh()
                })}>{words.transferOwnership}</button>
                <button type="button" disabled={busy} onClick={() => void act(async () => {
                  await request('leave', { scope, form: { member: member.id } }); await refresh()
                })}>{copy.remove}</button>
              </div>
            </article>)}
            {memberRows.filter(member => member.role === 'member').length === 0 && <button type="button"
              className="commerce-danger" disabled={busy} onClick={() => void act(async () => {
                await request('team/dissolve', { scope, form: {} }); await changed()
              })}>{words.dissolveTeam}</button>}
          </>}
        </section>}
        {output && <output>{output}</output>}
        {hasFiles && space.files && <AccountSlot section="files" {...slot} />}
        {hasKeys && space.agent && <AccountSlot section="keys" {...slot} />}
        {settings && !local && <section className="commerce-card" id="delete-account">
          <details>
            <summary>{words.deleteAccount}</summary>
            <p>{words.deleteAccountHint}</p>
            {space.accounts.some(account => account.kind === 'team') && <p className="commerce-warning">{words.deleteTeamFirst}</p>}
            {hasBlockingSubs && <div className="commerce-note">
              <p>{words.deleteActiveSubs}</p>
              {blockingSubs.map(order => <article key={order.id}>
                <div><strong>{productName(order.sku)}</strong> · <code>{order.id.slice(0, 8)}</code></div>
                {space.kind === 'personal' && order.canManage && <button type="button" disabled={busy} onClick={() => void act(async () => {
                  const result = await request<{ url: string }>('portal', { form: { orderId: order.id } })
                  location.assign(result.url)
                })}>{copy.manage} ↗</button>}
              </article>)}
            </div>}
            <form onSubmit={form(async () => {
              await request('account/delete', { form: { confirm: deleteConfirm } })
              setDeleteConfirm('')
              await changed()
            })}>{controls(<>
              <input value={deleteConfirm} maxLength={16} placeholder={words.deleteConfirmPlaceholder} required
                onChange={event => setDeleteConfirm(event.target.value)} />
              <button type="submit" className="commerce-danger"
                disabled={deleteConfirm !== 'DELETE' || space.accounts.some(account => account.kind === 'team') || hasBlockingSubs}>
                {words.deleteAccount}
              </button>
            </>)}</form>
          </details>
        </section>}
      </div>
    </div>
  </>
}
