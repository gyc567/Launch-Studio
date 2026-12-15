import { useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { locale, messages } from './messages.ts'
import { monitorSpace, onOtherTabChange, viewKey } from './account-events.ts'
import './account.css'

// May also be installed into an older, customized shell without this build flag.
declare const __OFFICIAL_DEMO__: boolean

type Balance = { space: 'personal' | 'team'; units: number }

export function CommerceNavigation() {
  const onHome = useRouterState({ select: state => state.location.pathname === '/' })
  const [language, setLanguage] = useState<ReturnType<typeof locale>>('en')
  const [balance, setBalance] = useState<Balance>()
  const [visible, setVisible] = useState(false)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (!onHome || typeof __OFFICIAL_DEMO__ !== 'undefined' && __OFFICIAL_DEMO__) return
    setSlot(document.getElementById('account-tools'))
    const updateLanguage = () => setLanguage(locale(document.documentElement.lang))
    const observer = new MutationObserver(updateLanguage)
    observer.observe(document.documentElement, { attributeFilter: ['lang'] })
    updateLanguage()
    let controller: AbortController | undefined
    let stopWatching: (() => void) | undefined
    let identity: string | undefined
    // Clear the entire workspace, including pending task results and open editors.
    const reset = () => {
      controller?.abort()
      setBalance(undefined)
      location.reload()
    }
    const unsubscribe = onOtherTabChange(reset)
    const refresh = async () => {
      controller?.abort()
      controller = new AbortController()
      const options = { signal: controller.signal, cache: 'no-store' as const }
      setBalance(undefined)
      try {
        const config = await fetch('/api/commerce/status', options)
        const status = config.ok ? (await config.json()).status : undefined
        if (options.signal.aborted) return
        setVisible(['ready', 'local', 'setup'].includes(status))
        if (status !== 'ready' && status !== 'local') return
        const account = await fetch('/api/commerce/account', options)
        if (!account.ok && account.status !== 401) return
        const space = account.ok ? await account.json() : null
        if (options.signal.aborted) return
        const next = space ? viewKey(space) : ''
        if (identity !== undefined && identity !== next) return reset()
        identity = next
        if (!space) return
        stopWatching ??= monitorSpace(next, reset)
        const { accountId, scopeVersion, kind } = space
        const access = await fetch('/api/commerce/entitlements', {
          ...options, headers: { 'X-Account-Scope': `${accountId}:${scopeVersion}` },
        })
        const units = access.ok ? (await access.json()).units : undefined
        if (!options.signal.aborted && typeof units === 'number') setBalance({ units, space: kind })
      } catch { /* Keep the account link usable if balance retrieval fails. */ }
    }
    void refresh()
    const focus = () => { if (document.visibilityState === 'visible') void refresh() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) reset() }
    window.addEventListener('pageshow', restored)
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', focus)
    return () => {
      controller?.abort()
      stopWatching?.()
      unsubscribe()
      window.removeEventListener('pageshow', restored)
      observer.disconnect()
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', focus)
    }
  }, [onHome])
  if (!onHome || !visible) return null
  const copy = messages[language]
  const link = <nav className="starter-commerce-nav" aria-label={copy.title}>
    {balance && <span>{copy[balance.space]} · {copy.credits} <strong>{new Intl.NumberFormat(language).format(balance.units)}</strong></span>}
    <a href={'/account?lang=' + language}>{copy.navigation} <span aria-hidden="true">↗</span></a>
  </nav>
  return slot ? createPortal(link, slot) : link
}
