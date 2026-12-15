import { useEffect, useRef, useState } from 'react'
import type { Charge, OrderSummary } from './order-history.ts'
import { type locale, messages, statusLabel } from './messages.ts'
import { settingsCopy } from './settings-copy.ts'

type Language = ReturnType<typeof locale>
const providers: Record<string, string> = { stripe: 'Stripe', dodo: 'Dodo Payments', waffo: 'Waffo Pancake' }

export function formatMoney(language: Language, currency: string, amount: number) {
  const money = new Intl.NumberFormat(language, { style: 'currency', currency })
  return money.format(amount / 10 ** (money.resolvedOptions().maximumFractionDigits ?? 2))
}

function subscription(language: Language, order: OrderSummary, active: boolean) {
  const words = settingsCopy[language]
  const state = order.subscriptionStatus
  const label = state === 'paused' || state === 'ended' || state === 'canceling' || state === 'trialing' || state === 'past_due'
    ? words[state] : undefined
  return [label, active ? words.active : words.inactive].filter(Boolean).join(' · ')
}

export function OrderCard({ order, active, name, language, busy, load, manage, onScopeChanged }: {
  order: OrderSummary; active: boolean; name: string; language: Language; busy: boolean
  load: (signal: AbortSignal) => Promise<Charge[]>; manage: () => void; onScopeChanged: () => void
}) {
  const copy = messages[language]
  const words = settingsCopy[language]
  const [open, setOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [charges, setCharges] = useState<Charge[] | null>()
  const loadRef = useRef(load)
  const scopeChangedRef = useRef(onScopeChanged)
  loadRef.current = load
  scopeChangedRef.current = onScopeChanged
  const date = (time: number) => new Date(time * 1000).toLocaleDateString(language)
  useEffect(() => {
    if (!open) return
    void attempt
    void order.id
    const controller = new AbortController()
    const { signal } = controller
    setCharges(undefined)
    loadRef.current(signal).then(value => {
      if (!signal.aborted) setCharges(value)
    }).catch(error => {
      if (signal.aborted) return
      if (['scope_changed', 'sign_in_required'].includes(error.message)) scopeChangedRef.current()
      else setCharges(null)
    })
    return () => controller.abort()
  }, [open, attempt, order.id])
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><strong>{name}</strong> · {statusLabel(language, order.status)} · <time>{date(order.created)}</time></summary>
    <p>{providers[order.provider] ?? order.provider} · {words.order} {formatMoney(language, order.currency, order.amount)}</p>
    <p><code>{order.id}</code></p>
    {order.kind === 'subscription' && <p>{copy.recurring} · {subscription(language, order, active)}</p>}
    <h3>{words.charges}{charges?.length === 50 && ' · ' + words.recent}</h3>
    {charges === undefined ? <p role="status">{copy.checking}</p>
      : charges === null ? <p role="alert">{copy.error} <button type="button" onClick={() => setAttempt(n => n + 1)}>{words.again}</button></p>
      : !charges.length ? <p>{words.noCharge}</p> : charges.map(charge => <div key={`${charge.starts ?? 0}-${charge.expires ?? 0}-${charge.amount}-${charge.units}-${charge.refunded}`} className="commerce-charge">
        <strong>{formatMoney(language, charge.currency, charge.amount)} · {statusLabel(language, charge.refunded ? 'refunded' : 'paid')}</strong>
        {charge.starts && charge.expires && <p>{date(charge.starts)} – {date(charge.expires)}</p>}
        {charge.units > 0 && <p>{words.credits} {charge.units} · {words.held} {charge.held} · {words.spent} {charge.spent}</p>}
      </div>)}
    <p>{words.receipts}</p>
    {order.canManage && <button type="button" disabled={busy} onClick={manage}>{copy.manage} ↗</button>}
  </details>
}
