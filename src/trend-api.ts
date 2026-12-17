/**
 * 爆款拆解 TrendLab · 服务端接线层（S1）。
 *
 * 与 clip-api.ts 同一套职责边界，**一行算法都不写**：
 *   1. 鉴权（演示会话 + 复用 clip_profile 签名 cookie 身份）与订阅 / 月度额度门禁
 *   2. 拆解历史、商品卡（FABE）、月度用量持久化到 D1（RATE_LIMIT_DB）
 *   3. 把视频链接 / 拆解 + 商品卡转发给本地渲染机（POST /analyze、POST /remix），结果如实返回
 *
 * 下载、ASR、OCR、LLM 拆解与二创都在本地渲染机上；Worker 只负责接线、存储与门禁。
 */

import {
  AgentUnreachable,
  agentFetch,
  profileKey,
  resolveRenderAgentUrl,
  type ClipEnv,
} from './clip-api'
import { installed } from './features'
import { json, readJson } from './request'
import { trendEntitlement, trendPlanIdFromSku, type TrendEntitlement } from './trend/plans'
import { parseTrendAnalysis, type TrendAnalysis } from './trend/schema'
import {
  consumeAnalysisQuota,
  createProduct,
  currentMonth,
  deleteProduct,
  getAnalysis,
  getMonthlyUsage,
  getProduct,
  listAnalyses,
  listProducts,
  saveAnalysis,
  trendStoreAvailable,
  updateProduct,
  type TrendProductInput,
  type TrendStoreEnv,
} from './trend/store'

type SignedIn = (request: Request) => Promise<boolean>

export interface TrendEnv extends ClipEnv, TrendStoreEnv {}

/** 渲染机不可达时给用户的明确提示 —— 绝不允许假装成功 */
export const TREND_AGENT_DOWN_MESSAGE =
  '本地渲染机未启动，请先运行 pnpm run clip:agent（默认监听 http://127.0.0.1:8788）。'

const ANALYZE_TIMEOUT_MS = 10 * 60 * 1000
const REMIX_TIMEOUT_MS = 3 * 60 * 1000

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
  const commerceEnabled = installed('commerce')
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
  return json(
    {
      entitlement,
      plans: entitlement.plans,
      planId: entitlement.planId,
      plan: entitlement.plan,
      canRemix: entitlement.canRemix,
      canRender: entitlement.canRender,
      monthlyAnalyses: limit,
      used,
      remaining: Math.max(0, limit - used),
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
        body: JSON.stringify({ url: videoUrl }),
      },
      ANALYZE_TIMEOUT_MS,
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
  return json({ error: 'not_found' }, 404)
}
