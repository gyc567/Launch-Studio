import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'
import { translations } from '../../src/i18n'
import { TREND_PLAN_LIST, TREND_PLANS } from '../../src/trend/plans'
import { test } from '../fixtures'

const english = translations.en
const code = process.env.STUDIO_TEST_CODE!
const COVER_URL = '/covers/seed-1.jpg'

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

const feedItems = [
  {
    id: 'item-ai-video',
    sourceType: 'hotlist',
    platform: 'douyin',
    title: 'AI 剧情反转：外卖小哥竟是隐藏大佬',
    url: 'https://www.douyin.com/video/7501000000000000001',
    hotValue: 11970000,
    author: '剧情研习社',
    publishedAt: 1765900800,
    category: '剧情',
    isAiDrama: true,
    isCommerce: false,
    isShortDrama: true,
    reason: '前 3 秒身份反差强，完播率高，适合拆解四拍结构',
    collectedAt: 1765904400,
  },
  {
    id: 'item-seed-commerce',
    sourceType: 'seed',
    platform: 'douyin',
    title: '厨房油污一喷即净？实测给你看',
    url: 'https://www.douyin.com/video/7501000000000000002',
    pic: COVER_URL,
    hotValue: 25600,
    author: '家清测评',
    publishedAt: 1765897200,
    category: '家清',
    isAiDrama: false,
    isCommerce: true,
    isShortDrama: false,
    reason: '种子账号近 2 小时互动增速快，FABE 塑品完整',
    collectedAt: 1765904400,
  },
  {
    id: 'item-topic',
    sourceType: 'hotlist',
    platform: 'douyin',
    title: '# AI 短剧挑战赛',
    url: 'https://www.douyin.com/hot/123456789',
    hotValue: 880000,
    category: '挑战榜',
    isAiDrama: true,
    isCommerce: false,
    isShortDrama: true,
    reason: 'AI 短剧话题热度上升',
    collectedAt: 1765904400,
  },
  {
    id: 'item-general',
    sourceType: 'hotlist',
    platform: 'weibo',
    title: '普通热搜条目',
    url: 'https://example.com/post/1',
    category: '综合',
    isAiDrama: false,
    isCommerce: false,
    isShortDrama: false,
    reason: '',
    collectedAt: 1765904400,
  },
]

const sampleAnalysis = {
  video_meta: {
    platform: 'douyin',
    url: feedItems[0].url,
    title: feedItems[0].title,
    duration_sec: 30,
    category: '剧情',
  },
  hook_3s: {
    time_range: '0.0-3.0s',
    visual_hook: '外卖服与豪车钥匙同框',
    copy_hook: '别瞧不起送外卖的',
    hook_type: '反差',
    strength_score: 9,
  },
  plot_beats: [
    { role: '立靶子', time_range: '0-6s', emotion: '压抑', intensity: 7, copy: '被当众羞辱', visual: '特写' },
    { role: '落点', time_range: '24-30s', emotion: '爽感', intensity: 9, copy: '亮出身份', visual: '全景' },
  ],
  product_pitch: {
    first_appear_sec: 12,
    fabe: { F: '特征', A: '优势', B: '好处', E: '证据' },
    is_cause_of_twist: false,
  },
  closing_copy: {
    price_anchor: '一杯奶茶钱',
    urgency: '限时',
    cta: '点左下角',
    compliance_risks: [],
  },
  remix_brief: '保留身份反差结构',
}

function entitlementPayload() {
  const plan = TREND_PLANS.pro
  return {
    entitlement: {
      allowed: true,
      reason: 'subscribed',
      message: `已解锁${plan.name}`,
      planId: 'pro',
      plan,
      monthlyAnalyses: plan.monthlyAnalyses,
      monthlyProduces: plan.monthlyProduces,
      canRemix: plan.canRemix,
      canRender: plan.canRender,
      plans: TREND_PLAN_LIST,
    },
    plans: TREND_PLAN_LIST,
    planId: 'pro',
    plan,
    canRemix: plan.canRemix,
    canRender: plan.canRender,
    monthlyAnalyses: plan.monthlyAnalyses,
    monthlyProduces: plan.monthlyProduces,
    produceUsed: 0,
    produceRemaining: plan.monthlyProduces,
    used: 0,
    remaining: plan.monthlyAnalyses,
    stored: true,
  }
}

interface MockSeedAccount {
  id: string
  homepageUrl: string
  nickname: string
  category: string
  enabled: boolean
  lastSyncedAt: number | null
  lastError: string | null
  createdAt: number
}

async function mockFeedApi(page: Page, options: {
  items?: Array<Record<string, unknown>>
  accounts?: MockSeedAccount[]
  refreshDelayMs?: number
  refreshSources?: {
    hotlist: { ok: boolean; updateTime?: number; count?: number; error?: string }
    seed: { ok: boolean; count?: number; error?: string }
  }
  added?: number
} = {}) {
  let feed = options.items ?? feedItems
  const accounts = [...(options.accounts ?? [])]
  const feedFilters: string[] = []
  const addedBodies: Array<Record<string, unknown>> = []
  const patchedBodies: Array<{ id: string; enabled: boolean }> = []
  const deletedIds: string[] = []
  let analyzedUrl = ''

  await page.route('**/covers/**', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="128"><rect width="96" height="128" fill="#8F2429"/></svg>',
  }))

  await page.route('**/api/trend/**', async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const json = (body: unknown, status = 200) => route.fulfill({
      status, contentType: 'application/json', body: JSON.stringify(body),
    })

    if (path === '/api/trend/entitlement') return json(entitlementPayload())
    if (path === '/api/trend/analyses' && request.method() === 'GET') {
      return json({ analyses: [], stored: true })
    }
    if (path === '/api/trend/products' && request.method() === 'GET') {
      return json({ products: [], stored: true })
    }
    if (path === '/api/trend/analyze' && request.method() === 'POST') {
      analyzedUrl = String(request.postDataJSON()?.url ?? '')
      return json({
        id: 'ana-feed-1', stored: true, url: analyzedUrl, title: sampleAnalysis.video_meta.title,
        status: 'completed', analysis: sampleAnalysis,
        usage: { used: 1, limit: 150, remaining: 149, month: '2026-12' },
      })
    }
    if (path === '/api/trend/feed' && request.method() === 'GET') {
      const filter = url.searchParams.get('filter') ?? 'all'
      feedFilters.push(filter)
      const filtered = filter === 'all' ? feed : feed.filter(item => {
        if (filter === 'ai_drama') return item.isAiDrama
        if (filter === 'short_drama') return item.isShortDrama
        if (filter === 'commerce') return item.isCommerce
        return true
      })
      return json({ items: filtered, stored: true })
    }
    if (path === '/api/trend/feed/refresh' && request.method() === 'POST') {
      if (options.refreshDelayMs) await new Promise(resolve => setTimeout(resolve, options.refreshDelayMs))
      feed = options.items ?? feedItems
      return json({
        ok: true,
        sources: options.refreshSources ?? {
          hotlist: { ok: true, updateTime: 1765900800, count: 12 },
          seed: { ok: false, error: 'catbus-cli 未安装或未登录，请先运行 catbus-cli login 扫码登录' },
        },
        added: options.added ?? 5,
      })
    }
    if (path === '/api/trend/accounts' && request.method() === 'GET') {
      return json({ accounts })
    }
    if (path === '/api/trend/accounts' && request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>
      addedBodies.push(body)
      const account: MockSeedAccount = {
        id: `acc-${accounts.length + 1}`,
        homepageUrl: String(body.homepageUrl ?? ''),
        nickname: String(body.nickname ?? ''),
        category: String(body.category ?? ''),
        enabled: true,
        lastSyncedAt: null,
        lastError: null,
        createdAt: 1765904400,
      }
      accounts.unshift(account)
      return json({ account })
    }
    if (path.startsWith('/api/trend/accounts/') && request.method() === 'PATCH') {
      const id = decodeURIComponent(path.slice('/api/trend/accounts/'.length))
      const body = request.postDataJSON() as { enabled: boolean }
      patchedBodies.push({ id, enabled: body.enabled })
      const account = accounts.find(item => item.id === id)
      if (!account) return json({ message: '账号不存在' }, 404)
      account.enabled = body.enabled
      return json({ account })
    }
    if (path.startsWith('/api/trend/accounts/') && request.method() === 'DELETE') {
      const id = decodeURIComponent(path.slice('/api/trend/accounts/'.length))
      deletedIds.push(id)
      const index = accounts.findIndex(item => item.id === id)
      if (index >= 0) accounts.splice(index, 1)
      return json({ deleted: true })
    }
    return json({ error: 'not_found' }, 404)
  })

  return {
    feedFilters,
    addedBodies,
    patchedBodies,
    deletedIds,
    analyzedUrl: () => analyzedUrl,
  }
}

async function openTrendFeed(page: Page) {
  await stubAnalytics(page)
  await page.goto('/')
  await expect(page.getByLabel(english.brief)).toBeVisible()
  await page.getByRole('button', { name: english.trend, exact: true }).click()
  await expect(page.locator('.trend-panel')).toBeVisible()
  await expect(page.getByRole('button', { name: english.trendTabFeed, exact: true }))
    .toHaveAttribute('aria-pressed', 'true')
}

test.describe('每日爆款流 TrendLab（S2 前端）', () => {
  test('默认展示「每日爆款」，可切换到「投喂拆解」并通过快捷跳转返回', async ({ page }) => {
    await mockFeedApi(page, { items: [] })
    await openTrendFeed(page)

    await expect(page.getByRole('region', { name: english.trendTabFeed })).toBeVisible()
    await expect(page.getByLabel(english.trendLinkLabel)).toHaveCount(0)

    await page.getByRole('button', { name: english.trendTabAnalyze, exact: true }).click()
    await expect(page.getByRole('button', { name: english.trendTabAnalyze, exact: true }))
      .toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByLabel(english.trendLinkLabel)).toBeVisible()
    await expect(page.getByRole('button', { name: english.trendFeedRefresh, exact: true })).toHaveCount(0)

    await page.getByRole('button', { name: english.trendFeedBackToFeed, exact: true }).click()
    await expect(page.getByRole('button', { name: english.trendTabFeed, exact: true }))
      .toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('region', { name: english.trendTabFeed })).toBeVisible()
  })

  test('筛选 Tab（全部 / AI 剧情 / 短剧 / 带货）请求对应 filter 并渲染卡片字段', async ({ page }) => {
    const api = await mockFeedApi(page)
    await openTrendFeed(page)

    const feedSection = page.getByRole('region', { name: english.trendTabFeed })
    const cards = page.locator('.trend-feed-card')
    await expect(cards).toHaveCount(4)
    expect(api.feedFilters[0]).toBe('all')

    // 卡片字段：来源、热度（1197万）、分类标签、AI 理由、无图渐变占位与有图封面
    const aiCard = page.locator('.trend-feed-card', { hasText: feedItems[0].title })
    await expect(aiCard).toContainText(english.trendFeedHotlist)
    await expect(aiCard).toContainText('1197万')
    await expect(aiCard).toContainText('剧情')
    await expect(aiCard).toContainText(feedItems[0].reason)
    await expect(aiCard.locator('.trend-feed-cover-fallback')).toBeVisible()
    await expect(aiCard.locator('.trend-feed-cover img')).toHaveCount(0)

    const seedCard = page.locator('.trend-feed-card', { hasText: feedItems[1].title })
    await expect(seedCard).toContainText(english.trendFeedSeed)
    await expect(seedCard).toContainText('2.56万')
    await expect(seedCard.locator('.trend-feed-cover img')).toBeVisible()

    await feedSection.getByRole('button', { name: english.trendFeedFilterAiDrama, exact: true }).click()
    await expect(cards).toHaveCount(2)
    expect(api.feedFilters.at(-1)).toBe('ai_drama')

    await feedSection.getByRole('button', { name: english.trendFeedFilterShortDrama, exact: true }).click()
    await expect(cards).toHaveCount(2)
    expect(api.feedFilters.at(-1)).toBe('short_drama')

    await feedSection.getByRole('button', { name: english.trendFeedFilterCommerce, exact: true }).click()
    await expect(cards).toHaveCount(1)
    await expect(seedCard).toBeVisible()
    expect(api.feedFilters.at(-1)).toBe('commerce')

    await feedSection.getByRole('button', { name: english.trendFeedFilterAll, exact: true }).click()
    await expect(cards).toHaveCount(4)
    expect(api.feedFilters.at(-1)).toBe('all')
  })

  test('空状态明确提示更新或添加种子账号，并可一键展开账号表单', async ({ page }) => {
    await mockFeedApi(page, { items: [] })
    await openTrendFeed(page)

    await expect(page.locator('.trend-feed-empty')).toContainText(english.trendFeedEmpty)
    await page.locator('.trend-feed-empty').getByRole('button', { name: english.trendFeedAddAccount }).click()
    await expect(page.locator('.trend-accounts').getByRole('button', { name: english.trendProductHide }))
      .toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByLabel(english.trendAccountUrlLabel)).toBeFocused()
  })

  test('立即更新展示打标 loading，刷新后如实展示热榜成功与 catbus 未登录黄字及配置方法', async ({ page }) => {
    await mockFeedApi(page, { refreshDelayMs: 400, added: 5 })
    await openTrendFeed(page)

    const feedSection = page.getByRole('region', { name: english.trendTabFeed })
    const refreshButton = feedSection.locator('.panel-heading .primary')
    await expect(refreshButton).toHaveAccessibleName(english.trendFeedRefresh)
    await refreshButton.click()

    await expect(refreshButton).toHaveAttribute('aria-busy', 'true')
    await expect(refreshButton).toHaveAccessibleName(english.trendFeedRefreshing)
    await expect(feedSection.getByRole('status')).toContainText(english.trendFeedRefreshing)

    await expect(feedSection.locator('.trend-notice')).toContainText('5')
    await expect(refreshButton).toHaveAttribute('aria-busy', 'false')

    const hotlistStatus = feedSection.locator('.trend-source-item').first()
    await expect(hotlistStatus.locator('.trend-source-ok')).toContainText('12')
    await expect(hotlistStatus.locator('.trend-source-ok')).toContainText(english.trendFeedUpdatedAt)

    const seedStatus = feedSection.locator('.trend-source-item').nth(1)
    await expect(seedStatus.locator('.trend-source-warn')).toContainText('catbus-cli')
    await expect(seedStatus.getByRole('alert')).toContainText('扫码登录')

    await seedStatus.getByRole('button', { name: english.trendFeedConfigGuide }).click()
    await expect(feedSection.locator('.trend-source-guide')).toContainText('npm i -g catbus-cli')
    await expect(feedSection.locator('.trend-source-guide')).toContainText('catbus douyin auth login')
  })

  test('公共热榜拉取失败时红字原样展示后端 error', async ({ page }) => {
    await mockFeedApi(page, {
      refreshSources: {
        hotlist: { ok: false, error: 'DailyHotApi 连接超时（HTTP 504）' },
        seed: { ok: true, count: 3 },
      },
      added: 0,
    })
    await openTrendFeed(page)

    const feedSection = page.getByRole('region', { name: english.trendTabFeed })
    await feedSection.getByRole('button', { name: english.trendFeedRefresh, exact: true }).click()

    await expect(feedSection.locator('.trend-source-error')).toContainText('DailyHotApi 连接超时（HTTP 504）')
    await expect(feedSection.locator('.trend-source-item').nth(1).locator('.trend-source-ok')).toContainText('3')
  })

  test('复制链接写入剪贴板；话题页一键拆解给出提示，/video/ 链接自动填入投喂拆解并可直接拆解', async ({ page, context }) => {
    const api = await mockFeedApi(page)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await openTrendFeed(page)

    const feedSection = page.getByRole('region', { name: english.trendTabFeed })
    const aiCard = page.locator('.trend-feed-card', { hasText: feedItems[0].title })
    await aiCard.getByRole('button', { name: english.trendFeedCopyLink }).click()
    await expect(aiCard.getByRole('button', { name: english.copied })).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(feedItems[0].url)

    // /hot/ 话题页不能直接拆解
    const topicCard = page.locator('.trend-feed-card', { hasText: feedItems[2].title })
    await topicCard.getByRole('button', { name: english.trendFeedAnalyze, exact: true }).click()
    await expect(feedSection.getByRole('alert')).toContainText(english.trendFeedTopicHint)
    await expect(page.getByLabel(english.trendLinkLabel)).toHaveCount(0)

    // /video/ 具体视频直接填入并切换 Tab
    await aiCard.getByRole('button', { name: english.trendFeedAnalyze, exact: true }).click()
    await expect(page.getByRole('button', { name: english.trendTabAnalyze, exact: true }))
      .toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByLabel(english.trendLinkLabel)).toHaveValue(feedItems[0].url)
    await expect(page.locator('.trend-notice')).toContainText(english.trendFeedFilledHint)

    await page.getByRole('button', { name: english.trendAnalyzeButton, exact: true }).click()
    await expect(page.getByRole('region', { name: english.trendReport })).toBeVisible()
    expect(api.analyzedUrl()).toBe(feedItems[0].url)
  })

  test('对标账号库支持添加、启用开关切换与删除，并如实展示同步错误', async ({ page }) => {
    const existing: MockSeedAccount = {
      id: 'acc-existing',
      homepageUrl: 'https://www.douyin.com/user/MS4wLjABExisting',
      nickname: '旧对标号',
      category: '家清',
      enabled: true,
      lastSyncedAt: null,
      lastError: '登录态已过期，请重新扫码',
      createdAt: 1765800000,
    }
    const api = await mockFeedApi(page, { items: [], accounts: [existing] })
    await openTrendFeed(page)

    const accountsPanel = page.locator('.trend-accounts')
    await expect(accountsPanel).toContainText('(1)')
    await accountsPanel.getByRole('button', { name: english.trendFeedAddAccount }).click()

    const existingRow = accountsPanel.locator('.trend-account-row', { hasText: '旧对标号' })
    await expect(existingRow).toContainText(existing.homepageUrl)
    await expect(existingRow).toContainText('家清')
    await expect(existingRow).toContainText(english.trendFeedNeverSynced)
    await expect(existingRow.getByRole('alert')).toContainText('登录态已过期')

    // 非法链接拦截
    await page.getByLabel(english.trendAccountUrlLabel).fill('not-a-valid-url')
    await accountsPanel.getByRole('button', { name: english.trendAccountAdd, exact: true }).click()
    await expect(accountsPanel.locator('p.error[role="alert"]')).toContainText(english.trendAccountInvalidUrl)
    expect(api.addedBodies).toHaveLength(0)

    // 添加新账号
    await page.getByLabel(english.trendAccountUrlLabel).fill('https://www.douyin.com/user/MS4wLjABNew')
    await page.getByLabel(english.trendAccountNickname).fill('新对标号')
    await page.getByLabel(english.trendAccountCategory).fill('AI剧情')
    await accountsPanel.getByRole('button', { name: english.trendAccountAdd, exact: true }).click()

    await expect(accountsPanel).toContainText('(2)')
    expect(api.addedBodies).toEqual([{
      homepageUrl: 'https://www.douyin.com/user/MS4wLjABNew',
      nickname: '新对标号',
      category: 'AI剧情',
    }])
    const newRow = accountsPanel.locator('.trend-account-row', { hasText: '新对标号' })
    await expect(newRow).toBeVisible()
    await expect(page.getByLabel(english.trendAccountUrlLabel)).toHaveValue('')

    // 停用已有账号
    const toggle = existingRow.getByRole('switch')
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expect(toggle).toContainText(english.trendAccountDisable)
    expect(api.patchedBodies).toEqual([{ id: 'acc-existing', enabled: false }])

    // 删除已有账号
    await existingRow.getByRole('button', { name: english.trendAccountDelete, exact: true }).click()
    await expect(accountsPanel).toContainText('(1)')
    await expect(existingRow).toHaveCount(0)
    expect(api.deletedIds).toEqual(['acc-existing'])
  })
})
