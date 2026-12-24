import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'
import { translations } from '../../src/i18n'
import { trendEntitlement } from '../../src/trend/plans'
import { test } from '../fixtures'

const english = translations.en
const code = process.env.STUDIO_TEST_CODE!

/** 任何指向 A7s 平台/仓库的地址都不该出现在前台页面上 */
const A7S_PATTERN = /a7s\.ai|A7s-AI|builder\.a7s/i

/** 订阅状态：none = 未订阅，其余三档为已订阅 */
type PlanState = 'none' | 'lite' | 'pro' | 'studio'

let sessionCookies: Awaited<ReturnType<BrowserContext['storageState']>>['cookies'] = []

async function stubAnalytics(page: Page) {
  await page.route('https://a7s.ai/js/a7s.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.a7s = () => {};',
  }))
}

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext()
  const page = await context.newPage()
  await stubAnalytics(page)
  await page.goto('/')
  await page.getByLabel(english.code).fill(code)
  await page.locator('form').getByRole('button', { name: english.login }).click()
  await expect(page.getByLabel(english.brief)).toBeVisible()
  sessionCookies = (await context.storageState()).cookies
  await context.close()
})

test.beforeEach(async ({ context }) => {
  await context.addCookies(sessionCookies)
})

/**
 * 用后端同一套门禁逻辑拼 entitlement 响应 —— 前端要吃的就是这份契约。
 * 与 GET /api/trend/entitlement 的返回字段一一对应。
 */
function entitlementPayload(state: PlanState, used = 12) {
  const entitlement = state === 'none'
    ? trendEntitlement({ commerceEnabled: true, planId: null })
    : trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: state })
  const limit = entitlement.monthlyAnalyses
  return {
    entitlement,
    plans: entitlement.plans,
    planId: entitlement.planId,
    plan: entitlement.plan,
    canRemix: entitlement.canRemix,
    canRender: entitlement.canRender,
    monthlyAnalyses: limit,
    monthlyProduces: entitlement.monthlyProduces,
    used: state === 'none' ? 0 : used,
    remaining: state === 'none' ? 0 : Math.max(0, limit - used),
    produceUsed: 0,
    produceRemaining: state === 'none' ? 0 : entitlement.monthlyProduces,
    month: '2026-12',
    stored: true,
  }
}

async function mockTrendApi(page: Page, state: PlanState, used = 12) {
  await page.route('**/api/trend/**', async (route: Route) => {
    const path = new URL(route.request().url()).pathname
    const json = (body: unknown, status = 200) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(body),
    })
    if (path === '/api/trend/entitlement') return json(entitlementPayload(state, used))
    if (path === '/api/trend/feed') return json({ items: [], stored: true })
    if (path === '/api/trend/accounts') return json({ accounts: [] })
    if (path === '/api/trend/analyses') return json({ stored: true, analyses: [] })
    if (path === '/api/trend/products') return json({ stored: true, products: [] })
    if (path === '/api/trend/jobs') return json({ jobs: [], stored: true })
    return json({ error: 'not_found' }, 404)
  })
}

/**
 * 订阅入口默认隐藏（后端按 SHOW_SUBSCRIBE 下发；接入 A7s.ai 后由平台统一处理）。
 * 测试要看到套餐卡，就得把 /api/config 的真实响应取回来、只补上 showSubscribe，
 * 不能整个替换 —— 那样会丢掉 signedIn / protected 等字段。
 */
async function mockPaywall(page: Page, visible: boolean) {
  await page.route('**/api/config', async (route: Route) => {
    const response = await route.fetch()
    const config = await response.json()
    await route.fulfill({
      status: response.status(),
      contentType: 'application/json',
      body: JSON.stringify({ ...config, showSubscribe: visible }),
    })
  })
}

async function openTrend(page: Page, paywall = true) {
  await stubAnalytics(page)
  await mockPaywall(page, paywall)
  await page.goto('/')
  await expect(page.getByLabel(english.brief)).toBeVisible()
  await page.getByRole('button', { name: english.trend, exact: true }).click()
  await expect(page.locator('.trend-panel')).toBeVisible()
}

function planCard(page: Page, plan: 'lite' | 'pro' | 'studio') {
  return page.locator(`.trend-plan-card[data-plan="${plan}"]`)
}

test.describe('TrendLab 付费墙 · 三档订阅', () => {
  test('默认显示订阅/购买入口（要开卖就一直在）', async ({ page }) => {
    await mockTrendApi(page, 'none')
    await openTrend(page)

    // 三档套餐卡在
    await expect(page.locator('.trend-plan-card')).toHaveCount(3)
    // 站内购买链接也在
    await expect(page.locator('a[href*="/account?sku="]').first()).toBeVisible()
  });

  test('SHOW_SUBSCRIBE=false 时才隐藏订阅/购买入口', async ({ page }) => {
    await mockTrendApi(page, 'none')
    await openTrend(page, false)

    await expect(page.locator('.trend-plan-card')).toHaveCount(0)
    await expect(page.locator('a[href*="/account?sku="]')).toHaveCount(0)
    await expect(page.locator('.trend-plan-upgrade')).toHaveCount(0)
  });

  test('未订阅：展示三档套餐卡与站内购买入口，投喂区不空白', async ({ page }) => {
    await mockTrendApi(page, 'none')
    await openTrend(page)

    // 三档套餐卡
    const cards = page.locator('.trend-plan-card')
    await expect(cards).toHaveCount(3)

    await expect(planCard(page, 'lite')).toContainText('99')
    await expect(planCard(page, 'lite')).toContainText('30')
    await expect(planCard(page, 'pro')).toContainText('199')
    await expect(planCard(page, 'pro')).toContainText('150')
    await expect(planCard(page, 'studio')).toContainText('299')
    await expect(planCard(page, 'studio')).toContainText('500')

    // 功能差异：拆解 / +二创剧本 / +一键出片
    await expect(planCard(page, 'lite')).toContainText(english.trendPlanFeatureTeardown)
    await expect(planCard(page, 'lite')).toContainText(english.trendPlanFeatureRemix)
    await expect(planCard(page, 'lite')).toContainText(english.trendPlanFeatureRender)
    await expect(planCard(page, 'lite').locator('li.is-locked')).toHaveCount(2)
    await expect(planCard(page, 'pro').locator('li.is-locked')).toHaveCount(0)

    // 购买入口：站内路由 /account?sku=trend_*
    await expect(planCard(page, 'lite').locator('a.trend-plan-cta'))
      .toHaveAttribute('href', '/account?sku=trend_lite')
    await expect(planCard(page, 'pro').locator('a.trend-plan-cta'))
      .toHaveAttribute('href', '/account?sku=trend_pro')
    await expect(planCard(page, 'studio').locator('a.trend-plan-cta'))
      .toHaveAttribute('href', '/account?sku=trend_studio')

    // 未订阅时没有「当前套餐」高亮
    await expect(page.locator('.trend-plan-card.is-current')).toHaveCount(0)

    // 投喂区给出购买入口，而不是空白
    const paywall = page.locator('.trend-paywall')
    await expect(paywall).toBeVisible()
    await expect(paywall.locator('a')).toHaveAttribute('href', '/account?sku=trend_pro')

    // 拆解区锁定：没有分析入口，出片按钮禁用
    await page.getByRole('button', { name: english.trendTabAnalyze, exact: true }).click()
    await expect(page.getByRole('button', { name: english.trendAnalyzeButton })).toHaveCount(0)
    await expect(page.getByRole('button', { name: english.trendProduceButton })).toBeDisabled()
  })

  test('拆解版（99 元/月）：当前档位高亮，出片升级提示指向 199 档且按钮禁用', async ({ page }) => {
    await mockTrendApi(page, 'lite')
    await openTrend(page)

    const lite = planCard(page, 'lite')
    await expect(lite).toHaveClass(/is-current/)
    await expect(lite).toContainText(english.trendPlanCurrent)
    await expect(planCard(page, 'pro')).not.toHaveClass(/is-current/)

    // 一键出片在 99 元档锁住 → 升级提示指向 199 元档（二创版）
    const renderRow = lite.locator('.trend-plan-features li', { hasText: english.trendPlanFeatureRender })
    await expect(renderRow).toHaveClass(/is-locked/)
    await expect(renderRow.getByRole('link', { name: english.trendPlanUpgradeLink }))
      .toHaveAttribute('href', '/account?sku=trend_pro')

    // 二创 / 出片按钮都禁用，并给出可点的升级入口
    await page.getByRole('button', { name: english.trendTabAnalyze, exact: true }).click()
    await expect(page.getByRole('button', { name: english.trendRemixButton })).toBeDisabled()
    await expect(page.getByRole('button', { name: english.trendProduceButton })).toBeDisabled()
    await expect(page.getByText(english.trendProduceUpgrade)).toBeVisible()

    const upgradeLink = page.locator('.trend-produce .trend-plan-upgrade').first()
    await expect(upgradeLink).toHaveAttribute('href', '/account?sku=trend_pro')
  })

  test('出片版（299 元/月）：显示本月额度与剩余，当前档位高亮', async ({ page }) => {
    await mockTrendApi(page, 'studio', 12)
    await openTrend(page)

    // 本月已用 / 总额度 / 剩余 + 下月重置
    const quota = page.locator('.trend-plans-quota')
    await expect(quota).toContainText('12 / 500')
    await expect(quota).toContainText('488')
    await expect(quota).toContainText(english.trendPlanQuotaReset)

    // 当前档位高亮
    const studio = planCard(page, 'studio')
    await expect(studio).toHaveClass(/is-current/)
    await expect(studio).toContainText(english.trendPlanCurrent)
    await expect(planCard(page, 'lite')).not.toHaveClass(/is-current/)
    await expect(planCard(page, 'pro')).not.toHaveClass(/is-current/)

    // 当前档不再重复给购买入口，其他档位仍可切换
    await expect(studio.locator('a.trend-plan-cta')).toHaveCount(0)
    await expect(planCard(page, 'pro').locator('a.trend-plan-cta'))
      .toHaveAttribute('href', '/account?sku=trend_pro')

    // 出片能力已解锁：不再出现升级提示
    await page.getByRole('button', { name: english.trendTabAnalyze, exact: true }).click()
    await expect(page.getByText(english.trendProduceUpgrade)).toHaveCount(0)
    await expect(page.locator('.trend-produce .trend-plan-upgrade')).toHaveCount(0)
  })
})

test.describe('A7s 引导 · 全部隐藏', () => {
  test('页面上没有任何指向 A7s 的链接或地址', async ({ page }) => {
    await openTrend(page)

    // 所有链接
    const hrefs = await page.locator('a[href]').evaluateAll(els => els.map(el => el.getAttribute('href') || ''))
    expect(hrefs.filter(href => A7S_PATTERN.test(href)), '页面链接里出现了 A7s 地址').toEqual([])

    // 所有输入框 / 文本框的值
    const values = await page.locator('input, textarea').evaluateAll(els =>
      els.map(el => (el as HTMLInputElement).value || ''))
    expect(values.filter(v => A7S_PATTERN.test(v)), '输入框里出现了 A7s 地址').toEqual([])

    // 整个文档的 HTML（内联脚本里的地址也算）
    const html = await page.content()
    const hits = html.match(/[^"']*a7s\.ai[^"']*/gi) || []
    // a7s.ai/js/a7s.js 是行为统计脚本（后端能力，按约定保留），其它 a7s 地址都不该有
    const unexpected = hits.filter(h => !/a7s\.ai\/js\/a7s\.js/i.test(h))
    expect(unexpected, '页面 HTML 里出现了 A7s 地址').toEqual([])

    // 可见文案
    const body = await page.locator('body').innerText()
    expect(body, '页面文案里还有 A7s 引导').not.toMatch(/A7s\.ai|A7s-AI/i)
  })

  test('StudioApp 侧栏没有 A7s 入口（analytics-preview / starter-owner / admin）', async ({ page }) => {
    await openTrend(page)
    const hrefs = await page.locator('a[href]').evaluateAll(els => els.map(el => el.getAttribute('href') || ''))
    expect(hrefs.filter(href => /analytics-preview|starter-owner|(^|\/)admin(\?|$)/.test(href)), '侧栏还挂着 A7s 入口').toEqual([])
  })
})
