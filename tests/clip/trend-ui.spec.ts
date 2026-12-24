import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'
import { translations } from '../../src/i18n'
import { TREND_PLAN_LIST, TREND_PLANS } from '../../src/trend/plans'
import { test } from '../fixtures'

const english = translations.en
const code = process.env.STUDIO_TEST_CODE!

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

const sampleAnalysis = {
  video_meta: {
    platform: 'douyin',
    url: 'https://v.douyin.com/abc123/',
    title: '厨房油污一喷即净？实测给你看',
    duration_sec: 38,
    category: '家清',
  },
  hook_3s: {
    time_range: '0.0-3.0s',
    visual_hook: '特写烧焦的锅底，钢丝球一刷掉漆',
    copy_hook: '别再拿钢丝球刷锅了！',
    hook_type: '痛点',
    strength_score: 9,
  },
  plot_beats: [
    { role: '立靶子', time_range: '0-6s', emotion: '焦虑', intensity: 7, copy: '锅底黑垢越刷越花', visual: '特写锅底' },
    { role: '假解决', time_range: '6-14s', emotion: '期待', intensity: 5, copy: '用钢丝球使劲刷', visual: '用力刷锅' },
    { role: '真问题', time_range: '14-28s', emotion: '紧张', intensity: 9, copy: '涂层掉了全吃进肚子里', visual: '刮伤涂层特写' },
    { role: '落点', time_range: '28-38s', emotion: '惊喜', intensity: 6, copy: '喷上静置三分钟，一擦就亮', visual: '同屏计时对比' },
  ],
  product_pitch: {
    first_appear_sec: 14,
    fabe: {
      F: '含生物酶分解配方',
      A: '不用费力擦洗就能软化油垢',
      B: '三分钟搞定陈年黑锅，不伤手也不伤锅',
      E: '视频同屏计时擦拭对比',
    },
    is_cause_of_twist: true,
  },
  closing_copy: {
    price_anchor: '超市一瓶的钱今天到手三瓶',
    urgency: '库存只有两百单',
    cta: '点左下角小黄车直接拍',
    compliance_risks: ['「最」字绝对化用语需替换', '建议补充检测报告画面'],
  },
  remix_brief: '保留「立靶子→真问题→落点」结构，把产品换成用户的油污净',
}

const sampleRemix = {
  title: '白衬衫领口发黄别扔',
  logline: '白衬衫领口发黄，用活性氧去黄剂泡一泡焕然一新',
  total_duration_sec: 30,
  beats: [
    { role: '立靶子', time_range: '0.0-5.0s', visual: '发黄领口特写', voiceover: '领口发黄别再用漂白水！', product_integration: '无' },
    { role: '假解决', time_range: '5.0-12.0s', visual: '用力搓洗', voiceover: '搓了半天还是黄', product_integration: '无' },
    { role: '真问题', time_range: '12.0-22.0s', visual: '喷上衣物去黄剂', voiceover: '试试这个活性氧去黄剂', product_integration: '真问题中登场并演示' },
    { role: '落点', time_range: '22.0-30.0s', visual: '晾晒后洁白如新', voiceover: '一杯奶茶钱，拍一发三，点下方链接', product_integration: '价格锚点 + 证据展示' },
  ],
  closing: { price_anchor: '一杯奶茶钱', urgency: '今天拍一发三', cta: '点下方链接' },
  compliance_notes: ['避免使用「最白」等绝对化用语'],
}

function entitlementPayload(planId: 'lite' | 'pro' | 'studio' | null) {
  const plan = planId ? TREND_PLANS[planId] : null
  const allowed = Boolean(plan)
  return {
    entitlement: {
      allowed,
      reason: allowed ? 'subscribed' : 'subscription_required',
      message: allowed ? `已解锁${plan?.name}` : '爆款拆解是订阅功能，99 / 199 / 299 元/月，订阅后可用。',
      planId,
      plan,
      monthlyAnalyses: plan?.monthlyAnalyses ?? 0,
      monthlyProduces: plan?.monthlyProduces ?? 0,
      canRemix: plan?.canRemix ?? false,
      canRender: plan?.canRender ?? false,
      plans: TREND_PLAN_LIST,
    },
    plans: TREND_PLAN_LIST,
    planId,
    plan,
    canRemix: plan?.canRemix ?? false,
    canRender: plan?.canRender ?? false,
    monthlyAnalyses: plan?.monthlyAnalyses ?? 0,
    monthlyProduces: plan?.monthlyProduces ?? 0,
    produceUsed: 0,
    produceRemaining: plan?.monthlyProduces ?? 0,
    used: allowed ? 12 : 0,
    remaining: allowed ? (plan?.monthlyAnalyses ?? 0) - 12 : 0,
    stored: true,
  }
}

async function mockTrendApi(page: Page, options: {
  planId?: 'lite' | 'pro' | 'studio' | null
  analyzeStatus?: number
  analyzeBody?: Record<string, unknown>
  /** POST /api/trend/produce 的失败状态码（默认 200 受理成功） */
  produceStatus?: number
  produceBody?: Record<string, unknown>
  /** 轮询返回的最终状态：running / completed / failed */
  produceJob?: 'running' | 'completed' | 'failed'
  /** 失败时后端给的 error（界面必须原样展示） */
  produceError?: string
} = {}) {
  const planId = options.planId === undefined ? 'pro' : options.planId
  let saved = false
  const products: Array<Record<string, unknown>> = []
  let lastAnalyzeUrl = ''
  let lastRemixBody: Record<string, unknown> | null = null
  let lastProduceBody: Record<string, unknown> | null = null
  let producePolls = 0

  await page.route('**/api/trend/**', async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

    if (path === '/api/trend/entitlement') return json(entitlementPayload(planId))
    if (path === '/api/trend/feed' && request.method() === 'GET') {
      return json({ items: [], stored: true })
    }
    if (path === '/api/trend/accounts' && request.method() === 'GET') {
      return json({ accounts: [] })
    }
    if (path === '/api/trend/analyses' && request.method() === 'GET') {
      return json({
        stored: true,
        analyses: saved ? [{ id: 'ana-1', url: sampleAnalysis.video_meta.url, title: sampleAnalysis.video_meta.title, status: 'completed', error: null, createdAt: 1 }] : [],
      })
    }
    if (path === '/api/trend/analyses/ana-1' && request.method() === 'GET') {
      return json({ id: 'ana-1', url: sampleAnalysis.video_meta.url, title: sampleAnalysis.video_meta.title, status: 'completed', error: null, createdAt: 1, analysis: sampleAnalysis, stored: true })
    }
    if (path === '/api/trend/analyze' && request.method() === 'POST') {
      lastAnalyzeUrl = String(request.postDataJSON()?.url ?? '')
      if (options.analyzeStatus && options.analyzeStatus !== 200) {
        return json(options.analyzeBody ?? { error: 'analyze_failed', message: '拆解失败' }, options.analyzeStatus)
      }
      saved = true
      return json({
        id: 'ana-1', stored: true, url: sampleAnalysis.video_meta.url, title: sampleAnalysis.video_meta.title,
        status: 'completed', analysis: sampleAnalysis,
        usage: { used: 13, limit: 150, remaining: 137, month: '2026-12' },
      })
    }
    if (path === '/api/trend/products' && request.method() === 'GET') {
      return json({ stored: true, products })
    }
    if (path === '/api/trend/products' && request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>
      const product = { id: 'prod-1', profileId: 'owner', createdAt: 1, audience: '', feature: '', advantage: '', benefit: '', evidence: '', priceAnchor: '', ...body }
      products.push(product)
      return json({ stored: true, product })
    }
    if (path === '/api/trend/remix' && request.method() === 'POST') {
      lastRemixBody = request.postDataJSON() as Record<string, unknown>
      return json(sampleRemix)
    }
    if (path === '/api/trend/produce' && request.method() === 'POST') {
      lastProduceBody = request.postDataJSON() as Record<string, unknown>
      if (options.produceStatus && options.produceStatus !== 200) {
        return json(options.produceBody ?? { error: 'produce_failed', message: '出片失败' }, options.produceStatus)
      }
      return json({ ok: true, jobId: 'produce-1', id: 'job-1', status: 'running', progress: '拆解分镜', stored: true })
    }
    if (path === '/api/trend/jobs' && request.method() === 'GET') {
      return json({ jobs: [], stored: true })
    }
    if (path === '/api/trend/jobs/job-1' && request.method() === 'GET') {
      producePolls += 1
      const final = options.produceJob ?? 'completed'
      // 第一次轮询先给「出图中」，之后才给终态 —— 前端必须能显示阶段进度
      const status = producePolls <= 1 && final !== 'running' ? 'running' : final
      const error = status === 'failed'
        ? (options.produceError ?? 'comfyui_not_running: 本机 ComfyUI 未启动，请先启动 ComfyUI 再出一键出片。')
        : null
      const job = {
        id: 'job-1',
        jobId: 'produce-1',
        status,
        progress: status === 'running' ? '出图 3/12' : status === 'completed' ? '出片完成' : '出片失败',
        error,
        result: status === 'completed'
          ? { ok: true, shots: 12, durationSec: 30, outputs: { film: { url: '/outputs/produce-1/film.mp4' } } }
          : null,
        createdAt: 1,
        updatedAt: 2,
      }
      return json({
        job,
        live: {
          jobId: 'produce-1',
          status: job.status,
          progress: job.progress,
          ...(error ? { error } : {}),
        },
      })
    }
    if (path.startsWith('/api/trend/jobs/job-1/file/')) {
      return route.fulfill({ status: 200, contentType: 'video/mp4', body: 'fake-mp4' })
    }
    return json({ error: 'not_found' }, 404)
  })

  return {
    analyzedUrl: () => lastAnalyzeUrl,
    remixBody: () => lastRemixBody,
    produceBody: () => lastProduceBody,
  }
}

async function openTrend(page: Page, showSubscribe = true) {
  await stubAnalytics(page)
  // 订阅入口默认隐藏（接入 A7s.ai 统一处理）；这里显式打开，测「开卖态」的行为。
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch()
    const config = await response.json()
    await route.fulfill({
      status: response.status(),
      contentType: 'application/json',
      body: JSON.stringify({ ...config, showSubscribe }),
    })
  })
  await page.goto('/')
  await expect(page.getByLabel(english.brief)).toBeVisible()
  await page.getByRole('button', { name: english.trend, exact: true }).click()
  await expect(page.locator('.trend-panel')).toBeVisible()
  await page.getByRole('button', { name: english.trendTabAnalyze, exact: true }).click()
}

test.describe('爆款拆解 TrendLab（S1 前端）', () => {
  test('页签与「一键剪辑」并列互斥，切回其他页签时重置', async ({ page }) => {
    await mockTrendApi(page)
    await stubAnalytics(page)
    await page.goto('/')
    await expect(page.getByLabel(english.brief)).toBeVisible()

    await page.getByRole('button', { name: english.clip, exact: true }).click()
    await expect(page.locator('.clip-panel')).toBeVisible()

    await page.getByRole('button', { name: english.trend, exact: true }).click()
    await expect(page.locator('.trend-panel')).toBeVisible()
    await expect(page.locator('.clip-panel')).toHaveCount(0)
    await expect(page.getByRole('button', { name: english.trend, exact: true })).toHaveAttribute('aria-pressed', 'true')

    await page.getByRole('button', { name: english.workspace, exact: true }).click()
    await expect(page.getByLabel(english.brief)).toBeVisible()
    await expect(page.locator('.trend-panel')).toHaveCount(0)
  })

  test('粘贴抖音分享文本 → 拆解报告 → 保存商品卡 → 一键二创 → 复制文案', async ({ page, context }) => {
    const api = await mockTrendApi(page)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await openTrend(page)

    await expect(page.locator('.trend-status')).toContainText(TREND_PLANS.pro.name)
    await expect(page.locator('.trend-status')).toContainText('12 / 150')
    await expect(page.locator('.trend-status')).toContainText('138')

    await page.getByLabel(english.trendLinkLabel).fill('7.94 复制打开抖音，看看【家清测评的作品】 https://v.douyin.com/abc123/ 复制此链接')
    await page.getByRole('button', { name: english.trendAnalyzeButton }).click()

    const report = page.getByRole('region', { name: english.trendReport })
    await expect(report).toBeVisible()
    expect(api.analyzedUrl()).toBe('https://v.douyin.com/abc123/')
    await expect(page.locator('.trend-status')).toContainText('13 / 150')

    // 前 3 秒钩子卡
    const hook = page.locator('.trend-hook')
    await expect(hook).toContainText('别再拿钢丝球刷锅了！')
    await expect(hook).toContainText('特写烧焦的锅底')
    await expect(hook).toContainText('痛点')
    await expect(hook).toContainText('9.0 / 10')

    // 情绪曲线 + 四拍剧本表
    await expect(page.locator('.trend-curve-svg')).toBeVisible()
    await expect(page.locator('.trend-table tbody tr')).toHaveCount(4)
    await expect(page.locator('.trend-table')).toContainText('涂层掉了全吃进肚子里')

    // FABE 塑品卡 + 逼单与合规风险
    await expect(page.locator('.trend-grid-4')).toContainText('含生物酶分解配方')
    await expect(page.locator('.trend-grid-4')).toContainText('视频同屏计时擦拭对比')
    await expect(report).toContainText(english.trendFabeTwistCause)
    await expect(report).toContainText('超市一瓶的钱今天到手三瓶')
    await expect(page.locator('.trend-compliance')).toContainText(english.trendRiskHigh)
    await expect(page.locator('.trend-compliance')).toContainText(english.trendRiskMedium)

    // 新建商品卡并保存
    await page.getByRole('button', { name: english.trendProductNew }).click()
    await page.getByLabel(english.trendProductName).fill('活性氧衣物去黄剂')
    await page.getByLabel(english.trendProductAudience).fill('爱穿白衬衫的上班族')
    await page.getByLabel(english.trendProductFeature).fill('活性氧配方')
    await page.getByLabel(english.trendProductAdvantage).fill('免搓洗浸泡去黄')
    await page.getByLabel(english.trendProductBenefit).fill('旧衬衫焕然一新')
    await page.getByLabel(english.trendProductEvidence).fill('前后对比实测')
    await page.getByLabel(english.trendProductPriceAnchor).fill('一杯奶茶钱 19.9 拍一发三')
    await page.getByRole('button', { name: english.trendProductSave }).click()
    await expect(page.getByLabel(english.trendProductSelect)).toHaveValue('prod-1')

    // 一键二创
    await page.getByRole('button', { name: english.trendRemixButton }).click()
    expect(api.remixBody()).toEqual({ analysisId: 'ana-1', productId: 'prod-1' })
    const remixPanel = page.locator('.trend-section', { has: page.getByRole('heading', { name: english.trendRemixResult }) })
    await expect(remixPanel).toContainText('白衬衫领口发黄别扔')
    await expect(remixPanel).toContainText('试试这个活性氧去黄剂')
    await expect(remixPanel.locator('.trend-remix-beats > li')).toHaveCount(4)
    await expect(remixPanel).toContainText('避免使用「最白」等绝对化用语')

    await remixPanel.getByRole('button', { name: english.trendCopyRemix }).click()
    await expect(remixPanel.locator('.copy-state')).toHaveText(english.copied)
    const clipboard = await page.evaluate(() => navigator.clipboard.readText())
    expect(clipboard).toContain('白衬衫领口发黄别扔')
    expect(clipboard).toContain('试试这个活性氧去黄剂')

    // 历史记录下拉可重新加载详情
    await page.getByLabel(english.trendHistory).selectOption('ana-1')
    await expect(page.locator('.trend-table tbody tr')).toHaveCount(4)
  })

  test('拆解版（99 元/月）提示升级二创版且禁用二创按钮', async ({ page }) => {
    await mockTrendApi(page, { planId: 'lite' })
    await openTrend(page)
    await expect(page.locator('.trend-status')).toContainText(english.trendUpgradeRemix)
    await expect(page.getByRole('button', { name: english.trendRemixButton })).toBeDisabled()
  })

  test('未订阅时展示三档套餐并锁定投喂区', async ({ page }) => {
    await mockTrendApi(page, { planId: null })
    await openTrend(page)
    await expect(page.locator('.clip-subscribe')).toContainText('99')
    await expect(page.locator('.clip-subscribe')).toContainText('199')
    await expect(page.locator('.clip-subscribe')).toContainText('299')
    await expect(page.getByRole('button', { name: english.trendAnalyzeButton })).toHaveCount(0)
  })

  test('一键出片：提交 → 阶段进度 → 成片播放与下载', async ({ page }) => {
    const api = await mockTrendApi(page, { planId: 'pro' })
    await openTrend(page)

    await page.getByLabel(english.trendLinkLabel).fill('https://v.douyin.com/abc123/')
    await page.getByRole('button', { name: english.trendAnalyzeButton }).click()
    await expect(page.getByRole('region', { name: english.trendReport })).toBeVisible()

    await page.getByRole('button', { name: english.trendProductNew }).click()
    await page.getByLabel(english.trendProductName).fill('活性氧衣物去黄剂')
    await page.getByRole('button', { name: english.trendProductSave }).click()
    await expect(page.getByLabel(english.trendProductSelect)).toHaveValue('prod-1')

    await page.getByRole('button', { name: english.trendRemixButton }).click()
    await expect(page.getByRole('heading', { name: english.trendRemixResult })).toBeVisible()

    // 二创结果区里的「一键出片」
    const produceButton = page.getByRole('button', { name: english.trendProduceButton })
    await expect(produceButton).toBeEnabled()
    await produceButton.click()

    expect(api.produceBody()).toMatchObject({ analysisId: 'ana-1', productId: 'prod-1' })
    // 阶段进度原样显示
    await expect(page.getByText('出图 3/12').first()).toBeVisible({ timeout: 10000 })
    // 轮询拿到终态后展示成片与下载
    const video = page.locator('.trend-produce-video')
    await expect(video).toBeVisible({ timeout: 20000 })
    await expect(video).toHaveAttribute('src', '/api/trend/jobs/job-1/file/film')
    await expect(page.getByRole('link', { name: english.trendProduceDownload })).toHaveAttribute(
      'href', '/api/trend/jobs/job-1/file/film')
    await expect(page.getByRole('link', { name: english.trendProduceDownloadPoster })).toHaveAttribute(
      'href', '/api/trend/jobs/job-1/file/poster')
    await expect(page.getByRole('link', { name: english.trendProduceDownloadZip })).toHaveAttribute(
      'href', '/api/trend/jobs/job-1/file/zip')
  })

  test('一键出片失败时原样展示后端 error，不假装成功', async ({ page }) => {
    await mockTrendApi(page, {
      planId: 'pro',
      produceJob: 'failed',
      produceError: 'comfyui_not_running: 本机 ComfyUI 未启动，请先启动 ComfyUI 再出一键出片。',
    })
    await openTrend(page)

    await page.getByLabel(english.trendLinkLabel).fill('https://v.douyin.com/abc123/')
    await page.getByRole('button', { name: english.trendAnalyzeButton }).click()
    await expect(page.getByRole('region', { name: english.trendReport })).toBeVisible()
    await page.getByRole('button', { name: english.trendProductNew }).click()
    await page.getByLabel(english.trendProductName).fill('活性氧衣物去黄剂')
    await page.getByRole('button', { name: english.trendProductSave }).click()
    await page.getByRole('button', { name: english.trendRemixButton }).click()
    await expect(page.getByRole('heading', { name: english.trendRemixResult })).toBeVisible()

    await page.getByRole('button', { name: english.trendProduceButton }).click()
    await expect(page.getByRole('alert').first()).toContainText(
      'comfyui_not_running: 本机 ComfyUI 未启动，请先启动 ComfyUI 再出一键出片。',
      { timeout: 20000 },
    )
    await expect(page.locator('.trend-produce-video')).toHaveCount(0)
  })

  test('拆解版（99 元/月）一键出片按钮禁用并提示升级', async ({ page }) => {
    await mockTrendApi(page, { planId: 'lite' })
    await openTrend(page)
    await expect(page.getByText(english.trendProduceUpgrade)).toBeVisible()
    await expect(page.getByRole('button', { name: english.trendProduceButton })).toBeDisabled()
  })

  test('渲染机不可达时原样展示后端错误，不假装成功', async ({ page }) => {
    await mockTrendApi(page, {
      analyzeStatus: 503,
      analyzeBody: { error: 'render_agent_unreachable', message: '本地渲染机未启动，请先运行 pnpm run clip:agent（默认监听 http://127.0.0.1:8788）。' },
    })
    await openTrend(page)
    await page.getByLabel(english.trendLinkLabel).fill('https://v.douyin.com/abc123/')
    await page.getByRole('button', { name: english.trendAnalyzeButton }).click()
    await expect(page.getByRole('alert')).toContainText('本地渲染机未启动')
    await expect(page.locator('.trend-hook')).toHaveCount(0)
  })
})
