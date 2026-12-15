import { useEffect, useRef, useState, type ReactNode } from 'react'
import { languageNames, translations, type Locale } from '../i18n'
import { siteSeo } from './site'
import { words } from './words'

const paths = {
  chart: 'M4 3v17h17M9 16v-5m5 5V6m5 10V9',
  lock: 'M6 10h12v10H6ZM8 10V7a4 4 0 1 1 8 0v3M12 14v2',
  menu: 'M4 6h16M4 12h16M4 18h16',
  panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16',
  close: 'M6 6l12 12M6 18 18 6',
  add: 'M12 4v16M4 12h16',
  edit: 'M14 4H5q-2 0-2 2v13q0 2 2 2h13q2 0 2-2v-9M9 15l1-4L19 2l3 3-9 9Z',
  copy: 'M10 8h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2ZM4 16q-1 0-1-2V5q0-2 2-2h9q2 0 2 1',
  globe: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18Z',
  send: 'M12 20V4m-7 7 7-7 7 7',
  open: 'M5 19 19 5M7 5h12v12',
  download: 'M5 20h14M12 3v12M6 9l6 6 6-6',
  tick: 'M4 12l5 5L20 6',
  'launch-assistant': 'M3 7h18v13H3ZM8 7V4h8v3M3 13h18M12 12v2',
  image: 'M4 4h16v16H4ZM4 16l5-5 5 5 2-2 4 4M15 8a1 1 0 1 0 2 0 1 1 0 1 0-2 0Z',
  video: 'M5 5h14q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM10 9v6l5-3Z',
  tts: 'M3 10v4M7 6v12M12 3v18M17 7v10M21 10v4',
  'agent-api': 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  admin: 'M12 3 4 6v6q0 5 8 9 8-4 8-9V6ZM9 12l2 2 4-4',
  history: 'M4 8a9 9 0 1 1-1 7M3 3v6h6m3-2v5l3 2',
  scissors: 'M9 7.2 17 18M9 16.8 17 6M7 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm0 12a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
}
export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.65"><path d={paths[name]} /></svg>
}

export function Brand({ official }: { official: boolean }) {
  return <a className="brand" href="/">
    <svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26" fill="currentColor">
      <path d="m1 12 12-10 12 10-4 3-8-7-8 7zm0 7 12-10 12 10-4 3-8-7-8 7zm9 2 3-3 3 3-3 3z" />
    </svg>{official ? 'a7S Builder' : (siteSeo.siteName || 'Launch Studio')}
  </a>
}

export function Language({ locale, change }: { locale: Locale; change: (value: Locale) => void }) {
  return <label className="language"><Icon name="globe" />
    <select aria-label={translations[locale].language} value={locale} onChange={event => change(event.target.value as Locale)}>
      {Object.entries(languageNames).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
    </select>
  </label>
}

export function Dialog({ title, locale, close, drawer, children }: {
  title: string; locale: Locale; close: () => void; drawer?: boolean; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = ref.current!
    const opener = document.activeElement
    element.showModal()
    return () => {
      element.close()
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) opener.focus()
    }
  }, [])
  function dismiss() {
    ref.current?.close()
    close()
  }
  return <dialog ref={ref} aria-label={title} className={drawer ? 'drawer' : 'login-dialog'} onCancel={event => { event.preventDefault(); dismiss() }}
    onKeyDown={event => { if (event.key === 'Escape') dismiss() }}
    onClick={event => { if (event.target === ref.current) dismiss() }}>
    <div>
      <button type="button" className="icon-btn dismiss" onClick={dismiss} aria-label={words[locale].close}><Icon name="close" /></button>
      {children}
    </div>
  </dialog>
}

export function ImportBrief({ locale, limit, change, disabled }: {
  locale: Locale; limit: number; change: (text: string) => void; disabled?: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const [invalid, setInvalid] = useState(false)
  const copy = words[locale]
  return <>
    <input hidden type="file" accept=".txt,.md" ref={input} onChange={async event => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file) return
      try {
        if (!/\.(txt|md)$/i.test(file.name) || file.size > limit * 4) throw new Error()
        const contents = (await file.text()).trim()
        if (!contents || contents.length > limit || /[\u0000\ufffd]/.test(contents)) throw new Error()
        setInvalid(false)
        change(contents)
      } catch { setInvalid(true) }
    }} />
    <button type="button" className="attach icon-btn" title={copy.attach} aria-label={copy.attach}
      disabled={disabled} onClick={() => input.current?.click()}><Icon name="add" /></button>
    {invalid && <span role="alert" className="error">{copy.invalid}</span>}
  </>
}
