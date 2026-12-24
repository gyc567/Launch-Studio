import { test } from 'node:test'
import assert from 'node:assert/strict'

import { billingEnabled } from '../../src/features/billing.ts'
import { catalog } from '../../src/commerce/billing.ts'
import { TREND_PLANS, trendPlanIdFromSku, trendEntitlement } from '../../src/trend/plans.ts'

/* -------------------------------------------------------------------------- */
/* 计费开关：只有正式环境变量配齐了才真在收钱                                  */
/* -------------------------------------------------------------------------- */

test('billingEnabled：本地/预览默认不收钱', () => {
  // 没设 DEMO_MODE → 不是 'false' → 不收费
  assert.equal(billingEnabled({}, true), false)
  assert.equal(billingEnabled(undefined, true), false)
  // DEMO_MODE=true（演示）
  assert.equal(billingEnabled({ DEMO_MODE: 'true', COMMERCE_MODE: 'live' }, true), false)
  // COMMERCE_MODE 没设
  assert.equal(billingEnabled({ DEMO_MODE: 'false' }, true), false)
  // 测试保护 / 官方演示 / 站长模式
  assert.equal(billingEnabled({ DEMO_MODE: 'false', COMMERCE_MODE: 'live', TEST_PROTECTION: 'true' }, true), false)
  assert.equal(billingEnabled({ DEMO_MODE: 'false', COMMERCE_MODE: 'live', OFFICIAL_DEMO: 'true' }, true), false)
  assert.equal(billingEnabled({ DEMO_MODE: 'false', COMMERCE_MODE: 'live', MEDIA_OWNER_MODE: 'true' }, true), false)
})

test('billingEnabled：正式环境变量配齐才为 true', () => {
  assert.equal(billingEnabled({ DEMO_MODE: 'false', COMMERCE_MODE: 'test' }, true), true)
  assert.equal(billingEnabled({ DEMO_MODE: 'false', COMMERCE_MODE: 'live' }, true), true)
})

/* -------------------------------------------------------------------------- */
/* 门禁行为                                                                    */
/* -------------------------------------------------------------------------- */

test('门禁：没开计费 → demo 放行；开了但没订阅 → 锁住', () => {
  const demo = trendEntitlement({ commerceEnabled: false, subscriptionStatus: null })
  assert.equal(demo.allowed, true)
  assert.equal(demo.reason, 'demo')

  const locked = trendEntitlement({ commerceEnabled: true, subscriptionStatus: null })
  assert.equal(locked.allowed, false)

  const active = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'pro' })
  assert.equal(active.allowed, true)
  assert.equal(active.planId, 'pro')
})

test('门禁：lite 档不能出片，pro/studio 档可以', () => {
  const lite = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'lite' })
  assert.equal(lite.canRender, false)
  assert.equal(lite.canRemix, false)
  const pro = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'pro' })
  assert.equal(pro.canRender, true)
  assert.equal(pro.canRemix, true)
  const studio = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'studio' })
  assert.equal(studio.canRender, true)
})

/* -------------------------------------------------------------------------- */
/* SKU ↔ 档位映射                                                              */
/* -------------------------------------------------------------------------- */

test('SKU 必须能映射到档位（trend_lite / trend_pro / trend_studio）', () => {
  assert.equal(trendPlanIdFromSku('trend_lite'), 'lite')
  assert.equal(trendPlanIdFromSku('trend_pro'), 'pro')
  assert.equal(trendPlanIdFromSku('trend_studio'), 'studio')
  assert.equal(trendPlanIdFromSku('lite'), 'lite')
  assert.equal(trendPlanIdFromSku('TREND-STUDIO-MONTHLY'), 'studio')
  assert.equal(trendPlanIdFromSku('unknown_sku'), null)
  assert.equal(trendPlanIdFromSku(undefined), null)
})

test('三档价格与额度符合已定方案', () => {
  assert.equal(TREND_PLANS.lite.price, 99)
  assert.equal(TREND_PLANS.pro.price, 199)
  assert.equal(TREND_PLANS.studio.price, 299)
  assert.equal(TREND_PLANS.lite.monthlyAnalyses, 30)
  assert.equal(TREND_PLANS.pro.monthlyAnalyses, 150)
  assert.equal(TREND_PLANS.studio.monthlyAnalyses, 500)
  assert.equal(TREND_PLANS.lite.monthlyProduces, 0)
  assert.equal(TREND_PLANS.pro.monthlyProduces, 150)
  assert.equal(TREND_PLANS.studio.monthlyProduces, 300)
})

/* -------------------------------------------------------------------------- */
/* 商品目录：上线指南里那份 JSON 必须能被 commerce 真的解析                        */
/* -------------------------------------------------------------------------- */

const CATALOG = {
  defaultProvider: 'stripe',
  products: [
    {
      sku: 'trend_lite',
      kind: 'subscription',
      interval: 'monthly',
      amount: 9900,
      currency: 'CNY',
      units: 1,
      refs: { stripe: 'price_lite_test' },
      display: { zh: { name: '拆解版', description: '每月 30 条爆款视频拆解' } },
    },
    {
      sku: 'trend_pro',
      kind: 'subscription',
      interval: 'monthly',
      amount: 19900,
      currency: 'CNY',
      units: 1,
      refs: { stripe: 'price_pro_test' },
      display: { zh: { name: '二创版', description: '每月 150 条拆解 + 二创 + 出片' } },
    },
    {
      sku: 'trend_studio',
      kind: 'subscription',
      interval: 'monthly',
      amount: 29900,
      currency: 'CNY',
      units: 1,
      refs: { stripe: 'price_studio_test' },
      display: { zh: { name: '出片版', description: '每月 500 条拆解 + 二创 + 出片' } },
    },
  ],
}

test('上线指南里的 COMMERCE_CATALOG 能被 commerce 解析（格式别写错）', () => {
  const parsed = catalog({ COMMERCE_CATALOG: JSON.stringify(CATALOG) })
  assert.equal(parsed.products.length, 3)
  assert.equal(parsed.defaultProvider, 'stripe')
  const bySku = new Map(parsed.products.map((p) => [p.sku, p]))
  assert.equal(bySku.get('trend_lite').amount, 9900)
  assert.equal(bySku.get('trend_pro').amount, 19900)
  assert.equal(bySku.get('trend_studio').amount, 29900)
  for (const product of parsed.products) {
    assert.equal(product.kind, 'subscription')
    assert.equal(product.interval, 'monthly')
    assert.equal(product.currency, 'CNY')
    // 每个 SKU 都必须能映射到档位，否则用户付了钱门禁却不认
    assert.ok(trendPlanIdFromSku(product.sku), `SKU ${product.sku} 映射不到档位`)
  }
})

test('商品目录格式错误要报错（不能悄悄放行）', () => {
  assert.throws(() => catalog({ COMMERCE_CATALOG: JSON.stringify({ products: [{ sku: 'trend_lite' }] }) }))
  assert.throws(() => catalog({ COMMERCE_CATALOG: '{not json' }))
})
