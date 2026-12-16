import { expect, type BrowserContext, type Page } from '@playwright/test'
import { translations } from '../../src/i18n'
import { test } from '../fixtures'

const english = translations.en
const code = process.env.STUDIO_TEST_CODE!

/** 本地渲染机地址（scripts/render-agent.mjs 默认监听 127.0.0.1:8788） */
const AGENT_URL = process.env.CLIP_RENDER_AGENT_URL ?? 'http://127.0.0.1:8788'
/** 一个确定没人监听的回环端口，用来验证「渲染机不可达必须明确报错」 */
const DEAD_AGENT_URL = 'http://127.0.0.1:9/'

let agentUp = false
let sessionCookies: Awaited<ReturnType<BrowserContext['storageState']>>['cookies'] = []

async function agentHealthy() {
  try {
    const response = await fetch(`${AGENT_URL}/health`, { signal: AbortSignal.timeout(2500) })
    if (!response.ok) return false
    const health = (await response.json()) as { ok?: boolean }
    return health.ok === true
  } catch {
    return false
  }
}

/** 隔离浏览器不允许外连：把行为统计脚本换成本地桩 */
async function stubAnalytics(page: Page) {
  await page.route('https://a7s.ai/js/a7s.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.studioTestEvents = window.a7s?.q ?? []; window.a7s = (...args) => window.studioTestEvents.push(args);',
  }))
}

/**
 * 整份 spec 只登录一次 —— 会话登录有 20 次/分钟的限流，
 * 每个用例都登录会把后面的既有用例挤爆（429 → 页面显示「演示暂不可用」）。
 */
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
  agentUp = await agentHealthy()
})

test.beforeEach(async ({ context }) => {
  await context.addCookies(sessionCookies)
})

async function openStudio(page: Page) {
  await stubAnalytics(page)
  await page.goto('/')
  await expect(page.getByLabel(english.brief)).toBeVisible()
}

async function openClip(page: Page) {
  await page.getByRole('button', { name: english.clip }).click()
  await expect(page.locator('.clip-panel')).toBeVisible()
}

async function makePlan(page: Page) {
  await page.getByRole('button', { name: /抖音/ }).click()
  await page.getByLabel(english.brief).fill('一个送餐员在雨夜路口急停，回头看信号灯时，发现自己丢了一秒记忆。')
  await page.getByRole('button', { name: english.clipPlanButton }).click()
  await expect(page.locator('.clip-segment').first()).toBeVisible()
}

test.describe('一键剪辑 · 词表持久化（M6）', () => {
  test('保存的题材与自定义词：刷新后还在', async ({ page }) => {
    await openStudio(page)
    await openClip(page)
    // 题材下拉 + 自定义词
    await page.locator('#clip-genre-select').selectOption('revenge')
    await page.getByRole('button', { name: english.clipCustom }).click()
    await page.locator('#clip-custom-real_problem').fill('欠我的、该还了')
    await page.getByRole('button', { name: english.clipSave }).click()
    // 等保存结果出来（保存是异步的，不等就会读到还没写进去的状态）
    await expect(page.locator('.clip-dict-state')).toHaveText(
      new RegExp(`${english.clipSaved}|${english.clipDictionaryLocal}`),
      { timeout: 15000 },
    )

    const response = await page.request.get('/api/clip/dictionary')
    expect(response.ok()).toBeTruthy()
    const body = (await response.json()) as {
      stored?: boolean
      reason?: string
      genreId?: string
      customBeats?: Record<string, string[]>
    }
    if (!body.stored) {
      // 没配数据库 → 界面必须如实说明退回浏览器本地保存，不能假装存上了
      test.skip(true, `词表未落库（${body.reason}）—— 界面已如实提示`)
      return
    }
    expect(body.genreId).toBe('revenge')
    expect(body.customBeats?.real_problem).toContain('欠我的')

    // 刷新页面 → 词表要自己回来
    await page.reload()
    await expect(page.getByLabel(english.brief)).toBeVisible()
    await openClip(page)
    await expect(page.locator('#clip-genre-select')).toHaveValue('revenge')
    await page.getByRole('button', { name: english.clipCustom }).click()
    await expect(page.locator('#clip-custom-real_problem')).toHaveValue(/欠我的/)
  })
})

test.describe('一键剪辑', () => {
  test('访问码登录后出现「一键剪辑」页签', async ({ page }) => {
    await openStudio(page)
    const tab = page.getByRole('button', { name: english.clip })
    await expect(tab).toBeVisible()
    await tab.click()
    await expect(page.locator('.clip-panel')).toBeVisible()
    await expect(page.getByRole('button', { name: english.clipPlanButton })).toBeVisible()
  })

  test('选抖音生成方案：分段信息与发布文案都出现', async ({ page }) => {
    await openStudio(page)
    await openClip(page)
    await makePlan(page)
    await expect(page.getByRole('heading', { name: english.clipSegments })).toBeVisible()
    await expect(page.locator('.clip-segment').first()).toContainText('s')
    await expect(page.getByRole('heading', { name: english.clipCopy })).toBeVisible()
    await expect(page.locator('.clip-copy')).toContainText(english.clipCopyTitle)
    await expect(page.locator('.clip-copy')).toContainText(english.clipCopyDescription)
    await expect(page.locator('.clip-copy')).toContainText(english.clipCopyTags)
    await expect(page.getByRole('button', { name: english.clipCopyButton }).first()).toBeVisible()
  })

  test('方案里的 warnings 必须显示在页面上', async ({ page }) => {
    await openStudio(page)
    await openClip(page)
    await makePlan(page)
    const warnings = page.locator('.clip-warnings')
    await expect(warnings).toBeVisible()
    await expect(warnings.locator('li').first()).toBeVisible()
    // 30 秒样片切 2 条、每条略短于平台推荐时长 → 计划必须如实写出这件事
    await expect(warnings).toContainText(/短于平台推荐时长|按整片输出/)
  })

  test('渲染机不可达时明确报错，不静默成功', async ({ page }) => {
    await openStudio(page)
    const origin = new URL(page.url()).origin
    const response = await page.request.post('/api/clip/render', {
      headers: { Origin: origin },
      data: { platform: 'douyin', intro: '一个送餐员丢了一秒记忆。', agentUrl: DEAD_AGENT_URL },
    })
    expect(response.status()).toBe(502)
    const body = (await response.json()) as { error?: string; message?: string; outputs?: unknown }
    expect(body.error).toBe('render_agent_unreachable')
    expect(body.message).toContain('渲染机未启动')
    expect(body.message).toContain('pnpm clip:agent')
    // 不许假装成功：没有产出，也不许返回 succeeded
    expect(body.outputs).toBeUndefined()
  })

  test('一键成片：渲染机在跑时产出视频、封面与发布包', async ({ page }) => {
    test.skip(!agentUp, `渲染机未运行（${AGENT_URL}）：先执行 pnpm clip:agent`)
    test.setTimeout(240_000)
    await openStudio(page)
    await openClip(page)
    await makePlan(page)
    await page.getByRole('button', { name: english.clipRenderButton }).click()
    const output = page.locator('.clip-output')
    await expect(output).toBeVisible({ timeout: 200_000 })
    await expect(output.locator('video').first()).toHaveAttribute('src', /\/api\/clip\/outputs\//)
    await expect(output.locator('img').first()).toHaveAttribute('src', /\/api\/clip\/outputs\//)
    // 多段时发布包按条命名（clip-01-kit.zip）；单段时仍是 publish-kit.zip
    await expect(output.locator('a[download]').first()).toHaveAttribute('href', /-kit\.zip$/)
    // 「每次导出 2 条」：两条成片都要在
    await expect(output.locator('video')).toHaveCount(2)
    await expect(output.locator('img')).toHaveCount(2)
  })
})
