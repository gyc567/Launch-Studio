/**
 * 爆款拆解 TrendLab · 三档订阅套餐与门禁。
 *
 *   lite    99 元/月：30 条/月拆解，仅结构化拆解报告
 *   pro    199 元/月：150 条/月拆解 + 商品卡（FABE）+ 一键二创剧本 + 150 条/月出片（主推）
 *   studio 299 元/月：500 条/月拆解 + 300 条/月出片 + 二创剧本一键进一键剪辑 / AI 出片
 *
 * 出片会走出图，云端单条约 0.60 元。拆解额度可以给高，出片额度必须单独封顶，
 * 否则 299 档按 500 条出片会亏本。
 *
 * 与 clipEntitlement 同一口径：commerce 未启用时走本地演示模式（默认 pro 权益放行）；
 * commerce 启用后必须有有效订阅，否则一律锁住（宁可锁住，不误放行）。
 */

export type TrendPlanId = 'lite' | 'pro' | 'studio'

export interface TrendPlan {
  id: TrendPlanId
  name: string
  price: number
  currency: 'CNY'
  period: 'month'
  monthlyAnalyses: number
  monthlyProduces: number
  canRemix: boolean
  canRender: boolean
  features: readonly string[]
}

export const DEFAULT_TREND_PLAN_ID: TrendPlanId = 'pro'

export const TREND_PLANS: Record<TrendPlanId, TrendPlan> = {
  lite: {
    id: 'lite',
    name: '爆款拆解 · 拆解版',
    price: 99,
    currency: 'CNY',
    period: 'month',
    monthlyAnalyses: 30,
    monthlyProduces: 0,
    canRemix: false,
    canRender: false,
    features: [
      '链接 / 视频结构化拆解（30 条/月）',
      '前三秒钩子、剧情节拍与情绪曲线',
      'FABE 塑品与逼单文案、合规风险提醒',
      '拆解历史与文案导出',
    ],
  },
  pro: {
    id: 'pro',
    name: '爆款拆解 · 二创版',
    price: 199,
    currency: 'CNY',
    period: 'month',
    monthlyAnalyses: 150,
    monthlyProduces: 150,
    canRemix: true,
    canRender: true,
    features: [
      '拆解版全部能力（150 条/月）',
      '自定义商品卡（FABE）',
      '结合商品卡一键二创剧本 / 分镜',
      '二创剧本一键出片（150 条/月；成片 / 封面 / 素材包）',
    ],
  },
  studio: {
    id: 'studio',
    name: '爆款拆解 · 出片版',
    price: 299,
    currency: 'CNY',
    period: 'month',
    monthlyAnalyses: 500,
    monthlyProduces: 300,
    canRemix: true,
    canRender: true,
    features: [
      '二创版全部能力（500 条/月拆解）',
      '一键出片 300 条/月',
      '二创剧本一键送一键剪辑 / AI 出片',
      '多账号商品库与发布包导出',
    ],
  },
}

export const TREND_PLAN_LIST: readonly TrendPlan[] = Object.values(TREND_PLANS)

/** 视为「订阅有效」的状态（对齐 commerce accounts.ts 与 clipEntitlement 的口径） */
const ACTIVE_SUBSCRIPTION_STATES = new Set([
  'active',
  'past_due',
  'paused',
  'trialing',
  'canceling',
  'pending_cancel',
])

export interface TrendEntitlementInput {
  /** commerce 模块是否已启用 */
  commerceEnabled: boolean
  /** 当前账号的订阅状态 */
  subscriptionStatus?: string | null
  /** 订阅对应的套餐（未知时回退到主推 pro） */
  planId?: string | null
}

export interface TrendEntitlement {
  allowed: boolean
  /** 放行/拒绝的机器可读原因 */
  reason: 'demo' | 'subscribed' | 'subscription_required' | 'subscription_expired'
  message: string
  /** 当前生效套餐（未订阅 / 已过期时为 null） */
  planId: TrendPlanId | null
  plan: TrendPlan | null
  monthlyAnalyses: number
  monthlyProduces: number
  canRemix: boolean
  canRender: boolean
  plans: readonly TrendPlan[]
}

export function normalizeTrendPlanId(value: unknown): TrendPlanId | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === 'lite' || normalized === 'pro' || normalized === 'studio' ? normalized : null
}

/** 从 commerce 订单 SKU（如 trend_pro / trendlab-studio / pro）识别套餐档位 */
export function trendPlanIdFromSku(sku: unknown): TrendPlanId | null {
  const direct = normalizeTrendPlanId(sku)
  if (direct) return direct
  if (typeof sku !== 'string') return null
  const match = /(?:^|[_-])(lite|pro|studio)(?:$|[_-])/.exec(sku.trim().toLowerCase())
  return normalizeTrendPlanId(match?.[1])
}

export function trendEntitlement(input: TrendEntitlementInput): TrendEntitlement {
  const plan = TREND_PLANS[normalizeTrendPlanId(input.planId) ?? DEFAULT_TREND_PLAN_ID]
  if (!input.commerceEnabled) {
    return {
      allowed: true,
      reason: 'demo',
      message: `本地演示模式：未启用订阅计费，爆款拆解默认按${plan.name}权益放行。`,
      planId: plan.id,
      plan,
      monthlyAnalyses: plan.monthlyAnalyses,
      monthlyProduces: plan.monthlyProduces,
      canRemix: plan.canRemix,
      canRender: plan.canRender,
      plans: TREND_PLAN_LIST,
    }
  }
  const status = input.subscriptionStatus ?? null
  if (status && ACTIVE_SUBSCRIPTION_STATES.has(status)) {
    return {
      allowed: true,
      reason: 'subscribed',
      message: `订阅生效中（${status}），已解锁${plan.name}。`,
      planId: plan.id,
      plan,
      monthlyAnalyses: plan.monthlyAnalyses,
      monthlyProduces: plan.monthlyProduces,
      canRemix: plan.canRemix,
      canRender: plan.canRender,
      plans: TREND_PLAN_LIST,
    }
  }
  if (status === 'ended') {
    return {
      allowed: false,
      reason: 'subscription_expired',
      message: '订阅已到期，续订后可继续使用爆款拆解。',
      planId: null,
      plan: null,
      monthlyAnalyses: 0,
      monthlyProduces: 0,
      canRemix: false,
      canRender: false,
      plans: TREND_PLAN_LIST,
    }
  }
  return {
    allowed: false,
    reason: 'subscription_required',
    message: '爆款拆解是订阅功能，99 / 199 / 299 元/月，订阅后可用。',
    planId: null,
    plan: null,
    monthlyAnalyses: 0,
    monthlyProduces: 0,
    canRemix: false,
    canRender: false,
    plans: TREND_PLAN_LIST,
  }
}

/* -------------------------------------------------------------------------- */
/* 一键出片门禁                                                               */
/* -------------------------------------------------------------------------- */

/** 99 元档的出片拦截提示 —— 说清差在哪一档 */
export const TREND_RENDER_UPGRADE_MESSAGE =
  '99 元档只含爆款拆解（每月 30 条）；二创与一键出片在 199 元档。'

export interface TrendRenderGate {
  /** 是否放行出片 */
  allowed: boolean
  /** HTTP 状态码：放行 200、未订阅 402、档位不够 403 */
  status: 200 | 402 | 403
  /** 机器可读原因 */
  error: 'subscription_required' | 'plan_upgrade_required' | null
  /** 给用户看的话（放行时为空串） */
  message: string
  /** 命中的功能位 */
  feature: 'produce'
}

/**
 * 出片门禁：先看订阅，再看档位。
 * 99 元档（lite）只有拆解 —— 撞到 403 plan_upgrade_required；
 * 199 元档（pro）与 299 元档（studio）都放行。
 */
export function trendRenderGate(entitlement: TrendEntitlement): TrendRenderGate {
  if (!entitlement.allowed) {
    return {
      allowed: false,
      status: 402,
      error: 'subscription_required',
      message: entitlement.message,
      feature: 'produce',
    }
  }
  if (!entitlement.canRender) {
    return {
      allowed: false,
      status: 403,
      error: 'plan_upgrade_required',
      message: TREND_RENDER_UPGRADE_MESSAGE,
      feature: 'produce',
    }
  }
  return { allowed: true, status: 200, error: null, message: '', feature: 'produce' }
}
