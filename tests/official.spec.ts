import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import site from '../site.config.json' with { type: 'json' }
import { languageNames, translations } from '../src/i18n'
import { words } from '../src/studio/words'
import { test } from './fixtures'

const has = (name: string) => existsSync('src/features/installed/' + name + '.ts')
test.skip(!('officialDemo' in site && site.officialDemo === true), 'Only applicable to the official demo.')

async function visit(page: Page) {
  await page.route('**/api/config', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), analytics: null } })
  })
  await Promise.all([page.waitForResponse('**/api/config'), page.goto('/')])
  await expect(page.locator('.wish')).toBeVisible()
}

for (const width of [1440, 390]) {
  test('edits and copies a public wish without protected content at ' + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    const privateRequests: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/sample/') || path.startsWith('/api/') && path !== '/api/config') privateRequests.push(path)
    })
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await visit(page)
    await expect(page.locator('input[type=password],video,audio,a[href*="admin"],a[href*="analytics-preview"]')).toHaveCount(0)
    const copy = page.locator('.wish .primary')
    const idea = page.locator('.wish textarea')
    for (const language of Object.keys(languageNames)) {
      await page.locator('select').selectOption(language)
      const url = 'https://builder.a7s.ai/start.md'
      await expect(page.locator('.wish-home > p a')).toHaveAttribute('href', url)
      await expect(copy).toBeInViewport({ ratio: 1 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
      if (language === 'zh' || language === 'en') {
        await page.getByRole('heading', { level: 1 }).click()
        await page.screenshot({ path: info.outputPath('wish-' + language + '-' + width + '.png') })
      }
      await expect(page.locator('html')).toHaveAttribute('lang', language)
      await copy.focus()
      await page.keyboard.press('Enter')
      await expect(page.locator('.copy-state')).not.toBeEmpty()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(url)
      const instruction = await page.evaluate(() => navigator.clipboard.readText())
      expect(instruction).toContain(await idea.inputValue())
      if (language === 'zh' || language === 'en') {
        await writeFile(info.outputPath('default-' + language + '-' + width + '.txt'), instruction)
      }
    }
    if (width > 860) {
      await expect(page.locator('.start-links a')).toHaveAttribute('href', 'https://github.com/A7s-AI/a7s-builder')
      await page.locator('.start-links button').click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.locator('.start-links button')).toBeFocused()
    }
    await expect(idea).toHaveCSS('resize', 'none')
    const before = await idea.evaluate(field => field.clientHeight)
    await idea.fill('My idea\n'.repeat(8))
    await expect.poll(() => idea.evaluate(field => field.clientHeight)).toBeGreaterThan(before)
    await idea.fill('  ')
    await expect(copy).toBeDisabled()
    await page.locator('input[type=file]').setInputFiles({
      name: 'idea.txt', mimeType: 'text/plain', buffer: Buffer.from('A calendar for the tides'),
    })
    await expect(idea).toHaveValue('A calendar for the tides')
    await idea.fill('An offline reading journal')
    await copy.click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('An offline reading journal')
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
    await copy.click()
    await expect(page.locator('.manual')).toHaveValue(/An offline reading journal/)
    expect(privateRequests).toEqual([])
  })
}

test('gates studio access and restores focus, history and the requested tool', async ({ page }, info) => {
  test.skip(!has('launch-assistant'))
  await page.setViewportSize({ width: 390, height: 844 })
  await visit(page)
  const button = page.locator('.try-tool')
  await button.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(button).toBeFocused()
  await page.locator('select').selectOption('zh')
  await button.click()
  await expect(page.getByLabel(translations.zh.code)).toBeVisible()
  await page.screenshot({ path: info.outputPath('gate-zh-390.png') })
  await page.getByLabel(translations.zh.code).fill(process.env.STUDIO_TEST_CODE!)
  await page.getByRole('dialog').getByRole('button', { name: translations.zh.login }).click()
  const brief = page.getByLabel(translations.zh.brief)
  await expect(brief).toBeVisible()
  await expect(page.locator('.live-studio, .media-toggle, [type=password]')).toHaveCount(0)
  await page.reload()
  await expect(brief).toBeVisible()
  await page.screenshot({ path: info.outputPath('desk-zh-390.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: info.outputPath('desk-zh-1440.png') })
  await page.locator('select').selectOption('en')
  await expect(page.getByLabel(translations.en.brief)).toBeVisible()
  await page.screenshot({ path: info.outputPath('desk-en-1440.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: info.outputPath('desk-en-390.png') })
  await page.locator('select').selectOption('zh')
  await page.getByRole('button', { name: translations.zh.useExample }).click()
  await brief.press('Control+Enter')
  await expect(page.locator('.result')).toBeFocused()
  await expect.poll(() => page.locator('.result video').evaluate(video => (video as HTMLVideoElement).duration))
    .toBeCloseTo(15, 2)
  await page.screenshot({ path: info.outputPath('result-zh-390.png'), fullPage: true })
  const menu = page.getByRole('button', { name: words.zh.menu })
  await menu.click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.screenshot({ path: info.outputPath('drawer-zh-390.png') })
  await expect(page.locator('a[href^="/admin"]')).toHaveCount(0)
  await expect(page.locator('a[href="/analytics-preview?lang=zh"]')).toHaveCount(has('a7s') ? 1 : 0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()
  await menu.click()
  await page.getByRole('button', { name: words.zh.newTask }).click()
  await expect(brief).toBeEmpty()
  await expect(page.locator('.result')).toHaveCount(0)
  await menu.click()
  await page.getByRole('button', { name: translations.zh.samplePrompt }).click()
  await expect(brief).toHaveValue(translations.zh.samplePrompt)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: info.outputPath('result-zh-1440.png'), fullPage: true })
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name: translations.zh.bundle }).click(),
  ])
  expect(await download.failure()).toBeNull()
  const [signedOut] = await Promise.all([
    page.waitForResponse('**/api/config'),
    page.getByRole('button', { name: translations.zh.signOut }).click(),
  ])
  expect((await signedOut.json()).signedIn).toBe(false)
  await expect(button).toBeVisible()
  await expect(page.locator('.homebar .primary')).toHaveText(translations.zh.login)
  await expect(page.locator('.result, .side-link')).toHaveCount(0)
  expect((await page.request.get('/api/assets/bundle')).status()).toBe(401)
})

test('stays on pre-made REST and MCP results with both unused service keys bound', async ({ request }) => {
  test.skip(!has('launch-assistant') || !has('agent-api'))
  const data = { kind: 'launch-assistant', intro: 'A daily writing timer' }
  const rpc = (name: string) => request.post('/mcp', { data: {
    jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: { intro: data.intro } },
  } })
  for (const signedIn of [false, true]) {
    if (signedIn) {
      const session = await request.post('/api/session', { data: { code: process.env.STUDIO_TEST_CODE } })
      expect(session.ok()).toBe(true)
    }
    const config = await (await request.get('/api/config')).json()
    expect(config).toMatchObject({ signedIn, mode: 'demo', protected: true })
    expect(config.media?.requested).toBeFalsy()
    for (const path of ['/api/media/tasks', '/api/v1/media/tasks']) {
      const response = await request.post(path, { data: { ...data, taskKey: 'sample-only-1234', confirmUnits: 1 } })
      expect([404, 503]).toContain(response.status())
    }
    const preview = await request.post('/api/generate', { data })
    const sample = await rpc('preview_launch')
    const live = await rpc('submit_media')
    if (signedIn) {
      const assets = ['bundle', 'copy', 'image', 'voice', 'captions', 'film', 'clean']
      expect(await preview.json()).toMatchObject({ mode: 'demo', assets })
      const result = (await sample.json()).result.structuredContent
      expect(result.mode).toBe('demo')
      expect(result.assets.map((item: { asset: string }) => item.asset)).toEqual(assets)
      expect((await live.json()).error.code).toBe(-32602)
    } else {
      for (const response of [preview, sample, live]) expect(response.status()).toBe(401)
    }
  }
})

test('keeps the wish available while access is pending and refuses a live configuration', async ({ page }) => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let count = 0
  await page.route('**/api/config', async route => {
    if (++count === 1) {
      await held
      return route.abort()
    }
    return route.fulfill({ json: {
      mode: 'demo', access: 'code', signedIn: true, protected: true, analytics: null, media: { requested: true },
    } })
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  try {
    await expect(page.locator('.wish .primary')).toBeEnabled()
    await page.locator('.try-tool').click()
    await expect(page.getByRole('dialog').getByRole('status')).toContainText(words.en.loading)
  } finally { release() }
  await page.getByRole('button', { name: words.en.retry }).click()
  await expect(page.getByRole('dialog').getByRole('status')).toContainText(translations.en.unavailable)
  await expect(page.locator('input[type=password], .media-toggle, .live-studio, .result')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('.wish .primary')).toBeEnabled()
})
