/**
 * 爆款拆解 TrendLab · D1 持久化（S1 + S2）
 *
 * 复用项目唯一的 D1 绑定 `env.RATE_LIMIT_DB`：
 *   starter_trend_analyses  拆解历史（completed 存结构化 JSON，failed 存错误原因）
 *   starter_trend_products  用户商品卡（FABE + 人群 + 价格锚点）
 *   starter_trend_usage     按自然月（UTC YYYY-MM）统计拆解用量与出片用量
 *   starter_trend_feed      每日爆款流（hotlist 全站共享；seed 按 profile_id 隔离）
 *   starter_trend_accounts  种子账号（按 profile_id 隔离，记录上次同步时间与错误）
 *   starter_trend_jobs      一键出片任务（按 profile_id 隔离，记录渲染机 job_id 与进度）
 *
 * ⚠️ 诚实降级：D1 没配时 `trendStoreAvailable` 返回 false，读接口返回空列表，
 * 写接口抛 `d1_not_configured`，由 API 层如实告知前端，**不假装存上了**。
 */

import { parseTrendAnalysis, type TrendAnalysis } from './schema'

/** D1 的最小接口（比 ClipD1 多一个 all()，用于历史列表查询） */
export interface TrendD1Statement {
  bind(...params: (string | number | null)[]): TrendD1Statement
  first<T = unknown>(): Promise<T | null>
  all<T = unknown>(): Promise<{ results: T[] }>
  run(): Promise<unknown>
}

export interface TrendD1 {
  prepare(sql: string): TrendD1Statement
}

export interface TrendStoreEnv {
  /** 与限流、剪辑词表共用的 D1 绑定 */
  RATE_LIMIT_DB?: TrendD1
}

export function trendStoreAvailable(env: TrendStoreEnv): boolean {
  return Boolean(env.RATE_LIMIT_DB)
}

export type TrendAnalysisStatus = 'completed' | 'failed'

export interface TrendAnalysisSummary {
  id: string
  url: string
  title: string
  status: TrendAnalysisStatus
  error: string | null
  createdAt: number
}

export interface TrendAnalysisDetail extends TrendAnalysisSummary {
  analysis: TrendAnalysis | null
}

export interface SaveTrendAnalysisInput {
  id?: string
  url: string
  title?: string
  status: TrendAnalysisStatus
  analysis?: TrendAnalysis | null
  error?: string | null
  createdAt?: number
}

export interface TrendProduct {
  id: string
  profileId: string
  name: string
  audience: string
  feature: string
  advantage: string
  benefit: string
  evidence: string
  priceAnchor: string
  createdAt: number
}

export interface TrendProductInput {
  name: string
  audience?: string
  feature?: string
  advantage?: string
  benefit?: string
  evidence?: string
  priceAnchor?: string
}

export interface TrendQuotaResult {
  allowed: boolean
  used: number
  limit: number
  remaining: number
  month: string
}

export type TrendFeedSourceType = 'hotlist' | 'seed'
export type TrendFeedFilter = 'all' | 'ai_drama' | 'commerce' | 'short_drama'

export interface TrendFeedItem {
  id: string
  sourceType: TrendFeedSourceType
  platform: string
  title: string
  url: string
  pic?: string
  hotValue?: number
  author?: string
  publishedAt?: string
  category: string
  isAiDrama: boolean
  isCommerce: boolean
  isShortDrama: boolean
  reason: string
  collectedAt: number
}

export interface TrendFeedItemInput {
  id?: string
  sourceType: TrendFeedSourceType
  accountId?: string
  platform?: string
  title: string
  url: string
  pic?: string | null
  hotValue?: number | null
  author?: string | null
  publishedAt?: string | null
  category?: string
  isAiDrama?: boolean
  isCommerce?: boolean
  isShortDrama?: boolean
  reason?: string
  collectedAt?: number
}

export interface ListFeedOptions {
  filter?: TrendFeedFilter
  limit?: number
}

export interface UpsertFeedResult {
  added: number
  updated: number
  total: number
}

export interface TrendSeedAccount {
  id: string
  profileId: string
  homepageUrl: string
  nickname: string
  category: string
  enabled: boolean
  lastSyncedAt: number | null
  lastError: string | null
  createdAt: number
}

export interface TrendSeedAccountInput {
  homepageUrl: string
  nickname?: string
  category?: string
  enabled?: boolean
}

export interface TrendAccountSyncInput {
  ok: boolean
  lastSyncedAt?: number
  lastError?: string | null
}

/* -------------------------------------------------------------------------- */
/* 一键出片任务（S3）                                                          */
/* -------------------------------------------------------------------------- */

export type TrendJobStatus = 'running' | 'completed' | 'failed'

export interface TrendJob {
  id: string
  profileId: string
  analysisId: string
  productId: string
  /** 渲染机侧的 jobId（POST /produce 返回的那个） */
  jobId: string
  status: TrendJobStatus
  error: string | null
  /** 阶段文字，例如「出图 3/12」 */
  progress: string
  /** 渲染机返回的最终产物（filmPath / posterPath / zipPath / outputs ...） */
  result: unknown | null
  createdAt: number
  updatedAt: number
}

export interface CreateTrendJobInput {
  id?: string
  analysisId: string
  productId: string
  jobId: string
  status?: TrendJobStatus
  progress?: string
  result?: unknown | null
  error?: string | null
}

export interface UpdateTrendJobInput {
  status?: TrendJobStatus
  error?: string | null
  progress?: string
  result?: unknown | null
}

interface TrendFeedRow {
  id: string
  sourceType: string
  platform: string
  title: string
  url: string
  pic: string | null
  hotValue: number | null
  author: string | null
  publishedAt: string | null
  category: string
  isAiDrama: number
  isCommerce: number
  isShortDrama: number
  reason: string
  collectedAt: number
}

const ANALYSES_TABLE = 'starter_trend_analyses'
const PRODUCTS_TABLE = 'starter_trend_products'
const USAGE_TABLE = 'starter_trend_usage'
const FEED_TABLE = 'starter_trend_feed'
const ACCOUNTS_TABLE = 'starter_trend_accounts'
const JOBS_TABLE = 'starter_trend_jobs'

const PRODUCT_COLUMNS = `id, profile_id AS profileId, name, audience, feature, advantage,
  benefit, evidence, price_anchor AS priceAnchor, created_at AS createdAt`

const FEED_COLUMNS = `id, source_type AS sourceType, platform, title, url, pic,
  hot_value AS hotValue, author, published_at AS publishedAt, category,
  is_ai_drama AS isAiDrama, is_commerce AS isCommerce, is_short_drama AS isShortDrama,
  reason, collected_at AS collectedAt`

const ACCOUNT_COLUMNS = `id, profile_id AS profileId, homepage_url AS homepageUrl, nickname, category,
  enabled, last_synced_at AS lastSyncedAt, last_error AS lastError, created_at AS createdAt`

const JOB_COLUMNS = `id, profile_id AS profileId, analysis_id AS analysisId, product_id AS productId,
  job_id AS jobId, status, error, result_json AS resultJson, created_at AS createdAt, updated_at AS updatedAt`

/**
 * 幂等建表（逐条执行，D1 的 prepare 不支持一次跑多条 SQL）。
 * 迁移文件 migrations/0003_trend_lab.sql 是正规路径；本地内存库与新部署可能还没跑迁移，
 * 这里用 `IF NOT EXISTS` 兜底，重复执行不会破坏已有数据。
 */
async function ensureSchema(db: TrendD1): Promise<void> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS ${ANALYSES_TABLE} (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      analysis_json TEXT,
      error TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_starter_trend_analyses_profile_created
      ON ${ANALYSES_TABLE} (profile_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${PRODUCTS_TABLE} (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      name TEXT NOT NULL,
      audience TEXT NOT NULL DEFAULT '',
      feature TEXT NOT NULL DEFAULT '',
      advantage TEXT NOT NULL DEFAULT '',
      benefit TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '',
      price_anchor TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_starter_trend_products_profile_created
      ON ${PRODUCTS_TABLE} (profile_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${USAGE_TABLE} (
      profile_id TEXT NOT NULL,
      month TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      produce_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (profile_id, month)
    )`,
    `CREATE TABLE IF NOT EXISTS ${FEED_TABLE} (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      profile_id TEXT,
      account_id TEXT,
      platform TEXT NOT NULL DEFAULT 'douyin',
      title TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      pic TEXT,
      hot_value INTEGER,
      author TEXT,
      published_at TEXT,
      category TEXT NOT NULL DEFAULT '其他',
      is_ai_drama INTEGER NOT NULL DEFAULT 0,
      is_commerce INTEGER NOT NULL DEFAULT 0,
      is_short_drama INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      collected_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_starter_trend_feed_scope_collected
      ON ${FEED_TABLE} (source_type, profile_id, collected_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${ACCOUNTS_TABLE} (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      homepage_url TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_synced_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (profile_id, homepage_url)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_starter_trend_accounts_profile_created
      ON ${ACCOUNTS_TABLE} (profile_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${JOBS_TABLE} (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      analysis_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_starter_trend_jobs_profile_created
      ON ${JOBS_TABLE} (profile_id, created_at DESC)`,
  ]
  try {
    for (const sql of statements) await db.prepare(sql).run()
    try {
      await db.prepare(`ALTER TABLE ${USAGE_TABLE} ADD COLUMN produce_count INTEGER NOT NULL DEFAULT 0`).run()
    } catch {
      // 列已存在（新库建表时已带上，或迁移 0007 已跑过）
    }
  } catch {
    // 建表失败不致命：下面的读写会各自报错并被如实处理
  }
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function readChanges(result: unknown): number | null {
  if (result && typeof result === 'object' && 'meta' in result) {
    const meta = (result as { meta?: { changes?: unknown } }).meta
    if (meta && typeof meta.changes === 'number') return meta.changes
  }
  return null
}

function requireDb(env: TrendStoreEnv, profileId: string): TrendD1 {
  if (!env.RATE_LIMIT_DB) throw new Error('d1_not_configured')
  if (!profileId) throw new Error('profile_id_missing')
  return env.RATE_LIMIT_DB
}

/* -------------------------------------------------------------------------- */
/* 拆解历史                                                                   */
/* -------------------------------------------------------------------------- */

export async function saveAnalysis(
  env: TrendStoreEnv,
  profileId: string,
  input: SaveTrendAnalysisInput,
): Promise<TrendAnalysisDetail> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const id = cleanText(input.id, 64) || crypto.randomUUID()
  const url = cleanText(input.url, 2048)
  const title = cleanText(input.title ?? input.analysis?.video_meta.title, 200)
  const createdAt = input.createdAt ?? Date.now()
  const analysis = input.status === 'completed' ? (input.analysis ?? null) : null
  const error = input.status === 'failed' ? (cleanText(input.error, 1000) || '拆解失败') : null
  await db
    .prepare(
      `INSERT INTO ${ANALYSES_TABLE} (id, profile_id, url, title, status, analysis_json, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, profileId, url, title, input.status, analysis ? JSON.stringify(analysis) : null, error, createdAt)
    .run()
  return { id, url, title, status: input.status, error, createdAt, analysis }
}

/** 历史列表：只查摘要列，不把大字段 analysis_json 读出来 */
export async function listAnalyses(
  env: TrendStoreEnv,
  profileId: string,
  limit = 50,
): Promise<TrendAnalysisSummary[]> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return []
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit) || 50))
  try {
    await ensureSchema(db)
    const { results } = await db
      .prepare(
        `SELECT id, url, title, status, error, created_at AS createdAt
         FROM ${ANALYSES_TABLE}
         WHERE profile_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(profileId, safeLimit)
      .all<{ id: string; url: string; title: string; status: string; error: string | null; createdAt: number }>()
    return results.map(row => ({
      id: row.id,
      url: row.url,
      title: row.title ?? '',
      status: row.status === 'failed' ? 'failed' : 'completed',
      error: row.error ?? null,
      createdAt: Number(row.createdAt) || 0,
    }))
  } catch {
    return []
  }
}

/** 单条详情：必须同时匹配 id 与 profile_id，杜绝跨身份读取 */
export async function getAnalysis(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
): Promise<TrendAnalysisDetail | null> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId || !id) return null
  try {
    await ensureSchema(db)
    const row = await db
      .prepare(
        `SELECT id, url, title, status, analysis_json AS analysisJson, error, created_at AS createdAt
         FROM ${ANALYSES_TABLE}
         WHERE id = ? AND profile_id = ?`,
      )
      .bind(id, profileId)
      .first<{
        id: string
        url: string
        title: string
        status: string
        analysisJson: string | null
        error: string | null
        createdAt: number
      }>()
    if (!row) return null
    let analysis: TrendAnalysis | null = null
    if (typeof row.analysisJson === 'string' && row.analysisJson) {
      try {
        analysis = parseTrendAnalysis(row.analysisJson)
      } catch {
        analysis = null
      }
    }
    return {
      id: row.id,
      url: row.url,
      title: row.title ?? '',
      status: row.status === 'failed' ? 'failed' : 'completed',
      error: row.error ?? null,
      createdAt: Number(row.createdAt) || 0,
      analysis,
    }
  } catch {
    return null
  }
}

/* -------------------------------------------------------------------------- */
/* 商品卡（FABE）                                                             */
/* -------------------------------------------------------------------------- */

export async function listProducts(env: TrendStoreEnv, profileId: string): Promise<TrendProduct[]> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return []
  try {
    await ensureSchema(db)
    const { results } = await db
      .prepare(
        `SELECT ${PRODUCT_COLUMNS}
         FROM ${PRODUCTS_TABLE}
         WHERE profile_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(profileId)
      .all<TrendProduct>()
    return results
  } catch {
    return []
  }
}

export async function getProduct(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
): Promise<TrendProduct | null> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId || !id) return null
  try {
    await ensureSchema(db)
    return await db
      .prepare(`SELECT ${PRODUCT_COLUMNS} FROM ${PRODUCTS_TABLE} WHERE id = ? AND profile_id = ?`)
      .bind(id, profileId)
      .first<TrendProduct>()
  } catch {
    return null
  }
}

export async function createProduct(
  env: TrendStoreEnv,
  profileId: string,
  input: TrendProductInput,
): Promise<TrendProduct> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const name = cleanText(input.name, 100)
  if (!name) throw new Error('product_name_required')
  const product: TrendProduct = {
    id: crypto.randomUUID(),
    profileId,
    name,
    audience: cleanText(input.audience, 500),
    feature: cleanText(input.feature, 1000),
    advantage: cleanText(input.advantage, 1000),
    benefit: cleanText(input.benefit, 1000),
    evidence: cleanText(input.evidence, 1000),
    priceAnchor: cleanText(input.priceAnchor, 500),
    createdAt: Date.now(),
  }
  await db
    .prepare(
      `INSERT INTO ${PRODUCTS_TABLE}
         (id, profile_id, name, audience, feature, advantage, benefit, evidence, price_anchor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      product.id,
      product.profileId,
      product.name,
      product.audience,
      product.feature,
      product.advantage,
      product.benefit,
      product.evidence,
      product.priceAnchor,
      product.createdAt,
    )
    .run()
  return product
}

export async function updateProduct(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
  patch: Partial<TrendProductInput>,
): Promise<TrendProduct | null> {
  const db = requireDb(env, profileId)
  const existing = await getProduct(env, profileId, id)
  if (!existing) return null
  const next: TrendProduct = {
    ...existing,
    name: patch.name !== undefined ? cleanText(patch.name, 100) : existing.name,
    audience: patch.audience !== undefined ? cleanText(patch.audience, 500) : existing.audience,
    feature: patch.feature !== undefined ? cleanText(patch.feature, 1000) : existing.feature,
    advantage: patch.advantage !== undefined ? cleanText(patch.advantage, 1000) : existing.advantage,
    benefit: patch.benefit !== undefined ? cleanText(patch.benefit, 1000) : existing.benefit,
    evidence: patch.evidence !== undefined ? cleanText(patch.evidence, 1000) : existing.evidence,
    priceAnchor: patch.priceAnchor !== undefined ? cleanText(patch.priceAnchor, 500) : existing.priceAnchor,
  }
  if (!next.name) throw new Error('product_name_required')
  await db
    .prepare(
      `UPDATE ${PRODUCTS_TABLE}
       SET name = ?, audience = ?, feature = ?, advantage = ?, benefit = ?, evidence = ?, price_anchor = ?
       WHERE id = ? AND profile_id = ?`,
    )
    .bind(
      next.name,
      next.audience,
      next.feature,
      next.advantage,
      next.benefit,
      next.evidence,
      next.priceAnchor,
      id,
      profileId,
    )
    .run()
  return next
}

export async function deleteProduct(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
): Promise<boolean> {
  const db = requireDb(env, profileId)
  const existing = await getProduct(env, profileId, id)
  if (!existing) return false
  await db.prepare(`DELETE FROM ${PRODUCTS_TABLE} WHERE id = ? AND profile_id = ?`).bind(id, profileId).run()
  return true
}

/* -------------------------------------------------------------------------- */
/* 月度用量                                                                   */
/* -------------------------------------------------------------------------- */

/** 自然月键（UTC，'YYYY-MM'） */
export function currentMonth(now: number | Date = Date.now()): string {
  const date = now instanceof Date ? now : new Date(now)
  return date.toISOString().slice(0, 7)
}

export async function getMonthlyUsage(
  env: TrendStoreEnv,
  profileId: string,
  month = currentMonth(),
): Promise<number> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return 0
  try {
    await ensureSchema(db)
    const row = await db
      .prepare(`SELECT count FROM ${USAGE_TABLE} WHERE profile_id = ? AND month = ?`)
      .bind(profileId, month)
      .first<{ count: number }>()
    return Math.max(0, Number(row?.count) || 0)
  } catch {
    return 0
  }
}

/**
 * 原子递增本月拆解用量（对齐 src/rate-limit.ts 的条件 upsert）：
 * `ON CONFLICT ... WHERE count < ?` 保证并发请求也不会突破套餐上限。
 */
export async function consumeAnalysisQuota(
  env: TrendStoreEnv,
  profileId: string,
  limit: number,
  month = currentMonth(),
): Promise<TrendQuotaResult> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const safeLimit = Math.max(0, Math.floor(limit) || 0)
  const before = await getMonthlyUsage(env, profileId, month)
  if (safeLimit <= 0 || before >= safeLimit) {
    return { allowed: false, used: before, limit: safeLimit, remaining: 0, month }
  }
  const write = await db
    .prepare(
      `INSERT INTO ${USAGE_TABLE} (profile_id, month, count)
       VALUES (?, ?, 1)
       ON CONFLICT(profile_id, month) DO UPDATE
         SET count = count + 1
         WHERE count < ?`,
    )
    .bind(profileId, month, safeLimit)
    .run()
  const changes = readChanges(write)
  const used = await getMonthlyUsage(env, profileId, month)
  // 真实 D1 / SQLite 以 meta.changes 为准；极简 mock 没返回 changes 时看计数是否 +1
  const allowed = changes !== null ? changes === 1 : used === before + 1
  return {
    allowed,
    used,
    limit: safeLimit,
    remaining: Math.max(0, safeLimit - used),
    month,
  }
}

export async function getMonthlyProduceUsage(
  env: TrendStoreEnv,
  profileId: string,
  month = currentMonth(),
): Promise<number> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return 0
  try {
    await ensureSchema(db)
    const row = await db
      .prepare(`SELECT produce_count AS produceCount FROM ${USAGE_TABLE} WHERE profile_id = ? AND month = ?`)
      .bind(profileId, month)
      .first<{ produceCount: number }>()
    return Math.max(0, Number(row?.produceCount) || 0)
  } catch {
    return 0
  }
}

/** 原子递增本月出片用量；与拆解额度同一套 WHERE 上限，并发不会超扣。 */
export async function consumeProduceQuota(
  env: TrendStoreEnv,
  profileId: string,
  limit: number,
  month = currentMonth(),
): Promise<TrendQuotaResult> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const safeLimit = Math.max(0, Math.floor(limit) || 0)
  const before = await getMonthlyProduceUsage(env, profileId, month)
  if (safeLimit <= 0 || before >= safeLimit) {
    return { allowed: false, used: before, limit: safeLimit, remaining: 0, month }
  }
  const write = await db
    .prepare(
      `INSERT INTO ${USAGE_TABLE} (profile_id, month, count, produce_count)
       VALUES (?, ?, 0, 1)
       ON CONFLICT(profile_id, month) DO UPDATE
         SET produce_count = produce_count + 1
         WHERE produce_count < ?`,
    )
    .bind(profileId, month, safeLimit)
    .run()
  const changes = readChanges(write)
  const used = await getMonthlyProduceUsage(env, profileId, month)
  const allowed = changes !== null ? changes === 1 : used === before + 1
  return {
    allowed,
    used,
    limit: safeLimit,
    remaining: Math.max(0, safeLimit - used),
    month,
  }
}

/** 出片任务没真正受理成功时退回 1 条额度，避免渲染机失败白扣。 */
export async function refundProduceQuota(
  env: TrendStoreEnv,
  profileId: string,
  month = currentMonth(),
): Promise<number> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  await db
    .prepare(
      `UPDATE ${USAGE_TABLE}
          SET produce_count = CASE WHEN produce_count > 0 THEN produce_count - 1 ELSE 0 END
        WHERE profile_id = ? AND month = ?`,
    )
    .bind(profileId, month)
    .run()
  return getMonthlyProduceUsage(env, profileId, month)
}

/* -------------------------------------------------------------------------- */
/* 每日爆款流（S2）                                                           */
/* -------------------------------------------------------------------------- */

function readFeedUrl(value: unknown): string {
  const raw = cleanText(value, 2048)
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? raw : ''
  } catch {
    return ''
  }
}

function mapFeedRow(row: TrendFeedRow): TrendFeedItem {
  return {
    id: row.id,
    sourceType: row.sourceType === 'seed' ? 'seed' : 'hotlist',
    platform: row.platform || 'douyin',
    title: row.title ?? '',
    url: row.url,
    ...(row.pic ? { pic: row.pic } : {}),
    ...(row.hotValue !== null && row.hotValue !== undefined ? { hotValue: Number(row.hotValue) } : {}),
    ...(row.author ? { author: row.author } : {}),
    ...(row.publishedAt ? { publishedAt: row.publishedAt } : {}),
    category: row.category || '其他',
    isAiDrama: Number(row.isAiDrama) === 1,
    isCommerce: Number(row.isCommerce) === 1,
    isShortDrama: Number(row.isShortDrama) === 1,
    reason: row.reason ?? '',
    collectedAt: Number(row.collectedAt) || 0,
  }
}

/**
 * 按 url 去重 upsert 爆款流条目。
 * 归属规则：hotlist 的 profile_id 恒为 NULL（全站共享）；seed 归属调用方 profileId。
 * 同一 url 重复采集时更新热度、分类与打标结果，保留原行 id 不变。
 */
export async function upsertFeedItems(
  env: TrendStoreEnv,
  profileId: string,
  items: TrendFeedItemInput[],
): Promise<UpsertFeedResult> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const byUrl = new Map<string, TrendFeedItemInput>()
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    const url = readFeedUrl(item.url)
    const title = cleanText(item.title, 500)
    if (!url || !title) continue
    byUrl.set(url, { ...item, url, title })
  }

  let added = 0
  let updated = 0
  for (const [url, item] of byUrl) {
    const sourceType: TrendFeedSourceType = item.sourceType === 'seed' ? 'seed' : 'hotlist'
    const ownerProfileId = sourceType === 'seed' ? profileId : null
    const accountId = sourceType === 'seed' ? cleanText(item.accountId, 64) || null : null
    const platform = cleanText(item.platform, 50) || 'douyin'
    const pic = readFeedUrl(item.pic) || null
    const hotValue =
      item.hotValue !== null && item.hotValue !== undefined && Number.isFinite(Number(item.hotValue))
        ? Math.round(Number(item.hotValue))
        : null
    const author = cleanText(item.author, 100) || null
    const publishedAt = cleanText(item.publishedAt, 60) || null
    const category = cleanText(item.category, 30) || '其他'
    const reason = cleanText(item.reason, 100)
    const collectedAt = Number.isFinite(Number(item.collectedAt)) ? Number(item.collectedAt) : Date.now()

    const existing = await db
      .prepare(`SELECT id FROM ${FEED_TABLE} WHERE url = ?`)
      .bind(url)
      .first<{ id: string }>()
    if (existing) updated += 1
    else added += 1

    await db
      .prepare(
        `INSERT INTO ${FEED_TABLE}
           (id, source_type, profile_id, account_id, platform, title, url, pic, hot_value,
            author, published_at, category, is_ai_drama, is_commerce, is_short_drama, reason, collected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           source_type = excluded.source_type,
           profile_id = excluded.profile_id,
           account_id = excluded.account_id,
           platform = excluded.platform,
           title = excluded.title,
           pic = excluded.pic,
           hot_value = excluded.hot_value,
           author = excluded.author,
           published_at = excluded.published_at,
           category = excluded.category,
           is_ai_drama = excluded.is_ai_drama,
           is_commerce = excluded.is_commerce,
           is_short_drama = excluded.is_short_drama,
           reason = excluded.reason,
           collected_at = excluded.collected_at`,
      )
      .bind(
        cleanText(item.id, 64) || crypto.randomUUID(),
        sourceType,
        ownerProfileId,
        accountId,
        platform,
        item.title,
        url,
        pic,
        hotValue,
        author,
        publishedAt,
        category,
        item.isAiDrama ? 1 : 0,
        item.isCommerce ? 1 : 0,
        item.isShortDrama ? 1 : 0,
        reason,
        collectedAt,
      )
      .run()
  }
  return { added, updated, total: added + updated }
}

/**
 * 读取爆款流：公共热榜全站共享，种子账号作品只返回当前 profile 的。
 */
export async function listFeed(
  env: TrendStoreEnv,
  profileId: string,
  options: ListFeedOptions = {},
): Promise<TrendFeedItem[]> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return []
  const filter = options.filter ?? 'all'
  const flagColumn =
    filter === 'ai_drama'
      ? 'is_ai_drama'
      : filter === 'commerce'
        ? 'is_commerce'
        : filter === 'short_drama'
          ? 'is_short_drama'
          : null
  const safeLimit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50) || 50))
  const conditions = ["(source_type = 'hotlist' OR (source_type = 'seed' AND profile_id = ?))"]
  if (flagColumn) conditions.push(`${flagColumn} = 1`)
  try {
    await ensureSchema(db)
    const { results } = await db
      .prepare(
        `SELECT ${FEED_COLUMNS}
         FROM ${FEED_TABLE}
         WHERE ${conditions.join(' AND ')}
         ORDER BY collected_at DESC, COALESCE(hot_value, 0) DESC, id DESC
         LIMIT ?`,
      )
      .bind(profileId, safeLimit)
      .all<TrendFeedRow>()
    return results.map(mapFeedRow)
  } catch {
    return []
  }
}

/* -------------------------------------------------------------------------- */
/* 种子账号（S2，按 profile_id 隔离）                                         */
/* -------------------------------------------------------------------------- */

function mapAccountRow(row: TrendSeedAccount): TrendSeedAccount {
  return {
    id: row.id,
    profileId: row.profileId,
    homepageUrl: row.homepageUrl,
    nickname: row.nickname ?? '',
    category: row.category ?? '',
    enabled: Number(row.enabled) !== 0,
    lastSyncedAt: row.lastSyncedAt ?? null,
    lastError: row.lastError ?? null,
    createdAt: Number(row.createdAt) || 0,
  }
}

export async function listAccounts(
  env: TrendStoreEnv,
  profileId: string,
): Promise<TrendSeedAccount[]> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return []
  // 查询失败必须如实抛出去 —— 静默返回空数组会让「数据库坏了」看起来像「一个种子账号都没有」。
  // 上层 handler 会转成 500 + 真实错误消息（account_write_failed）。
  await ensureSchema(db)
  const { results } = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS}
         FROM ${ACCOUNTS_TABLE}
         WHERE profile_id = ?
         ORDER BY created_at DESC, id DESC`,
    )
    .bind(profileId)
    .all<TrendSeedAccount>()
  return results.map(mapAccountRow)
}

export async function getAccount(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
): Promise<TrendSeedAccount | null> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId || !id) return null
  try {
    await ensureSchema(db)
    const row = await db
      .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM ${ACCOUNTS_TABLE} WHERE id = ? AND profile_id = ?`)
      .bind(id, profileId)
      .first<TrendSeedAccount>()
    return row ? mapAccountRow(row) : null
  } catch {
    return null
  }
}

function normalizeAccountInput(input: TrendSeedAccountInput): {
  homepageUrl: string
  nickname: string
  category: string
  enabled: boolean
} {
  const homepageUrl = readFeedUrl(input.homepageUrl)
  if (!homepageUrl) throw new Error('account_homepage_invalid')
  return {
    homepageUrl,
    nickname: cleanText(input.nickname, 100),
    category: cleanText(input.category, 50),
    enabled: input.enabled !== false,
  }
}

export async function addAccount(
  env: TrendStoreEnv,
  profileId: string,
  input: TrendSeedAccountInput,
): Promise<TrendSeedAccount> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const normalized = normalizeAccountInput(input)
  const duplicate = await db
    .prepare(`SELECT id FROM ${ACCOUNTS_TABLE} WHERE profile_id = ? AND homepage_url = ?`)
    .bind(profileId, normalized.homepageUrl)
    .first<{ id: string }>()
  if (duplicate) throw new Error('account_exists')

  const account: TrendSeedAccount = {
    id: crypto.randomUUID(),
    profileId,
    ...normalized,
    lastSyncedAt: null,
    lastError: null,
    createdAt: Date.now(),
  }
  await db
    .prepare(
      `INSERT INTO ${ACCOUNTS_TABLE}
         (id, profile_id, homepage_url, nickname, category, enabled, last_synced_at, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    )
    .bind(
      account.id,
      profileId,
      account.homepageUrl,
      account.nickname,
      account.category,
      account.enabled ? 1 : 0,
      account.createdAt,
    )
    .run()
  return account
}

/**
 * 整体替换当前 profile 的种子账号列表。
 * 先校验全部输入，避免脏数据把已有列表清空；同一批次内按 homepage_url 去重。
 */
export async function replaceAccounts(
  env: TrendStoreEnv,
  profileId: string,
  inputs: TrendSeedAccountInput[],
): Promise<TrendSeedAccount[]> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const byUrl = new Map<string, ReturnType<typeof normalizeAccountInput>>()
  for (const input of Array.isArray(inputs) ? inputs : []) {
    const normalized = normalizeAccountInput(input)
    byUrl.set(normalized.homepageUrl, normalized)
  }
  await db.prepare(`DELETE FROM ${ACCOUNTS_TABLE} WHERE profile_id = ?`).bind(profileId).run()
  const now = Date.now()
  for (const [index, normalized] of [...byUrl.values()].entries()) {
    await db
      .prepare(
        `INSERT INTO ${ACCOUNTS_TABLE}
           (id, profile_id, homepage_url, nickname, category, enabled, last_synced_at, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        profileId,
        normalized.homepageUrl,
        normalized.nickname,
        normalized.category,
        normalized.enabled ? 1 : 0,
        now + index,
      )
      .run()
  }
  return listAccounts(env, profileId)
}

export async function updateAccount(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
  patch: Partial<TrendSeedAccountInput>,
): Promise<TrendSeedAccount | null> {
  const db = requireDb(env, profileId)
  const existing = await getAccount(env, profileId, id)
  if (!existing) return null
  const next = {
    homepageUrl:
      patch.homepageUrl !== undefined ? readFeedUrl(patch.homepageUrl) : existing.homepageUrl,
    nickname: patch.nickname !== undefined ? cleanText(patch.nickname, 100) : existing.nickname,
    category: patch.category !== undefined ? cleanText(patch.category, 50) : existing.category,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
  }
  if (!next.homepageUrl) throw new Error('account_homepage_invalid')
  if (next.homepageUrl !== existing.homepageUrl) {
    const duplicate = await db
      .prepare(`SELECT id FROM ${ACCOUNTS_TABLE} WHERE profile_id = ? AND homepage_url = ?`)
      .bind(profileId, next.homepageUrl)
      .first<{ id: string }>()
    if (duplicate) throw new Error('account_exists')
  }
  await db
    .prepare(
      `UPDATE ${ACCOUNTS_TABLE}
       SET homepage_url = ?, nickname = ?, category = ?, enabled = ?
       WHERE id = ? AND profile_id = ?`,
    )
    .bind(next.homepageUrl, next.nickname, next.category, next.enabled ? 1 : 0, id, profileId)
    .run()
  return { ...existing, ...next }
}

export async function deleteAccount(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
): Promise<boolean> {
  const db = requireDb(env, profileId)
  const existing = await getAccount(env, profileId, id)
  if (!existing) return false
  await db.prepare(`DELETE FROM ${ACCOUNTS_TABLE} WHERE id = ? AND profile_id = ?`).bind(id, profileId).run()
  return true
}

/**
 * 同步后更新种子账号状态：
 *   成功 → 刷新 last_synced_at 并清空 last_error
 *   失败 → 如实写入 last_error（保留上次成功同步时间，除非显式传入 lastSyncedAt）
 */
export async function updateAccountSync(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
  sync: TrendAccountSyncInput,
): Promise<boolean> {
  const db = requireDb(env, profileId)
  const existing = await getAccount(env, profileId, id)
  if (!existing) return false
  if (sync.ok) {
    await db
      .prepare(
        `UPDATE ${ACCOUNTS_TABLE}
         SET last_synced_at = ?, last_error = NULL
         WHERE id = ? AND profile_id = ?`,
      )
      .bind(sync.lastSyncedAt ?? Date.now(), id, profileId)
      .run()
  } else if (sync.lastSyncedAt !== undefined) {
    await db
      .prepare(
        `UPDATE ${ACCOUNTS_TABLE}
         SET last_synced_at = ?, last_error = ?
         WHERE id = ? AND profile_id = ?`,
      )
      .bind(sync.lastSyncedAt, cleanText(sync.lastError, 1000) || '同步失败', id, profileId)
      .run()
  } else {
    await db
      .prepare(
        `UPDATE ${ACCOUNTS_TABLE}
         SET last_error = ?
         WHERE id = ? AND profile_id = ?`,
      )
      .bind(cleanText(sync.lastError, 1000) || '同步失败', id, profileId)
      .run()
  }
  return true
}

/* -------------------------------------------------------------------------- */
/* 一键出片任务                                                               */
/* -------------------------------------------------------------------------- */

interface TrendJobRow {
  id: string
  profileId: string
  analysisId: string
  productId: string
  jobId: string
  status: string
  error: string | null
  resultJson: string | null
  createdAt: number
  updatedAt: number
}

/** result_json 里装 { progress, result } —— 进度与最终产物都放得下，又不额外加列 */
interface TrendJobEnvelope {
  progress?: string
  result?: unknown
}

function mapJobRow(row: TrendJobRow): TrendJob {
  let envelope: TrendJobEnvelope = {}
  if (typeof row.resultJson === 'string' && row.resultJson) {
    try {
      const parsed: unknown = JSON.parse(row.resultJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        envelope = parsed as TrendJobEnvelope
      }
    } catch {
      envelope = {}
    }
  }
  const status: TrendJobStatus =
    row.status === 'completed' ? 'completed' : row.status === 'failed' ? 'failed' : 'running'
  return {
    id: row.id,
    profileId: row.profileId,
    analysisId: row.analysisId,
    productId: row.productId,
    jobId: row.jobId,
    status,
    error: row.error ?? null,
    progress: cleanText(envelope.progress, 200),
    result: envelope.result ?? null,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
  }
}

export async function createJob(
  env: TrendStoreEnv,
  profileId: string,
  input: CreateTrendJobInput,
): Promise<TrendJob> {
  const db = requireDb(env, profileId)
  await ensureSchema(db)
  const id = cleanText(input.id, 64) || crypto.randomUUID()
  const now = Date.now()
  const job: TrendJob = {
    id,
    profileId,
    analysisId: cleanText(input.analysisId, 64),
    productId: cleanText(input.productId, 64),
    jobId: cleanText(input.jobId, 128),
    status: input.status ?? 'running',
    error: input.error ? cleanText(input.error, 1000) : null,
    progress: cleanText(input.progress, 200),
    result: input.result ?? null,
    createdAt: now,
    updatedAt: now,
  }
  const envelope: TrendJobEnvelope = { progress: job.progress, result: job.result }
  await db
    .prepare(
      `INSERT INTO ${JOBS_TABLE}
         (id, profile_id, analysis_id, product_id, job_id, status, error, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      job.id,
      job.profileId,
      job.analysisId,
      job.productId,
      job.jobId,
      job.status,
      job.error,
      JSON.stringify(envelope),
      job.createdAt,
      job.updatedAt,
    )
    .run()
  return job
}

/** 单条任务：必须同时匹配 id 与 profile_id，杜绝跨身份读取 */
export async function getJob(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
): Promise<TrendJob | null> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId || !id) return null
  try {
    await ensureSchema(db)
    const row = await db
      .prepare(`SELECT ${JOB_COLUMNS} FROM ${JOBS_TABLE} WHERE id = ? AND profile_id = ?`)
      .bind(id, profileId)
      .first<TrendJobRow>()
    return row ? mapJobRow(row) : null
  } catch {
    return null
  }
}

/** 当前 profile 的出片任务列表（最近 N 条） */
export async function listJobs(
  env: TrendStoreEnv,
  profileId: string,
  limit = 20,
): Promise<TrendJob[]> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId) return []
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 20))
  try {
    await ensureSchema(db)
    const { results } = await db
      .prepare(
        `SELECT ${JOB_COLUMNS}
         FROM ${JOBS_TABLE}
         WHERE profile_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(profileId, safeLimit)
      .all<TrendJobRow>()
    return results.map(mapJobRow)
  } catch {
    return []
  }
}

/**
 * 回写渲染机实时状态：status / error / progress / result。
 * 只更新传入的字段，未传的保持原值（进度与产物写在同一个 result_json 信封里）。
 */
export async function updateJob(
  env: TrendStoreEnv,
  profileId: string,
  id: string,
  patch: UpdateTrendJobInput,
): Promise<TrendJob | null> {
  const db = env.RATE_LIMIT_DB
  if (!db || !profileId || !id) return null
  const existing = await getJob(env, profileId, id)
  if (!existing) return null
  const next: TrendJob = {
    ...existing,
    status: patch.status ?? existing.status,
    error: patch.error !== undefined ? patch.error : existing.error,
    progress: patch.progress !== undefined ? cleanText(patch.progress, 200) : existing.progress,
    result: patch.result !== undefined ? patch.result : existing.result,
    updatedAt: Date.now(),
  }
  const envelope: TrendJobEnvelope = { progress: next.progress, result: next.result }
  await db
    .prepare(
      `UPDATE ${JOBS_TABLE}
       SET status = ?, error = ?, result_json = ?, updated_at = ?
       WHERE id = ? AND profile_id = ?`,
    )
    .bind(next.status, next.error, JSON.stringify(envelope), next.updatedAt, id, profileId)
    .run()
  return next
}
