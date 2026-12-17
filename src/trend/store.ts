/**
 * 爆款拆解 TrendLab · D1 持久化（S1）
 *
 * 复用项目唯一的 D1 绑定 `env.RATE_LIMIT_DB`，存放三张表：
 *   starter_trend_analyses  拆解历史（completed 存结构化 JSON，failed 存错误原因）
 *   starter_trend_products  用户商品卡（FABE + 人群 + 价格锚点）
 *   starter_trend_usage     按自然月（UTC YYYY-MM）统计拆解用量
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

const ANALYSES_TABLE = 'starter_trend_analyses'
const PRODUCTS_TABLE = 'starter_trend_products'
const USAGE_TABLE = 'starter_trend_usage'

const PRODUCT_COLUMNS = `id, profile_id AS profileId, name, audience, feature, advantage,
  benefit, evidence, price_anchor AS priceAnchor, created_at AS createdAt`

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
      PRIMARY KEY (profile_id, month)
    )`,
  ]
  try {
    for (const sql of statements) await db.prepare(sql).run()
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
