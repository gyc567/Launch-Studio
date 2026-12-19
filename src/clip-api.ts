/**
 * 一键剪辑 · 服务端接线层。
 *
 * 这一层只干三件事，**一行算法都不写**：
 *   1. 把 HTTP 请求翻译成 src/clip/ 里的纯计算（buildClipPlan）
 *   2. 把算好的计划翻译成渲染机要的 RenderPlan，交给 scripts/render-agent.mjs
 *   3. 把渲染机的结果原样送回前端
 *
 * 算法在 src/clip/，渲染在 scripts/，这里只负责「接线」。
 * 协议见 docs/clip-render-contract.md。
 */

import { BEAT_GENRES, type CustomBeats } from './clip/beat-dictionary'
import type { BeatType } from './clip/beats'
import { sign, verify } from './session-crypto'
import {
  dictionaryAvailable,
  normalizeCustomBeats,
  normalizeGenre,
  readDictionary,
  writeDictionary,
  type ClipStoreEnv,
} from './clip/store'
import { clipEntitlement, type ClipEntitlement } from './clip/entitlement'
import { buildClipPlan, parseVtt, type ClipPlan } from './clip/plan'
import { CLIP_PLATFORMS, PLATFORM_PRESETS, type ClipPlatform } from './clip/presets'
import { SAMPLE_MEDIA } from './clip/sample'
import { installed } from './features'
import { billingEnabled } from './features/billing.ts'
import { json, jsonHeaders, readJson } from './request'

/* -------------------------------------------------------------------------- */
/* 样片                                                                       */
/* -------------------------------------------------------------------------- */

/** 样片源片：public/sample/launch-film.mp4（1280×720 / h264+aac） */
export const SAMPLE_SOURCE_PATH = SAMPLE_MEDIA.film.urlPath
export const SAMPLE_SOURCE_NAME = SAMPLE_MEDIA.film.file
/** 样片字幕：public/sample/captions.vtt（12 条） */
export const SAMPLE_CAPTIONS_PATH = SAMPLE_MEDIA.captions.urlPath

/**
 * 样片实测时长（秒）。
 *
 * 取自 src/clip/sample.ts 的实测常量，不是探测值：Worker 不跑 ffprobe，探测是渲染机的事。
 * 渲染机会独立 ffprobe 校验真实时长，与计划里分段末尾差 > 0.5s 直接报
 * source_duration_mismatch —— 所以这里写错的后果是「渲染失败」，
 * 绝不会渲染出一个时长对不上的片子。
 */
export const SAMPLE_SOURCE_DURATION_SEC = SAMPLE_MEDIA.film.durationSec

/* -------------------------------------------------------------------------- */
/* 渲染机                                                                     */
/* -------------------------------------------------------------------------- */

/** 渲染机默认地址（scripts/render-agent.mjs 默认监听 127.0.0.1:8788） */
export const DEFAULT_RENDER_AGENT_URL = 'http://127.0.0.1:8788'
/** 渲染机不可达时给用户的明确提示 —— 绝不允许假装成功 */
export const RENDER_AGENT_DOWN_MESSAGE =
  '渲染机未启动，请先运行 pnpm clip:agent（默认监听 http://127.0.0.1:8788）。'

const RENDER_TIMEOUT_MS = 10 * 60 * 1000
const AGENT_TIMEOUT_MS = 30 * 1000

export interface ClipRenderOutput {
  platform: string
  video: string
  cover: string
  copy: string
  zip: string
  durationSec: number
  width: number
  height: number
  bytes: number
}

export interface ClipRenderJob {
  jobId: string
  status: 'succeeded' | 'failed'
  outputs: ClipRenderOutput[]
  log?: string[]
  error?: string
  warnings?: string[]
}

export interface ClipEnv {
  ASSETS: { fetch(request: Request): Promise<Response> }
  /** 渲染机地址，覆盖默认的 127.0.0.1:8788 */
  RENDER_AGENT_URL?: string
  /** 渲染机鉴权 token（公网部署必配；不配则渲染机不鉴权） */
  RENDER_AGENT_TOKEN?: string
  SESSION_SECRET?: string
  TEST_PROTECTION?: string
  COMMERCE_DB?: unknown
}

type SignedIn = (request: Request) => Promise<boolean>

const commerceAccounts = Object.values(
  import.meta.glob('./commerce/accounts.ts', { eager: true }),
)[0] as {
  resolveAccount?: (request: Request, env: unknown) => Promise<{ accountId: string }>
  listBlockingSubscriptions?: (
    db: unknown,
    accountId: string,
  ) => Promise<Array<{ subscriptionStatus: string | null }>>
} | undefined

/* -------------------------------------------------------------------------- */
/* 小工具                                                                     */
/* -------------------------------------------------------------------------- */

const encoder = new TextEncoder()

async function hmacKey(secret: string) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

async function hmacSign(secret: string, body: string) {
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(body))
  return btoa(String.fromCharCode(...new Uint8Array(signature)))
}

async function hmacVerify(secret: string, body: string, signature: string) {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = Uint8Array.from(atob(signature), char => char.charCodeAt(0))
  } catch {
    return false
  }
  return crypto.subtle.verify('HMAC', await hmacKey(secret), bytes, encoder.encode(body))
}

/**
 * 受保护的部署里，渲染机没有浏览器的会话 cookie，取不到 /sample/*。
 * 给源片 URL 挂一个短期签名（10 分钟过期、只对样片有效），
 * 渲染机凭它下载，Worker 不给样片开一个无鉴权的后门。
 */
export async function clipSourceToken(env: ClipEnv): Promise<string | null> {
  const secret = env.SESSION_SECRET
  if (env.TEST_PROTECTION !== 'true' || !secret || secret.length < 32) return null
  const expiry = Math.floor(Date.now() / 1000) + 600
  const signature = await hmacSign(secret, `clip-source:${expiry}`)
  return `${expiry}.${signature}`
}

/** 校验样片下载令牌（由 server.ts 的 /sample/ 分发调用） */
export async function verifyClipSourceToken(
  env: ClipEnv,
  request: Request,
  url: URL,
): Promise<boolean> {
  const token = url.searchParams.get('clip')
  const secret = env.SESSION_SECRET
  if (!token || !secret || secret.length < 32) return false
  const [expiry, signature] = token.split('.')
  if (!expiry || !signature || !/^\d{10}$/.test(expiry)) return false
  if (Number(expiry) <= Math.floor(Date.now() / 1000)) return false
  return hmacVerify(secret, `clip-source:${expiry}`, signature)
}

function parsePlatform(value: unknown): ClipPlatform | null {
  if (typeof value !== 'string') return null
  return CLIP_PLATFORMS.includes(value as ClipPlatform) ? (value as ClipPlatform) : null
}

function readIntro(body: Record<string, unknown> | null): string {
  const intro = typeof body?.intro === 'string' ? body.intro.trim() : ''
  return intro.slice(0, 500)
}

function readMaxClips(body: Record<string, unknown> | null): number | undefined {
  const value = body?.maxClips
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(1, Math.min(3, Math.floor(value)))
}

/** 题材 id（未知 id 会回退到通用，界面会显示实际用的那套） */
function readGenreId(body: Record<string, unknown> | null): string | undefined {
  const value = body?.genre
  if (typeof value !== 'string') return undefined
  return value.trim().slice(0, 32) || undefined
}

/**
 * 用户自定义词表：{ setup: ['...'], real_problem: ['...'] }
 * 每个词条 ≤ 16 字、每类 ≤ 20 个 —— 超限就截断，不报错也不静默吞掉。
 */
function readCustomBeats(body: Record<string, unknown> | null): CustomBeats | undefined {
  const raw = body?.customBeats
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const types: BeatType[] = ['setup', 'false_solution', 'real_problem', 'landing', 'hook']
  const out: CustomBeats = {}
  for (const type of types) {
    const list = (raw as Record<string, unknown>)[type]
    if (!Array.isArray(list)) continue
    const words = list
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim().slice(0, 16))
      .filter(Boolean)
      .slice(0, 20)
    if (words.length) out[type] = words
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * 渲染机地址。
 *
 * 默认取环境变量 RENDER_AGENT_URL（默认 127.0.0.1:8788）。
 * body.agentUrl 只在「隔离演示模式」（TEST_PROTECTION=true）且目标是回环地址时生效，
 * 用来让自动化测试指向一个没人监听的端口，验证「渲染机不可达必须明确报错」。
 * 非隔离部署一律忽略这个字段。
 */
export function resolveRenderAgentUrl(env: ClipEnv, requested?: unknown): string {
  const base = env.RENDER_AGENT_URL?.trim() || DEFAULT_RENDER_AGENT_URL
  if (typeof requested !== 'string' || !requested) return base
  if (env.TEST_PROTECTION !== 'true') return base
  let url: URL
  try {
    url = new URL(requested)
  } catch {
    return base
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return base
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return base
  return url.origin
}

export class AgentUnreachable extends Error {}

/** 调渲染机。连不上就抛 AgentUnreachable —— 绝不当成成功。（TrendLab 复用） */
/**
 * 渲染机鉴权头。
 *
 * 渲染机跑在公网（云服务器）时，任何人都能调它的 /produce、/analyze —— 那等于
 * 别人拿你的额度烧钱。配了 RENDER_AGENT_TOKEN 就必须带上 Authorization: Bearer。
 * 没配 = 不鉴权（本地开发与本机预览的既有行为，不变）。
 */
export function renderAgentAuthHeaders(env: { RENDER_AGENT_TOKEN?: string }): Record<string, string> {
  const token = env.RENDER_AGENT_TOKEN?.trim();
  return token ? { Authorization: 'Bearer ' + token } : {};
}

export async function agentFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  token?: string,
): Promise<Response> {
  const trimmed = token?.trim();
  const headers = new Headers(init.headers);
  if (trimmed) headers.set('Authorization', 'Bearer ' + trimmed);
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'TimeoutError') throw new AgentUnreachable(`渲染机超时（${timeoutMs}ms）：${url}`)
    throw new AgentUnreachable(`连不上渲染机：${url}`)
  }
}

/* -------------------------------------------------------------------------- */
/* 门禁                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 订阅状态。commerce 模块没装 → 本地演示模式，不查订阅。
 * commerce 装上以后从账号表里读；读不到就当作「没订阅」——
 * 宁可锁住，也不误放行。
 */
async function clipSubscriptionStatus(request: Request, env: ClipEnv): Promise<string | null> {
  if (!installed('commerce')) return null
  const db = env.COMMERCE_DB
  if (!db || !commerceAccounts?.resolveAccount || !commerceAccounts.listBlockingSubscriptions) {
    return null
  }
  try {
    const context = await commerceAccounts.resolveAccount(request, env)
    const subscriptions = await commerceAccounts.listBlockingSubscriptions(db, context.accountId)
    const active = subscriptions.find(item => item.subscriptionStatus && item.subscriptionStatus !== 'ended')
    return active?.subscriptionStatus ?? subscriptions[0]?.subscriptionStatus ?? null
  } catch {
    return null
  }
}

async function clipAccess(request: Request, env: ClipEnv): Promise<ClipEntitlement> {
  // 「在收钱」用 commerce 的计费模式判定，不是「装了 commerce 模块」——
  // 否则本地开发/预览会被锁死，而正式环境变量一改就开始收费。
  const commerceEnabled = billingEnabled(env, installed('commerce'))
  const subscriptionStatus = commerceEnabled ? await clipSubscriptionStatus(request, env) : null
  return clipEntitlement({ commerceEnabled, subscriptionStatus })
}

/* -------------------------------------------------------------------------- */
/* 计划                                                                       */
/* -------------------------------------------------------------------------- */

/** 取样片字幕 → 算计划。字幕取不到就如实报错，不做假方案。 */
async function buildPlan(
  env: ClipEnv,
  url: URL,
  platform: ClipPlatform,
  intro: string,
  maxClips?: number,
  genreId?: string,
  customBeats?: CustomBeats,
): Promise<ClipPlan> {
  const captions = await env.ASSETS.fetch(new Request(new URL(SAMPLE_CAPTIONS_PATH, url)))
  if (!captions.ok) throw new Error('样片字幕读取失败，无法生成剪辑方案。')
  const cues = parseVtt(await captions.text())
  return buildClipPlan({
    platform,
    cues,
    durationSec: SAMPLE_SOURCE_DURATION_SEC,
    sourceUrl: new URL(SAMPLE_SOURCE_PATH, url).toString(),
    sourceName: SAMPLE_SOURCE_NAME,
    premise: intro,
    maxClips,
    genreId,
    customBeats,
  })
}

/** ClipPlan → 渲染机要的 RenderPlan（见 docs/clip-render-contract.md 第 3 节） */
function toRenderPlan(plan: ClipPlan, sourceUrl: string) {
  const preset = plan.preset
  return {
    platform: plan.platform,
    source: { url: sourceUrl, name: plan.source.name },
    render: {
      width: preset.width,
      height: preset.height,
      fps: preset.fps,
      layout: preset.layout,
      videoBitrate: preset.video.bitrate,
      maxrate: preset.video.maxrate,
      bufsize: preset.video.bufsize,
      crf: preset.video.crf,
      preset: preset.video.preset,
      pixFmt: preset.video.pixFmt,
      audio: {
        bitrate: preset.audio.bitrate,
        sampleRate: preset.audio.sampleRate,
        channels: preset.audio.channels,
      },
      loudness: { i: preset.loudness.i, tp: preset.loudness.tp, lra: preset.loudness.lra },
    },
    // 每段自带字幕（相对段起点）与发布文案 —— 渲染机逐段独立出片
    segments: plan.segments.map(segment => ({
      index: segment.index,
      start: segment.start,
      end: segment.end,
      title: segment.title,
      score: segment.score,
      captions: segment.captions ?? [],
      copy: segment.copy ?? plan.copy,
      cover: {
        ...plan.cover,
        atSec: Number((segment.start + Math.min(2, segment.duration / 3)).toFixed(3)),
        title: (segment.copy?.title ?? plan.cover.title).slice(0, 24),
        subtitle: (segment.copy?.description ?? plan.cover.subtitle).slice(0, 20),
      },
    })),
    captions: plan.captions,
    cover: plan.cover,
    copy: plan.copy,
  }
}

/* -------------------------------------------------------------------------- */
/* 路由                                                                       */
/* -------------------------------------------------------------------------- */

/** 词表与 TrendLab 共用的浏览器身份（与 demo 会话分开 —— 演示口令是共享的，不能当身份用） */
const profileCookie = 'clip_profile'
const profileTtl = 60 * 60 * 24 * 180

export async function profileKey(request: Request, env: ClipEnv, url: URL): Promise<{ key: string; setCookie?: string }> {
  const raw = request.headers.get('cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(profileCookie + '='))?.slice(profileCookie.length + 1)
  if (raw && env.SESSION_SECRET) {
    const [expiry, nonce, signature] = raw.split('.')
    if (/^\d{10}$/.test(expiry ?? '') && /^[a-f0-9-]{36}$/.test(nonce ?? '') && signature &&
      Number(expiry) > Date.now() / 1000) {
      const ok = await verify(env.SESSION_SECRET, expiry + '.' + nonce, signature)
      if (ok) return { key: nonce }
    }
  }
  // 新身份：随机 uuid + 签名，签名密钥缺失时用固定的本地键（仅本地演示）
  const nonce = crypto.randomUUID()
  if (!env.SESSION_SECRET) return { key: `local-${nonce}` }
  const expiry = String(Math.floor(Date.now() / 1000) + profileTtl)
  const signature = await sign(env.SESSION_SECRET, expiry + '.' + nonce)
  const value = `${expiry}.${nonce}.${signature}`
  const secure = url.protocol === 'https:' ? '; Secure' : ''
  return {
    key: nonce,
    setCookie: `${profileCookie}=${value}; Max-Age=${profileTtl}; Path=/; HttpOnly; SameSite=Lax${secure}`,
  }
}

/** 读回用户保存的词表 */
export async function clipDictionary(request: Request, env: ClipEnv, url: URL, signedIn: SignedIn): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
  const store = env as unknown as ClipStoreEnv
  if (!dictionaryAvailable(store)) {
    // 没有 D1 → 如实说明「没存」，界面据此退回浏览器本地保存
    return json({
      stored: false,
      reason: 'd1_not_configured',
      message: '当前部署未配置数据库，词表只会保存在本机浏览器。',
      genreId: 'general',
      customBeats: {},
    })
  }
  const profile = await profileKey(request, env, url)
  const record = await readDictionary(store, profile.key)
  const headers = profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined
  if (!record) {
    return json(
      { stored: false, reason: 'not_saved_yet', genreId: 'general', customBeats: {}, updatedAt: 0 },
      200,
      headers,
    )
  }
  return json(
    { stored: true, genreId: record.genreId, customBeats: record.customBeats, updatedAt: record.updatedAt },
    200,
    headers,
  )
}

/** 保存用户词表 */
export async function clipDictionarySave(request: Request, env: ClipEnv, url: URL, signedIn: SignedIn): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (request.headers.get('origin') !== url.origin) return json({ error: 'forbidden' }, 403)
  const store = env as unknown as ClipStoreEnv
  if (!dictionaryAvailable(store)) {
    return json({
      stored: false,
      reason: 'd1_not_configured',
      message: '当前部署未配置数据库，词表只会保存在本机浏览器。',
    }, 501)
  }
  const body = await readJson(request)
  const profile = await profileKey(request, env, url)
  try {
    const record = await writeDictionary(store, profile.key, {
      genreId: normalizeGenre(body?.genre),
      customBeats: normalizeCustomBeats(body?.customBeats),
    })
    return json(
      { stored: true, ...record },
      200,
      profile.setCookie ? { 'Set-Cookie': profile.setCookie } : undefined,
    )
  } catch (error) {
    return json({
      stored: false,
      reason: 'write_failed',
      message: error instanceof Error ? error.message : '词表保存失败。',
    }, 500)
  }
}

export async function clipPresets(request: Request, env: ClipEnv, signedIn: SignedIn): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  const entitlement = await clipAccess(request, env)
  return json({
    // M5：可选的题材节拍词表
    genres: BEAT_GENRES.map(genre => ({ id: genre.id, label: genre.label, hint: genre.hint })),
    platforms: CLIP_PLATFORMS.map(id => {
      const preset = PLATFORM_PRESETS[id]
      return {
        id,
        label: preset.label,
        width: preset.width,
        height: preset.height,
        fps: preset.fps,
        minSec: preset.minSec,
        recMaxSec: preset.recMaxSec,
      }
    }),
    pricing: entitlement.pricing,
    entitlement,
  })
}

export async function clipPlan(
  request: Request,
  env: ClipEnv,
  url: URL,
  signedIn: SignedIn,
): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  if (request.headers.get('origin') !== url.origin) return json({ error: 'forbidden' }, 403)
  const body = await readJson(request)
  const platform = parsePlatform(body?.platform)
  if (!platform) return json({ error: 'invalid_request' }, 400)
  const entitlement = await clipAccess(request, env)
  if (!entitlement.allowed) {
    return json({ error: 'subscription_required', entitlement }, 402)
  }
  try {
    const plan = await buildPlan(
      env,
      url,
      platform,
      readIntro(body),
      readMaxClips(body),
      readGenreId(body),
      readCustomBeats(body),
    )
    return json({ plan, warnings: plan.warnings })
  } catch (error) {
    return json({
      error: 'plan_failed',
      message: error instanceof Error ? error.message : '剪辑方案生成失败。',
    }, 500)
  }
}

export async function clipRender(
  request: Request,
  env: ClipEnv,
  url: URL,
  signedIn: SignedIn,
): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  if (request.headers.get('origin') !== url.origin) return json({ error: 'forbidden' }, 403)
  const body = await readJson(request)
  const platform = parsePlatform(body?.platform)
  if (!platform) return json({ error: 'invalid_request' }, 400)
  const entitlement = await clipAccess(request, env)
  if (!entitlement.allowed) {
    return json({ error: 'subscription_required', entitlement }, 402)
  }

  let plan: ClipPlan
  try {
    plan = await buildPlan(env, url, platform, readIntro(body), readMaxClips(body))
  } catch (error) {
    return json({
      error: 'plan_failed',
      message: error instanceof Error ? error.message : '剪辑方案生成失败。',
    }, 500)
  }

  const agent = resolveRenderAgentUrl(env, body?.agentUrl)
  const token = await clipSourceToken(env)
  const source = new URL(SAMPLE_SOURCE_PATH, url)
  if (token) source.searchParams.set('clip', token)

  let job: ClipRenderJob
  try {
    const response = await agentFetch(
      `${agent}/render`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toRenderPlan(plan, source.toString())),
      },
      RENDER_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    job = (await response.json()) as ClipRenderJob
  } catch (error) {
    if (error instanceof AgentUnreachable) {
      return json({ error: 'render_agent_unreachable', message: RENDER_AGENT_DOWN_MESSAGE }, 502)
    }
    return json({
      error: 'render_failed',
      message: error instanceof Error ? error.message : '渲染失败。',
    }, 502)
  }

  if (!job || job.status !== 'succeeded') {
    return json({
      error: 'render_failed',
      message: `渲染失败：${job?.error ?? '未知错误'}`,
      jobId: job?.jobId ?? null,
      status: 'failed',
      outputs: [],
      plan,
      warnings: plan.warnings,
    }, 502)
  }

  return json({
    jobId: job.jobId,
    status: job.status,
    outputs: job.outputs ?? [],
    plan,
    warnings: plan.warnings,
  })
}

export async function clipJob(
  request: Request,
  env: ClipEnv,
  url: URL,
  signedIn: SignedIn,
): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  const jobId = url.pathname.slice('/api/clip/jobs/'.length)
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) return json({ error: 'invalid_request' }, 400)
  const agent = resolveRenderAgentUrl(env)
  try {
    const response = await agentFetch(`${agent}/jobs/${jobId}`, { method: 'GET' }, AGENT_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    if (response.status === 404) return json({ error: 'job_not_found' }, 404)
    if (!response.ok) {
      return json({ error: 'render_agent_unreachable', message: RENDER_AGENT_DOWN_MESSAGE }, 502)
    }
    return json(await response.json())
  } catch {
    return json({ error: 'render_agent_unreachable', message: RENDER_AGENT_DOWN_MESSAGE }, 502)
  }
}

export async function clipOutput(
  request: Request,
  env: ClipEnv,
  url: URL,
  signedIn: SignedIn,
): Promise<Response> {
  if (!await signedIn(request)) return json({ error: 'sign_in_required' }, 401)
  const rest = url.pathname.slice('/api/clip/outputs/'.length)
  const parts = rest.split('/').filter(Boolean)
  if (parts.length !== 3) return json({ error: 'invalid_request' }, 400)
  const [jobId, platform, file] = parts as [string, string, string]
  if (!/^[A-Za-z0-9_-]+$/.test(jobId) || !/^[A-Za-z0-9_-]+$/.test(platform) ||
      !/^[A-Za-z0-9._-]+$/.test(file)) {
    return json({ error: 'invalid_request' }, 400)
  }
  const agent = resolveRenderAgentUrl(env)
  const init: RequestInit = { method: 'GET' }
  const range = request.headers.get('range')
  if (range) init.headers = { Range: range }
  try {
    const response = await agentFetch(
      `${agent}/outputs/${jobId}/${platform}/${file}`,
      init,
      AGENT_TIMEOUT_MS,
      env.RENDER_AGENT_TOKEN,
    )
    if (response.status === 404) return json({ error: 'output_not_found' }, 404)
    if (!response.ok || !response.body) {
      return json({ error: 'render_agent_unreachable', message: RENDER_AGENT_DOWN_MESSAGE }, 502)
    }
    const headers = new Headers(jsonHeaders)
    const type = response.headers.get('content-type')
    if (type) headers.set('Content-Type', type)
    const length = response.headers.get('content-length')
    if (length) headers.set('Content-Length', length)
    const contentRange = response.headers.get('content-range')
    if (contentRange) headers.set('Content-Range', contentRange)
    headers.set('Accept-Ranges', 'bytes')
    headers.set('Cache-Control', 'private, no-store')
    return new Response(response.body, { status: response.status, headers })
  } catch {
    return json({ error: 'render_agent_unreachable', message: RENDER_AGENT_DOWN_MESSAGE }, 502)
  }
}
