const changed = 'starter:account-changed'
let bus: BroadcastChannel | undefined
function events() {
  if (typeof BroadcastChannel !== 'undefined') bus ??= new BroadcastChannel(changed)
  return bus
}

// Notifications are invalidations only. No credentials, account data or drafts leave the tab.
export function announceChange() {
  window.dispatchEvent(new Event(changed))
  const channel = events()
  if (channel) channel.postMessage(null)
  else {
    try { localStorage.setItem(changed, crypto.randomUUID()) } catch { /* On resume, revalidate anyway. */ }
  }
}

export function onOtherTabChange(update: () => void) {
  const channel = events()
  const receive = () => {
    window.dispatchEvent(new Event(changed))
    update()
  }
  const storage = (event: StorageEvent) => { if (event.key === changed) receive() }
  if (channel) channel.addEventListener('message', receive)
  else window.addEventListener('storage', storage)
  return () => {
    channel?.removeEventListener('message', receive)
    window.removeEventListener('storage', storage)
  }
}

export interface ActiveSpace { accountId: string; scopeVersion: number; session?: string; role: string }
export const viewKey = (space: ActiveSpace) => [space.session, space.accountId, space.scopeVersion, space.role].join(':')

// A remote revocation or team removal does not originate in this browser.
export function monitorSpace(key: string, changed: () => void) {
  let controller: AbortController | undefined
  async function check() {
    if (controller || document.visibilityState !== 'visible') return
    controller = new AbortController()
    const { signal } = controller
    try {
      const response = await fetch('/api/commerce/account', { cache: 'no-store', signal })
      if (!response.ok && response.status !== 401) return
      const next = response.ok ? viewKey(await response.json()) : ''
      if (!signal.aborted && next !== key) changed()
    } catch {
      // A network outage alone is not evidence of an account transition.
    } finally {
      controller = undefined
    }
  }
  const timer = window.setInterval(check, 15000)
  window.addEventListener('focus', check)
  return () => {
    window.clearInterval(timer)
    window.removeEventListener('focus', check)
    controller?.abort()
  }
}
