import { useEffect, useRef } from 'react'

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string
          action: string
          callback: (token: string) => void
          'expired-callback'?: () => void
          'error-callback'?: () => void
          theme?: 'auto' | 'light' | 'dark'
        },
      ) => string
      reset: (widgetId?: string) => void
      remove: (widgetId?: string) => void
    }
  }
}

const SCRIPT_ID = 'a7s-cf-turnstile-api'
const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

function ensureTurnstileScript(onReady: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  if (window.turnstile) {
    onReady()
    return () => {}
  }
  let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null
  if (!script) {
    script = document.createElement('script')
    script.id = SCRIPT_ID
    script.src = SCRIPT_SRC
    script.async = true
    script.defer = true
    document.head.appendChild(script)
  }
  const handleLoad = () => onReady()
  script.addEventListener('load', handleLoad)
  return () => script?.removeEventListener('load', handleLoad)
}

export function TurnstileWidget({
  siteKey,
  action,
  resetKey = 0,
  onToken,
}: {
  siteKey?: string
  action: string
  resetKey?: number
  onToken: (token: string) => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const widgetIdRef = useRef<string | undefined>(undefined)
  const onTokenRef = useRef(onToken)
  onTokenRef.current = onToken
  const resetKeyRef = useRef(resetKey)
  resetKeyRef.current = resetKey
  const mountedResetKeyRef = useRef(resetKey)

  useEffect(() => {
    if (!siteKey) return
    let active = true
    onTokenRef.current('')
    const mount = () => {
      if (!active || !containerRef.current || !window.turnstile) return
      if (widgetIdRef.current) {
        window.turnstile.remove(widgetIdRef.current)
        widgetIdRef.current = undefined
      }
      mountedResetKeyRef.current = resetKeyRef.current
      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey: siteKey,
        action,
        theme: 'auto',
        callback: token => onTokenRef.current(token),
        'expired-callback': () => onTokenRef.current(''),
        'error-callback': () => onTokenRef.current(''),
      })
    }
    const cleanupScript = ensureTurnstileScript(mount)
    return () => {
      active = false
      cleanupScript()
      onTokenRef.current('')
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current)
        widgetIdRef.current = undefined
      }
    }
  }, [siteKey, action])

  useEffect(() => {
    if (!siteKey || resetKey === 0 || resetKey === mountedResetKeyRef.current) return
    mountedResetKeyRef.current = resetKey
    onTokenRef.current('')
    if (widgetIdRef.current && window.turnstile) {
      window.turnstile.reset(widgetIdRef.current)
    }
  }, [siteKey, resetKey])

  if (!siteKey) return null
  return (
    <div
      ref={containerRef}
      className="cf-turnstile"
      data-sitekey={siteKey}
      data-action={action}
    />
  )
}
