import { useEffect, useState } from 'react'
import type { ClipEntitlement } from '../clip/entitlement'
import type { ClipPlan } from '../clip/plan'
import { PLATFORM_PRESETS, type ClipPlatform } from '../clip/presets'
import { translations, type Locale } from '../i18n'
import { Icon } from './ui'

interface ClipPresetInfo {
  id: string
  label: string
  width: number
  height: number
  fps: number
  minSec: number
  recMaxSec: number
}

interface ClipGenre {
  id: string
  label: string
  hint: string
}

/** 用户自定义词表（按节拍类型分组） */
type CustomBeats = Partial<Record<'setup' | 'false_solution' | 'real_problem' | 'landing' | 'hook', string[]>>

interface ClipOutput {
  platform: string
  /** 第几条（同一平台可能有多条：完整版 + 爆点版） */
  index?: number
  video: string
  cover: string
  copy: string
  zip: string
  durationSec: number
  width: number
  height: number
  bytes: number
}

interface ClipJob {
  jobId: string
  status: string
  outputs: ClipOutput[]
  plan?: ClipPlan
  warnings?: string[]
}

/**
 * 爆点曲线 —— 把「哪里有戏」画出来。
 * 面积是节拍强度曲线（越高越炸），竖线是剪辑切点（落在剧情转折上）。
 */
function BeatCurveView({ plan, label }: { plan: ClipPlan; label: string }) {
  const curve = plan.beatCurve
  if (!curve || !curve.values.length) return null
  const width = 100
  const height = 28
  const max = curve.max || 1
  const points = curve.values
    .map((value, index) => {
      const x = (index / Math.max(curve.values.length - 1, 1)) * width
      const y = height - (value / max) * height
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    .join(' ')
  const total = curve.values.length * curve.step
  // 切点标记要标**切点处**的节拍，而不是段内最强的那个
  // （段的起点往往正是转折点，而段内最强节拍可能在段的末尾）
  const cuts = plan.segments.map(segment => {
    const at = segment.start
    const near = plan.beats.find(b => Math.abs(b.at - at) <= 1.5)
    return {
      at,
      label: near?.label ?? segment.beat?.label ?? '',
      title: near?.text ?? segment.beat?.text ?? '',
    }
  })
  return (
    <div className="clip-curve">
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="clip-curve-svg" role="img"
        aria-label={label}>
        <polyline points={points} fill="none" stroke="currentColor" strokeWidth="0.8" vectorEffect="non-scaling-stroke" />
        {cuts.map(cut => {
          const x = total > 0 ? (cut.at / total) * width : 0
          return (
            <line key={`${cut.at}-${cut.label}`} x1={x} y1="0" x2={x} y2={height}
              stroke="var(--primary, #f60)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          )
        })}
      </svg>
      <div className="clip-curve-cuts">
        {cuts.map(cut => (
          <span key={`${cut.at}-label`} className="clip-curve-cut" title={cut.title}>
            {seconds(cut.at)} {cut.label}
          </span>
        ))}
      </div>
    </div>
  )
}

function seconds(value: number) {
  return `${value.toFixed(2)}s`
}

/**
 * 一键剪辑面板。
 *
 * 只做界面：所有计算都在 Worker 里（src/clip-api.ts），渲染在本地渲染机里
 * （scripts/render-agent.mjs）。渲染机没起来时后端会明确报错，这里原样显示，
 * 绝不假装成功。
 */
export function ClipPanel({
  locale,
  locked,
  showSubscribe = true,
}: {
  locale: Locale
  locked: boolean
  /** 是否显示订阅区块（默认显示；设 SHOW_SUBSCRIBE=false 才隐藏） */
  showSubscribe?: boolean
}) {
  const text = translations[locale]
  const [platforms, setPlatforms] = useState<ClipPresetInfo[]>([])
  const [entitlement, setEntitlement] = useState<ClipEntitlement | null>(null)
  const [platform, setPlatform] = useState<ClipPlatform>('douyin')
  const [genres, setGenres] = useState<ClipGenre[]>([])
  const [genre, setGenre] = useState('general')
  const [customBeats, setCustomBeats] = useState<CustomBeats>({})
  const [showCustom, setShowCustom] = useState(false)
  const [dictionaryState, setDictionaryState] = useState<'unknown' | 'loaded' | 'saved' | 'local' | 'failed'>('unknown')
  const [dictionaryNote, setDictionaryNote] = useState<string | null>(null)
  const [intro, setIntro] = useState('')
  const [plan, setPlan] = useState<ClipPlan | null>(null)
  const [job, setJob] = useState<ClipJob | null>(null)
  const [busy, setBusy] = useState<'plan' | 'render' | 'save' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    fetch('/api/clip/presets')
      .then(async response => {
        if (!response.ok) throw new Error('presets')
        return response.json() as Promise<{
          platforms: ClipPresetInfo[]
          genres: ClipGenre[]
          entitlement: ClipEntitlement
        }>
      })
      .then(data => {
        if (!active) return
        setPlatforms(data.platforms)
        setGenres(data.genres ?? [])
        setEntitlement(data.entitlement)
      })
      .catch(() => {
        if (active) setError(text.clipFailed)
      })
    return () => { active = false }
    // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读一次门禁状态
  }, [])

  // 读回上次保存的词表（M6）：刷新页面不丢用户的题材与自定义词
  useEffect(() => {
    let active = true
    fetch('/api/clip/dictionary')
      .then(async response => {
        if (!response.ok) throw new Error('dictionary')
        return response.json() as Promise<{
          stored: boolean
          reason?: string
          message?: string
          genreId?: string
          customBeats?: CustomBeats
        }>
      })
      .then(data => {
        if (!active) return
        if (data.stored) {
          setGenre(data.genreId ?? 'general')
          setCustomBeats(data.customBeats ?? {})
          setDictionaryState('loaded')
          return
        }
        if (data.reason === 'd1_not_configured') {
          // 没有数据库 → 退回浏览器本地保存，并如实说明
          const raw = window.localStorage.getItem('clip-dictionary')
          if (raw) {
            try {
              const saved = JSON.parse(raw) as { genreId?: string; customBeats?: CustomBeats }
              if (saved.genreId) setGenre(saved.genreId)
              if (saved.customBeats) setCustomBeats(saved.customBeats)
            } catch {
              // 本地缓存坏了就当没有
            }
          }
          setDictionaryState('local')
          setDictionaryNote(data.message ?? null)
          return
        }
        setDictionaryState('loaded')
      })
      .catch(() => {
        if (active) setDictionaryState('failed')
      })
    return () => { active = false }
    // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时读一次
  }, [])

  async function saveDictionary() {
    if (busy) return
    setBusy('save')
    setError(null)
    try {
      const response = await fetch('/api/clip/dictionary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ genre, customBeats }),
      })
      const data = (await response.json()) as { stored?: boolean; message?: string }
      if (!response.ok || !data.stored) {
        // 没存上 → 如实告知，并退回本地保存（不能假装存了）
        window.localStorage.setItem('clip-dictionary', JSON.stringify({ genreId: genre, customBeats }))
        setDictionaryState('local')
        setDictionaryNote(data.message ?? null)
        return
      }
      setDictionaryState('saved')
      setDictionaryNote(null)
    } catch {
      window.localStorage.setItem('clip-dictionary', JSON.stringify({ genreId: genre, customBeats }))
      setDictionaryState('local')
      setDictionaryNote(null)
    } finally {
      setBusy(null)
    }
  }

  async function post(path: string, payload: Record<string, unknown>) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (response.status === 401) {
      throw new Error('sign_in_required')
    }
    if (response.status === 402) {
      const gate = data?.entitlement as ClipEntitlement | undefined
      if (gate) setEntitlement(gate)
      throw new Error(String(data?.message ?? text.clipSubscribe))
    }
    if (!response.ok || !data) {
      throw new Error(String(data?.message ?? text.clipFailed))
    }
    return data
  }

  async function generatePlan() {
    if (busy || locked) return
    setBusy('plan')
    setError(null)
    setCopied(null)
    try {
      const data = await post('/api/clip/plan', { platform, intro, genre, customBeats })
      setPlan((data.plan as ClipPlan) ?? null)
      setJob(null)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : text.clipFailed)
    } finally {
      setBusy(null)
    }
  }

  async function renderClip() {
    if (busy || locked) return
    setBusy('render')
    setError(null)
    setCopied(null)
    try {
      const data = await post('/api/clip/render', { platform, intro, genre, customBeats })
      setJob(data as unknown as ClipJob)
      setPlan((data.plan as ClipPlan) ?? plan)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : text.clipFailed)
    } finally {
      setBusy(null)
    }
  }

  async function copyText(value: string, id: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(id)
    } catch {
      setError(text.clipFailed)
    }
  }

  function choose(next: ClipPlatform) {
    setPlatform(next)
    setPlan(null)
    setJob(null)
    setError(null)
    setCopied(null)
  }

  const lockedByPlan = entitlement ? !entitlement.allowed : false
  const pricing = entitlement?.pricing
  const active = platforms.length ? platforms : CLIP_FALLBACK_PLATFORMS
  const warnings = plan?.warnings ?? []

  return <div className="clip-panel">
    <section className="clip-platforms" aria-label={text.clipPlatform}>
      {active.map(info => {
        const preset = PLATFORM_PRESETS[info.id as ClipPlatform]
        return <button type="button" key={info.id} className="clip-platform" aria-pressed={platform === info.id}
          onClick={() => choose(info.id as ClipPlatform)}>
          <strong>{info.label}</strong>
          <span>{text.clipFormat} {info.width}×{info.height}</span>
          <span>{text.clipDurationRange} {info.minSec}–{info.recMaxSec}s</span>
          <span>{text.clipFps} {info.fps}</span>
          {preset && <span>{text.clipSubtitlePos} {preset.subtitle.y}px / {preset.layout}</span>}
        </button>
      })}
    </section>

    {showSubscribe && lockedByPlan && pricing ? <section className="clip-subscribe">
      <h2>{pricing.name}</h2>
      <p className="clip-price">{pricing.price} {text.clipPriceUnit}</p>
      <ul>{pricing.features.map(feature => <li key={feature}>{feature}</li>)}</ul>
      <button type="button" className="primary" onClick={() => setError(text.clipSubscribeNote)}>
        {text.clipSubscribe}<Icon name="open" />
      </button>
      <p className="clip-note">{text.clipSubscribeNote}</p>
    </section> : <>
      {genres.length > 0 && <div className="clip-genre">
        <label className="clip-label" htmlFor="clip-genre-select">{text.clipGenre}</label>
        <select id="clip-genre-select" value={genre} onChange={event => setGenre(event.target.value)}>
          {genres.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        {genres.find(item => item.id === genre)?.hint
          ? <span className="clip-genre-hint">{genres.find(item => item.id === genre)?.hint}</span>
          : null}
        <button type="button" className="text-button" onClick={() => setShowCustom(value => !value)}>
          {showCustom ? text.clipCustomHide : text.clipCustom}
        </button>
        <button type="button" className="text-button" onClick={saveDictionary} disabled={busy === 'save'}>
          {busy === 'save' ? text.clipSaving : text.clipSave}
        </button>
        {dictionaryState === 'saved' && <span className="clip-dict-state">{text.clipSaved}</span>}
        {dictionaryState === 'loaded' && <span className="clip-dict-state">{text.clipDictionaryLoaded}</span>}
        {dictionaryState === 'local' && <span className="clip-dict-state">{text.clipDictionaryLocal}</span>}
      </div>}
      {dictionaryNote && <p className="clip-custom-hint">{dictionaryNote}</p>}
      {showCustom && <div className="clip-custom">
        <p className="clip-custom-hint">{text.clipCustomHint}</p>
        {(['setup', 'false_solution', 'real_problem', 'landing', 'hook'] as const).map(type => (
          <div key={type} className="clip-custom-row">
            <label className="clip-label" htmlFor={`clip-custom-${type}`}>{text[`clipBeat_${type}` as const]}</label>
            <input
              id={`clip-custom-${type}`}
              type="text"
              value={(customBeats[type] ?? []).join('、')}
              placeholder={text.clipCustomPlaceholder}
              onChange={event => {
                const words = event.target.value.split(/[、,，\s]+/).map(word => word.trim()).filter(Boolean)
                setCustomBeats(current => ({ ...current, [type]: words }))
              }}
            />
          </div>
        ))}
      </div>}
      <label className="clip-label" htmlFor="clip-brief">{text.brief}</label>
      <textarea id="clip-brief" value={intro} onChange={event => setIntro(event.target.value)}
        maxLength={500} rows={3} disabled={busy !== null || locked}
        placeholder={text.clipPremiseHint} />
      <div className="clip-actions">
        <button type="button" className="text-button" disabled={busy !== null || locked}
          onClick={() => setIntro(text.samplePrompt)}>{text.useExample}</button>
        <button type="button" className="primary" disabled={busy !== null || locked || !intro.trim()} aria-busy={busy === 'plan'}
          onClick={generatePlan}>{busy === 'plan' ? text.clipPlanBusy : text.clipPlanButton}<Icon name="send" /></button>
        <button type="button" className="primary" disabled={busy !== null || locked} aria-busy={busy === 'render'}
          onClick={renderClip}>{busy === 'render' ? text.clipRenderBusy : text.clipRenderButton}<Icon name="video" /></button>
      </div>
    </>}

    {error && <p role="alert" className="error">{error}</p>}

    {warnings.length > 0 && <section className="clip-warnings">
      <h2>{text.clipWarnings}</h2>
      <ul>{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
    </section>}

    {plan ? <section className="clip-plan">
      <div className="panel-heading">
        <h2>{text.clipSegments}</h2>
        <span>{text.clipCaptionCount} {plan.captions.length}</span>
      </div>
      {plan.strategy === 'beats' && <div className="panel-heading">
        <h2>{text.clipCurve}</h2>
        <span>{text.clipBeatMode}</span>
      </div>}
      {plan.dictionary && <p className="clip-dictionary">
        {text.clipDictionary}: {plan.dictionary.label}
        {plan.dictionary.customCount > 0 ? ` · ${text.clipCustomCount} ${plan.dictionary.customCount}` : ''}
      </p>}
      <BeatCurveView plan={plan} label={text.clipCurve} />
      <ol className="clip-segments">{plan.segments.map(segment => <li key={segment.index} className="clip-segment">
        <span className="clip-time">{seconds(segment.start)} – {seconds(segment.end)}</span>
        <span className="clip-duration">{text.clipDuration} {seconds(segment.duration)}</span>
        <span className="clip-score">{text.clipScore} {segment.score.toFixed(2)}</span>
        {segment.beat && <span className="clip-beat">{segment.beat.label}</span>}
        <span className="clip-reason">{segment.reason}</span>
      </li>)}</ol>
      <div className="panel-heading">
        <h2>{text.clipCover}</h2>
        <span>{plan.cover.width}×{plan.cover.height} · {seconds(plan.cover.atSec)}</span>
      </div>
      <p className="clip-cover-text">{plan.cover.title} — {plan.cover.subtitle}</p>
      <div className="panel-heading">
        <h2>{text.clipCopy}</h2>
      </div>
      <div className="clip-copy">
        <div className="clip-copy-row">
          <span>{text.clipCopyTitle}</span>
          <p>{plan.copy.title}</p>
          <button type="button" className="text-button" onClick={() => copyText(plan.copy.title, 'title')}>
            {text.clipCopyButton}
          </button>
        </div>
        <div className="clip-copy-row">
          <span>{text.clipCopyDescription}</span>
          <p>{plan.copy.description}</p>
          <button type="button" className="text-button" onClick={() => copyText(plan.copy.description, 'description')}>
            {text.clipCopyButton}
          </button>
        </div>
        <div className="clip-copy-row">
          <span>{text.clipCopyTags}</span>
          <p>{plan.copy.tags.map(tag => `#${tag}`).join(' ')}</p>
          <button type="button" className="text-button" onClick={() => copyText(plan.copy.tags.map(tag => `#${tag}`).join(' '), 'tags')}>
            {text.clipCopyButton}
          </button>
        </div>
      </div>
      <p role="status" className="copy-state">{copied ? text.clipCopied : null}</p>
    </section> : !busy && <p className="clip-empty">{text.clipEmpty}</p>}

    {job && job.outputs.length > 0 && <section className="clip-output">
      <div className="panel-heading">
        <h2>{text.clipOutput}</h2>
        <span>{job.jobId}</span>
      </div>
      {job.outputs.map((output, outputIndex) => <div key={`${output.platform}-${output.index ?? outputIndex}`} className="clip-output-item">
        <video controls playsInline preload="metadata" aria-label={text.clipOutput}
          src={`/api/clip/outputs/${job.jobId}/${output.video}`}>
          <track kind="captions" src="/sample/captions.vtt" srcLang="en" label={text.captions} />
        </video>
        <img src={`/api/clip/outputs/${job.jobId}/${output.cover}`} alt={text.clipCover} />
        <a className="primary" href={`/api/clip/outputs/${job.jobId}/${output.zip}`} download>
          {text.clipDownloadKit}<Icon name="download" />
        </a>
      </div>)}
    </section>}
  </div>
}

const CLIP_FALLBACK_PLATFORMS: ClipPresetInfo[] = Object.values(PLATFORM_PRESETS).map(preset => ({
  id: preset.id,
  label: preset.label,
  width: preset.width,
  height: preset.height,
  fps: preset.fps,
  minSec: preset.minSec,
  recMaxSec: preset.recMaxSec,
}))
