import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { translations, type Locale } from '../i18n'
import { extractTrendUrl } from './TrendLab'
import { Icon } from './ui'

export type FeedFilter = 'all' | 'ai_drama' | 'short_drama' | 'commerce'

export interface FeedItem {
  id: string
  sourceType: 'hotlist' | 'seed'
  platform: string
  title: string
  url: string
  pic?: string
  hotValue?: number
  author?: string
  publishedAt?: number | string
  category: string
  isAiDrama: boolean
  isCommerce: boolean
  isShortDrama: boolean
  reason: string
  collectedAt?: number | string
}

export interface FeedSourceStatus {
  ok: boolean
  updateTime?: number | string
  count?: number
  error?: string
}

export interface FeedSources {
  hotlist?: FeedSourceStatus
  seed?: FeedSourceStatus
}

export interface TrendSeedAccount {
  id: string
  homepageUrl: string
  nickname: string
  category: string
  enabled: boolean
  lastSyncedAt?: number | string | null
  lastError?: string | null
  createdAt?: number | string
}

const FILTERS: readonly { id: FeedFilter; label: 'trendFeedFilterAll' | 'trendFeedFilterAiDrama' | 'trendFeedFilterShortDrama' | 'trendFeedFilterCommerce' }[] = [
  { id: 'all', label: 'trendFeedFilterAll' },
  { id: 'ai_drama', label: 'trendFeedFilterAiDrama' },
  { id: 'short_drama', label: 'trendFeedFilterShortDrama' },
  { id: 'commerce', label: 'trendFeedFilterCommerce' },
]

const CATBUS_SETUP_PATTERN = /catbus|login|登录|扫码|cookie|未安装|not installed|unauthorized/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function readTime(value: unknown): number | string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  return undefined
}

function readCount(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined
}

function readBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return ['true', '1', 'yes'].includes(value.trim().toLowerCase())
  return false
}

function parseFeedItem(raw: Record<string, unknown>): FeedItem | null {
  const id = readText(raw.id)
  const url = readText(raw.url)
  if (!id || !url) return null
  return {
    id,
    sourceType: raw.sourceType === 'seed' ? 'seed' : 'hotlist',
    platform: readText(raw.platform),
    title: readText(raw.title),
    url,
    pic: readText(raw.pic) || undefined,
    hotValue: readCount(raw.hotValue),
    author: readText(raw.author) || undefined,
    publishedAt: readTime(raw.publishedAt),
    category: readText(raw.category),
    isAiDrama: readBoolean(raw.isAiDrama),
    isCommerce: readBoolean(raw.isCommerce),
    isShortDrama: readBoolean(raw.isShortDrama),
    reason: readText(raw.reason),
    collectedAt: readTime(raw.collectedAt),
  }
}

function parseSourceStatus(raw: unknown): FeedSourceStatus | undefined {
  if (!isRecord(raw)) return undefined
  return {
    ok: raw.ok === true,
    updateTime: readTime(raw.updateTime),
    count: readCount(raw.count),
    error: readText(raw.error) || undefined,
  }
}

function parseSources(raw: Record<string, unknown>): FeedSources {
  return {
    hotlist: parseSourceStatus(raw.hotlist),
    seed: parseSourceStatus(raw.seed),
  }
}

function parseAccount(raw: Record<string, unknown>): TrendSeedAccount | null {
  const id = readText(raw.id)
  const homepageUrl = readText(raw.homepageUrl)
  if (!id || !homepageUrl) return null
  return {
    id,
    homepageUrl,
    nickname: readText(raw.nickname),
    category: readText(raw.category),
    enabled: raw.enabled === undefined ? true : readBoolean(raw.enabled),
    lastSyncedAt: readTime(raw.lastSyncedAt) ?? null,
    lastError: readText(raw.lastError) || null,
    createdAt: readTime(raw.createdAt),
  }
}

function matchesFilter(item: FeedItem, filter: FeedFilter): boolean {
  if (filter === 'ai_drama') return item.isAiDrama
  if (filter === 'short_drama') return item.isShortDrama
  if (filter === 'commerce') return item.isCommerce
  return true
}

/** 抖音 /hot/ 话题页不是具体视频，不能直接投喂拆解 */
export function isDouyinTopicUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return /(^|\.)(douyin|iesdouyin)\.com$/i.test(url.hostname) && /\/hot(\/|$)/i.test(url.pathname)
  } catch {
    return /(^|\.)(douyin|iesdouyin)\.com\/hot\//i.test(raw)
  }
}

function trimDecimal(value: number): string {
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return value.toFixed(digits).replace(/\.0+$/, '')
}

/** 热度值格式化：「1197万 / 1.2亿」，不足一万按千分位展示 */
export function formatHotValue(value: number | undefined, locale: Locale): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return ''
  if (value >= 1e8) return `${trimDecimal(value / 1e8)}亿`
  if (value >= 1e4) return `${trimDecimal(value / 1e4)}万`
  return new Intl.NumberFormat(locale).format(Math.floor(value))
}

/** 兼容秒级/毫秒时间戳与 ISO 字符串 */
export function formatFeedTime(value: number | string | null | undefined, locale: Locale): string {
  if (value === undefined || value === null || value === '') return ''
  let timestamp: number
  if (typeof value === 'number') {
    timestamp = value < 1e12 ? value * 1000 : value
  } else {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0 && /^\d+(\.\d+)?$/.test(value.trim())) {
      timestamp = numeric < 1e12 ? numeric * 1000 : numeric
    } else {
      timestamp = Date.parse(value)
    }
  }
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return String(value)
  return new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

/**
 * 每日爆款流（TrendLab S2）。
 *
 * 公共热榜 + 本地 catbus-cli 种子账号采集，全部走 /api/trend/feed* 与 /api/trend/accounts*。
 * 数据源失败、D1 未配置、话题页不可拆解等情况一律如实提示，不假装成功。
 */
export function TrendFeedPanel({ locale, locked, onAnalyze }: {
  locale: Locale
  locked: boolean
  onAnalyze: (url: string) => void
}) {
  const text = translations[locale]
  const [filter, setFilter] = useState<FeedFilter>('all')
  const [items, setItems] = useState<FeedItem[]>([])
  const [stored, setStored] = useState(true)
  const [sources, setSources] = useState<FeedSources | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [planLocked, setPlanLocked] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [failedPics, setFailedPics] = useState<ReadonlySet<string>>(() => new Set())
  const [showGuide, setShowGuide] = useState(false)

  const [accounts, setAccounts] = useState<TrendSeedAccount[]>([])
  const [accountsLoaded, setAccountsLoaded] = useState(false)
  const [showAccounts, setShowAccounts] = useState(false)
  const [accountUrl, setAccountUrl] = useState('')
  const [accountNickname, setAccountNickname] = useState('')
  const [accountCategory, setAccountCategory] = useState('')
  const [accountBusy, setAccountBusy] = useState<'add' | string | null>(null)
  const [accountError, setAccountError] = useState<string | null>(null)

  const feedRequest = useRef(0)
  const accountInputRef = useRef<HTMLInputElement>(null)

  const loadFeed = useCallback(async (nextFilter: FeedFilter) => {
    const requestId = ++feedRequest.current
    setLoading(true)
    setError(null)
    setPlanLocked(null)
    try {
      const response = await fetch(`/api/trend/feed?filter=${nextFilter}`)
      const data: unknown = await response.json().catch(() => null)
      if (requestId !== feedRequest.current) return
      if (response.status === 402) {
        setItems([])
        setPlanLocked(readText(isRecord(data) ? data.message : '') || text.trendFeedLoadFailed)
        return
      }
      if (!response.ok || !isRecord(data)) {
        throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
      }
      const list = Array.isArray(data.items)
        ? data.items.filter(isRecord).map(parseFeedItem).filter((item): item is FeedItem => item !== null)
        : []
      setItems(list)
      setStored(data.stored !== false)
      if (isRecord(data.sources)) setSources(parseSources(data.sources))
    } catch (failure) {
      if (requestId !== feedRequest.current) return
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      if (requestId === feedRequest.current) setLoading(false)
    }
  }, [text.trendFeedLoadFailed])

  const loadAccounts = useCallback(async () => {
    try {
      const response = await fetch('/api/trend/accounts')
      const data: unknown = await response.json().catch(() => null)
      if (!response.ok || !isRecord(data)) {
        throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
      }
      const list = Array.isArray(data.accounts)
        ? data.accounts.filter(isRecord).map(parseAccount).filter((item): item is TrendSeedAccount => item !== null)
        : []
      setAccounts(list)
      setAccountsLoaded(true)
    } catch (failure) {
      setAccountError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    }
  }, [])

  useEffect(() => {
    void loadFeed(filter)
  }, [filter, loadFeed])

  useEffect(() => {
    void loadAccounts()
  }, [loadAccounts])

  async function refreshFeed() {
    if (refreshing || locked) return
    setRefreshing(true)
    setError(null)
    setNotice(null)
    setCopiedId(null)
    try {
      const response = await fetch('/api/trend/feed/refresh', { method: 'POST' })
      const data: unknown = await response.json().catch(() => null)
      if (!response.ok || !isRecord(data)) {
        throw new Error(readText(isRecord(data) ? data.message : '') || readText(isRecord(data) ? data.error : '') || 'failed')
      }
      if (isRecord(data.sources)) setSources(parseSources(data.sources))
      if (typeof data.stored === 'boolean') setStored(data.stored)
      const added = readCount(data.added) ?? 0
      const detail = readText(data.message)
      const summary = `${text.trendFeedRefreshed} ${added} ${text.trendFeedItemsUnit}`
      setNotice(detail ? `${summary} · ${detail}` : summary)
      await loadFeed(filter)
    } catch (failure) {
      setError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setRefreshing(false)
    }
  }

  async function copyLink(item: FeedItem) {
    setError(null)
    try {
      await navigator.clipboard.writeText(item.url)
      setCopiedId(item.id)
    } catch {
      setError('failed')
    }
  }

  function analyzeItem(item: FeedItem) {
    const url = extractTrendUrl(item.url)
    if (!url) {
      setError('invalidUrl')
      return
    }
    if (isDouyinTopicUrl(url)) {
      setNotice(null)
      setCopiedId(null)
      setError('topicPage')
      return
    }
    setError(null)
    setNotice(null)
    onAnalyze(url)
  }

  function openAccountForm() {
    setShowAccounts(true)
    requestAnimationFrame(() => accountInputRef.current?.focus())
  }

  async function addAccount(event: FormEvent) {
    event.preventDefault()
    if (accountBusy || locked) return
    const homepageUrl = extractTrendUrl(accountUrl)
    if (!homepageUrl) {
      setAccountError('invalidUrl')
      return
    }
    setAccountBusy('add')
    setAccountError(null)
    setNotice(null)
    setPlanLocked(null)
    try {
      const nickname = accountNickname.trim()
      const category = accountCategory.trim()
      const response = await fetch('/api/trend/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          homepageUrl,
          ...(nickname ? { nickname } : {}),
          ...(category ? { category } : {}),
        }),
      })
      const data: unknown = await response.json().catch(() => null)
      if (!response.ok || !isRecord(data)) {
        throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
      }
      const account = isRecord(data.account) ? parseAccount(data.account) : null
      if (!account) throw new Error('failed')
      setAccounts(prev => [account, ...prev.filter(item => item.id !== account.id)])
      setAccountsLoaded(true)
      setAccountUrl('')
      setAccountNickname('')
      setAccountCategory('')
    } catch (failure) {
      setAccountError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setAccountBusy(null)
    }
  }

  async function toggleAccount(account: TrendSeedAccount) {
    if (accountBusy || locked) return
    setAccountBusy(account.id)
    setAccountError(null)
    try {
      const response = await fetch(`/api/trend/accounts/${encodeURIComponent(account.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !account.enabled }),
      })
      const data: unknown = await response.json().catch(() => null)
      if (!response.ok || !isRecord(data)) {
        throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
      }
      const updated = isRecord(data.account) ? parseAccount(data.account) : null
      setAccounts(prev => prev.map(item => item.id === account.id
        ? updated ?? { ...item, enabled: !item.enabled }
        : item))
    } catch (failure) {
      setAccountError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setAccountBusy(null)
    }
  }

  async function removeAccount(account: TrendSeedAccount) {
    if (accountBusy || locked) return
    setAccountBusy(account.id)
    setAccountError(null)
    try {
      const response = await fetch(`/api/trend/accounts/${encodeURIComponent(account.id)}`, {
        method: 'DELETE',
      })
      const data: unknown = await response.json().catch(() => null)
      if (!response.ok || !isRecord(data) || data.deleted === false) {
        throw new Error(readText(isRecord(data) ? data.message : '') || 'failed')
      }
      setAccounts(prev => prev.filter(item => item.id !== account.id))
    } catch (failure) {
      setAccountError(failure instanceof Error && failure.message !== 'failed' ? failure.message : 'failed')
    } finally {
      setAccountBusy(null)
    }
  }

  const errorMessage = error === 'failed'
    ? text.trendFeedLoadFailed
    : error === 'invalidUrl'
      ? text.trendAccountInvalidUrl
      : error === 'topicPage'
        ? text.trendFeedTopicHint
        : error
  const accountErrorMessage = accountError === 'failed'
    ? text.trendFailed
    : accountError === 'invalidUrl'
      ? text.trendAccountInvalidUrl
      : accountError

  const visibleItems = items.filter(item => matchesFilter(item, filter))
  const busyAny = refreshing || locked
  const hotlist = sources?.hotlist
  const seed = sources?.seed
  const seedNeedsSetup = Boolean(seed && !seed.ok && CATBUS_SETUP_PATTERN.test(seed.error ?? ''))

  return <div className="trend-feed-panel">
    <section className="trend-section" aria-labelledby="trend-daily-title">
      <div className="panel-heading">
        <h2 id="trend-daily-title">{text.trendTabFeed}</h2>
        <button type="button" className="primary" disabled={busyAny} aria-busy={refreshing}
          onClick={refreshFeed}>
          <Icon name="history" />{refreshing ? text.trendFeedRefreshing : text.trendFeedRefresh}
        </button>
      </div>

      <div className="trend-feed-toolbar">
        <fieldset className="trend-feed-filters" aria-label={text.trendTabFeed}>
          {FILTERS.map(option => <button type="button" key={option.id}
            className="trend-filter-chip" aria-pressed={filter === option.id}
            disabled={refreshing} onClick={() => { setFilter(option.id); setCopiedId(null) }}>
            {text[option.label]}
          </button>)}
        </fieldset>
      </div>

      <section className="trend-source-bar" aria-label={text.trendFeedHotlist}>
        <div className="trend-source-item">
          <span className="trend-card-label">{text.trendFeedHotlist}</span>
          {hotlist ? hotlist.ok ? (
            <p className="trend-source-status trend-source-ok">
              <span className="trend-tag">{text.trendFeedSourceOk}</span>
              {hotlist.count !== undefined && <span>{hotlist.count} {text.trendFeedItemsUnit}</span>}
              {hotlist.updateTime && <span>{text.trendFeedUpdatedAt} {formatFeedTime(hotlist.updateTime, locale)}</span>}
            </p>
          ) : (
            <p className="trend-source-status trend-source-error" role="alert">
              <span className="trend-tag trend-tag-danger">{text.trendFeedSourceFailed}</span>
              <span>{hotlist.error || text.trendFeedLoadFailed}</span>
            </p>
          ) : (
            <p className="trend-source-status trend-source-idle">{text.trendFeedSourceIdle}</p>
          )}
        </div>

        <div className="trend-source-item">
          <span className="trend-card-label">{text.trendFeedSeed}</span>
          {seed ? seed.ok ? (
            <p className="trend-source-status trend-source-ok">
              <span className="trend-tag">{text.trendFeedSourceOk}</span>
              {seed.count !== undefined && <span>{seed.count} {text.trendFeedItemsUnit}</span>}
            </p>
          ) : (
            <div className={`trend-source-status ${seedNeedsSetup ? 'trend-source-warn' : 'trend-source-error'}`}>
              <p role="alert">
                <span className={`trend-tag ${seedNeedsSetup ? 'trend-tag-warn' : 'trend-tag-danger'}`}>
                  {text.trendFeedSourceFailed}
                </span>
                <span>{seed.error || text.trendFeedLoadFailed}</span>
              </p>
              <button type="button" className="text-button" aria-expanded={showGuide}
                onClick={() => setShowGuide(value => !value)}>
                {showGuide ? text.trendFeedConfigHide : text.trendFeedConfigGuide}
              </button>
            </div>
          ) : (
            <p className="trend-source-status trend-source-idle">
              {accountsLoaded && accounts.length === 0 ? text.trendAccountsEmpty : text.trendFeedSourceIdle}
            </p>
          )}
        </div>

        {showGuide && seed && !seed.ok && <p className="trend-source-guide">{text.trendFeedConfigText}</p>}
      </section>

      {refreshing && <p role="status" className="trend-hint">{text.trendFeedRefreshing}</p>}
      {errorMessage && <p role="alert" className="error">{errorMessage}</p>}
      {notice && <p role="status" className="trend-notice">{notice}</p>}
      {!stored && <p className="trend-hint">{text.trendFeedStoredLocal}</p>}
    </section>

    {loading && visibleItems.length === 0 ? (
      <p role="status" className="trend-hint">{text.trendFeedLoading}</p>
    ) : planLocked ? (
      <section className="trend-feed-empty">
        <p className="clip-note">{planLocked}</p>
      </section>
    ) : visibleItems.length === 0 ? (
      <section className="trend-feed-empty">
        <p className="clip-empty">{text.trendFeedEmpty}</p>
        <div className="trend-actions">
          <button type="button" className="primary" disabled={busyAny} aria-busy={refreshing} onClick={refreshFeed}>
            <Icon name="history" />{text.trendFeedRefresh}
          </button>
          <button type="button" className="text-button" onClick={openAccountForm}>
            <Icon name="add" />{text.trendFeedAddAccount}
          </button>
        </div>
      </section>
    ) : (
      <div className="trend-feed-grid">
        {visibleItems.map(item => {
          const hotText = formatHotValue(item.hotValue, locale)
          const timeText = formatFeedTime(item.publishedAt ?? item.collectedAt, locale)
          const normalizedCategory = item.category.replace(/\s+/g, '')
          return <article key={item.id} className="trend-feed-card" data-feed-id={item.id}>
            <div className="trend-feed-cover">
              <div className="trend-feed-cover-fallback" aria-hidden="true">
                <Icon name="video" />
                <span>{item.platform || text.trendFeedNoPic}</span>
              </div>
              {item.pic && !failedPics.has(item.id) && <img src={item.pic} alt="" loading="lazy"
                referrerPolicy="no-referrer"
                onError={() => setFailedPics(prev => new Set(prev).add(item.id))} />}
            </div>
            <div className="trend-feed-card-body">
              <div className="trend-feed-card-top">
                <span className={`trend-tag ${item.sourceType === 'seed' ? 'trend-tag-accent' : ''}`}>
                  {item.sourceType === 'seed' ? text.trendFeedSeed : text.trendFeedHotlist}
                </span>
                {hotText && <span className="trend-feed-hot" title={text.trendFeedHotValue}>
                  {text.trendFeedHotValue} {hotText}
                </span>}
                {timeText && <time className="trend-feed-time">{timeText}</time>}
              </div>
              <h3 className="trend-feed-title">
                <a href={item.url} target="_blank" rel="noreferrer" title={text.trendFeedOpenOriginal}>
                  {item.title || item.url}
                </a>
              </h3>
              {item.author && <p className="trend-feed-author">@{item.author}</p>}
              <div className="trend-feed-tags">
                {item.category && <span className="trend-tag">{item.category}</span>}
                {item.isAiDrama && normalizedCategory !== 'AI剧情' &&
                  <span className="trend-tag trend-tag-accent">{text.trendFeedFilterAiDrama}</span>}
                {item.isShortDrama && normalizedCategory !== '短剧' &&
                  <span className="trend-tag">{text.trendFeedFilterShortDrama}</span>}
                {item.isCommerce && normalizedCategory !== '带货' &&
                  <span className="trend-tag">{text.trendFeedFilterCommerce}</span>}
              </div>
              {item.reason && <p className="trend-feed-reason">
                <span className="trend-feed-reason-label">{text.trendFeedReason}</span>
                <span>{item.reason}</span>
              </p>}
              <div className="trend-feed-actions">
                <button type="button" className="text-button" onClick={() => copyLink(item)}>
                  <Icon name="copy" />{copiedId === item.id ? text.copied : text.trendFeedCopyLink}
                </button>
                <button type="button" className="primary" disabled={locked} onClick={() => analyzeItem(item)}>
                  {text.trendFeedAnalyze}<Icon name="send" />
                </button>
              </div>
            </div>
          </article>
        })}
      </div>
    )}

    <section className="trend-section trend-accounts" aria-labelledby="trend-accounts-title">
      <div className="panel-heading">
        <h2 id="trend-accounts-title">{text.trendAccounts} <small>({accounts.length})</small></h2>
        <button type="button" className="text-button" aria-expanded={showAccounts}
          onClick={() => setShowAccounts(value => !value)}>
          <Icon name="add" />{showAccounts ? text.trendProductHide : text.trendFeedAddAccount}
        </button>
      </div>

      {showAccounts && <>
        <form className="trend-form" onSubmit={addAccount}>
          <div>
            <label className="clip-label" htmlFor="trend-account-url">{text.trendAccountUrlLabel}</label>
            <input id="trend-account-url" ref={accountInputRef} className="trend-input" type="text"
              value={accountUrl} disabled={busyAny || accountBusy === 'add'}
              placeholder={text.trendAccountUrlPlaceholder}
              onChange={event => setAccountUrl(event.target.value)} />
          </div>
          <div className="trend-grid-2">
            <div>
              <label className="clip-label" htmlFor="trend-account-nickname">{text.trendAccountNickname}</label>
              <input id="trend-account-nickname" className="trend-input" type="text" maxLength={100}
                value={accountNickname} disabled={busyAny || accountBusy === 'add'}
                onChange={event => setAccountNickname(event.target.value)} />
            </div>
            <div>
              <label className="clip-label" htmlFor="trend-account-category">{text.trendAccountCategory}</label>
              <input id="trend-account-category" className="trend-input" type="text" maxLength={50}
                value={accountCategory} disabled={busyAny || accountBusy === 'add'}
                placeholder={text.trendAccountCategoryPlaceholder}
                onChange={event => setAccountCategory(event.target.value)} />
            </div>
          </div>
          <div className="trend-actions">
            <button type="submit" className="primary" disabled={busyAny || accountBusy !== null || !accountUrl.trim()}
              aria-busy={accountBusy === 'add'}>
              {accountBusy === 'add' ? text.trendAccountAdding : text.trendAccountAdd}<Icon name="tick" />
            </button>
          </div>
        </form>

        {accountErrorMessage && <p role="alert" className="error">{accountErrorMessage}</p>}

        {accounts.length === 0 ? <p className="trend-hint">{text.trendAccountsEmpty}</p> : (
          <ul className="trend-account-list">
            {accounts.map(account => {
              const label = account.nickname || account.homepageUrl
              return <li key={account.id} className="trend-account-row">
                <div className="trend-account-info">
                  <strong>{label}</strong>
                  <a className="trend-account-url" href={account.homepageUrl} target="_blank" rel="noreferrer">
                    {account.homepageUrl}
                  </a>
                  <div className="trend-account-meta">
                    {account.category && <span className="trend-tag">{account.category}</span>}
                    <span className="trend-hint">
                      {text.trendFeedLastSynced} · {account.lastSyncedAt
                        ? formatFeedTime(account.lastSyncedAt, locale)
                        : text.trendFeedNeverSynced}
                    </span>
                  </div>
                  {account.lastError && <p className="trend-account-error" role="alert">{account.lastError}</p>}
                </div>
                <div className="trend-account-controls">
                  <button type="button" role="switch" aria-checked={account.enabled}
                    aria-label={`${label} · ${account.enabled ? text.trendAccountEnable : text.trendAccountDisable}`}
                    className={`trend-switch${account.enabled ? ' is-on' : ''}`}
                    disabled={busyAny || accountBusy !== null}
                    onClick={() => toggleAccount(account)}>
                    <span className="trend-switch-track" aria-hidden="true"><span className="trend-switch-thumb" /></span>
                    <span>{account.enabled ? text.trendAccountEnable : text.trendAccountDisable}</span>
                  </button>
                  <button type="button" className="text-button" disabled={busyAny || accountBusy !== null}
                    onClick={() => removeAccount(account)}>
                    {text.trendAccountDelete}
                  </button>
                </div>
              </li>
            })}
          </ul>
        )}
      </>}
    </section>
  </div>
}
