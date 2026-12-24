import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { CLIP_PRICING } from '../clip/entitlement'
import { hasCommerceModule, MarketingLayout, useMarketingLocale } from '../marketing/MarketingLayout'
import { derivePricingView, publicPricingConfig } from '../marketing/pricing-config'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'
import { DEFAULT_TREND_PLAN_ID, TREND_PLAN_LIST, type TrendPlan } from '../trend/plans'

const TREND_PLAN_META: Record<TrendPlan['id'], {
  sku: string
  enName: string
  zhTag: string
  enTag: string
  zhDesc: string
  enDesc: string
  enFeatures: readonly string[]
}> = {
  lite: {
    sku: 'trend_lite',
    enName: 'TrendLab · Teardown',
    zhTag: '入门订阅',
    enTag: 'Starter',
    zhDesc: '适合先跑通爆款拆解工作流的内容团队与个人创作者。',
    enDesc: 'For solo creators validating hooks, beats, and pitch copy from viral videos.',
    enFeatures: [
      '30 URL / video teardowns per month',
      'First-3s hook, plot beats & emotion curve',
      'FABE pitch, closing copy & compliance notes',
      'History & copy export',
    ],
  },
  pro: {
    sku: 'trend_pro',
    enName: 'TrendLab · Remix',
    zhTag: '主推方案',
    enTag: 'Recommended',
    zhDesc: '拆解 → 自定义商品卡 → 一键二创剧本 → 一键出片全闭环。',
    enDesc: 'Full loop: teardown, product cards, one-click remix scripts, and rendering.',
    enFeatures: [
      '150 teardowns per month',
      'Custom product cards (FABE)',
      'One-click remix scripts & shotlists',
      'One-click render, 150 films per month (video / cover / ZIP kit)',
    ],
  },
  studio: {
    sku: 'trend_studio',
    enName: 'TrendLab · Studio',
    zhTag: '高量出片',
    enTag: 'Studio',
    zhDesc: '面向矩阵号与高频带货团队，额度更高并直通剪辑工作台。',
    enDesc: 'High-volume quota with direct handoff to Clip & AI rendering.',
    enFeatures: [
      '500 teardowns per month',
      '300 one-click films per month',
      'Direct handoff to Clip / AI rendering',
      'Multi-account product library & publish kits',
    ],
  },
}

export const Route = createFileRoute('/pricing')({
  head: () => buildHeadMeta({
    title: `定价方案 · ${siteSeo.siteName || '分镜工坊'}`,
    description: '分镜工坊爆款拆解三档月度订阅（¥99 / ¥199 / ¥299）与一键剪辑专业版（¥39.9/月）。',
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/pricing',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: PricingPage,
})

function PricingPage() {
  const { locale, chooseLocale, copy } = useMarketingLocale()
  const [interval, setInterval] = useState<'monthly' | 'yearly'>('monthly')
  const zh = locale === 'zh'
  const p = copy.pricing
  const { catalogConfigured } = publicPricingConfig
  const derived = derivePricingView(publicPricingConfig, p, locale)
  const yearlyOffer = derived.yearlyOffer
  const effectiveInterval = yearlyOffer ? interval : 'monthly'
  const liveCheckoutEnabled = hasCommerceModule && catalogConfigured

  const formatCny = (amount: number) => `¥${amount}`
  const offerHref = (sku: string) =>
    liveCheckoutEnabled
      ? `/account?sku=${encodeURIComponent(sku)}&lang=${locale}`
      : `/waitlist?plan=${encodeURIComponent(sku)}&lang=${locale}`

  const resolvedYearlyNote = effectiveInterval === 'yearly' && yearlyOffer
    ? `${yearlyOffer.monthlyDisplay} · ${p.billedYearly}`
    : null

  return (
    <MarketingLayout active="pricing" locale={locale} chooseLocale={chooseLocale} copy={copy}>
      <section className="mkt-section">
        <div className="mkt-container">
          <div className="mkt-section-head">
            {!liveCheckoutEnabled && (
              <span className="mkt-pill">
                {zh ? '预览 / 人工开通' : p.sampleBadge}
              </span>
            )}
            <h1>{zh ? '清晰透明的订阅方案' : p.title}</h1>
            <p>
              {zh
                ? '爆款拆解三档月度订阅（¥99 / ¥199 / ¥299），与工作台门禁实时同源；一键剪辑独立订阅 ¥39.9/月。'
                : 'Three TrendLab monthly plans (CNY 99 / 199 / 299) aligned with studio entitlements, plus Clip Pro at CNY 39.9/mo.'}
            </p>
            {!liveCheckoutEnabled && (
              <p className="mkt-status" style={{ opacity: 0.78, marginTop: '0.75rem' }}>
                {zh
                  ? '当前未开启在线自动收款（catalogConfigured: false）。配置 COMMERCE_CATALOG 与支付通道后自动切至 /account 下单；试运营阶段可使用人工收款开通脚本。'
                  : 'Live checkout is disabled (catalogConfigured: false). Configure COMMERCE_CATALOG and a payment provider to enable /account checkout.'}
              </p>
            )}
          </div>

          {derived.showIntervalToggle && (
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <fieldset className="mkt-billing-toggle" aria-label="Billing interval" style={{ border: 0, margin: 0 }}>
                <button
                  type="button"
                  aria-pressed={effectiveInterval === 'monthly'}
                  onClick={() => setInterval('monthly')}
                >
                  {p.monthly}
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveInterval === 'yearly'}
                  onClick={() => setInterval('yearly')}
                >
                  {derived.saveBadge ? `${p.yearly} · ${derived.saveBadge}` : p.yearly}
                </button>
              </fieldset>
            </div>
          )}

          <div className="mkt-pricing-grid">
            {TREND_PLAN_LIST.map((plan) => {
              const meta = TREND_PLAN_META[plan.id]
              const featured = plan.id === DEFAULT_TREND_PLAN_ID
              const features = zh ? plan.features : meta.enFeatures
              return (
                <article
                  key={plan.id}
                  className={featured ? 'mkt-price-card featured' : 'mkt-price-card'}
                >
                  <span className="mkt-pill">
                    {zh ? meta.zhTag : meta.enTag}
                    {!liveCheckoutEnabled ? ` · ${zh ? '预览' : p.sampleBadge}` : ''}
                  </span>
                  <h3>{zh ? plan.name : meta.enName}</h3>
                  <p>{zh ? meta.zhDesc : meta.enDesc}</p>
                  <div className="mkt-price-amount">
                    <span>{formatCny(plan.price)}</span>
                    <small>{p.perMonth}{resolvedYearlyNote ? ` · ${resolvedYearlyNote}` : ''}</small>
                  </div>
                  <ul className="mkt-feature-list">
                    {features.map(item => <li key={item}>{item}</li>)}
                  </ul>
                  <a
                    className={featured ? 'mkt-btn mkt-btn-primary' : 'mkt-btn'}
                    href={offerHref(meta.sku)}
                  >
                    <span>
                      {liveCheckoutEnabled
                        ? (zh ? `选择${plan.name.split('·')[1]?.trim() || plan.name}` : `Choose ${meta.enName}`)
                        : (zh ? '加入候补 / 联系开通' : p.sampleWaitlistCta)}
                    </span>
                  </a>
                </article>
              )
            })}
          </div>

          <article
            className="mkt-price-card"
            style={{ marginTop: '1.5rem', maxWidth: '720px', marginInline: 'auto' }}
          >
            <span className="mkt-pill">
              {zh ? '独立功能档 · 一键剪辑' : 'Standalone · Clip Pro'}
            </span>
            <h3>{zh ? `${CLIP_PRICING.name}（一键剪辑）` : 'Launch Studio · Clip Pro'}</h3>
            <p>
              {zh
                ? '仅需把长视频一键切段、烧录字幕、生成抖音/视频号封面与发布包时，可单独订阅本档位。'
                : 'Standalone monthly plan for clipping long videos into vertical short-drama publish kits.'}
            </p>
            <div className="mkt-price-amount">
              <span>{formatCny(CLIP_PRICING.price)}</span>
              <small>{p.perMonth}</small>
            </div>
            <ul className="mkt-feature-list">
              {(zh
                ? CLIP_PRICING.features
                : ['One-click vertical clipping', 'Douyin & WeChat Channels export', 'Cover & copy generation', 'Direct ZIP publish kit download']
              ).map(item => <li key={item}>{item}</li>)}
            </ul>
            <a className="mkt-btn" href={offerHref('clip_pro')}>
              {liveCheckoutEnabled
                ? (zh ? '选择一键剪辑版' : 'Choose Clip Pro')
                : (zh ? '加入候补 / 联系开通' : p.sampleWaitlistCta)}
            </a>
          </article>

          <p className="mkt-status" style={{ textAlign: 'center', marginTop: '2rem', opacity: 0.75 }}>
            {liveCheckoutEnabled
              ? p.commerceReadyNote
              : (zh
                ? '提示：SKU 命名与后端 trendPlanIdFromSku() 对齐（trend_lite / trend_pro / trend_studio）；本地演示模式下所有功能默认放行。'
                : p.commercePendingNote)}
          </p>
        </div>
      </section>
    </MarketingLayout>
  )
}
