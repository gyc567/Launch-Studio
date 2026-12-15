/**
 * 一键剪辑的计费门禁。
 *
 * 现状：commerce 模块**未安装**（`src/features/installed/commerce.ts` 不存在），
 * 所以本地开发/演示模式下门禁放行 —— 否则本地根本用不了这个功能。
 * 一旦 commerce 上线（装模块 + 配支付通道），门禁自动收紧为「必须订阅」。
 *
 * 计价：39.9 元/月。
 */

export const CLIP_PRICING = {
  kind: 'subscription' as const,
  name: '分镜工坊 · 专业版',
  price: 39.9,
  currency: 'CNY' as const,
  period: 'month' as const,
  features: [
    '一键剪辑',
    '抖音 / 视频号 双平台导出',
    '封面与发布文案生成',
    '发布包 ZIP 直接下载',
  ],
} as const

/** 视为「订阅有效」的状态（对齐 commerce accounts.ts 的口径） */
const ACTIVE_SUBSCRIPTION_STATES = new Set([
  'active',
  'past_due',
  'paused',
  'trialing',
  'canceling',
  'pending_cancel',
])

export interface ClipEntitlementInput {
  /** commerce 模块是否已启用 */
  commerceEnabled: boolean
  /** 当前账号的订阅状态 */
  subscriptionStatus?: string | null
}

export interface ClipEntitlement {
  allowed: boolean
  /** 放行/拒绝的机器可读原因 */
  reason: 'demo' | 'subscribed' | 'subscription_required' | 'subscription_expired'
  message: string
  pricing: typeof CLIP_PRICING
}

export function clipEntitlement(input: ClipEntitlementInput): ClipEntitlement {
  if (!input.commerceEnabled) {
    return {
      allowed: true,
      reason: 'demo',
      message: '本地演示模式：未启用订阅计费，一键剪辑暂不扣费。',
      pricing: CLIP_PRICING,
    }
  }
  const status = input.subscriptionStatus ?? null
  if (status && ACTIVE_SUBSCRIPTION_STATES.has(status)) {
    return {
      allowed: true,
      reason: 'subscribed',
      message: `订阅生效中（${status}），一键剪辑已解锁。`,
      pricing: CLIP_PRICING,
    }
  }
  if (status === 'ended') {
    return {
      allowed: false,
      reason: 'subscription_expired',
      message: '订阅已到期，续订后可继续使用一键剪辑。',
      pricing: CLIP_PRICING,
    }
  }
  return {
    allowed: false,
    reason: 'subscription_required',
    message: `一键剪辑是订阅功能，${CLIP_PRICING.price} 元/月。`,
    pricing: CLIP_PRICING,
  }
}
