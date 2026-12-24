import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { translations, type Locale, type Messages } from '../i18n'
import type { TrendEntitlement, TrendPlan, TrendPlanId } from '../trend/plans'
import type { TrendAnalysis, TrendPlotBeat } from '../trend/schema'
import { splitTrendSourceText } from '../trend/source-text'
import type { TrendAnalysisSummary, TrendProduct, TrendQuotaResult } from '../trend/store'
import { TrendFeedPanel } from './TrendFeed'
import { Icon } from './ui'
import { words } from './words'

interface EntitlementResponse {
  entitlement: TrendEntitlement
  plans: readonly TrendPlan[]
  planId: TrendEntitlement['planId']
  plan: TrendPlan | null
  canRemix: boolean
  canRender: boolean
  monthlyAnalyses: number
  monthlyProduces: number
  used: number
  remaining: number
  produceUsed: number
  produceRemaining: number
  stored: boolean
  message?: string
}

interface AnalysisDetail {
  id: string | null
  url: string
  title: string
  status: 'completed' | 'failed'
  error?: string | null
  createdAt?: number
  analysis: TrendAnalysis | null
  stored: boolean
}

interface RemixBeat {
  role: string
  time_range: string
  visual: string
  voiceover: string
  product_integration: string
}

interface RemixScript {
  title: string
  logline: string
  total_duration_sec: number
  beats: RemixBeat[]
  closing: {
    price_anchor: string
    urgency: string
    cta: string
  }
  compliance_notes: string[]
}

interface ProductDraft {
  name: string
  audience: string
  feature: string
  advantage: string
  benefit: string
  evidence: string
  priceAnchor: string
}

/** 渲染机回传的出片产物 */
interface ProduceResult {
  filmPath?: string | null
  posterPath?: string | null
  zipPath?: string | null
  shots?: number | null
  durationSec?: number | null
  outputs?: Record<string, { name?: string; url?: string }>
}

/** 一键出片任务（running / completed / failed） */
interface ProduceJob {
  id: string
  jobId: string
  status: 'running' | 'completed' | 'failed'
  progress: string
  error: string | null
  result: ProduceResult | null
  createdAt: number
}

const EMPTY_DRAFT: ProductDraft = {
  name: '',
  audience: '',
  feature: '',
  advantage: '',
  benefit: '',
  evidence: '',
  priceAnchor: '',
}

const LOCAL_PRODUCTS_KEY = 'trend-products'
const HIGH_RISK_PATTERN =
  /绝对化|极限词|最好|最快|最强|最低|第一|百分百|100%|根治|治愈|包治|无效退款|国家级|顶级|全网最低|guarantee|cure|#1|\bbest\b/i

type BusyKind = 'analyze' | 'product' | 'delete' | 'remix' | 'produce' | null
type TrendTab = 'feed' | 'analyze'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function readTextList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(readText).filter(Boolean) : []
}

/**
 * 支持直接粘贴抖音分享口令（自动提取其中的 http/https 链接）。
 * 链接之外的原文（#话题标签、标题文案）由 splitTrendSourceText 一并带出。
 */
export function extractTrendUrl(raw: string): string | null {
  return splitTrendSourceText(raw).url
}

function normalizeRemix(raw: unknown): RemixScript {
  const root = isRecord(raw) && isRecord(raw.remix) ? raw.remix : isRecord(raw) ? raw : {}
  const closing = isRecord(root.closing) ? root.closing : {}
  const duration = Number(root.total_duration_sec)
  const beats = Array.isArray(root.beats) ? root.beats.filter(isRecord) : []
  return {
    title: readText(root.title),
    logline: readText(root.logline),
    total_duration_sec: Number.isFinite(duration) && duration > 0 ? duration : 0,
    beats: beats.map(beat => ({
      role: readText(beat.role),
      time_range: readText(beat.time_range),
      visual: readText(beat.visual),
      voiceover: readText(beat.voiceover),
      product_integration: readText(beat.product_integration),
    })),
    closing: {
      price_anchor: readText(closing.price_anchor),
      urgency: readText(closing.urgency),
      cta: readText(closing.cta),
    },
    compliance_notes: readTextList(root.compliance_notes),
  }
}

/** 后端出片任务记录 → 界面用的结构 */
function normalizeProduceJob(raw: Record<string, unknown>): ProduceJob {
  const result = isRecord(raw.result) ? raw.result as unknown as ProduceResult : null
  const status = raw.status === 'completed'
    ? 'completed' as const
    : raw.status === 'failed'
      ? 'failed' as const
      : 'running' as const
  return {
    id: readText(raw.id),
    jobId: readText(raw.jobId),
    status,
    progress: readText(raw.progress),
    error: typeof raw.error === 'string' ? raw.error : null,
    result,
    createdAt: Number(raw.createdAt) || 0,
  }
}

function readLocalProducts(): TrendProduct[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_PRODUCTS_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecord).map(item => ({
      id: readText(item.id),
      profileId: 'local',
      name: readText(item.name),
      audience: readText(item.audience),
      feature: readText(item.feature),
      advantage: readText(item.advantage),
      benefit: readText(item.benefit),
      evidence: readText(item.evidence),
      priceAnchor: readText(item.priceAnchor),
      createdAt: Number(item.createdAt) || Date.now(),
    })).filter(item => item.id && item.name)
  } catch {
    return []
  }
}

function writeLocalProducts(products: TrendProduct[]) {
  try {
    window.localStorage.setItem(LOCAL_PRODUCTS_KEY, JSON.stringify(products))
  } catch { /* Optional local fallback. */ }
}

function toSeconds(token: string): number {
  if (token.includes(':')) {
    const [minutes, seconds] = token.split(':').map(Number)
    return (minutes || 0) * 60 + (seconds || 0)
  }
  return Number(token) || 0
}

function beatRange(beat: TrendPlotBeat, index: number, total: number): [number, number] {
  const match = /(\d+(?:\.\d+)?(?::\d+(?:\.\d+)?)?)\s*[-–~—]\s*(\d+(?:\.\d+)?(?::\d+(?:\.\d+)?)?)/.exec(
    beat.time_range,
  )
  if (match) {
    const start = toSeconds(match[1])
    const end = toSeconds(match[2])
    if (end > start) return [start, end]
  }
  const step = total / Math.max(1, index + 1)
  return [index * step, (index + 1) * step]
}

/**
 * 情绪曲线 —— 复用一键剪辑爆点曲线的视觉语言，
 * 用 SVG 折线画出 plot_beats[].intensity 随时间轴的起伏。
 */
function TrendEmotionCurve({ beats, duration, label }: {
  beats: TrendPlotBeat[]
  duration: number
  label: string
}) {
  if (!beats.length) return null
  const width = 600
  const height = 168
  const pad = { top: 24, right: 18, bottom: 32, left: 28 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const fallbackTotal = Math.max(duration, beats.length * 5, 1)
  const ranges = beats.map((beat, index) => beatRange(beat, index, fallbackTotal))
  const total = Math.max(duration, ...ranges.map(range => range[1]), 1)
  const x = (sec: number) => pad.left + (Math.min(Math.max(sec, 0), total) / total) * innerW
  const y = (score: number) => pad.top + (1 - Math.min(Math.max(score, 0), 10) / 10) * innerH
  const points = beats.map((beat, index) => {
    const [start, end] = ranges[index]
    const mid = (start + end) / 2
    return { x: x(mid), y: y(beat.intensity), beat, start, end }
  })
  const polyline = points.map(point => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ')
  const baseline = pad.top + innerH
  const area = `${pad.left},${baseline} ${polyline} ${width - pad.right},${baseline}`

  return <div className="trend-curve">
    <svg viewBox={`0 0 ${width} ${height}`} className="trend-curve-svg" role="img" aria-label={label}>
      <title>{label}</title>
      {[0, 5, 10].map(tick => (
        <g key={tick}>
          <line x1={pad.left} y1={y(tick)} x2={width - pad.right} y2={y(tick)}
            stroke="var(--a7s-hairline)" strokeWidth="1" strokeDasharray={tick === 0 ? undefined : '3 4'} />
          <text x={pad.left - 8} y={y(tick) + 3.5} textAnchor="end" className="trend-curve-axis">{tick}</text>
        </g>
      ))}
      <polygon points={area} fill="var(--a7s-seal-soft)" />
      {points.map((point, index) => (
        <line key={`grid-${point.beat.role}-${point.start}`} x1={x(point.start)} y1={pad.top}
          x2={x(point.start)} y2={baseline} stroke="var(--a7s-hairline-strong)" strokeWidth="1"
          strokeDasharray="2 4" opacity={index === 0 ? 0 : 0.8} />
      ))}
      <polyline points={polyline} fill="none" stroke="var(--a7s-seal)" strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round" />
      {points.map(point => (
        <g key={`${point.beat.role}-${point.beat.time_range}`}>
          <circle cx={point.x} cy={point.y} r="4" fill="var(--a7s-surface)" stroke="var(--a7s-seal)" strokeWidth="2">
            <title>{`${point.beat.role} (${point.beat.time_range}) · ${point.beat.emotion} · ${point.beat.intensity}/10`}</title>
          </circle>
          <text x={point.x} y={point.y - 9} textAnchor="middle" className="trend-curve-score">
            {point.beat.intensity}
          </text>
          <text x={(x(point.start) + x(point.end)) / 2} y={height - 14} textAnchor="middle"
            className="trend-curve-role">
            {point.beat.role}
          </text>
          <text x={(x(point.start) + x(point.end)) / 2} y={height - 2} textAnchor="middle"
            className="trend-curve-emotion">
            {point.beat.emotion}
          </text>
        </g>
      ))}
    </svg>
  </div>
}

function formatRemixText(remix: RemixScript, text: Messages): string {
  const lines = [
    remix.title ? `《${remix.title}》` : '',
    `${text.trendLogline}：${remix.logline}`,
    remix.total_duration_sec ? `${text.clipDuration}：${remix.total_duration_sec}s` : '',
    '',
  ]
  for (const beat of remix.beats) {
    lines.push(`【${beat.role}】${beat.time_range}`)
    if (beat.visual) lines.push(`${text.trendBeatVisual}：${beat.visual}`)
    if (beat.voiceover) lines.push(`${text.trendBeatCopy}：${beat.voiceover}`)
    if (beat.product_integration) lines.push(`${text.trendProductIntegration}：${beat.product_integration}`)
    lines.push('')
  }
  lines.push(
    `【${text.trendRemixClosing}】`,
    `${text.trendPriceAnchor}：${remix.closing.price_anchor}`,
    `${text.trendUrgency}：${remix.closing.urgency}`,
    `${text.trendCta}：${remix.closing.cta}`,
  )
  if (remix.compliance_notes.length) {
    lines.push('', `【${text.trendCompliance}】`, ...remix.compliance_notes.map(note => `- ${note}`))
  }
  return lines.filter((line, index) => line !== '' || lines[index - 1] !== '').join('\n').trim()
}

/**
 * 出片面板：进度条 + 阶段文字，完成后给出成片播放与下载。
 * 失败时原样展示后端给的 error —— 不假装成功。
 */
function TrendProducePanel({ job, text }: { job: ProduceJob; text: Messages }) {
  const base = `/api/trend/jobs/${encodeURIComponent(job.id)}`
  const running = job.status === 'running'
  const failed = job.status === 'failed'
  return <div className="trend-produce-panel">
    <div className="panel-heading">
      <h3>{text.trendProduceTitle}</h3>
      <span className="trend-hint">
        {job.status === 'completed' ? text.trendProduceCompleted
          : failed ? text.trendProduceFailed
            : text.trendProduceRunning}
      </span>
    </div>
    {running && <div className="trend-progress" role="status">
      <div className="trend-progress-bar"><span className="trend-progress-fill" /></div>
      <p className="trend-hint">{job.progress || text.trendProduceRunning}</p>
    </div>}
    {failed && <p role="alert" className="error">{job.error || text.trendProduceFailed}</p>}
    {job.status === 'completed' && <div className="trend-produce-result">
      <video className="trend-produce-video" controls preload="metadata" src={`${base}/file/film`}>
        <track kind="captions" label={text.captions} />
      </video>
      <div className="trend-actions">
        <a className="text-button" href={`${base}/file/film`} download>
          <Icon name="download" />{text.trendProduceDownload}
        </a>
        <a className="text-button" href={`${base}/file/poster`} download>
          <Icon name="image" />{text.trendProduceDownloadPoster}
        </a>
        <a className="text-button" href={`${base}/file/zip`} download>
          <Icon name="download" />{text.trendProduceDownloadZip}
        </a>
      </div>
      {job.result?.durationSec ? <p className="trend-hint">
        {text.clipDuration} · {job.result.durationSec}s
      </p> : null}
    </div>}
  </div>
}

/* -------------------------------------------------------------------------- */
/* 付费墙 · 三档订阅                                                          */
/* -------------------------------------------------------------------------- */

/**
 * 站内购买页链接：commerce 启用后 /account 会读 ?sku= 预选对应商品，
 * trendPlanIdFromSku 靠 SKU 里的 lite/pro/studio 识别档位。
 * 只做站内跳转 —— 不引外链，也不碰 commerce 模块本身。
 */
export function trendCheckoutHref(planId: TrendPlanId): string {
  return `/account?sku=trend_${planId}`
}

const TREND_PLAN_NAME_KEY: Record<TrendPlanId,
  'trendPlanNameLite' | 'trendPlanNamePro' | 'trendPlanNameStudio'> = {
  lite: 'trendPlanNameLite',
  pro: 'trendPlanNamePro',
  studio: 'trendPlanNameStudio',
}

/**
 * 三档套餐卡：名称 / 价格 / 每月额度 / 功能差异（拆解 · +二创剧本 · +一键出片）。
 * 当前档位高亮并显示额度；未订阅或档位不足时给「订阅此档」入口。
 */
function TrendPlans({ plans, currentPlanId, subscribed, used, remaining, monthlyAnalyses, text }: {
  plans: readonly TrendPlan[]
  currentPlanId: TrendPlanId | null
  subscribed: boolean
  used: number
  remaining: number
  monthlyAnalyses: number
  text: Messages
}) {
  const currentPlan = plans.find(plan => plan.id === currentPlanId) ?? null
  // 当前档位缺的能力 → 指向能解锁它的最低档（一般是二创版 199 元）
  const upgradePlan = currentPlan && (!currentPlan.canRemix || !currentPlan.canRender)
    ? plans.find(plan => plan.canRemix && plan.canRender) ?? null
    : null
  return <section className="trend-plans-section" aria-labelledby="trend-plans-title">
    <div className="panel-heading">
      <h2 id="trend-plans-title">{text.trendPlansTitle}</h2>
      {currentPlan && <span className="trend-tag trend-tag-accent">
        {text.trendPlanCurrent} · {text[TREND_PLAN_NAME_KEY[currentPlan.id]]}
      </span>}
    </div>
    <p className="trend-hint">{text.trendPlanPriceNote}</p>
    {subscribed && <p className="trend-plans-quota">
      {text.trendPlanQuotaUsed
        .replace('{used}', String(used))
        .replace('{limit}', String(monthlyAnalyses))
        .replace('{remaining}', String(remaining))}
      <span className="trend-hint"> · {text.trendPlanQuotaReset}</span>
    </p>}
    <div className="trend-plans">
      {plans.map(plan => {
        const isCurrent = plan.id === currentPlanId
        const features = [
          { id: 'teardown', label: text.trendPlanFeatureTeardown, enabled: true },
          { id: 'remix', label: text.trendPlanFeatureRemix, enabled: plan.canRemix },
          { id: 'render', label: text.trendPlanFeatureRender, enabled: plan.canRender },
        ]
        return <article key={plan.id} data-plan={plan.id}
          className={`trend-plan-card${isCurrent ? ' is-current' : ''}`}>
          <div className="trend-plan-head">
            <h3>{text[TREND_PLAN_NAME_KEY[plan.id]]}</h3>
            {isCurrent && <span className="trend-tag trend-tag-accent">{text.trendPlanCurrent}</span>}
          </div>
          <p className="trend-plan-price"><strong>{plan.price}</strong> {text.clipPriceUnit}</p>
          <p className="trend-plan-meta">
            {text.trendPlanQuota.replace('{count}', String(plan.monthlyAnalyses))}
            {plan.monthlyProduces > 0 ? ` · ${text.trendProduceQuota.replace('{count}', String(plan.monthlyProduces))}` : ''}
          </p>
          <ul className="trend-plan-features">
            {features.map(feature => <li key={feature.id} className={feature.enabled ? '' : 'is-locked'}>
              <Icon name={feature.enabled ? 'tick' : 'lock'} />
              <span>{feature.label}</span>
              {!feature.enabled && <span className="trend-tag">{text.trendPlanLocked}</span>}
              {!feature.enabled && isCurrent && upgradePlan && (
                <a className="trend-plan-upgrade" href={trendCheckoutHref(upgradePlan.id)}>
                  {text.trendPlanUpgradeLink}
                </a>
              )}
            </li>)}
          </ul>
          {isCurrent
            ? <p className="trend-plan-note">{text.trendPlanCurrentNote}</p>
            : <a className="primary trend-plan-cta" href={trendCheckoutHref(plan.id)}>
              {text.trendPlanSubscribe}<Icon name="open" />
            </a>}
        </article>
      })}
    </div>
    {upgradePlan && <p className="trend-upgrade">
      {text.trendPlanUpgrade}
      {' '}
      <a className="trend-plan-upgrade" href={trendCheckoutHref(upgradePlan.id)}>
        {text.trendPlanUpgradeLink}
      </a>
    </p>}
    <p className="trend-hint">{text.trendPlanSubscribeNote}</p>
  </section>
}

/**
 * 爆款拆解 TrendLab（S1 投喂拆解 + S2 每日爆款流）。
 *
 * 只做界面与交互：每日爆款、拆解、商品卡存储、二创全部走 /api/trend/*。
 * 本地渲染机、数据源或 D1 未就绪时，后端返回的明确提示原样展示，绝不假装成功。
 */
export function TrendLab({
  locale,
  locked,
  showSubscribe = true,
}: {
  locale: Locale
  locked: boolean
  /** 是否显示订阅/购买入口（默认显示；设 SHOW_SUBSCRIBE=false 才隐藏） */
  showSubscribe?: boolean
}) {
  const paywallVisible = showSubscribe !== false
  const text = translations[locale]
  const ui = words[locale]
  const [tab, setTab] = useState<TrendTab>('feed')
  const [gate, setGate] = useState<EntitlementResponse | null>(null)
  const [history, setHistory] = useState<TrendAnalysisSummary[]>([])
  const [historyStored, setHistoryStored] = useState(true)
  const [selectedHistoryId, setSelectedHistoryId] = useState('')
  const [current, setCurrent] = useState<AnalysisDetail | null>(null)
  const [input, setInput] = useState('')
  const [products, setProducts] = useState<TrendProduct[]>([])
  const [productsStored, setProductsStored] = useState(true)
  const [productId, setProductId] = useState('')
  const [draft, setDraft] = useState<ProductDraft>(EMPTY_DRAFT)
  const [showProductForm, setShowProductForm] = useState(false)
  const [remix, setRemix] = useState<RemixScript | null>(null)
  const [produceJob, setProduceJob] = useState<ProduceJob | null>(null)
  const [produceJobs, setProduceJobs] = useState<ProduceJob[]>([])
  const [produceError, setProduceError] = useState<string | null>(null)
  const [busy, setBusy] = useState<BusyKind>(null)
  const [loadingHistoryId, setLoadingHistoryId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const sessionAnalyses = useRef(new Map<string, AnalysisDetail>())
  const detailRequest = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)

  function switchTab(next: TrendTab) {
    setTab(next)
    setError(null)
    setNotice(null)
    setCopied(false)
  }

  /** 从「每日爆款」一键拆解：把具体视频链接填入投喂框并切到「投喂拆解」 */
  function analyzeFromFeed(url: string) {
    setInput(url)
    setError(null)
    setNotice('feedFilled')
    setCopied(false)
    setTab('analyze')
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  const applyEntitlementError = useCallback((payload: Record<string, unknown> | null) => {
    if (!payload) return
    const next = isRecord(payload.entitlement) ? payload.entitlement as unknown as TrendEntitlement : null
    const usage = isRecord(payload.usage) ? payload.usage as unknown as TrendQuotaResult : null
    if (next) {
      setGate(prev => prev ? {
        ...prev,
        entitlement: next,
        plans: next.plans ?? prev.plans,
        planId: next.planId,
        plan: next.plan,
        canRemix: next.canRemix,
        canRender: next.canRender,
        monthlyAnalyses: next.monthlyAnalyses,
        monthlyProduces: next.monthlyProduces,
      } : prev)
    }
    if (usage) {
      const produceQuota = payload.error === 'produce_quota_exceeded'
      setGate(prev => prev ? {
        ...prev,
        ...(produceQuota
          ? { produceUsed: usage.used, produceRemaining: usage.remaining, monthlyProduces: usage.limit }
          : { used: usage.used, remaining: usage.remaining, monthlyAnalyses: usage.limit }),
      } : prev)
    }
  }, [])

  const post = useCallback(async (path: string, payload: Record<string, unknown>) => {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data: unknown = await response.json().catch(() => null)
    const record = isRecord(data) ? data : null
    if (response.status === 402 || response.status === 403 || response.status === 429) {
      applyEntitlementError(record)
    }
    if (!response.ok || !record) {
      throw new Error(readText(record?.message) || readText(record?.error) || 'failed')
    }
    return record
  }, [applyEntitlementError])

  const loadGate = useCallback(async () => {
    const response = await fetch('/api/trend/entitlement')
    const data: unknown = await response.json().catch(() => null)
    if (!response.ok || !isRecord(data) || !isRecord(data.entitlement)) {
      throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
    }
    setGate(data as unknown as EntitlementResponse)
  }, [])

  const loadHistory = useCallback(async () => {
    const response = await fetch('/api/trend/analyses')
    const data: unknown = await response.json().catch(() => null)
    if (!response.ok || !isRecord(data)) {
      throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
    }
    const stored = data.stored !== false
    setHistoryStored(stored)
    const remote = Array.isArray(data.analyses) ? data.analyses.filter(isRecord).map(item => ({
      id: readText(item.id),
      url: readText(item.url),
      title: readText(item.title),
      status: item.status === 'failed' ? 'failed' as const : 'completed' as const,
      error: typeof item.error === 'string' ? item.error : null,
      createdAt: Number(item.createdAt) || 0,
    })) : []
    const sessionItems = [...sessionAnalyses.current.values()].map(item => ({
      id: item.id ?? '',
      url: item.url,
      title: item.title,
      status: item.status,
      error: item.error ?? null,
      createdAt: item.createdAt ?? Date.now(),
    }))
    setHistory([...sessionItems, ...remote])
  }, [])

  /** 出片任务列表（最近 20 条） */
  const loadProduceJobs = useCallback(async () => {
    const response = await fetch('/api/trend/jobs')
    const data: unknown = await response.json().catch(() => null)
    if (!response.ok || !isRecord(data)) return
    const list = Array.isArray(data.jobs)
      ? data.jobs.filter(isRecord).map(item => normalizeProduceJob(item))
      : []
    setProduceJobs(list)
  }, [])

  const loadProducts = useCallback(async () => {
    const response = await fetch('/api/trend/products')
    const data: unknown = await response.json().catch(() => null)
    if (!response.ok || !isRecord(data)) {
      throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
    }
    const stored = data.stored !== false
    setProductsStored(stored)
    if (!stored) {
      setProducts(readLocalProducts())
      return
    }
    const list = Array.isArray(data.products) ? data.products.filter(isRecord).map(item => ({
      id: readText(item.id),
      profileId: readText(item.profileId),
      name: readText(item.name),
      audience: readText(item.audience),
      feature: readText(item.feature),
      advantage: readText(item.advantage),
      benefit: readText(item.benefit),
      evidence: readText(item.evidence),
      priceAnchor: readText(item.priceAnchor),
      createdAt: Number(item.createdAt) || 0,
    })) : []
    setProducts(list)
  }, [])

  useEffect(() => {
    let active = true
    Promise.allSettled([loadGate(), loadHistory(), loadProducts(), loadProduceJobs()]).then(results => {
      if (!active) return
      const rejected = results.find(result => result.status === 'rejected')
      if (rejected?.status === 'rejected') {
        const reason: unknown = rejected.reason
        setError(reason instanceof Error && reason.message !== 'failed' ? reason.message : 'failed')
      }
    })
    return () => { active = false }
  }, [loadGate, loadHistory, loadProducts, loadProduceJobs])

  async function analyze(event: FormEvent) {
    event.preventDefault()
    if (busy || locked) return
    // 粘进来的是整段分享文案：链接给下载，#话题标签等原文给拆解模型纠错用
    const { url, sourceText } = splitTrendSourceText(input)
    if (!url) {
      setError('invalidUrl')
      return
    }
    setBusy('analyze')
    setError(null)
    setNotice(null)
    setCopied(false)
    try {
      const data = await post('/api/trend/analyze', { url, sourceText })
      const analysis = isRecord(data.analysis) ? data.analysis as unknown as TrendAnalysis : null
      if (!analysis) throw new Error('failed')
      const detail: AnalysisDetail = {
        id: typeof data.id === 'string' ? data.id : null,
        url: readText(data.url) || url,
        title: readText(data.title) || analysis.video_meta.title || url,
        status: 'completed',
        analysis,
        stored: data.stored === true,
      }
      setCurrent(detail)
      setRemix(null)
      if (isRecord(data.usage)) {
        const usage = data.usage as unknown as TrendQuotaResult
        setGate(prev => prev ? {
          ...prev,
          used: usage.used,
          remaining: usage.remaining,
          monthlyAnalyses: usage.limit,
        } : prev)
      }
      if (!detail.stored || !detail.id) {
        const sessionId = `session-${Date.now()}`
        const localDetail = { ...detail, id: sessionId }
        sessionAnalyses.current.set(sessionId, localDetail)
        setCurrent(localDetail)
        setSelectedHistoryId(sessionId)
        setHistory(prev => [{
          id: sessionId,
          url: localDetail.url,
          title: localDetail.title,
          status: 'completed',
          error: null,
          createdAt: Date.now(),
        }, ...prev])
        setNotice(readText(data.message) || null)
      } else {
        setSelectedHistoryId(detail.id)
        await loadHistory()
      }
    } catch (failure) {
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setBusy(null)
    }
  }

  async function chooseHistory(id: string) {
    setSelectedHistoryId(id)
    setError(null)
    setNotice(null)
    setCopied(false)
    setRemix(null)
    if (!id) {
      setCurrent(null)
      return
    }
    const local = sessionAnalyses.current.get(id)
    if (local) {
      detailRequest.current++
      setCurrent(local)
      return
    }
    const requestId = ++detailRequest.current
    setLoadingHistoryId(id)
    try {
      const response = await fetch(`/api/trend/analyses/${encodeURIComponent(id)}`)
      const data: unknown = await response.json().catch(() => null)
      if (requestId !== detailRequest.current) return
      if (!response.ok || !isRecord(data)) {
        throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
      }
      const status = data.status === 'failed' ? 'failed' : 'completed'
      setCurrent({
        id,
        url: readText(data.url),
        title: readText(data.title),
        status,
        error: typeof data.error === 'string' ? data.error : null,
        createdAt: Number(data.createdAt) || 0,
        analysis: status === 'completed' && isRecord(data.analysis)
          ? data.analysis as unknown as TrendAnalysis
          : null,
        stored: true,
      })
    } catch (failure) {
      if (requestId !== detailRequest.current) return
      setCurrent(null)
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      if (requestId === detailRequest.current) setLoadingHistoryId(null)
    }
  }

  async function saveProduct(event: FormEvent) {
    event.preventDefault()
    if (busy || locked) return
    if (!draft.name.trim()) {
      setError('nameRequired')
      return
    }
    setBusy('product')
    setError(null)
    setNotice(null)
    try {
      const response = await fetch('/api/trend/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
      const data: unknown = await response.json().catch(() => null)
      const record = isRecord(data) ? data : null
      if (response.status === 402) applyEntitlementError(record)
      if (response.ok && record?.stored !== false && isRecord(record?.product)) {
        const saved = record.product as unknown as TrendProduct
        setProducts(prev => [saved, ...prev.filter(item => item.id !== saved.id)])
        setProductsStored(true)
        setProductId(saved.id)
        setNotice('productSaved')
      } else if (record?.reason === 'd1_not_configured' || record?.stored === false) {
        // 诚实降级：D1 未配置时退回浏览器本地保存，并明确提示
        const local: TrendProduct = {
          id: `local-${Date.now()}`,
          profileId: 'local',
          ...draft,
          name: draft.name.trim(),
          createdAt: Date.now(),
        }
        const next = [local, ...products]
        setProducts(next)
        writeLocalProducts(next)
        setProductsStored(false)
        setProductId(local.id)
        setNotice(readText(record?.message) || text.trendProductLocal)
      } else {
        throw new Error(readText(record?.message) || 'failed')
      }
      setDraft(EMPTY_DRAFT)
      setShowProductForm(false)
    } catch (failure) {
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setBusy(null)
    }
  }

  async function deleteProduct() {
    const target = products.find(item => item.id === productId)
    if (!target || busy || locked) return
    setBusy('delete')
    setError(null)
    setNotice(null)
    try {
      if (productsStored) {
        const response = await fetch(`/api/trend/products/${encodeURIComponent(target.id)}`, {
          method: 'DELETE',
        })
        const data: unknown = await response.json().catch(() => null)
        if (!response.ok) {
          throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
        }
      } else {
        writeLocalProducts(products.filter(item => item.id !== target.id))
      }
      setProducts(prev => prev.filter(item => item.id !== target.id))
      setProductId('')
    } catch (failure) {
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setBusy(null)
    }
  }

  async function startRemix() {
    if (busy || locked || !gate?.canRemix || !current?.id || !current.analysis || !productId) return
    setBusy('remix')
    setError(null)
    setNotice(null)
    setCopied(false)
    try {
      const data = await post('/api/trend/remix', { analysisId: current.id, productId })
      setRemix(normalizeRemix(data))
    } catch (failure) {
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setBusy(null)
    }
  }

  /**
   * 一键出片：提交任务后交给轮询。
   * 出图 + 装配要十几分钟，所以这里只负责「提交 + 显示阶段」，不假装同步出片。
   */
  async function startProduce() {
    if (busy || locked || !gate?.canRender || !current?.id || !productId) return
    setBusy('produce')
    setError(null)
    setProduceError(null)
    try {
      const data = await post('/api/trend/produce', {
        analysisId: current.id,
        productId,
        ...(remix ? { remix } : {}),
      })
      const id = readText(data.id) || readText(data.jobId)
      if (!id) throw new Error('failed')
      setProduceJob({
        id,
        jobId: readText(data.jobId),
        status: 'running',
        progress: readText(data.progress) || text.trendProduceStarting,
        error: null,
        result: null,
        createdAt: Date.now(),
      })
      void loadProduceJobs()
    } catch (failure) {
      const reason = failure instanceof Error && failure.message !== 'failed'
        ? failure.message
        : text.trendFailed
      setProduceError(reason)
      setError(reason)
    } finally {
      setBusy(null)
    }
  }

  async function copyRemix() {
    if (!remix) return
    try {
      await navigator.clipboard.writeText(formatRemixText(remix, text))
      setCopied(true)
    } catch {
      setError('failed')
    }
  }

  function updateDraft(field: keyof ProductDraft, value: string) {
    setDraft(prev => ({ ...prev, [field]: value }))
  }

  /**
   * 出片轮询：每 5 秒问一次后端，后端再去渲染机取实时状态并回写。
   * 失败就把后端给的 error 原样透出，不假装成功。
   */
  useEffect(() => {
    const id = produceJob?.id
    if (!id || produceJob?.status !== 'running') return
    let cancelled = false
    const tick = async () => {
      try {
        const response = await fetch(`/api/trend/jobs/${encodeURIComponent(id)}`)
        const data: unknown = await response.json().catch(() => null)
        if (cancelled) return
        if (!response.ok || !isRecord(data)) {
          throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
        }
        const stored = isRecord(data.job) ? data.job : null
        const live = isRecord(data.live) ? data.live : null
        const source = stored ?? live
        if (!source) return
        const next = normalizeProduceJob(source)
        setProduceJob(prev => (prev
          ? { ...next, id: prev.id, jobId: prev.jobId || next.jobId }
          : next))
        if (next.status === 'failed') {
          setProduceError(next.error || text.trendProduceFailed)
        }
        if (next.status === 'completed') {
          void loadProduceJobs()
        }
      } catch (failure) {
        if (cancelled) return
        setProduceError(failure instanceof Error && failure.message !== 'failed'
          ? failure.message
          : text.trendFailed)
      }
    }
    void tick()
    const timer = setInterval(() => { void tick() }, 5000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [produceJob?.id, produceJob?.status, loadProduceJobs, text.trendProduceFailed, text.trendFailed])

  const errorMessage = error === 'invalidUrl'
    ? text.trendInvalidUrl
    : error === 'nameRequired'
      ? text.trendProductNameRequired
      : error === 'failed'
        ? text.trendFailed
        : error
  const noticeMessage = notice === 'productSaved'
    ? text.trendProductSaved
    : notice === 'feedFilled'
      ? text.trendFeedFilledHint
      : notice
  const analysis = current?.status === 'completed' ? current.analysis : null
  const allowed = gate?.entitlement.allowed ?? false
  const plans = gate?.plans ?? gate?.entitlement.plans ?? []
  const busyAny = busy !== null || locked
  const currentPlanId = gate?.planId ?? gate?.entitlement.planId ?? null
  const used = gate?.used ?? 0
  const remaining = gate?.remaining ?? 0
  const monthlyAnalyses = gate?.monthlyAnalyses ?? 0
  // 二创/出片被锁时 → 指向能解锁它们的档位（一般是二创版 199 元）
  const unlockPlanId = plans.find(plan => plan.canRemix && plan.canRender)?.id ?? null
  const unlockHref = paywallVisible && unlockPlanId ? trendCheckoutHref(unlockPlanId) : ''
  const unlockLabel = allowed ? text.trendPlanUpgradeLink : text.clipSubscribe

  return <div className="trend-panel">
    <fieldset className="trend-subtabs" aria-label={text.trend}>
      <button type="button" className="trend-subtab" aria-pressed={tab === 'feed'}
        aria-controls="trend-panel-feed" onClick={() => switchTab('feed')}>
        <Icon name="chart" />{text.trendTabFeed}
      </button>
      <button type="button" className="trend-subtab" aria-pressed={tab === 'analyze'}
        aria-controls="trend-panel-analyze" onClick={() => switchTab('analyze')}>
        <Icon name="video" />{text.trendTabAnalyze}
      </button>
    </fieldset>

    <section className="trend-status" aria-label={text.trendPlan}>
      <div className="trend-status-main">
        <span className="trend-card-label">{text.trendPlan}</span>
        <strong>{gate ? gate.plan?.name ?? text.trendNoPlan : ui.loading}</strong>
        {gate?.entitlement.reason === 'demo' && <span className="trend-tag trend-tag-accent">Demo</span>}
      </div>
      <div className="trend-status-metrics">
        <div className="trend-status-metric">
          <span className="trend-card-label">{text.trendUsage}</span>
          <strong>{gate ? `${gate.used} / ${gate.monthlyAnalyses}` : '—'} <small>{text.trendQuotaUnit}</small></strong>
        </div>
        <div className="trend-status-metric">
          <span className="trend-card-label">{text.trendRemaining}</span>
          <strong>{gate ? gate.remaining : '—'} <small>{text.trendQuotaUnit}</small></strong>
        </div>
        {gate?.canRender && <div className="trend-status-metric">
          <span className="trend-card-label">{text.trendProduceTitle}</span>
          <strong>{gate.produceRemaining ?? '—'} <small>{text.trendQuotaUnit}</small></strong>
        </div>}
      </div>
      {paywallVisible && gate && !gate.canRemix && <p className="trend-upgrade">{text.trendUpgradeRemix}</p>}
      {gate?.message && <p className="trend-hint">{gate.message}</p>}
    </section>

    {paywallVisible && plans.length > 0 && <TrendPlans plans={plans} currentPlanId={currentPlanId}
      subscribed={allowed} used={used} remaining={remaining}
      monthlyAnalyses={monthlyAnalyses} text={text} />}

    {tab === 'feed' && <div id="trend-panel-feed">
      {paywallVisible && gate && !allowed && <section className="trend-paywall" aria-label={text.clipSubscribe}>
        <p className="clip-note">{gate.entitlement.message}</p>
        {unlockHref && <a className="primary" href={unlockHref}>
          {text.clipSubscribe}<Icon name="open" />
        </a>}
      </section>}
      <TrendFeedPanel locale={locale} locked={locked} onAnalyze={analyzeFromFeed} />
    </div>}

    {tab === 'analyze' && <div id="trend-panel-analyze" className="trend-analyze-panel">
    {gate && !allowed ? <section className="clip-subscribe">
      <h2>{text.clipSubscribe}</h2>
      <p className="clip-note">{gate.entitlement.message}</p>
      <p className="clip-price">{plans.map(plan => plan.price).join(' / ')} {text.clipPriceUnit}</p>
      <p className="clip-note">{text.trendPlanSubscribeNote}</p>
    </section> : <>
      <section className="trend-section" aria-labelledby="trend-analyze-title">
        <div className="panel-heading">
          <h2 id="trend-analyze-title">{text.trendTabAnalyze}</h2>
          <div className="trend-actions">
            {loadingHistoryId && <span role="status"><small>{ui.loading}</small></span>}
            <button type="button" className="text-button" onClick={() => switchTab('feed')}>
              <Icon name="chart" />{text.trendFeedBackToFeed}
            </button>
          </div>
        </div>
        <form className="trend-form" onSubmit={analyze}>
          <label className="clip-label" htmlFor="trend-url">{text.trendLinkLabel}</label>
          <div className="trend-feed-row">
            <input id="trend-url" ref={inputRef} type="text" className="trend-input" value={input}
              disabled={busyAny || Boolean(gate && !allowed)}
              placeholder={text.trendLinkPlaceholder}
              onChange={event => setInput(event.target.value)} />
            <button type="submit" className="primary" aria-busy={busy === 'analyze'}
              disabled={busyAny || !input.trim() || Boolean(gate && !allowed)}>
              {busy === 'analyze' ? text.trendAnalyzeBusy : text.trendAnalyzeButton}<Icon name="send" />
            </button>
          </div>
          <p className="trend-hint">{text.trendAnalyzeHint}</p>
        </form>
        <div className="trend-history">
          <label className="clip-label" htmlFor="trend-history-select">{text.trendHistory}</label>
          <select id="trend-history-select" className="trend-select" value={selectedHistoryId}
            disabled={busyAny || (!history.length && !selectedHistoryId)}
            onChange={event => chooseHistory(event.target.value)}>
            <option value="">
              {history.length ? text.trendHistoryPlaceholder : text.trendHistoryEmpty}
            </option>
            {history.map(item => <option key={item.id} value={item.id}>
              [{item.status === 'failed' ? text.trendStatusFailed : text.trendStatusCompleted}] {item.title || item.url}
            </option>)}
          </select>
          {!historyStored && <p className="trend-hint">{text.clipDictionaryLocal}</p>}
        </div>
      </section>

      <section className="trend-section" aria-labelledby="trend-products-title">
        <div className="panel-heading">
          <h2 id="trend-products-title">{text.trendProducts}</h2>
          <button type="button" className="text-button" aria-expanded={showProductForm}
            disabled={busyAny || Boolean(gate && !allowed)}
            onClick={() => setShowProductForm(value => !value)}>
            {showProductForm ? text.trendProductHide : text.trendProductNew}
          </button>
        </div>
        {showProductForm && <form className="trend-form trend-product-form" onSubmit={saveProduct}>
          <div className="trend-grid-2">
            <div>
              <label className="clip-label" htmlFor="trend-p-name">{text.trendProductName} *</label>
              <input id="trend-p-name" className="trend-input" value={draft.name} maxLength={100}
                disabled={busyAny} onChange={event => updateDraft('name', event.target.value)} />
            </div>
            <div>
              <label className="clip-label" htmlFor="trend-p-audience">{text.trendProductAudience}</label>
              <input id="trend-p-audience" className="trend-input" value={draft.audience} maxLength={500}
                disabled={busyAny} onChange={event => updateDraft('audience', event.target.value)} />
            </div>
            <div>
              <label className="clip-label" htmlFor="trend-p-feature">{text.trendProductFeature}</label>
              <textarea id="trend-p-feature" className="trend-textarea" rows={2} maxLength={1000}
                value={draft.feature} disabled={busyAny}
                onChange={event => updateDraft('feature', event.target.value)} />
            </div>
            <div>
              <label className="clip-label" htmlFor="trend-p-advantage">{text.trendProductAdvantage}</label>
              <textarea id="trend-p-advantage" className="trend-textarea" rows={2} maxLength={1000}
                value={draft.advantage} disabled={busyAny}
                onChange={event => updateDraft('advantage', event.target.value)} />
            </div>
            <div>
              <label className="clip-label" htmlFor="trend-p-benefit">{text.trendProductBenefit}</label>
              <textarea id="trend-p-benefit" className="trend-textarea" rows={2} maxLength={1000}
                value={draft.benefit} disabled={busyAny}
                onChange={event => updateDraft('benefit', event.target.value)} />
            </div>
            <div>
              <label className="clip-label" htmlFor="trend-p-evidence">{text.trendProductEvidence}</label>
              <textarea id="trend-p-evidence" className="trend-textarea" rows={2} maxLength={1000}
                value={draft.evidence} disabled={busyAny}
                onChange={event => updateDraft('evidence', event.target.value)} />
            </div>
          </div>
          <div>
            <label className="clip-label" htmlFor="trend-p-price">{text.trendProductPriceAnchor}</label>
            <input id="trend-p-price" className="trend-input" value={draft.priceAnchor} maxLength={500}
              disabled={busyAny} onChange={event => updateDraft('priceAnchor', event.target.value)} />
          </div>
          <div className="trend-actions">
            <button type="submit" className="primary" disabled={busyAny} aria-busy={busy === 'product'}>
              {busy === 'product' ? text.trendProductSaving : text.trendProductSave}<Icon name="tick" />
            </button>
          </div>
        </form>}

        <div className="trend-remix-bar">
          <div className="trend-remix-picker">
            <label className="clip-label" htmlFor="trend-product-select">{text.trendProductSelect}</label>
            <div className="trend-feed-row">
              <select id="trend-product-select" className="trend-select" value={productId}
                disabled={busyAny || !products.length}
                onChange={event => { setProductId(event.target.value); setCopied(false) }}>
                <option value="">{products.length ? text.trendProductSelect : text.trendProductEmpty}</option>
                {products.map(product => <option key={product.id} value={product.id}>{product.name}</option>)}
              </select>
              {productId && <button type="button" className="text-button" disabled={busyAny}
                aria-busy={busy === 'delete'} onClick={deleteProduct}>{text.trendProductDelete}</button>}
            </div>
          </div>
          <div className="trend-remix-action">
            <button type="button" className="primary" disabled={busyAny || !allowed || !gate?.canRemix
              || !analysis || !current?.id || !productId}
              aria-busy={busy === 'remix'} onClick={startRemix}>
              {busy === 'remix' ? text.trendRemixBusy : text.trendRemixButton}<Icon name="video" />
            </button>
            {gate && !gate.canRemix && <p className="trend-hint">{text.trendUpgradeRemix}</p>}
            {gate && !gate.canRemix && unlockHref && <a className="trend-plan-upgrade" href={unlockHref}>
              {text.trendPlanUpgradeLink}<Icon name="open" />
            </a>}
            {gate?.canRemix && (!analysis || !productId) && <p className="trend-hint">{text.trendRemixNeedAnalysis}</p>}
          </div>
        </div>
      </section>
    </>}

    {errorMessage && <p role="alert" className="error">{errorMessage}</p>}
    {noticeMessage && <p role="status" className="trend-notice">{noticeMessage}</p>}

    {busy === 'analyze' && <p role="status" className="trend-hint">{text.trendAnalyzeHint}</p>}

    {current?.status === 'failed' && <section className="clip-warnings">
      <h2>{text.trendStatusFailed}</h2>
      <p>{current.error || text.trendFailed}</p>
    </section>}

    {analysis && <section className="trend-section" aria-labelledby="trend-report-title">
      <div className="panel-heading">
        <h2 id="trend-report-title">{text.trendReport}</h2>
        {current && !current.stored && <span className="trend-tag trend-tag-warn">{text.trendProductLocal}</span>}
      </div>
      <div className="trend-meta">
        <h3>{current?.title || analysis.video_meta.title || current?.url}</h3>
        <p className="trend-hint">
          {[analysis.video_meta.platform, analysis.video_meta.category,
            analysis.video_meta.duration_sec ? `${analysis.video_meta.duration_sec}s` : '']
            .filter(Boolean).join(' · ')}
        </p>
        {current?.url && <a className="text-button trend-source-link" href={current.url}
          target="_blank" rel="noreferrer">{text.trendOpenSource}<Icon name="open" /></a>}
      </div>

      <div className="trend-card trend-hook">
        <div className="panel-heading">
          <h3>{text.trendHook3s}</h3>
          <span className="trend-hint">{analysis.hook_3s.time_range}</span>
        </div>
        <div className="trend-grid-2">
          <div>
            <span className="trend-card-label">{text.trendHookCopy}</span>
            <p>{analysis.hook_3s.copy_hook || '—'}</p>
          </div>
          <div>
            <span className="trend-card-label">{text.trendHookVisual}</span>
            <p>{analysis.hook_3s.visual_hook || '—'}</p>
          </div>
        </div>
        <div className="trend-hook-badges">
          {analysis.hook_3s.hook_type && <span className="trend-tag trend-tag-accent">
            {text.trendHookType} · {analysis.hook_3s.hook_type}
          </span>}
          <span className="trend-tag">
            {text.trendHookScore} · {analysis.hook_3s.strength_score.toFixed(1)} / 10
          </span>
        </div>
      </div>

      <div className="panel-heading">
        <h3>{text.trendEmotionCurve}</h3>
        <span className="trend-hint">{text.trendBeatIntensity} 0–10</span>
      </div>
      <TrendEmotionCurve beats={analysis.plot_beats} duration={analysis.video_meta.duration_sec}
        label={text.trendEmotionCurve} />

      <div className="panel-heading">
        <h3>{text.trendBeats}</h3>
      </div>
      <div className="trend-table-wrap">
        <table className="trend-table">
          <thead>
            <tr>
              <th>{text.trendBeatRole}</th>
              <th>{text.trendBeatTime}</th>
              <th>{text.trendBeatEmotion}</th>
              <th>{text.trendBeatIntensity}</th>
              <th>{text.trendBeatCopy}</th>
              <th>{text.trendBeatVisual}</th>
            </tr>
          </thead>
          <tbody>
            {analysis.plot_beats.map(beat => <tr key={`${beat.role}-${beat.time_range}`}>
              <td><strong>{beat.role}</strong></td>
              <td className="trend-nowrap">{beat.time_range}</td>
              <td><span className="trend-tag">{beat.emotion || '—'}</span></td>
              <td className="trend-nowrap">{beat.intensity}/10</td>
              <td>{beat.copy}</td>
              <td>{beat.visual || '—'}</td>
            </tr>)}
          </tbody>
        </table>
      </div>

      <div className="panel-heading">
        <h3>{text.trendFabe}</h3>
        <div className="trend-hook-badges">
          <span className={`trend-tag ${analysis.product_pitch.is_cause_of_twist ? 'trend-tag-accent' : ''}`}>
            {analysis.product_pitch.is_cause_of_twist ? text.trendFabeTwistCause : text.trendFabeNotTwistCause}
          </span>
          <span className="trend-tag">
            {text.trendFirstAppear} · {analysis.product_pitch.first_appear_sec}s
          </span>
        </div>
      </div>
      <div className="trend-grid-4">
        {(['F', 'A', 'B', 'E'] as const).map(key => {
          const label = key === 'F' ? text.trendProductFeature : key === 'A' ? text.trendProductAdvantage
            : key === 'B' ? text.trendProductBenefit : text.trendProductEvidence
          return <div key={key} className="trend-card">
            <span className="trend-card-label">{label}</span>
            <p>{analysis.product_pitch.fabe[key] || '—'}</p>
          </div>
        })}
      </div>

      <div className="panel-heading">
        <h3>{text.trendClosing}</h3>
      </div>
      <div className="trend-grid-3">
        <div className="trend-card">
          <span className="trend-card-label">{text.trendPriceAnchor}</span>
          <p>{analysis.closing_copy.price_anchor || '—'}</p>
        </div>
        <div className="trend-card">
          <span className="trend-card-label">{text.trendUrgency}</span>
          <p>{analysis.closing_copy.urgency || '—'}</p>
        </div>
        <div className="trend-card">
          <span className="trend-card-label">{text.trendCta}</span>
          <p>{analysis.closing_copy.cta || '—'}</p>
        </div>
      </div>
      <div className="trend-compliance">
        <span className="trend-card-label">{text.trendCompliance}</span>
        {analysis.closing_copy.compliance_risks.length ? <ul>
          {analysis.closing_copy.compliance_risks.map(risk => {
            const high = HIGH_RISK_PATTERN.test(risk)
            return <li key={risk}>
              <span className={`trend-tag ${high ? 'trend-tag-danger' : 'trend-tag-warn'}`}>
                {high ? text.trendRiskHigh : text.trendRiskMedium}
              </span>
              <span>{risk}</span>
            </li>
          })}
        </ul> : <p className="trend-hint">{text.trendComplianceNone}</p>}
      </div>

      {analysis.remix_brief && <div className="trend-brief">
        <span className="trend-card-label">{text.trendRemixBrief}</span>
        <p>{analysis.remix_brief}</p>
      </div>}
    </section>}

    {!analysis && !current && !busy && <p className="clip-empty">{text.trendEmpty}</p>}

    {remix && <section className="trend-section" aria-labelledby="trend-remix-title">
      <div className="panel-heading">
        <h2 id="trend-remix-title">{text.trendRemixResult}</h2>
        <button type="button" className="primary" onClick={copyRemix}>
          {text.trendCopyRemix}<Icon name="copy" />
        </button>
      </div>
      <p role="status" className="copy-state">{copied ? text.copied : null}</p>
      <div className="trend-meta">
        <h3>{remix.title || '—'}</h3>
        <p>{remix.logline}</p>
        {remix.total_duration_sec > 0 && <p className="trend-hint">{text.clipDuration} · {remix.total_duration_sec}s</p>}
      </div>
      <div className="panel-heading">
        <h3>{text.trendRemixBeats}</h3>
      </div>
      <ol className="trend-remix-beats">
        {remix.beats.map(beat => <li key={`${beat.role}-${beat.time_range}`} className="trend-card">
          <div className="panel-heading">
            <strong>{beat.role}</strong>
            <span className="trend-time">{beat.time_range}</span>
          </div>
          <div className="trend-grid-2">
            <div>
              <span className="trend-card-label">{text.trendBeatVisual}</span>
              <p>{beat.visual || '—'}</p>
            </div>
            <div>
              <span className="trend-card-label">{text.trendBeatCopy}</span>
              <p>{beat.voiceover || '—'}</p>
            </div>
          </div>
          {beat.product_integration && <p className="trend-integration">
            <span className="trend-card-label">{text.trendProductIntegration}</span>
            <span>{beat.product_integration}</span>
          </p>}
        </li>)}
      </ol>
      <div className="panel-heading">
        <h3>{text.trendRemixClosing}</h3>
      </div>
      <div className="trend-grid-3">
        <div className="trend-card">
          <span className="trend-card-label">{text.trendPriceAnchor}</span>
          <p>{remix.closing.price_anchor || '—'}</p>
        </div>
        <div className="trend-card">
          <span className="trend-card-label">{text.trendUrgency}</span>
          <p>{remix.closing.urgency || '—'}</p>
        </div>
        <div className="trend-card">
          <span className="trend-card-label">{text.trendCta}</span>
          <p>{remix.closing.cta || '—'}</p>
        </div>
      </div>
      {remix.compliance_notes.length > 0 && <div className="trend-compliance">
        <span className="trend-card-label">{text.trendCompliance}</span>
        <ul>
          {remix.compliance_notes.map(note => <li key={note}>
            <span className="trend-tag trend-tag-warn">{text.trendRiskMedium}</span>
            <span>{note}</span>
          </li>)}
        </ul>
      </div>}

      <div className="trend-produce">
        <div className="panel-heading">
          <h3>{text.trendProduceTitle}</h3>
        </div>
        <div className="trend-actions">
          <button type="button" className="primary" aria-busy={busy === 'produce'}
            disabled={busyAny || !allowed || !gate?.canRender || !remix || !current?.id || !productId || (gate?.produceRemaining ?? 1) <= 0}
            onClick={startProduce}>
            {busy === 'produce' ? text.trendProduceBusy : text.trendProduceButton}<Icon name="video" />
          </button>
          {gate && !gate.canRender && <p className="trend-hint">{text.trendProduceUpgrade}</p>}
          {gate && !gate.canRender && unlockHref && <a className="trend-plan-upgrade" href={unlockHref}>
            {unlockLabel}<Icon name="open" />
          </a>}
          {gate?.canRender && !remix && <p className="trend-hint">{text.trendProduceNeedRemix}</p>}
        </div>
        <p className="trend-hint">{text.trendProduceHint}</p>
      </div>
    </section>}

    <section className="trend-section" aria-labelledby="trend-produce-title">
      <div className="panel-heading">
        <h2 id="trend-produce-title">{text.trendProduceTitle}</h2>
      </div>
      {/* 还没二创时按钮在这里；有二创结果时按钮在二创结果区，避免同屏两个 */}
      {!remix && <div className="trend-produce">
        <div className="trend-actions">
          <button type="button" className="primary" aria-busy={busy === 'produce'}
            disabled={busyAny || !allowed || !gate?.canRender || !current?.id || !productId || (gate?.produceRemaining ?? 1) <= 0}
            onClick={startProduce}>
            {busy === 'produce' ? text.trendProduceBusy : text.trendProduceButton}<Icon name="video" />
          </button>
          {gate && !gate.canRender && <p className="trend-hint">{text.trendProduceUpgrade}</p>}
          {gate && !gate.canRender && unlockHref && <a className="trend-plan-upgrade" href={unlockHref}>
            {unlockLabel}<Icon name="open" />
          </a>}
          {gate?.canRender && !current?.id && <p className="trend-hint">{text.trendProduceNeedRemix}</p>}
        </div>
        <p className="trend-hint">{text.trendProduceHint}</p>
      </div>}
      {/* 任务自身的错误由面板展示，这里只报「连任务都没建起来」的错，避免同屏重复 */}
      {produceError && !produceJob && <p role="alert" className="error">{produceError}</p>}
      {produceJob && <TrendProducePanel job={produceJob} text={text} />}
      <div className="panel-heading">
        <h3>{text.trendProduceJobs}</h3>
      </div>
      {produceJobs.length === 0
        ? <p className="trend-hint">{text.trendProduceJobsEmpty}</p>
        : <ul className="trend-produce-jobs">
          {produceJobs.map(job => <li key={job.id}>
            <span className={`trend-tag ${job.status === 'failed' ? 'trend-tag-danger'
              : job.status === 'completed' ? 'trend-tag-accent' : ''}`}>
              {job.status === 'completed' ? text.trendProduceCompleted
                : job.status === 'failed' ? text.trendProduceFailed : text.trendProduceRunning}
            </span>
            <span>{job.progress || job.jobId}</span>
            {job.error && <span className="trend-hint">{job.error}</span>}
          </li>)}
        </ul>}
    </section>
    </div>}
  </div>
}
