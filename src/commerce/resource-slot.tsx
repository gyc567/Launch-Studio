import { useEffect, useRef, useState } from 'react'
import { locale, messages } from './messages.ts'
import { resourceCopy } from './resource-copy.ts'
import type { AccountSlotProps as Props } from './account-slot.tsx'
import './resources.css'

export const hasFiles = true
export const hasKeys = true
type Output = { name: string; asset: string; task: string; created: number; canDelete: boolean; archive: boolean; pending: boolean }
type Key = { id: string; label: string | null; permission: 'read' | 'media'; created: number; expires: number;
  status: 'active' | 'revoked' | 'expired'; lastUsed: number | null }
type Item = Output | Key
type List = { items: Item[]; more?: boolean; disabled?: boolean }

const eventName = 'starter:account-changed'
const identify = (item: Item) => 'task' in item ? item.task + '/' + item.asset : item.id
const locationOf = (item: Output) => '?' + new URLSearchParams({ task: item.task, asset: item.asset })
const title = (item: Item) => 'task' in item ? item.name : item.label || 'Agent · ' + item.id.slice(0, 6)

export function AccountSlot(props: Props) {
  return <Resources key={props.scope + '/' + props.section} {...props} />
}

function Resources({ section, scope, session, language, kind, role, onScopeChanged }: Props) {
  const lang = locale(language)
  const t = resourceCopy(lang)
  const fileTypes = { image: 'PNG / JPEG', film: 'MP4', clean: 'MP4 · ' + t.clean, clip: 'MP4 · ' + t.clip,
    voice: 'MP3', music: 'MP3 · ' + t.music, copy: 'TXT', captions: 'VTT', bundle: 'ZIP' }
  const copy = messages[lang]
  const files = section === 'files'
  const [page, setPage] = useState(0)
  const [asset, setAsset] = useState('')
  const [revision, setRevision] = useState(0)
  const [list, setList] = useState<List>()
  const [busy, setBusy] = useState(true)
  const [issue, setIssue] = useState('')
  const [confirm, setConfirm] = useState<Item>()
  const [secret, setSecret] = useState('')
  const [copied, setCopied] = useState(false)
  const [name, setName] = useState('')
  const [permission, setPermission] = useState('read')
  const changed = useRef(onScopeChanged)
  const controller = useRef<AbortController | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const date = (time: number) => new Date(time).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' })
  const refresh = () => setRevision(n => n + 1)
  function clear() {
    controller.current?.abort()
    setList(undefined)
    setSecret('')
    setConfirm(undefined)
    setName('')
    setPermission('read')
    setBusy(false)
    setIssue(copy.changed)
  }
  const clearRef = useRef(clear)
  clearRef.current = clear
  useEffect(() => { changed.current = onScopeChanged }, [onScopeChanged])
  useEffect(() => {
    // The dashboard relays cross-tab notifications to this window and
    // revalidates the account once for all sections, including bfcache restores.
    const onClear = () => clearRef.current()
    window.addEventListener(eventName, onClear)
    window.addEventListener('pagehide', onClear)
    return () => {
      controller.current?.abort()
      window.removeEventListener(eventName, onClear)
      window.removeEventListener('pagehide', onClear)
    }
  }, [])
  useEffect(() => {
    if (confirm || secret) dialog.current?.showModal()
    else dialog.current?.close()
  }, [confirm, secret])

  async function run(path: string, data?: object, output?: Output) {
    controller.current?.abort()
    const active = new AbortController()
    controller.current = active
    setIssue('')
    setBusy(true)
    try {
      const response = await fetch('/api/commerce/' + path, {
        signal: active.signal, cache: 'no-store', redirect: 'error',
        method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
        headers: { 'X-Account-Scope': scope, ...(session ? { 'X-Account-Session': session } : {}),
          ...(data ? { 'Content-Type': 'application/json' } : {}) },
      })
      if (active.signal.aborted) return
      if ([401, 403, 409].includes(response.status)) { clear(); changed.current(); return }
      if (!response.ok) {
        const error = await response.json()
        if (active.signal.aborted) return
        if (error.error === 'purge_pending') { refresh(); return }
        throw new Error(response.status === 404 ? t.missing : copy.error)
      }
      if (output) {
        const blob = await response.blob()
        if (active.signal.aborted) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(blob)
        link.download = output.name
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
      } else {
        const value = await response.json()
        if (active.signal.aborted) return
        if (!data) {
          if (page && value.items.length === 0) setPage(0)
          else setList(value)
        } else {
          if (value.token) { setSecret(value.token); setCopied(false); setName(''); setPage(0) }
          refresh()
        }
      }
    } catch (error) {
      if (!active.signal.aborted) setIssue(error instanceof Error && error.message === t.missing ? t.missing : copy.error)
    } finally {
      if (!active.signal.aborted) setBusy(false)
    }
  }
  const runRef = useRef(run)
  runRef.current = run
  useEffect(() => {
    void revision
    void lang
    setList(undefined)
    void runRef.current(`${section}?page=${page}&asset=${asset}`)
    return () => controller.current?.abort()
  }, [section, page, asset, revision, lang])

  function remove(item: Item) {
    setConfirm(undefined)
    if ('task' in item) void run('files/remove' + locationOf(item), {})
    else void run('keys/revoke', { id: item.id })
  }

  return <section id={section} className="resources commerce-card" aria-labelledby={section + '-heading'}>
    <div className="res-bar">
      <h2 id={section + '-heading'}>{t[section]}</h2>
      <button type="button" disabled={busy} onClick={refresh} title={t.refresh} aria-label={t.refresh}>
        <svg width="17" height="17" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <path d="M20 11a8 8 0 1 0-1.5 6M20 4v7h-7" />
        </svg>
      </button>
    </div>
    {list?.disabled ? <p>{t.disabled}</p> : <>
      {files ? <div className="res-bar">
        <p>{t.outputs}</p>
        <select value={asset} aria-label={t.all} disabled={busy} onChange={e => { setAsset(e.target.value); setPage(0) }}>
          <option value="">{t.all}</option>
          {Object.entries(fileTypes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div> : <>
        <p>{copy[kind]} · {t[role]} · {t.duration}</p>
        <form onSubmit={e => { e.preventDefault(); if (name.trim() && !busy) void run('keys', { label: name, permission }) }}>
          <fieldset disabled={busy || !list}>
            <label>{t.label}<input value={name} maxLength={48} required autoComplete="off" onChange={e => setName(e.target.value)} /></label>
            <label>{t.scope}<select value={permission} onChange={e => setPermission(e.target.value)}>
              <option value="read">{t.read}</option><option value="media">{t.media}</option>
            </select></label>
            <button type="submit" className="res-primary" disabled={!name.trim()}>{t.create}</button>
          </fieldset>
        </form>
      </>}
      <div role="status">{busy ? t.loading : issue ? <>{issue} <button type="button" onClick={refresh}>{t.retry}</button></>
        : !list?.items.length ? t.empty : null}</div>
      <ul aria-busy={busy}>{list?.items.map(item => <li key={identify(item)}>
        {'task' in item ? <>
          <div className="res-mark" aria-hidden="true">{item.name.split('.').pop()?.toUpperCase()}</div>
          <div className="res-item"><strong>{item.name}</strong><small>{date(item.created)} · {item.task.slice(0, 8)}</small></div>
          <div className="res-actions">
            {!item.pending && <button type="button" disabled={busy} onClick={() => void run('files/download' + locationOf(item), undefined, item)}>{t.download}</button>}
            {item.canDelete && <button type="button" disabled={busy} onClick={() => item.pending ? remove(item) : setConfirm(item)}>{item.pending ? t.pending : t.delete}</button>}
          </div>
        </> : <>
          <div className="res-item"><strong>{title(item)}</strong> · {t[item.status]}
            <small>{t[item.permission]} · {t.created} {date(item.created * 1000)}</small>
            <small>{t.last} {item.lastUsed ? date(item.lastUsed * 1000) : '—'}</small></div>
          {item.status === 'active' && <button type="button" disabled={busy} onClick={() => setConfirm(item)}>{t.revoke}</button>}
        </>}
      </li>)}</ul>
      {(page > 0 || list?.more) && <div className="res-bar">
        <button type="button" disabled={busy || !page} onClick={() => setPage(page - 1)}>{t.previous}</button>
        {page + 1}
        <button type="button" disabled={busy || !list?.more} onClick={() => setPage(page + 1)}>{t.next}</button>
      </div>}
    </>}
    <dialog ref={dialog} aria-labelledby={section + '-question'} onCancel={() => { setSecret(''); setConfirm(undefined) }}>
      {secret ? <>
        <h3 id={section + '-question'}>{t.once}</h3>
        <output>{secret}</output>
        <div className="res-actions">
          <button type="button" onClick={() => setSecret('')}>{t.close}</button>
          <button type="button" className="res-primary" onClick={async () => {
            try { await navigator.clipboard.writeText(secret); setCopied(true) }
            catch { window.getSelection()?.selectAllChildren(dialog.current!.querySelector('output')!) }
          }}>{copied ? t.copied : t.copy}</button>
        </div>
      </> : confirm && <>
        <h3 id={section + '-question'}>{files ? t.delete : t.revoke} · {title(confirm)}</h3>
        <p>{'task' in confirm && confirm.archive && t.archive} {t.irreversible}</p>
        <div className="res-actions">
          <button type="button" onClick={() => setConfirm(undefined)}>{t.cancel}</button>
          <button type="button" className="res-primary" onClick={() => remove(confirm)}>{files ? t.delete : t.revoke}</button>
        </div>
      </>}
    </dialog>
  </section>
}
