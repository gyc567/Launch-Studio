/**
 * 爆款拆解 TrendLab · 服务端接线层（S1 + S2）。
 *
 * 与 clip-api.ts 同一套职责边界，**一行算法都不写**：
 *   1. 鉴权（演示会话 + 复用 clip_profile 签名 cookie 身份）与订阅 / 月度额度门禁
 *   2. 拆解历史、商品卡（FABE）、月度用量、每日爆款流与种子账号持久化到 D1（RATE_LIMIT_DB）
 *   3. 把视频链接 / 拆解 + 商品卡 / 采集请求转发给本地渲染机
 *      （POST /analyze、POST /remix、POST /collect-feed），结果如实返回
 *
 * 下载、ASR、OCR、LLM 拆解、二创与热榜/种子账号采集都在本地渲染机上；Worker 只负责接线、存储与门禁。
 *
 * S3 一键出片：出图 + 装配在渲染机上跑十几分钟，所以 Worker 只做「受理 + 落库 + 轮询」，
 * 绝不假装同步出片。渲染机不可达、模块缺失、成片失败都如实回传错误。
 */

import {
  AgentUnreachable,
  agentFetch,
  profileKey,
  resolveRenderAgentUrl,
  type ClipEnv,
} from './clip-api'
import { installed } from './features'
import { billingEnabled } from './features/billing.ts'
import { json, jsonHeaders, readJson } from './request'
import {
  trendEntitlement,
  trendPlanIdFromSku,
  trendRenderGate,
  type TrendEntitlement,
} from './trend/plans'
import { parseTrendAnalysis, type TrendAnalysis } from './trend/schema'
import { normalizeSourceText } from './trend/source-text'
import {
  addAccount,
  consumeAnalysisQuota,
  consumeProduceQuota,
  createJob,
  refundProduceQuota,
  createProduct,
  currentMonth,
  deleteAccount,
  deleteProduct,
  getAnalysis,
  getJob,
  getMonthlyProduceUsage,
  getMonthlyUsage,
  getProduct,
  listAccounts,
  listAnalyses,
  listFeed,
  listJobs,
  listProducts,
  saveAnalysis,
  trendStoreAvailable,
  updateAccount,
  updateAccountSync,
  updateJob,
  updateProduct,
  upsertFeedItems,
  type TrendFeedFilter,
  type TrendFeedItemInput,
  type TrendJob,
  type TrendProductInput,
  type TrendSeedAccountInput,
  type TrendStoreEnv,
} from './trend/store'

type SignedIn = (request: Request) => Promise<boolean>

export interface TrendEnv extends ClipEnv, TrendStoreEnv {
  /** DailyHotApi 地址（默认 https://dailyhot-api.vercel.app，可指向自部署实例） */
  TREND_DAILYHOT_BASE?: string
}

/** 渲染机不可达时给用户的明确提示 —— 绝不允许假装成功 */
export const TREND_AGENT_DOWN_MESSAGE =
  '本地渲染机未启动，请先运行 pnpm run clip:agent（默认监听 http://127.0.0.1:8788）。'

const ANALYZE_TIMEOUT_MS = 10 * 60 * 1000
const REMIX_TIMEOUT_MS = 3 * 60 * 1000
const FEED_REFRESH_TIMEOUT_MS = 5 * 60 * 1000
const PRODUCE_TIMEOUT_MS = 60 * 1000
const PRODUCE_STATUS_TIMEOUT_MS = 20 * 1000
const PRODUCE_FILE_TIMEOUT_MS = 5 * 60 * 1000
const PRODUCE_BODY_LIMIT = 512 * 1024
const FEED_FILTERS = new Set<TrendFeedFilter>(['all', 'ai_drama', 'commerce', 'short_drama'])

const commerceAccounts = Object.values(
  import.meta.glob('./commerce/accounts.ts', { eager: true }),
)[0] as {
  resolveAccount?: (request: Request, env: unknown) => Promise<{ accountId: string }>
  listBlockingSubscriptions?: (
    db: unknown,
    accountId: string,
  ) => Promise<Array<{ subscriptionStatus: string | null; sku?: string }>>
} | undefined

/* -------------------------------------------------------------------------- */
/* 门禁与身份                                                                 */
/* -------------------------------------------------------------------------- */

async function trendSubscription(
  request: Request,
  env: TrendEnv,
): Promise<{ status: string | null; planId: string | null }> {
  if (!installed('commerce')) return { status: null, planId: null }
  const db = env.COMMERCE_DB
  if (!db || !commerceAccounts?.resolveAccount || !commerceAccounts.listBlockingSubscriptions) {
    return { status: null, planId: null }
  }
  try {
    const context = await commerceAccounts.resolveAccount(request, env)
    const subscriptions = await commerceAccounts.listBlockingSubscriptions(db, context.accountId)
    const active = subscriptions.find(item => item.subscriptionStatus && item.subscriptionStatus !== 'ended')
    const chosen = active ?? subscriptions[0]
    return { status: chosen?.subscriptionStatus ?? null, planId: trendPlanIdFromSku(chosen?.sku) }
  } catch {
    return { status: null, planId: null }
  }
}

async function trendAccess(request: Request, env: TrendEnv): Promise<TrendEntitlement> {
  // 同 clip-api：用 commerce 的计费模式判定「是否真在收钱」，而不是「是否装了模块」
  const commerceEnabled = billingEnabled(env, installed('commerce'))
  const { status, planId } = commerceEnabled
    ? await trendSubscription(request, env)
    : { status: null, planId: null }
  return trendEntitlement({ commerceEnabled, subscriptionStatus: status, planId })
}

function sameOrigin(request: Request, url: URL): boolean {
  return request.headers.get('origin') === url.origin
}

function validResourceId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value)
}

function readVideoUrl(body: Record<string, unknown> | null): string | null {
  const raw = typeof body?.url === 'string' ? body.url.trim() : ''
  if (!raw || raw.length > 2048) return null
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? raw : null
  } catch {
    return null
  }
}

/**
 * 分享文案原文（#话题标签 + 标题文案）。
 *
 * 可选字段：只有纯链接时为空字符串，缺省行为与从前完全一致。
 * 长度上限 1000 —— 超长粘贴会撑爆请求体上限，宁可截断也不能让整个请求失败。
 */
function readSourceText(body: Record<string, unknown> | null): string {
  return normalizeSourceText(body?.sourceText)
}

function readProductInput(body: Record<string, unknown> | null): Partial<TrendProductInput> {
  // 同时接受 feature/advantage/benefit/evidence 与 FABE 的 F/A/B/E 简写
  const pick = (key: string, alias?: string) => {
    const value = body?.[key] ?? (alias ? body?.[alias] : undefined)
    return typeof value === 'string' ? value : undefined
  }
  return {
    name: pick('name'),
    audience: pick('audience'),
    feature: pick('feature', 'F'),
    advantage: pick('advantage', 'A'),
    benefit: pick('benefit', 'B'),
    evidence: pick('evidence', 'E'),
    priceAnchor: pick('priceAnchor', 'price_anchor'),
  }
}

/* -------------------------------------------------------------------------- */
/* 渲染机协议                                                                 */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function readAgentPayload(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  if (!text) return {}
  try {
    const data: unknown = JSON.parse(text)
    if (isRecord(data)) return data
    if (typeof data === 'string') return { analysis: data }
    return {}
  } catch {
    return { raw: text }
  }
}

function readAgentError(payload: Record<string, unknown>): string {
  if (typeof payload.error === 'string' && payload.error.trim()) return payload.error.trim().slice(0, 500)
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim().slice(0, 500)
  if (typeof payload.raw === 'string' && payload.raw.trim()) return payload.raw.trim().slice(0, 300)
  return ''
}

function agentFailed(payload: Record<string, unknown>): boolean {
  return payload.status === 'failed' || payload.ok === false
}

/* -------------------------------------------------------------------------- */
/* 路由处理                                                                   */
/* -------------------------------------------------------------------------- */

async function trendEntitlementHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const entitlement = await trendAccess(request, env)
  const storeReady = trendStoreAvailable(env)
  const profile = await profileKey(request, env, url)
  const month = currentMonth()
  const used = storeReady ? await getMonthlyUsage(env, profile.key, month) : 0
  const limit = entitlement.monthlyAnalyses
  const produceUsed = storeReady ? await getMonthlyProduceUsage(env, profile.key, month) : 0
  const produceLimit = entitlement.monthlyProduces
  return json(
    {
      entitlement,
      plans: entitlement.plans,
      planId: entitlement.planId,
      plan: entitlement.plan,
      canRemix: entitlement.canRemix,
      canRender: entitlement.canRender,
      monthlyAnalyses: limit,
      monthlyProduces: produceLimit,
      used,
      remaining: Math.max(0, limit - used),
      produceUsed,
      produceRemaining: Math.max(0, produceLimit - produceUsed),
      month,
      stored: storeReady,
      ...(!storeReady
        ? { reason: 'd1_not_configured', message: '当前部署未配置数据库，拆解历史与月度用量不会保存。' }
        : {}),
    },
    200,
    profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined,
  )
}

async function trendAnalysesHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  const storeReady = trendStoreAvailable(env)
  const rest = url.pathname.slice('/api/trend/analyses'.length)
  if (!rest) {
    const analyses = storeReady ? await listAnalyses(env, profile.key) : []
    return json(
      {
        analyses,
        stored: storeReady,
        ...(!storeReady
          ? { reason: 'd1_not_configured', message: '当前部署未配置数据库，拆解历史只会保留在本次会话。' }
          : {}),
      },
      200,
      headers,
    )
  }
  const id = rest.startsWith('/') ? rest.slice(1) : ''
  if (!validResourceId(id)) return json({ error: 'invalid_request' }, 400, headers)
  if (!storeReady) {
    return json(
      { error: 'd1_not_configured', message: '当前部署未配置数据库，无法读取拆解详情。' },
      501,
      headers,
    )
  }
  const record = await getAnalysis(env, profile.key, id)
  if (!record) return json({ error: 'analysis_not_found', message: '拆解记录不存在。' }, 404, headers)
  return json({ ...record, stored: true }, 200, headers)
}

async function recordFailedAnalysis(
  env: TrendEnv,
  profileId: string,
  url: string,
  error: string,
): Promise<string | null> {
  if (!trendStoreAvailable(env)) return null
  try {
    const record = await saveAnalysis(env, profileId, { url, status: 'failed', error })
    return record.id
  } catch {
    return null
  }
}

async function trendAnalyzeHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'forbidden' }, 403)
  const body = await readJson(request)
  const videoUrl = readVideoUrl(body)
  if (!videoUrl) {
    return json({ error: 'invalid_request', message: '请提供有效的视频链接（http/https）。' }, 400)
  }
  // 分享文案原文：可选，用于纠正转录里的同音错字（品牌 / 品类）
  const sourceText = readSourceText(body)
  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }

  const storeReady = trendStoreAvailable(env)
  const month = currentMonth()
  const limit = access.monthlyAnalyses
  const used = storeReady ? await getMonthlyUsage(env, profile.key, month) : 0
  if (storeReady && used >= limit) {
    return json(
      {
        error: 'quota_exceeded',
        message: `本月拆解额度已用完（${used}/${limit}），下月自动重置或升级套餐。`,
        usage: { used, limit, remaining: 0, month },
        entitlement: access,
      },
      429,
      headers,
    )
  }

  const agent = resolveRenderAgentUrl(env, body?.agentUrl)
  let payload: Record<string, unknown>
  try {
    const response = await agentFetch(
      `${agent}/analyze`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: videoUrl, sourceText }),
      },
      ANALYZE_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    payload = await readAgentPayload(response)
    if (!response.ok) {
      const detail = readAgentError(payload)
      const message = response.status === 404
        ? '本地渲染机尚未支持 /analyze，请更新渲染机后重新运行 pnpm run clip:agent。'
        : `拆解失败：${detail || `HTTP ${response.status}`}`
      const id = await recordFailedAnalysis(env, profile.key, videoUrl, message)
      return json({ error: 'analyze_failed', id, message }, 502, headers)
    }
  } catch (error) {
    if (error instanceof AgentUnreachable) {
      return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 503, headers)
    }
    return json(
      { error: 'analyze_failed', message: error instanceof Error ? error.message : '拆解失败。' },
      502,
      headers,
    )
  }

  if (agentFailed(payload)) {
    const message = readAgentError(payload) || '本地渲染机拆解失败。'
    const id = await recordFailedAnalysis(env, profile.key, videoUrl, message)
    return json({ error: 'analyze_failed', id, message }, 502, headers)
  }

  let analysis: TrendAnalysis
  try {
    const candidate = payload.analysis ?? payload.result ?? payload
    analysis = parseTrendAnalysis(candidate)
  } catch (error) {
    const message = error instanceof Error ? error.message : '拆解结果格式不完整。'
    const id = await recordFailedAnalysis(env, profile.key, videoUrl, message)
    return json({ error: 'analyze_invalid_result', id, message }, 502, headers)
  }

  const agentTitle = typeof payload.title === 'string' ? payload.title.trim().slice(0, 200) : ''
  const title = (analysis.video_meta.title || agentTitle || videoUrl).slice(0, 200)
  const normalized: TrendAnalysis = {
    ...analysis,
    video_meta: { ...analysis.video_meta, url: analysis.video_meta.url || videoUrl, title },
  }

  // 诚实降级：D1 未配置时结果照常返回，但明确标注未入库
  if (!storeReady) {
    return json(
      {
        id: null,
        stored: false,
        reason: 'd1_not_configured',
        message: '当前部署未配置数据库，本次拆解结果未保存到历史记录。',
        url: videoUrl,
        title,
        status: 'completed',
        analysis: normalized,
        usage: { used: 0, limit, remaining: limit, month },
      },
      200,
      headers,
    )
  }

  // 渲染成功后原子扣减额度（WHERE count < limit 防并发超扣），再落库
  const quota = await consumeAnalysisQuota(env, profile.key, limit, month)
  if (!quota.allowed) {
    return json(
      {
        error: 'quota_exceeded',
        message: `本月拆解额度已用完（${quota.used}/${quota.limit}），下月自动重置或升级套餐。`,
        usage: quota,
        entitlement: access,
      },
      429,
      headers,
    )
  }

  try {
    const record = await saveAnalysis(env, profile.key, {
      url: videoUrl,
      title,
      status: 'completed',
      analysis: normalized,
    })
    return json(
      {
        id: record.id,
        stored: true,
        url: record.url,
        title: record.title,
        status: record.status,
        analysis: normalized,
        usage: quota,
      },
      200,
      headers,
    )
  } catch (error) {
    return json(
      { error: 'store_failed', message: error instanceof Error ? error.message : '拆解结果保存失败。' },
      500,
      headers,
    )
  }
}

async function trendProductsHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const rest = url.pathname.slice('/api/trend/products'.length)
  const id = rest.startsWith('/') ? rest.slice(1) : rest
  if (id && !validResourceId(id)) return json({ error: 'invalid_request' }, 400)
  if (request.method !== 'GET' && !sameOrigin(request, url)) return json({ error: 'forbidden' }, 403)

  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  if (!trendStoreAvailable(env)) {
    if (request.method === 'GET') {
      return json(
        {
          products: [],
          stored: false,
          reason: 'd1_not_configured',
          message: '当前部署未配置数据库，商品卡只会保存在本机浏览器。',
        },
        200,
        headers,
      )
    }
    return json(
      {
        stored: false,
        reason: 'd1_not_configured',
        message: '当前部署未配置数据库，商品卡只会保存在本机浏览器。',
      },
      501,
      headers,
    )
  }

  try {
    if (request.method === 'GET' && !id) {
      const products = await listProducts(env, profile.key)
      return json({ products, stored: true }, 200, headers)
    }
    if (request.method === 'POST' && !id) {
      const input = readProductInput(await readJson(request))
      if (!input.name?.trim()) return json({ error: 'invalid_request', message: '商品名称必填。' }, 400, headers)
      const product = await createProduct(env, profile.key, { ...input, name: input.name })
      return json({ product, stored: true }, 200, headers)
    }
    if ((request.method === 'PUT' || request.method === 'PATCH') && id) {
      const product = await updateProduct(env, profile.key, id, readProductInput(await readJson(request)))
      if (!product) return json({ error: 'product_not_found', message: '商品卡不存在。' }, 404, headers)
      return json({ product, stored: true }, 200, headers)
    }
    if (request.method === 'DELETE' && id) {
      const deleted = await deleteProduct(env, profile.key, id)
      if (!deleted) return json({ error: 'product_not_found', message: '商品卡不存在。' }, 404, headers)
      return json({ deleted: true, id }, 200, headers)
    }
  } catch (error) {
    return json(
      { error: 'product_write_failed', message: error instanceof Error ? error.message : '商品卡保存失败。' },
      500,
      headers,
    )
  }
  return json({ error: 'not_found' }, 404, headers)
}

async function trendRemixHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'forbidden' }, 403)
  const body = await readJson(request)
  const analysisId = typeof body?.analysisId === 'string' ? body.analysisId.trim() : ''
  const productId = typeof body?.productId === 'string' ? body.productId.trim() : ''
  if (!validResourceId(analysisId) || !validResourceId(productId)) {
    return json({ error: 'invalid_request', message: 'analysisId 与 productId 必填。' }, 400)
  }

  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  if (!access.canRemix) {
    return json(
      {
        error: 'plan_upgrade_required',
        feature: 'remix',
        message: '当前拆解版套餐不支持一键二创，请升级到二创版（199 元/月）或出片版（299 元/月）。',
        entitlement: access,
      },
      403,
      headers,
    )
  }
  if (!trendStoreAvailable(env)) {
    return json(
      { error: 'd1_not_configured', message: '当前部署未配置数据库，无法读取拆解与商品卡。' },
      501,
      headers,
    )
  }

  const [analysisRecord, product] = await Promise.all([
    getAnalysis(env, profile.key, analysisId),
    getProduct(env, profile.key, productId),
  ])
  if (!analysisRecord) return json({ error: 'analysis_not_found', message: '拆解记录不存在。' }, 404, headers)
  if (analysisRecord.status !== 'completed' || !analysisRecord.analysis) {
    return json({ error: 'analysis_not_completed', message: '该拆解未成功完成，无法用于二创。' }, 400, headers)
  }
  if (!product) return json({ error: 'product_not_found', message: '商品卡不存在。' }, 404, headers)

  const agent = resolveRenderAgentUrl(env, body?.agentUrl)
  try {
    const response = await agentFetch(
      `${agent}/remix`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          analysis: analysisRecord.analysis,
          product: {
            name: product.name,
            audience: product.audience,
            feature: product.feature,
            advantage: product.advantage,
            benefit: product.benefit,
            evidence: product.evidence,
            priceAnchor: product.priceAnchor,
          },
        }),
      },
      REMIX_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    const payload = await readAgentPayload(response)
    if (!response.ok || agentFailed(payload)) {
      const detail = readAgentError(payload)
      const message = response.status === 404
        ? '本地渲染机尚未支持 /remix，请更新渲染机后重新运行 pnpm run clip:agent。'
        : `二创剧本生成失败：${detail || '未知错误'}`
      return json({ error: 'remix_failed', message }, 502, headers)
    }
    return json(payload.remix ?? payload, 200, headers)
  } catch (error) {
    if (error instanceof AgentUnreachable) {
      return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 503, headers)
    }
    return json(
      { error: 'remix_failed', message: error instanceof Error ? error.message : '二创剧本生成失败。' },
      502,
      headers,
    )
  }
}

/* -------------------------------------------------------------------------- */
/* 一键出片（S3）                                                             */
/* -------------------------------------------------------------------------- */

function readJobStatus(value: unknown): 'running' | 'completed' | 'failed' | null {
  return value === 'running' || value === 'completed' || value === 'failed' ? value : null
}

function readAgentJobId(payload: Record<string, unknown>): string {
  const raw = payload.jobId
  return typeof raw === 'string' ? raw.trim().slice(0, 128) : ''
}

/**
 * 一键出片：把「二创剧本 + 拆解 + 商品卡」交给渲染机跑出图与装配。
 *
 * 出图十几分钟，所以这里只做**受理**：立刻拿到 jobId 就返回，任务在渲染机后台跑，
 * 前端拿 jobId 轮询 GET /api/trend/jobs/:id。
 */
async function trendProduceHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'forbidden' }, 403)
  const body = await readJson(request, PRODUCE_BODY_LIMIT)
  const analysisId = typeof body?.analysisId === 'string' ? body.analysisId.trim() : ''
  const productId = typeof body?.productId === 'string' ? body.productId.trim() : ''
  if (!validResourceId(analysisId) || !validResourceId(productId)) {
    return json({ error: 'invalid_request', message: 'analysisId 与 productId 必填。' }, 400)
  }

  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined

  // 档位门禁：99 元档只有拆解与二创，出片要 199 元档
  const gate = trendRenderGate(access)
  if (!gate.allowed) {
    return json(
      {
        error: gate.error,
        feature: gate.feature,
        message: gate.message,
        entitlement: access,
      },
      gate.status,
      headers,
    )
  }

  const storeReady = trendStoreAvailable(env)
  const [analysisRecord, product] = await Promise.all([
    storeReady ? getAnalysis(env, profile.key, analysisId) : Promise.resolve(null),
    storeReady ? getProduct(env, profile.key, productId) : Promise.resolve(null),
  ])
  if (!storeReady) {
    return json(
      {
        error: 'd1_not_configured',
        stored: false,
        reason: 'd1_not_configured',
        message: '当前部署未配置数据库，无法读取拆解与商品卡。',
      },
      501,
      headers,
    )
  }
  if (!analysisRecord) return json({ error: 'analysis_not_found', message: '拆解记录不存在。' }, 404, headers)
  if (analysisRecord.status !== 'completed' || !analysisRecord.analysis) {
    return json({ error: 'analysis_not_completed', message: '该拆解未成功完成，无法用于出片。' }, 400, headers)
  }
  if (!product) return json({ error: 'product_not_found', message: '商品卡不存在。' }, 404, headers)

  const month = currentMonth()
  const produceLimit = access.monthlyProduces
  const produceUsed = await getMonthlyProduceUsage(env, profile.key, month)
  if (produceUsed >= produceLimit) {
    return json(
      {
        error: 'produce_quota_exceeded',
        message: `本月出片额度已用完（${produceUsed}/${produceLimit}），下月自动重置或升级套餐。`,
        usage: { used: produceUsed, limit: produceLimit, remaining: 0, month },
        entitlement: access,
      },
      429,
      headers,
    )
  }

  // 先扣额度再叫渲染机：出图很贵，不能等任务已经在后台跑起来才发现超限。
  const reserved = await consumeProduceQuota(env, profile.key, produceLimit, month)
  if (!reserved.allowed) {
    return json(
      {
        error: 'produce_quota_exceeded',
        message: `本月出片额度已用完（${reserved.used}/${reserved.limit}），下月自动重置或升级套餐。`,
        usage: reserved,
        entitlement: access,
      },
      429,
      headers,
    )
  }
  const releaseProduceQuota = async () => {
    try {
      await refundProduceQuota(env, profile.key, month)
    } catch {
      // 退回失败不掩盖真正的出片错误；用量最多多记 1 条
    }
  }

  const productPayload = {
    name: product.name,
    audience: product.audience,
    feature: product.feature,
    advantage: product.advantage,
    benefit: product.benefit,
    evidence: product.evidence,
    priceAnchor: product.priceAnchor,
  }

  const agent = resolveRenderAgentUrl(env, body?.agentUrl)

  // 二创剧本：前端带了就直接用（省一次 LLM），没带就现生成一份
  let remix: Record<string, unknown> | null = isRecord(body?.remix) ? body.remix : null
  if (!remix) {
    try {
      const response = await agentFetch(
        `${agent}/remix`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ analysis: analysisRecord.analysis, product: productPayload }),
        },
        REMIX_TIMEOUT_MS,
        env.RENDER_AGENT_TOKEN,
      )
      const payload = await readAgentPayload(response)
      if (!response.ok || agentFailed(payload)) {
        const detail = readAgentError(payload)
        const message = response.status === 404
          ? '本地渲染机尚未支持 /remix，请更新渲染机后重新运行 pnpm run clip:agent。'
          : `二创剧本生成失败：${detail || '未知错误'}`
        await releaseProduceQuota()
        return json({ error: 'remix_failed', message }, 502, headers)
      }
      const candidate = isRecord(payload.remix) ? payload.remix : payload
      if (!isRecord(candidate)) {
        await releaseProduceQuota()
        return json({ error: 'remix_invalid_result', message: '本地渲染机返回的二创剧本格式不完整。' }, 502, headers)
      }
      remix = candidate
    } catch (error) {
      await releaseProduceQuota()
      if (error instanceof AgentUnreachable) {
        return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 503, headers)
      }
      return json(
        { error: 'remix_failed', message: error instanceof Error ? error.message : '二创剧本生成失败。' },
        502,
        headers,
      )
    }
  }

  // 受理出片任务（渲染机立刻回 jobId，真正出图在后台跑）
  let payload: Record<string, unknown>
  try {
    const response = await agentFetch(
      `${agent}/produce`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          remix,
          analysis: analysisRecord.analysis,
          product: productPayload,
        }),
      },
      PRODUCE_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    payload = await readAgentPayload(response)
    if (!response.ok || agentFailed(payload)) {
      const detail = readAgentError(payload)
      const message = response.status === 404
        ? '本地渲染机尚未支持 /produce，请更新渲染机后重新运行 pnpm run clip:agent。'
        : `出片任务提交失败：${detail || `HTTP ${response.status}`}`
      await releaseProduceQuota()
      return json({ error: 'produce_failed', message }, 502, headers)
    }
  } catch (error) {
    await releaseProduceQuota()
    if (error instanceof AgentUnreachable) {
      return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 503, headers)
    }
    return json(
      { error: 'produce_failed', message: error instanceof Error ? error.message : '出片任务提交失败。' },
      502,
      headers,
    )
  }

  const agentJobId = readAgentJobId(payload)
  if (!agentJobId) {
    await releaseProduceQuota()
    return json(
      { error: 'produce_invalid_result', message: '本地渲染机没有返回出片任务号。' },
      502,
      headers,
    )
  }

  try {
    const job = await createJob(env, profile.key, {
      analysisId,
      productId,
      jobId: agentJobId,
      status: 'running',
      progress: typeof payload.progress === 'string' ? payload.progress : '拆解分镜',
    })
    return json(
      {
        ok: true,
        jobId: agentJobId,
        id: job.id,
        status: job.status,
        progress: job.progress,
        stored: true,
        produceUsage: reserved,
      },
      200,
      headers,
    )
  } catch (error) {
    return json(
      {
        ok: true,
        jobId: agentJobId,
        id: null,
        status: 'running',
        stored: false,
        reason: 'store_failed',
        message: error instanceof Error ? error.message : '出片任务保存失败。',
      },
      200,
      headers,
    )
  }
}

/**
 * 出片任务详情：D1 里的记录 + 渲染机实时状态，并把实时状态回写进 D1。
 * `:id` 既可以是 D1 任务号，也可以是渲染机 jobId（D1 不可用时前端只能靠后者轮询）。
 */
async function trendJobHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const rest = url.pathname.slice('/api/trend/jobs/'.length)
  const [rawId, rawKind] = rest.split('/')
  const id = rawId ? decodeURIComponent(rawId) : ''
  const kind = rawKind ? decodeURIComponent(rawKind) : ''
  if (!validResourceId(id)) return json({ error: 'invalid_request' }, 400)
  if (rawKind && kind !== 'film' && kind !== 'poster' && kind !== 'zip') {
    return json({ error: 'invalid_request', message: 'kind 必须是 film | poster | zip。' }, 400)
  }

  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }

  const storeReady = trendStoreAvailable(env)
  const record = storeReady ? await getJob(env, profile.key, id) : null
  const agentJobId = record?.jobId ?? id

  if (kind) {
    // 产物代理：只认渲染机 /outputs/ 下的路径
    const outputs = record && isRecord(record.result) && isRecord(record.result.outputs)
      ? record.result.outputs
      : null
    const entry = outputs && isRecord(outputs[kind]) ? outputs[kind] : null
    const agentPath = entry && typeof entry.url === 'string' ? entry.url : ''
    if (!agentPath.startsWith('/outputs/')) {
      return json({ error: 'output_not_found', message: '成片产物还没生成。' }, 404, headers)
    }
    const agent = resolveRenderAgentUrl(env)
    const init: RequestInit = { method: 'GET' }
    const range = request.headers.get('range')
    if (range) init.headers = { Range: range }
    try {
      const response = await agentFetch(`${agent}${agentPath}`, init, PRODUCE_FILE_TIMEOUT_MS,
        env.RENDER_AGENT_TOKEN,
      )
      if (response.status === 404) {
        return json({ error: 'output_not_found', message: '成片产物还没生成。' }, 404, headers)
      }
      if (!response.ok || !response.body) {
        return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 502, headers)
      }
      const outHeaders = new Headers(jsonHeaders)
      const type = response.headers.get('content-type')
      if (type) outHeaders.set('Content-Type', type)
      const length = response.headers.get('content-length')
      if (length) outHeaders.set('Content-Length', length)
      const contentRange = response.headers.get('content-range')
      if (contentRange) outHeaders.set('Content-Range', contentRange)
      outHeaders.set('Accept-Ranges', 'bytes')
      outHeaders.set('Cache-Control', 'private, no-store')
      if (kind === 'zip') outHeaders.set('Content-Disposition', 'attachment; filename="trend-produce.zip"')
      return new Response(response.body, { status: response.status, headers: outHeaders })
    } catch {
      return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 502, headers)
    }
  }

  // 查渲染机实时状态
  const agent = resolveRenderAgentUrl(env)
  let live: Record<string, unknown> | null = null
  try {
    const response = await agentFetch(
      `${agent}/produce/${encodeURIComponent(agentJobId)}`,
      { method: 'GET' },
      PRODUCE_STATUS_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    const payload = await readAgentPayload(response)
    live = response.ok
      ? payload
      : { status: 'unknown', error: readAgentError(payload) || `HTTP ${response.status}` }
  } catch (error) {
    live = {
      status: 'unknown',
      error: error instanceof AgentUnreachable ? TREND_AGENT_DOWN_MESSAGE : '渲染机状态查询失败。',
    }
  }

  if (!record) {
    // D1 没这条记录（D1 未配置或记录已丢）—— 如实说没有，但把实时状态给出去
    return json(
      {
        job: null,
        live,
        stored: storeReady,
        ...(!storeReady
          ? { reason: 'd1_not_configured', message: '当前部署未配置数据库，出片任务不会保存。' }
          : {}),
      },
      200,
      headers,
    )
  }

  // 实时状态回写
  const liveStatus = readJobStatus(live?.status)
  const liveProgress = typeof live?.progress === 'string' ? live.progress : ''
  const liveError = typeof live?.error === 'string' ? live.error : null
  const hasResult = Boolean(live) && 'result' in (live as Record<string, unknown>)
  let job: TrendJob = record
  if (
    liveStatus &&
    (liveStatus !== record.status ||
      liveProgress !== record.progress ||
      liveError !== record.error ||
      hasResult)
  ) {
    job = (await updateJob(env, profile.key, id, {
      status: liveStatus,
      progress: liveProgress,
      error: liveError,
      ...(hasResult ? { result: (live as Record<string, unknown>).result ?? null } : {}),
    })) ?? record
  }

  return json({ job, live, stored: true }, 200, headers)
}

/** 当前 profile 的出片任务列表（最近 20 条） */
async function trendJobsHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  if (!trendStoreAvailable(env)) {
    return json(
      {
        jobs: [],
        stored: false,
        reason: 'd1_not_configured',
        message: '当前部署未配置数据库，出片任务不会保存。',
      },
      200,
      headers,
    )
  }
  const jobs = await listJobs(env, profile.key, 20)
  return json({ jobs, stored: true }, 200, headers)
}

/* -------------------------------------------------------------------------- */
/* 每日爆款流与种子账号（S2）                                                 */
/* -------------------------------------------------------------------------- */

function isDouyinUrl(raw: string): boolean {
  if (!raw || raw.length > 2048) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'douyin.com' ||
      host.endsWith('.douyin.com') ||
      host === 'iesdouyin.com' ||
      host.endsWith('.iesdouyin.com')
    )
  } catch {
    return false
  }
}

function readOptionalHttpUrl(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 2048) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

function readFeedLimit(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 200) return null
  return num
}

function isFeedItemInput(value: unknown): value is TrendFeedItemInput {
  if (!isRecord(value)) return false
  return (
    (value.sourceType === 'hotlist' || value.sourceType === 'seed') &&
    typeof value.title === 'string' &&
    value.title.trim().length > 0 &&
    typeof value.url === 'string' &&
    value.url.trim().length > 0
  )
}

async function trendFeedHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  const filter = url.searchParams.get('filter')?.trim() || 'all'
  if (!FEED_FILTERS.has(filter as TrendFeedFilter)) {
    return json(
      { error: 'invalid_filter', message: 'filter 必须是 all | ai_drama | commerce | short_drama。' },
      400,
      headers,
    )
  }
  const limit = readFeedLimit(url.searchParams.get('limit'))
  if (limit === null) {
    return json({ error: 'invalid_request', message: 'limit 必须是 1-200 的整数。' }, 400, headers)
  }
  if (!trendStoreAvailable(env)) {
    return json(
      {
        items: [],
        stored: false,
        filter,
        reason: 'd1_not_configured',
        message: '当前部署未配置数据库，每日爆款流不会保存。',
      },
      200,
      headers,
    )
  }
  const items = await listFeed(env, profile.key, { filter: filter as TrendFeedFilter, limit })
  return json({ items, stored: true, filter }, 200, headers)
}

async function trendFeedRefreshHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'forbidden' }, 403)
  const body = await readJson(request)
  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  if (!trendStoreAvailable(env)) {
    return json(
      { error: 'd1_not_configured', message: '当前部署未配置数据库，无法保存每日爆款流。' },
      501,
      headers,
    )
  }
  const dailyHotBase = readOptionalHttpUrl(body?.dailyHotBase ?? env.TREND_DAILYHOT_BASE)
  if (dailyHotBase === null) {
    return json(
      { error: 'invalid_daily_hot_base', message: 'dailyHotBase 必须是有效的 http/https 链接。' },
      400,
      headers,
    )
  }
  const limit = readFeedLimit(body?.limit)
  if (limit === null) {
    return json({ error: 'invalid_request', message: 'limit 必须是 1-200 的整数。' }, 400, headers)
  }

  const accounts = await listAccounts(env, profile.key)
  const agent = resolveRenderAgentUrl(env, body?.agentUrl)
  let payload: Record<string, unknown>
  try {
    const response = await agentFetch(
      `${agent}/collect-feed`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accounts,
          ...(dailyHotBase ? { dailyHotBase } : {}),
          ...(limit ? { limit } : {}),
        }),
      },
      FEED_REFRESH_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    payload = await readAgentPayload(response)
    if (!response.ok || agentFailed(payload)) {
      const detail = readAgentError(payload)
      const message = response.status === 404
        ? '本地渲染机尚未支持 /collect-feed，请更新渲染机后重新运行 pnpm run clip:agent。'
        : `爆款流采集失败：${detail || `HTTP ${response.status}`}`
      return json({ error: 'collect_feed_failed', message }, 502, headers)
    }
  } catch (error) {
    if (error instanceof AgentUnreachable) {
      return json({ error: 'render_agent_unreachable', message: TREND_AGENT_DOWN_MESSAGE }, 503, headers)
    }
    return json(
      { error: 'collect_feed_failed', message: error instanceof Error ? error.message : '爆款流采集失败。' },
      502,
      headers,
    )
  }

  if (!Array.isArray(payload.items)) {
    return json(
      { error: 'collect_feed_invalid_result', message: '本地渲染机返回的爆款流格式不完整。' },
      502,
      headers,
    )
  }
  const feedItems = payload.items.filter(isFeedItemInput)
  let added = 0
  let updated = 0
  try {
    const result = await upsertFeedItems(env, profile.key, feedItems)
    added = result.added
    updated = result.updated
  } catch (error) {
    return json(
      { error: 'store_failed', message: error instanceof Error ? error.message : '爆款流保存失败。' },
      500,
      headers,
    )
  }

  // 同步后回写当前 profile 各启用种子账号的 last_synced_at / last_error
  const seedSource =
    isRecord(payload.sources) && isRecord(payload.sources.seed) ? payload.sources.seed : null
  const syncEntries = seedSource && Array.isArray(seedSource.accounts) ? seedSource.accounts : []
  const ownedIds = new Set(accounts.map(account => account.id))
  for (const entry of syncEntries) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !ownedIds.has(entry.id)) continue
    try {
      await updateAccountSync(env, profile.key, entry.id, {
        ok: entry.ok === true,
        ...(typeof entry.lastSyncedAt === 'number' ? { lastSyncedAt: entry.lastSyncedAt } : {}),
        lastError: typeof entry.error === 'string' ? entry.error : null,
      })
    } catch {
      // 单账号状态回写失败不影响本次已入库的爆款流结果
    }
  }

  return json(
    {
      ok: true,
      sources: payload.sources ?? null,
      added,
      updated,
      stored: true,
      ...(typeof payload.message === 'string' ? { message: payload.message } : {}),
    },
    200,
    headers,
  )
}

async function trendAccountsHandler(
  request: Request,
  env: TrendEnv,
  url: URL,
): Promise<Response> {
  const rest = url.pathname.slice('/api/trend/accounts'.length)
  const id = rest.startsWith('/') ? rest.slice(1) : rest
  if (id && !validResourceId(id)) return json({ error: 'invalid_request' }, 400)
  if (request.method !== 'GET' && !sameOrigin(request, url)) return json({ error: 'forbidden' }, 403)

  const access = await trendAccess(request, env)
  const profile = await profileKey(request, env, url)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!access.allowed) {
    return json({ error: 'subscription_required', message: access.message, entitlement: access }, 402, headers)
  }
  if (!trendStoreAvailable(env)) {
    if (request.method === 'GET') {
      return json(
        {
          accounts: [],
          stored: false,
          reason: 'd1_not_configured',
          message: '当前部署未配置数据库，种子账号不会保存。',
        },
        200,
        headers,
      )
    }
    return json(
      { error: 'd1_not_configured', message: '当前部署未配置数据库，无法保存种子账号。' },
      501,
      headers,
    )
  }

  try {
    if (request.method === 'GET' && !id) {
      const accounts = await listAccounts(env, profile.key)
      return json({ accounts, stored: true }, 200, headers)
    }
    if (request.method === 'POST' && !id) {
      const body = await readJson(request)
      const homepageUrl = typeof body?.homepageUrl === 'string' ? body.homepageUrl.trim() : ''
      if (!isDouyinUrl(homepageUrl)) {
        return json(
          {
            error: 'invalid_homepage_url',
            message: '请提供有效的抖音主页链接（https://www.douyin.com/user/... 或 v.douyin.com 短链）。',
          },
          400,
          headers,
        )
      }
      const input: TrendSeedAccountInput = {
        homepageUrl,
        nickname: typeof body?.nickname === 'string' ? body.nickname.trim().slice(0, 100) : '',
        category: typeof body?.category === 'string' ? body.category.trim().slice(0, 50) : '',
      }
      const account = await addAccount(env, profile.key, input)
      return json({ account, stored: true }, 200, headers)
    }
    if ((request.method === 'PATCH' || request.method === 'PUT') && id) {
      const body = await readJson(request)
      const patch: Partial<TrendSeedAccountInput> = {}
      if (body?.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          return json({ error: 'invalid_request', message: 'enabled 必须是布尔值。' }, 400, headers)
        }
        patch.enabled = body.enabled
      }
      if (body?.nickname !== undefined) {
        if (typeof body.nickname !== 'string') {
          return json({ error: 'invalid_request', message: 'nickname 必须是字符串。' }, 400, headers)
        }
        patch.nickname = body.nickname
      }
      if (body?.category !== undefined) {
        if (typeof body.category !== 'string') {
          return json({ error: 'invalid_request', message: 'category 必须是字符串。' }, 400, headers)
        }
        patch.category = body.category
      }
      if (body?.homepageUrl !== undefined) {
        const homepageUrl = typeof body.homepageUrl === 'string' ? body.homepageUrl.trim() : ''
        if (!isDouyinUrl(homepageUrl)) {
          return json({ error: 'invalid_homepage_url', message: '请提供有效的抖音主页链接。' }, 400, headers)
        }
        patch.homepageUrl = homepageUrl
      }
      if (Object.keys(patch).length === 0) {
        return json({ error: 'invalid_request', message: '请提供要更新的字段（如 enabled）。' }, 400, headers)
      }
      const account = await updateAccount(env, profile.key, id, patch)
      if (!account) return json({ error: 'account_not_found', message: '种子账号不存在。' }, 404, headers)
      return json({ account, stored: true }, 200, headers)
    }
    if (request.method === 'DELETE' && id) {
      const deleted = await deleteAccount(env, profile.key, id)
      if (!deleted) return json({ error: 'account_not_found', message: '种子账号不存在。' }, 404, headers)
      return json({ deleted: true, id }, 200, headers)
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'account_exists') {
      return json({ error: 'account_exists', message: '该抖音种子账号已添加，无需重复添加。' }, 409, headers)
    }
    return json(
      { error: 'account_write_failed', message: error instanceof Error ? error.message : '种子账号保存失败。' },
      500,
      headers,
    )
  }
  return json({ error: 'not_found' }, 404, headers)
}

/** `/api/trend/*` 统一入口（由 src/server.ts 挂载） */
export async function handleTrendApi(
  request: Request,
  env: TrendEnv,
  url: URL,
  signedIn: SignedIn,
): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  const path = url.pathname
  if (path === '/api/trend/entitlement' && request.method === 'GET') {
    return trendEntitlementHandler(request, env, url)
  }
  if ((path === '/api/trend/analyses' || path.startsWith('/api/trend/analyses/')) && request.method === 'GET') {
    return trendAnalysesHandler(request, env, url)
  }
  if (path === '/api/trend/analyze' && request.method === 'POST') {
    return trendAnalyzeHandler(request, env, url)
  }
  if (path === '/api/trend/products' || path.startsWith('/api/trend/products/')) {
    return trendProductsHandler(request, env, url)
  }
  if (path === '/api/trend/remix' && request.method === 'POST') {
    return trendRemixHandler(request, env, url)
  }
  if (path === '/api/trend/produce' && request.method === 'POST') {
    return trendProduceHandler(request, env, url)
  }
  if (path === '/api/trend/jobs' && request.method === 'GET') {
    return trendJobsHandler(request, env, url)
  }
  if (path.startsWith('/api/trend/jobs/')) {
    return trendJobHandler(request, env, url)
  }
  if (path === '/api/trend/feed' && request.method === 'GET') {
    return trendFeedHandler(request, env, url)
  }
  if (path === '/api/trend/feed/refresh' && request.method === 'POST') {
    return trendFeedRefreshHandler(request, env, url)
  }
  if (path === '/api/trend/accounts' || path.startsWith('/api/trend/accounts/')) {
    return trendAccountsHandler(request, env, url)
  }
  return json({ error: 'not_found' }, 404)
}
