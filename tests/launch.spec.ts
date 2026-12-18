import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { modes } from '../src/catalog'
import { expect, type Page } from '@playwright/test'
import { translations } from '../src/i18n'
import { test } from './fixtures'
import site from '../site.config.json' with { type: 'json' }
import starter from '../starter.json' with { type: 'json' }

const official = 'officialDemo' in site && site.officialDemo === true
const home = official ? '/#studio' : '/'

const code = process.env.STUDIO_TEST_CODE!
const versionToken = process.env.STUDIO_TEST_VERSION_TOKEN!
const english = translations.en
const chinese = translations.zh
declare global { interface Window { studioTestEvents?: unknown[][] } }

async function captureEvents(page: Page) {
  await page.route('https://a7s.ai/js/a7s.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: 'window.studioTestEvents = window.a7s?.q ?? []; window.a7s = (...args) => window.studioTestEvents.push(args);',
  }))
}

async function login(page: Page) {
  await page.goto(home)
  await page.getByLabel(english.code).fill(code)
  await page.locator('form').getByRole('button', { name: english.login }).click()
  await expect(page.getByLabel(english.brief)).toBeVisible()
}

async function createSample(page: Page, intro: string, locale = english) {
  await page.getByLabel(locale.brief).fill(intro)
  await page.getByRole('button', { name: locale.generate }).click()
  await expect(page.getByText(locale.ready)).toBeVisible()
}

const activeModes = modes.filter(mode => existsSync(`src/features/installed/${mode}.ts`))
const fullPreset = activeModes.length === modes.length && existsSync('src/features/installed/a7s.ts')

test.beforeAll(async ({ request }) => {
  if (!existsSync('src/commerce/entry.ts')) return
  const account = await request.get('/api/commerce/account')
  expect(account.status()).toBe(503)
  expect(await account.json()).toEqual({ error: 'commerce_unavailable' })
})

test('starts the generated project with the selected modules', async ({ page }) => {
  test.skip(fullPreset, 'Covered by the full preset scenarios.')
  await captureEvents(page)
  await page.goto(home)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  if (activeModes.length === 0) return

  await page.getByLabel(english.code).fill(code)
  await page.locator('form').getByRole('button', { name: english.login }).click()
  await createSample(page, 'A short preview from a selected module.')
  for (const mode of activeModes) {
    const response = await page.request.post('/api/generate', { data: { kind: mode, intro: 'Selected module fixture.' } })
    expect(await response.json()).toMatchObject({ mode: 'demo', assets: expect.any(Array) })
  }
})

test.describe('full launch preset', () => {
  test.skip(!fullPreset, 'Requires the complete launch assistant preset.')

  test('isolates demo authentication, REST and version readback', async ({ request, page }) => {
    await captureEvents(page)
    expect((await request.get('/api/version')).status()).toBe(401)
    const auth = { Authorization: 'Bearer ' + versionToken }
    const version = await request.get('/api/version', { headers: auth })
    expect(version.ok()).toBe(true)
    expect(await version.json()).toMatchObject({ starter: starter.version, build: expect.any(String) })

    const baseline = await request.get('/api/config')
    expect(await baseline.json()).toEqual({
      mode: 'demo', signedIn: false, access: 'code', protected: true, ownerSetup: true, agentGuidePublic: true,
      analytics: { siteKey: 's_browser_fixture', cookieless: true },
      // 订阅入口默认显示（SHOW_SUBSCRIBE=false 才隐藏）
      showSubscribe: true,
    })
    expect((await request.get('/api/assets/bundle')).status()).toBe(401)
    for (const filename of ['poster.jpg', 'launch-film.mp4', 'captions.vtt', 'launch-kit.zip']) {
      expect((await request.get('/sample/' + filename)).status()).toBe(401)
    }
    expect((await request.head('/sample/poster.jpg')).status()).toBe(401)
    expect((await request.get('/sample/poster.jpg', { headers: auth })).status()).toBe(401)
    const markdown = await request.get('/agent.md', { headers: { Accept: 'text/markdown' } })
    expect(markdown.headers()['content-type']).toMatch(/^text\/markdown/)
    expect(await markdown.text()).toContain('POST /api/generate')
    expect((await request.post('/api/generate', { data: { kind: 'agent-api', intro: 'Example' } })).status()).toBe(401)
    expect((await request.post('/api/session', {
      headers: { Origin: 'https://example.invalid' }, data: { code },
    })).status()).toBe(403)

    await page.goto(home)
    await expect(page.getByLabel(english.code)).toBeVisible()
    if (!official) {
      for (const [locale, strings] of Object.entries(translations)) {
        await page.locator('select').selectOption(locale)
        await expect(page.getByText(strings.unlock, { exact: true })).toBeVisible()
      }
      await page.locator('select').selectOption('en')
    }
    await page.getByLabel(english.code).fill('invalid fixture code')
    await page.locator('form').getByRole('button', { name: english.login }).click()
    await expect(page.getByRole('alert')).toHaveText(english.badCode)
    await page.getByLabel(english.code).fill(code)
    await page.locator('form').getByRole('button', { name: english.login }).click()
    await expect(page.getByLabel(english.brief)).toBeVisible()
    await page.reload()
    await expect(page.getByLabel(english.brief)).toBeVisible()
    const cookies = await page.context().cookies()
    expect(cookies.find(cookie => cookie.name === 'launch_demo')).toMatchObject({ httpOnly: true, sameSite: 'Strict' })
    expect((await page.request.get('/api/version')).ok()).toBe(true)
    const poster = await page.request.get('/sample/poster.jpg')
    expect(poster.headers()['content-type']).toContain('image/jpeg')
    expect(poster.headers()['cache-control']).toContain('no-store')
    expect((await page.request.get('/sample/launch-film.mp4', {
      headers: { Range: 'bytes=0-63' },
    })).status()).toBe(206)
    const response = await page.request.post('/api/generate', { data: { kind: 'agent-api', intro: 'Fixture only' } })
    expect(await response.json()).toMatchObject({ mode: 'demo', assets: ['copy'] })
    expect((await page.request.post('/api/generate', { data: { kind: 'image', intro: '  ' } })).status()).toBe(400)
    await page.getByRole('button', { name: english.signOut }).click()
    if (official) await page.locator('.try-tool').click()
    await expect(page.getByLabel(english.code)).toBeVisible()
    expect((await page.request.get('/api/assets/copy')).status()).toBe(401)
  })

  test('discovers the authenticated MCP tool and downloads its sample', async ({ page, request }) => {
    const accept = 'application/json, text/event-stream'
    const initialize = {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'fixture', version: '1' }, capabilities: {} },
    }
    expect((await request.post('/mcp', { data: initialize })).status()).toBe(401)
    await captureEvents(page)
    await login(page)
    const discovery = await page.request.post('/mcp', { headers: { Accept: accept }, data: initialize })
    expect(await discovery.json()).toMatchObject({ id: 1, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } })
    const headers = { Accept: accept, 'MCP-Protocol-Version': '2025-11-25' }
    const notify = await page.request.post('/mcp', {
      headers, data: { jsonrpc: '2.0', method: 'notifications/initialized' },
    })
    expect(notify.status()).toBe(202)
    const list = await page.request.post('/mcp', {
      headers, data: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    expect(await list.json()).toMatchObject({ id: 2, result: { tools: [{ name: 'preview_launch' }] } })
    const call = await page.request.post('/mcp', {
      headers,
      data: {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'preview_launch', arguments: { intro: 'A synthetic fixture description.' } },
      },
    })
    const response = await call.json()
    expect(response).toMatchObject({ id: 3, result: {
      structuredContent: { mode: 'demo', assets: expect.arrayContaining([{ asset: 'bundle', path: '/api/assets/bundle' }]) },
    } })
    expect(JSON.stringify(response)).not.toContain('A synthetic fixture description.')
    const asset = await page.request.get('/api/assets/bundle')
    expect(await asset.body()).toEqual(await readFile('public/sample/launch-kit.zip'))
  })

  test('keeps the preview usable without sending events through an unrelated existing tracker', async ({ page }) => {
    await captureEvents(page)
    await page.addInitScript(() => {
      window.studioTestEvents = []
      window.a7s = (...args) => { window.studioTestEvents?.push(args) }
    })
    await login(page)
    await createSample(page, 'An isolated sample with a separate tracker stub.')
    const [download] = await Promise.all([
      page.waitForEvent('download'), page.getByRole('button', { name: english.bundle }).click(),
    ])
    expect(await download.failure()).toBeNull()
    await expect(page.getByText(english.downloaded)).toBeVisible()
    await expect(page.locator('script[data-starter-a7s]')).toHaveCount(0)
    expect(await page.evaluate(() => window.studioTestEvents)).toEqual([])
  })

  const sample = ['demo_sample_ready', { mode: 'demo', feature: 'launch-assistant' }]
  const bundleEvent = ['asset_download_success', { mode: 'demo', asset: 'bundle' }]

  function events(page: Page) {
    return page.evaluate(() => window.studioTestEvents ?? [])
  }

  function unexpectedRequests(page: Page) {
    const unexpected: string[] = []
    page.on('request', request => {
      if (!request.url().startsWith('http://127.0.0.1:') && request.url() !== 'https://a7s.ai/js/a7s.js') {
        unexpected.push(request.url())
      }
    })
    return unexpected
  }

  test('plays the preview film and downloads the standalone assets', async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await captureEvents(page)
    const unexpected = unexpectedRequests(page)
    await login(page)
    await createSample(page, 'A quiet focus timer for deep work.')
    const video = page.locator('video')
    await video.evaluate(async element => {
      const media = element as HTMLVideoElement
      media.muted = true
      await media.play()
    })
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0.3)
    expect(await video.evaluate(element => (element as HTMLVideoElement).duration)).toBeCloseTo(30, 2)
    expect(await video.locator('track[kind="captions"]').count()).toBe(1)
    await video.evaluate(async element => {
      const media = element as HTMLVideoElement
      media.pause()
      const seeked = new Promise<void>(resolve => media.addEventListener('seeked', () => resolve(), { once: true }))
      media.currentTime = 1.2
      await seeked
    })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: info.outputPath('desktop.png'), fullPage: true })

    for (const name of [english.copy, english.image, english.voice, english.captions, english.film, english.clean]) {
      const [file] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('button', { name: english.download + ' ' + name, exact: true }).click(),
      ])
      expect(await file.failure()).toBeNull()
    }
    expect(unexpected).toEqual([])
  })

  test('records no events for failed or canceled actions and allows a retry', async ({ page }) => {
    await captureEvents(page)
    const unexpected = unexpectedRequests(page)
    await login(page)
    await page.route('**/api/generate', route => route.fulfill({ status: 503 }), { times: 1 })
    await page.getByLabel(english.brief).fill('Synthetic failed preview.')
    await page.getByRole('button', { name: english.generate }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    expect(await events(page)).toEqual([])
    await createSample(page, 'A quiet focus timer for deep work.')
    const bundleButton = page.getByRole('button', { name: english.bundle })
    await page.route('**/api/assets/bundle', route => route.fulfill({ status: 503 }), { times: 1 })
    await bundleButton.click()
    await expect(page.getByRole('alert')).toHaveText(english.downloadError)
    expect(await events(page)).toEqual([sample])
    let finishRequest: () => void = () => {}
    const hold = new Promise<void>(resolve => { finishRequest = resolve })
    await page.route('**/api/assets/bundle', async route => {
      await hold
      await route.abort().catch(() => {})
    }, { times: 1 })
    try {
      await bundleButton.click()
      for (const [locale, strings] of Object.entries(translations)) {
        await page.locator('select').selectOption(locale)
        await expect(page.getByRole('status').filter({ hasText: strings.downloading })).toBeVisible()
        await expect(page.getByRole('button', { name: strings.bundle })).toBeDisabled()
      }
      await page.locator('select').selectOption('en')
      await page.getByRole('button', { name: english.cancelDownload }).click()
    } finally { finishRequest() }
    await expect(page.getByText(english.downloadCanceled)).toBeVisible()
    await expect(bundleButton).toBeEnabled()
    expect(await events(page)).toEqual([sample])
    const [download] = await Promise.all([page.waitForEvent('download'), bundleButton.click()])
    expect(await download.failure()).toBeNull()
    expect(await events(page)).toEqual([sample, bundleEvent])
    expect(unexpected).toEqual([])
  })

  test('counts successful exports by preview and does not replay events on reload', async ({ page }, info) => {
    await captureEvents(page)
    const unexpected = unexpectedRequests(page)
    await login(page)
    await createSample(page, 'A quiet focus timer for deep work.')
    const bundleButton = page.getByRole('button', { name: english.bundle })
    for (const pass of [0, 1]) {
      const [download] = await Promise.all([page.waitForEvent('download'), bundleButton.click()])
      expect(download.suggestedFilename()).toBe('launch-kit.zip')
      const path = info.outputPath('launch-kit-' + pass + '.zip')
      await download.saveAs(path)
      expect(await readFile(path)).toEqual(await readFile('public/sample/launch-kit.zip'))
      await expect(page.getByText(english.downloaded)).toBeVisible()
    }
    expect(await events(page)).toEqual([sample, bundleEvent])
    await createSample(page, 'An alternative brief with the same sample output.')
    const [again] = await Promise.all([page.waitForEvent('download'), bundleButton.click()])
    expect(await again.failure()).toBeNull()
    expect((await events(page)).filter(event => event[0] === 'demo_sample_ready')).toEqual([sample, sample])
    expect((await events(page)).filter(event => (event[1] as { asset: string }).asset === 'bundle')).toHaveLength(2)
    await page.reload()
    await expect(page.locator('script[data-starter-a7s]')).toHaveCount(1)
    expect(await events(page)).toEqual([])
    expect(unexpected).toEqual([])
  })

  test('uses each independent module and all eight interface languages', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.route('**/api/config', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), analytics: null } })
    })
    await login(page)
    for (const [locale, strings] of Object.entries(translations)) {
      await page.locator('select').selectOption(locale)
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      await expect(page.getByRole('heading', { level: 1 })).toContainText(strings.title)
      await expect(page.getByLabel(strings.brief)).toBeVisible()
      await expect(page.getByRole('button', { name: strings.generate })).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
      const nav = page.getByRole('navigation', { name: strings.examples })
      await expect(nav.getByRole('button')).toHaveCount(5)
      expect(await nav.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      await nav.getByRole('button', { name: strings.agent }).click()
      await expect(nav.getByRole('button', { name: strings.agent, pressed: true })).toBeVisible()
      await nav.getByRole('button', { name: strings.workspace }).click()
    }
    await page.locator('select').selectOption('en')
    for (const name of [english.image, english.video, english.voice, english.agent]) {
      await page.getByRole('button', { name, exact: true, pressed: false }).click()
      await createSample(page, 'A short deterministic fixture brief.')
      await expect(page.getByRole('button', { name: english.bundle })).toHaveCount(0)
      await expect(page.getByRole('button', { name: english.clear })).toBeVisible()
    }
    await page.getByRole('button', { name: english.workspace, exact: true, pressed: false }).click()
    await page.locator('select').selectOption('zh')
    await createSample(page, chinese.samplePrompt, chinese)
    if (official) {
      await expect(page.getByRole('button', { name: chinese.bundle })).toBeVisible()
      await expect(page.getByRole('button', { name: chinese.skip })).toHaveCount(0)
      await expect(page.locator('a[href^="/starter-owner"]')).toHaveCount(0)
      return
    }
    // A7s 引导入口已从前端隐藏（SHOW_A7S_LINKS=false）：分析卡片不再出现，
    // 但 /starter-owner 页面本身仍可达 —— 这里直接导航过去验证它没坏。
    await expect(page.getByRole('heading', { name: chinese.analytics + ' ' + chinese.optional })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('mobile-zh.png'), fullPage: true })
    await expect(page.getByRole('button', { name: chinese.skip })).toHaveCount(0)
    await expect(page.getByRole('button', { name: chinese.bundle })).toBeVisible()
    await expect(page.locator('script[data-starter-a7s]')).toHaveCount(0)
    await page.reload()
    await createSample(page, chinese.samplePrompt, chinese)
    await expect(page.getByRole('button', { name: chinese.skip })).toHaveCount(0)
    await expect(page.locator('script[data-starter-a7s]')).toHaveCount(0)
    await page.goto('/starter-owner?lang=zh')
    await expect(page.getByRole('heading', { name: 'A7s.ai 接入管理' })).toBeVisible()
    await expect(page.locator('script[data-starter-a7s]')).toHaveCount(0)
  })

  test('renders and copies the Agent instructions in place and opens the public Markdown', async ({ page }) => {
    await captureEvents(page)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await login(page)
    await page.locator('select').selectOption('zh')
    await page.getByRole('button', { name: chinese.agent, exact: true }).click()
    await createSample(page, chinese.samplePrompt, chinese)
    await expect(page.getByText(chinese.sample, { exact: true })).toBeVisible()
    await page.getByText(chinese.agentDocs, { exact: true }).click()
    await expect(page.getByText(/Use a cookie jar/)).toBeVisible()
    await page.getByRole('button', { name: chinese.copyGuide }).click()
    await expect(page.getByText(chinese.copied)).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('POST /api/generate')
    expect(new URL(page.url()).pathname).toBe('/')
    const [response] = await Promise.all([
      page.waitForResponse(request => new URL(request.url()).pathname === '/agent.md'),
      page.getByRole('link', { name: /agent\.md/ }).click(),
    ])
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toMatch(/^text\/plain/)
    await expect(page.locator('body')).toContainText('# 分镜工坊 Demo')
  })
})
