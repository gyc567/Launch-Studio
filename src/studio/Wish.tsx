import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { translations, type Locale } from '../i18n'
import { buildWishCommand, help, repo, SHOW_A7S_LINKS, startGuideUrl, wishes } from './wish-copy'
import { officialLaunchLink } from './site'
import { Dialog, Icon, ImportBrief } from './ui'



export function StartLinks({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(false)
  const [title, licenseLabel, ...steps] = help[locale]
  return <>
    <nav className="start-links" aria-label={title}>
      <button type="button" className="text-button" onClick={() => setOpen(true)}>{title}</button>
      {SHOW_A7S_LINKS && <a href={repo} target="_blank" rel="noreferrer" className="text-button">GitHub · {licenseLabel}</a>}
    </nav>
    {open && <Dialog title={title} locale={locale} close={() => setOpen(false)}>
      <section className="start-help">
        <h2>{title}</h2>
        {/* help[3]（各语言都是「连同公开上手指南一起复制」那一步）在指南隐藏时没有意义 */}
        <ol>{steps.filter((_, index) => SHOW_A7S_LINKS || index !== 1).map(step => <li key={step}>{step}</li>)}</ol>
        {SHOW_A7S_LINKS && <a href={repo} target="_blank" rel="noreferrer">GitHub · {licenseLabel} ↗</a>}
      </section>
    </Dialog>}
  </>
}

const landscapeRidges = Array.from({ length: 32 }, (_, n) => ({
  id: `ridge-${n}`,
  strokeWidth: 0.65 + n / 40,
  d: `M-2 ${33 + n * 3.2} C50 ${32 + n * 1.9} 84 ${92 + n * 1.7} 143 ${72 + n * 2} S214 ${29 + n * 3} 244 ${42 + n * 2.7}`,
}))

// Linework for the public entry point is independent of the protected campaign.
function Landscape() {
  return <svg viewBox="0 0 240 116" width="240" height="116" aria-hidden="true">
    <rect width="240" height="116" fill="#ebe8de" />
    <circle cx="157" cy="42" r="23" fill="#df744e" />
    {landscapeRidges.map(ridge =>
      <path key={ridge.id} fill="none" stroke="#303633" strokeWidth={ridge.strokeWidth} d={ridge.d} />)}
    <path d="M43 39 117 14 84 54 71 40Z" fill="#fff" stroke="#292c29" strokeLinejoin="round" />
    <path d="m71 40 46-26-54 19 3 15Z" fill="#292c29" />
  </svg>
}

// 恢复 A7s 入口时取消下面注释块，并重新用上这份文案。
// biome-ignore lint/correctness/noUnusedVariables: 留给注释中的 A7s 入口恢复
const examples: Record<Locale, [string, string]> = {
  en: ['Try the studio', 'Explore behavior analytics sample'],
  zh: ['体验短剧工作台', '查看行为分析示例'],
  ja: ['ローンチアシスタントを試す', '行動分析の例を見る'],
  ko: ['출시 도우미 체험', '행동 분석 예시 보기'],
  de: ['Launch-Assistent testen', 'Beispielanalyse ansehen'],
  fr: ['Essayer l’assistant de lancement', 'Voir un exemple d’analyse'],
  es: ['Probar el asistente de lanzamiento', 'Ver ejemplo de análisis'],
  pt: ['Testar o assistente de lançamento', 'Ver exemplo de análise'],
}

export function Wish({ locale, enter, interactive, openGrowth }: {
  locale: Locale; interactive: boolean; enter: () => void; openGrowth?: () => void
}) {
  void openGrowth
  // undefined until the browser hands off the field, null for an untouched
  // preset, and a string (including an intentional empty string) for edits.
  const [draft, setDraft] = useState<string | null>()
  const [preset, setPreset] = useState<'example' | 'alternative' | 'second'>('example')
  const [feedback, setFeedback] = useState<{ command: string; copied: boolean }>()
  const field = useRef<HTMLTextAreaElement>(null)
  const text = translations[locale]
  const copy = wishes[locale]
  const idea = draft ?? copy[preset]
  const file = 'start.md'
  const url = startGuideUrl
  const [before, after] = copy.hint.split('{guide}')  // 仅 SHOW_A7S_LINKS 时使用

  useLayoutEffect(() => {
    const input = field.current!
    if (draft === undefined) {
      // SSR shows the example as a placeholder. Do not assign to .value on
      // handoff: doing so can end an IME composition or move the caret.
      if (input.value || document.activeElement === input) {
        setDraft(input.value)
      } else {
        // The browser only applies this default to a pristine textarea.
        input.defaultValue = idea
        setDraft(input.value === idea ? null : input.value)
      }
    } else if (draft === null && input.value !== idea) {
      input.value = idea
    }
  }, [draft, idea])

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure textarea height whenever idea text changes
  useEffect(() => {
    const element = field.current!
    function resize() {
      element.style.height = 'auto'
      element.style.height = `${element.scrollHeight}px`
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [idea])
  // A7s 引导隐藏时，指令里不能出现 A7s 的公开指南地址 —— 用无指南版前缀。
  const command = buildWishCommand(copy, idea)
  const status = feedback?.command === command ? feedback : undefined

  async function copyWish() {
    try {
      await navigator.clipboard.writeText(command)
      setFeedback({ command, copied: true })
    } catch { setFeedback({ command, copied: false }) }
  }

  return <main className="wish-home">
    <button type="button" className="try-tool" disabled={!interactive} aria-label={officialLaunchLink ? text.preview : copy.tryIt} onClick={enter}>
      <Landscape />{!officialLaunchLink && <span>{copy.tryIt} <Icon name="open" /></span>}
    </button>
    <h1>{locale === 'zh'
      ? <>{copy.title.split('，')[0]}<span>，</span><br />{copy.title.split('，')[1]}</>
      : copy.title}</h1>
    <p>{SHOW_A7S_LINKS
      ? <>{before}<a href={url} title={help[locale][1]} target="_blank" rel="noreferrer">{file}</a>{after}</>
      : copy.hintPlain}</p>
    <div className="composer wish">
      <textarea aria-label={copy.label} rows={2} ref={field} maxLength={2000} defaultValue={draft === null ? idea : ''} placeholder={copy[preset]}
        onInput={event => { setDraft(event.currentTarget.value); setFeedback(undefined) }} />
      <div className="tools">
        <ImportBrief locale={locale} limit={2000} disabled={!interactive} change={value => {
          if (!field.current) return
          field.current.value = value
          setDraft(value)
          setFeedback(undefined)
          field.current.focus()
        }} />
        <span className="file-types" aria-hidden="true">.txt / .md</span>
        <button type="button" className="primary" onClick={copyWish} disabled={!interactive || !idea.trim()}>
          <Icon name={status?.copied ? 'tick' : 'copy'} />{copy.copy}
        </button>
      </div>
    </div>
    <div role="status" className="copy-state">{status && (status.copied ? copy.copied : copy.manual)}</div>
    {status && !status.copied && <textarea className="manual" aria-label={copy.manual} readOnly value={command}
      onFocus={event => event.target.select()} rows={5} />}
    <nav className="mode-nav" aria-label={text.examples}>
      {(['example', 'alternative', 'second'] as const).map((key, index) =>
        <button type="button" key={key} disabled={!interactive} aria-pressed={draft == null && preset === key}
          onClick={() => { setDraft(null); setFeedback(undefined); setPreset(key); field.current?.focus() }}>
          <Icon name={(['launch-assistant', 'image', 'tts'] as const)[index]} />
          {[text.workspace, text.image, text.voice][index]}
        </button>)}
    </nav>
    {/* A7s 引导入口已隐藏：本项目已接入 A7s.ai，页面不该再引导用户去 A7s 发布或看演示。 */}
    {/* 恢复时把 SHOW_A7S_LINKS 改回 true，并取下面这段注释即可。 */}
    {/* <div className="wish-links">
      <a className="text-button" href="https://launch.a7s.ai/" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
        <Icon name="video" />{examples[locale][0]}<Icon name="open" />
      </a>
      {openGrowth && <button type="button" className="text-button" disabled={!interactive} onClick={openGrowth}>
        <Icon name="chart" />{examples[locale][1]}<Icon name="open" />
      </button>}
    </div> */}
  </main>
}
