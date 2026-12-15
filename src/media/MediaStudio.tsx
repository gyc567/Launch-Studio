import { useEffect, useRef, useState, type FormEvent } from 'react'
import { reportCompletion } from './completion'
import { labels } from '../studio/liveWords'
import { ImportBrief } from '../studio/ui'
import { translations, type Locale } from '../i18n'
import { ownerCopy } from './owner-copy'
import './owner.css'
import type { MediaConfig, MediaKind, MediaView } from './contracts'

const base = '/api/media'
const busyStates = ['reserving', 'queued', 'processing', 'settling', 'releasing']
const finalStates = ['succeeded', 'failed', 'canceled']
interface History { tasks: MediaView[]; scope: string }
interface Usage { reservedUnits: number; settledUnits: number; availableUnits?: number }

async function read<T>(response: Response) {
  if (!response.ok) throw new Error(String(response.status))
  return response.json() as Promise<T>
}

export function MediaStudio({ config, kind, locale, analytics }: {
  config: MediaConfig; kind: MediaKind; locale: Locale; analytics?: string
}) {
  const words = labels[locale]
  const text = translations[locale]
  const names = { 'launch-assistant': text.workspace, image: text.image, video: text.video, tts: text.voice, 'agent-api': text.agent }
  const services = { copy: text.copy, image: text.image, video: text.video, tts: text.voice, composition: text.film, music: words.music }
  const [load, setLoad] = useState<'loading' | 'login' | 'runError' | null>('loading')
  const activeScope = useRef<string | null>(null)
  const owner = config.ownerFirstRun ? ownerCopy(locale) : null
  const [intro, setIntro] = useState('')
  const [music, setMusic] = useState(false)
  const [history, setHistory] = useState<History | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'runError' | 'unknown' | 'ownerCode' | 'ownerCodeUsed' | 'ownerPending' | null>(null)
  const [copied, setCopied] = useState(false)
  const [ownerCode, setOwnerCode] = useState('')
  const [approved, setApproved] = useState(false)
  const pending = useRef<{ key: string; fingerprint: string } | null>(null)
  const generation = useRef(0)
  const submitting = useRef(false)
  const lastRead = useRef<History | null>(null)
  const units = config.units[kind]
  const running = Boolean(owner && history?.tasks.some(task => !finalStates.includes(task.status)))

  function resetScope(next: string | null) {
    if (activeScope.current !== next) {
      pending.current = null
      setIntro('')
      setMusic(false)
      setApproved(false)
      setError(null)
      activeScope.current = next
    }
  }

  async function refresh(signal?: AbortSignal) {
    const request = ++generation.current
    try {
      const list = await read<History>(await fetch(base + '/tasks', { signal }))
      const totals = await read<Usage>(await fetch(base + '/usage', { signal, headers: { 'X-Media-Scope': list.scope } }))
      if (!signal?.aborted && request === generation.current) {
        resetScope(list.scope)
        setLoad(null)
        if (owner && list.tasks.some(task => task.taskKey === pending.current?.key)) {
          pending.current = null
          setApproved(false)
        }
        if (analytics && lastRead.current?.scope === list.scope) {
          const previous = new Map(lastRead.current.tasks.map(task => [task.taskKey, task]))
          for (const task of list.tasks) reportCompletion(previous.get(task.taskKey), task, analytics)
        }
        lastRead.current = list
        setHistory(list)
        setUsage(totals)
      }
    } catch (error) {
      if (!signal?.aborted && request === generation.current) {
        const signedOut = error instanceof Error && ['401', '403'].includes(error.message)
        setLoad(signedOut ? 'login' : 'runError')
        if (signedOut) resetScope(null)
        lastRead.current = null
        setHistory(null)
        setUsage(null)
      }
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh is recreated on render; effect is keyed on accountReady/locale/owner mode
  useEffect(() => {
    if (!config.accountReady) return
    const controller = new AbortController()
    void refresh(controller.signal)
    const resume = () => {
      if (document.visibilityState !== 'visible') return
      setHistory(null)
      setUsage(null)
      setLoad('loading')
      void refresh(controller.signal)
    }
    document.addEventListener('visibilitychange', resume)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(controller.signal)
    }, 4000)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [config.accountReady, analytics, locale, config.ownerFirstRun])

  async function generate(event: FormEvent) {
    event.preventDefault()
    if (!units || !history || !intro.trim() || busy || submitting.current || (owner && !approved)) return
    const scope = history.scope
    const input = { kind, intro: intro.normalize('NFC').trim(), music: kind === 'launch-assistant' && music }
    const fingerprint = JSON.stringify([history.scope, input])
    if (pending.current && pending.current.fingerprint !== fingerprint) {
      setError('unknown')
      return
    }
    const taskKey = pending.current?.key ?? crypto.randomUUID()
    submitting.current = true
    pending.current = { key: taskKey, fingerprint }
    setBusy(true)
    setError(null)
    try {
      const prior = await fetch(base + '/tasks?taskKey=' + taskKey, { headers: { 'X-Media-Scope': history.scope } })
      if (scope !== activeScope.current) return
      if (!prior.ok) {
        if (prior.status !== 404) throw new Error(String(prior.status))
        const submitted = await fetch(base + '/tasks', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Media-Scope': history.scope },
          body: JSON.stringify({ ...input, taskKey, ...(owner ? { confirmOwnerSpend: true } : { confirmUnits: units }) }),
        })
        if (scope !== activeScope.current) return
        if (!submitted.ok && submitted.status < 500) {
          pending.current = null
          setError(owner && submitted.status === 409 ? 'ownerPending' : 'runError')
          return
        }
        await read<MediaView>(submitted)
      }
      if (scope !== activeScope.current) return
      pending.current = null
      setIntro('')
      setApproved(false)
    } catch {
      if (scope === activeScope.current) setError('unknown')
    } finally {
      await refresh()
      submitting.current = false
      setBusy(false)
    }
  }

  async function changeOwnerSession(signIn: boolean) {
    if (!owner || busy) return
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(base + '/owner-session', signIn ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: ownerCode.trim() }),
      } : { method: 'DELETE' })
      if (!response.ok) {
        setError(response.status === 401 ? 'ownerCode' : response.status === 409 ? 'ownerCodeUsed' : 'runError')
        return
      }
      setOwnerCode('')
      setApproved(false)
      pending.current = null
      await refresh()
    } catch { setError('runError') }
    finally { setBusy(false) }
  }

  async function cancel(task: MediaView) {
    if (!history) return
    const response = await fetch(base + '/tasks/' + task.taskId + '/cancel', {
      method: 'POST', headers: { 'X-Media-Scope': history.scope },
    }).catch(() => null)
    if (!response?.ok) setError('runError')
    await refresh()
  }

  async function copyGuide() {
    try {
      const response = await fetch('/agent.md')
      if (!response.ok) throw new Error()
      await navigator.clipboard.writeText(await response.text())
      setCopied(true)
    } catch { setError('runError') }
  }

  return <section id="tasks" className={owner ? 'live-studio owner-media' : 'panel live-studio'}>
    <div className="panel-heading"><h2>{owner?.title ?? words.heading}</h2>
      {owner ? <div><a href="/?sample=1">{owner.sample}</a>
        {history && <button type="button" className="text-button" disabled={busy}
          onClick={() => void changeOwnerSession(false)}>{owner.signOut}</button>}
      </div> : config.accountReady && <div><a href={'/account?lang=' + locale}>{words.account}</a>
        {config.external && <><a href="/agent.md">{words.guide}</a>
          <button type="button" className="text-button" onClick={copyGuide}>{copied ? words.copied : words.copy}</button></>}
      </div>}
    </div>
    {!owner && <details>
      <summary>{words.services}</summary>
      <ul>{Object.entries(config.services).map(([name, ready]) =>
        <li key={name}>{services[name as keyof typeof services] ?? name} · {ready ? words.configured : words.off}</li>)}</ul>
    </details>}
    {!units ? <p>{owner?.unavailable ?? words.closed}</p> : !history ? owner && load === 'login' ? <form onSubmit={event => {
      event.preventDefault()
      void changeOwnerSession(true)
    }}>
      <label htmlFor="media-owner-code">{owner.code}</label>
      <input type="password" id="media-owner-code" autoComplete="off" required maxLength={64}
        value={ownerCode} disabled={busy} onChange={event => setOwnerCode(event.target.value)} />
      <button type="submit" className="primary" disabled={busy || !ownerCode.trim()}>{owner.signIn}</button>
    </form> : <p role="status">{words[load ?? 'loading']}
      {load === 'runError' && <button type="button" className="text-button" onClick={() => void refresh()}>{words.retry}</button>}</p> : running ? <p role="status">{owner?.busy}</p> : <form onSubmit={generate}>
      <label htmlFor="media-brief">{owner?.brief ?? words.brief}</label>
      <textarea id="media-brief" value={intro} required maxLength={500} rows={3} disabled={busy}
        onChange={event => setIntro(event.target.value)} />
      {kind === 'launch-assistant' && config.services.music && <label className="media-music">
        <input type="checkbox" checked={music} onChange={event => setMusic(event.target.checked)} disabled={busy} /> {owner?.music ?? words.music}
      </label>}
      {owner && <><p>{owner.estimate}</p><label className="owner-approve">
        <input type="checkbox" required checked={approved} disabled={busy} onChange={event => setApproved(event.target.checked)} />
        {owner.allow}</label></>}
      <div className="tools">
        <ImportBrief locale={locale} limit={500} change={setIntro} disabled={busy} />
        <button type="submit" className="primary" aria-busy={busy} disabled={busy || !intro.trim() || Boolean(owner && !approved)}>
        {owner?.run ?? <>{words.generate} · {units} {words.credits}</>}</button>
      </div>
    </form>}
    {error && <p className="error" role="alert">{error === 'ownerCode' ? owner?.wrongCode : error === 'ownerCodeUsed' ? owner?.usedCode :
      error === 'ownerPending' ? owner?.busy : error === 'unknown' ? owner?.unknown ?? words.unknown : owner?.error ?? words.runError}</p>}
    {usage && !owner && <p aria-live="polite">{words.reserved} {usage.reservedUnits} · {words.settled} {usage.settledUnits}
      {usage.availableUnits !== undefined && <> · {words.available} {usage.availableUnits}</>}</p>}
    {history && <section>
      <h3>{owner?.results ?? words.current}</h3>
      {!history.tasks.length && <p>{words.empty}</p>}
      {history.tasks.map(task => {
        const film = task.assets.find(file => file.asset === 'film')
        const image = task.assets.find(file => file.asset === 'image')
        const voice = task.assets.find(file => file.asset === 'voice')
        const captions = task.assets.find(file => file.asset === 'captions')
        const status = owner ? ({ succeeded: owner.ready, failed: owner.failed, canceled: owner.canceled,
          needs_review: owner.reconcile } as Partial<Record<MediaView['status'], string>>)[task.status] ?? owner.pending
          : words.states[task.status]
        return <article className="media-task" key={task.taskKey}>
          <div>{owner ? status : <><strong>{names[task.kind]}</strong> · {status}</>}
            {busyStates.includes(task.status) && <> · {task.completedSteps}/{task.totalSteps}</>}</div>
          {task.taskId && !finalStates.includes(task.status) && !['settling', 'releasing'].includes(task.status) &&
            <button type="button" className="text-button" onClick={() => void cancel(task)}>{owner?.close ?? words.cancel}</button>}
          {!film && image && <img src={image.path} alt={text.image} loading="lazy" />}
          {!film && voice && <audio controls preload="none" src={voice.path} aria-label={text.voice}>
            <track kind="captions" src={captions?.path} label={text.captions} />
          </audio>}
          {film && <video controls playsInline preload="none" src={film.path}>
            <track kind="captions" src={captions?.path} label={text.captions} />
          </video>}
          {task.assets.length > 0 && <ul className="media-links">{task.assets.map(file =>
            <li key={file.asset}><a download={file.file} href={file.path + '?download'}>{file.file} ↓</a></li>)}</ul>}
        </article>
      })}
    </section>}
  </section>
}
