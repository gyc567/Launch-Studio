import { expect, type Page } from '@playwright/test'
import site from '../site.config.json' with { type: 'json' }
import { test } from './fixtures'

const official = 'officialDemo' in site && site.officialDemo === true

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  return { waiting, release }
}

async function deferClient(page: Page) {
  const scripts = gate()
  const config = gate()
  const requested = gate()
  const hydrated = gate()
  await page.route('**/*', async route => {
    if (route.request().resourceType() === 'script') {
      requested.release()
      await scripts.waiting
    }
    await route.fallback()
  })
  await page.route('**/api/config', async route => {
    hydrated.release()
    await config.waiting
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), analytics: null } })
  })
  return { scripts, config, requested, hydrated }
}

test('negotiates each home document independently and honors explicit locale', async ({ request }) => {
  for (const [path, header, expected] of [
    ['/', 'en;q=0.3, zh-CN;q=0.9', 'zh'],
    ['/', 'fr;q=0, en-US', 'en'],
    ['/?lang=ja', 'zh-CN', 'ja'],
    ['/?lang=invalid', 'ko-KR', 'ko'],
  ]) {
    const response = await request.get(path, { headers: { 'Accept-Language': header } })
    expect(response.ok()).toBe(true)
    expect(response.headers()['cache-control']).toContain('no-store')
    expect(response.headers().vary.toLowerCase()).toContain('accept-language')
    expect(await response.text()).toContain('<html lang="' + expected + '"')
  }
})

test.describe('first input on a slow connection', () => {
  test.skip(!official, 'The wish composer is opt-in.')
  test.use({ locale: 'zh-CN' })

  for (const method of ['typing', 'paste', 'composition', 'clear']) {
    test('keeps ' + method + ' before hydration, through locale changes and a delayed config', async ({ page, context }, info) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'])
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      page.on('console', message => {
        if (/hydra(t|tion)|did not match|server rendered HTML|uncontrolled (input|textarea)/i.test(message.text())) {
          errors.push(message.text())
        }
      })
      const { scripts, config, requested, hydrated } = await deferClient(page)
      const field = page.locator('.wish textarea')
      const copy = page.locator('.wish .primary')
      const input = '  设计一本旅行手账\n保留原文 🌙  '
      const session = await context.newCDPSession(page)
      try {
        await page.goto('/', { waitUntil: 'commit' })
        await requested.waiting
        await expect(field).toBeEditable()
        await expect(copy).toBeDisabled()
        await expect(page.locator('html')).toHaveAttribute('lang', 'zh')
        await expect(page.locator('h1')).toContainText('许愿式编程')
        await field.focus()
        if (method === 'paste') {
          await page.evaluate(value => navigator.clipboard.writeText(value), input)
          await page.keyboard.press('ControlOrMeta+v')
        } else if (method === 'composition') {
          await session.send('Input.imeSetComposition', { text: '旅行', selectionStart: 2, selectionEnd: 2 })
        } else {
          await page.keyboard.type('Draft')
          await field.fill(method === 'clear' ? '' : input)
          if (method === 'clear') await field.blur()
        }
        const before = method === 'clear' ? '' : method === 'composition' ? '旅行' : input
        expect(await field.inputValue()).toBe(before)
        if (method === 'typing') await page.screenshot({ path: info.outputPath('before-hydration.png'), caret: 'initial' })
        scripts.release()
        await hydrated.waiting
        expect(await field.inputValue()).toBe(before)
        if (method === 'composition') await session.send('Input.insertText', { text: input })
        const value = method === 'clear' ? '' : input
        expect(await field.inputValue()).toBe(value)
        await page.locator('select').selectOption('en')
        await expect(page.locator('html')).toHaveAttribute('lang', 'en')
        expect(await field.inputValue()).toBe(value)
        const response = page.waitForResponse('**/api/config')
        config.release()
        await response
        await page.locator('select').selectOption('zh')
        await expect(page.locator('html')).toHaveAttribute('lang', 'zh')
        expect(await field.inputValue()).toBe(value)
        if (value) {
          await copy.click()
          await expect(page.locator('.copy-state')).not.toBeEmpty()
          const command = await page.evaluate(() => navigator.clipboard.readText())
          expect(command).toContain('https://builder.a7s.ai/start.md')
          expect(command).toContain('「' + value + '」')
        } else {
          await expect(copy).toBeDisabled()
        }
        expect(errors).toEqual([])
      } finally {
        scripts.release()
        config.release()
        await session.detach()
      }
    })
  }
})
