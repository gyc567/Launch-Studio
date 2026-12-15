import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { test } from './fixtures'
import { labels, languages } from '../src/admin/copy'
import { panel } from '../src/admin/route'
import { readReport } from '../src/admin/report'
import { host, registration, statsDouble } from './admin-stats'

test.skip(!existsSync('src/features/installed/a7s.ts'), 'Only with the a7S module')
const code = process.env.STUDIO_TEST_CODE!
const directory = process.env.ANALYTICS_SCREENSHOTS

async function shot(page: Page, name: string) {
  if (!directory) return
  await page.screenshot({ path: join(directory, name + '.png'), fullPage:!['connect', 'setup-task'].includes(name) })
}

test('demo login opens only the offline preview on the real local Worker', async ({ page, context }) => {
  expect((await page.goto('/analytics-preview'))?.status()).toBe(403)
  const login = await page.request.post('/api/session', { data:{ code } })
  expect(login.ok()).toBeTruthy()
  const config = await (await page.request.get('/api/config')).json()
  expect(config.signedIn).toBe(true)
  expect(config.canAdmin).toBeUndefined()
  expect((await page.goto('/admin?lang=zh'))?.status()).toBe(403)
  await shot(page,'denied')
  expect((await page.request.get('/api/admin/analytics?days=7')).status()).toBe(403)
  const network: string[] = []
  page.on('request', r => { if (['xhr','fetch'].includes(r.resourceType())) network.push(r.url()) })
  await context.addInitScript(() => {
    let text = ''
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { text = value },
      readText: async () => text,
    } })
  })
  await page.setViewportSize({ width:1440, height:940 })
  const response = await page.goto('/analytics-preview?lang=en')
  expect(response?.headers()['content-security-policy']).toContain("connect-src 'none'")
  await expect(page.locator('#identity')).toHaveText(labels('en').example)
  await shot(page,'desktop')
  await page.locator('[data-days="14"]').press('Enter')
  await page.locator('[data-metric="pageviews"]').press('Space')
  const cursor = page.locator('#cursor')
  await cursor.press('Home')
  await expect(cursor).toHaveValue('0')
  await cursor.press('ArrowRight')
  await expect(cursor).toHaveValue('1')
  await page.locator('button[data-item="search"]').press('Enter')
  await expect(page.locator('.details')).toContainText('Top entry')
  await page.locator('button[data-sort=pageviews]').click()
  for (const key of ['country','page','device','channel']) {
    await page.locator('[data-dim=' + key + ']').click()
    await expect(page.locator('button[data-item]').first()).toBeVisible()
  }
  await page.locator('[data-do=copy]').click()
  const task = await page.evaluate(() => navigator.clipboard.readText())
  expect(task).toContain(labels('en').example)
  expect(task).toContain('Top entry')
  expect(task).toContain(labels('en').draft)
  expect(task).toContain('1.98 files versus 6.65')
  expect(task).toContain('70% fewer')
  expect(task).toContain('home page')
  await page.locator('header [data-do=theme]').click()
  await shot(page,'dark')
  await page.locator('header [data-do=connect]').click()
  await expect(page.locator('dialog')).toContainText('A7S_STATS_API_KEY')
  const hostInput = page.locator('#setupHost')
  const prepare = page.locator('[data-do=prepare]')
  await expect(hostInput).toHaveValue('')
  for (const invalid of ['https://example.com/?key=omit', 'person@example.com','127.0.0.1','localhost','a7s_invalid']) {
    await hostInput.fill(invalid)
    await prepare.click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(task)
  }
  await hostInput.fill('Studio.Example.org')
  await prepare.press('Enter')
  await expect(page.locator('#setupNotice')).toHaveText(labels('en').copied)
  const setupTask = await page.evaluate(() => navigator.clipboard.readText())
  expect(setupTask).toContain('analytics.domain = studio.example.org')
  expect(setupTask).toContain('A7S_OWNER_EMAIL, A7S_STATS_API_KEY')
  expect(setupTask).toContain('pnpm typecheck')
  expect(setupTask).not.toMatch(/(omit|127\.0\.0\.1|a7s_invalid|A7S_\w+\s*=|Bearer)/)
  await shot(page,'setup-task')
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).not.toBeVisible()
  await page.locator('#locale').selectOption('zh')
  await expect(page.locator('h1')).toHaveText(labels('zh').title)
  await page.locator('[data-days="30"]').click()
  await expect(cursor).toHaveAttribute('max','29')
  await shot(page,'desktop-zh')
  await page.setViewportSize({ width:390,height:844 })
  for (const lang of Object.keys(languages) as (keyof typeof languages)[]) {
    await page.goto('/analytics-preview?lang=' + lang)
    await expect(page.locator('h1')).toHaveText(labels(lang).title)
    await expect(page.locator('body')).not.toContainText('undefined')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await page.locator('header [data-do=menu]').click()
    await expect(page.locator('nav')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('nav')).not.toBeVisible()
    await page.locator('header [data-do=connect]').click()
    await hostInput.fill('studio.example.org')
    if (lang === 'zh') await shot(page,'connect')
    await prepare.click()
    await expect(page.locator('#setupNotice')).toHaveText(labels(lang).copied)
    const prompt = await page.evaluate(() => navigator.clipboard.readText())
    expect(prompt).toContain(labels(lang).prepare.replace('{host}','studio.example.org'))
    await page.getByRole('button', {name:labels(lang).skip,exact:true}).click()
    await expect(page.locator('dialog')).not.toBeVisible()
    await shot(page,'mobile-' + lang)
    await page.locator('button[data-item="search"]').click()
    await expect(page.locator('.details')).toContainText(labels(lang).entry)
    await page.locator('[data-do=copy]').click()
    await expect(page.locator('#notice')).toHaveText(labels(lang).copied)
    const review = await page.evaluate(() => navigator.clipboard.readText())
    expect(review).toContain(labels(lang).home)
    expect(review).not.toMatch(/\{[a-z]+\}/)
  }
  expect(network).toEqual([])
})

test('owner shell handles real adapter results with local responses', async ({ page }) => {
  const css = readFileSync('src/admin/panel.css','utf8')
  const client = readFileSync('src/admin/client.js','utf8')
  // The real Worker declines unconfigured identities. This route only renders
  // the isolated owner shell. Signed requests are tested in scripts/admin.test.mjs.
  await page.route('**/admin?lang=*', async route => {
    const res = panel(new URL(route.request().url()), 'owner', css, client)
    await route.fulfill({ headers:Object.fromEntries(res.headers), body:await res.text() })
  })
  let variant = 'setup', reads = 0
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/admin/analytics?*', async route => {
    reads++
    const days = Number(new URL(route.request().url()).searchParams.get('days'))
    const result = await readReport({ A7S_DOMAIN:host, A7S_SITE_ID:registration.id,
      A7S_STATS_API_KEY:variant === 'setup' ? '' : crypto.randomUUID() }, days, statsDouble(variant), new Date('2026-06-30T17:00Z'))
    if (variant === 'loading') await waiting
    await route.fulfill({json:result})
  })
  await page.setViewportSize({width:1440,height:940})
  await page.goto('/admin?lang=zh')
  await expect(page.locator('.intro')).toContainText(labels('zh').setup)
  await shot(page,'setup')
  await page.locator('.intro .primary').click()
  await expect(page.locator('#identity')).toHaveText(labels('zh').example)
  expect(reads).toBe(1)
  variant = 'loading'
  await page.locator('[data-do=toggle]').click()
  await expect(page.locator('#status')).toHaveText(labels('zh').loading)
  await shot(page,'loading')
  release()
  await expect(page.locator('#dates')).toContainText(registration.timezone)
  await expect(page.locator('#app')).not.toContainText('forbidden')
  await expect(page.locator('.metrics')).toContainText('84')
  await shot(page,'owner-mock')
  await page.setViewportSize({width:390,height:844})
  await page.locator('[data-days="14"]').click()
  await expect(page.locator('.metrics')).toContainText('168')
  await shot(page,'owner-mobile-mock')
  await page.setViewportSize({width:1440,height:940})
  for (const [state,key] of [['empty','empty'],['deliveriesOnly','checkSample'],['partial','partial'],['daily','daily'],['401','credential'],['403','scope'],['429','limited']]) {
    variant = state
    await page.reload()
    await expect(page.locator('#workspace')).toContainText(labels('zh')[key])
    await expect(page.locator('#identity')).not.toHaveText(labels('zh').example)
    await shot(page,state)
    if (state === '429') {
      const calls = reads
      await page.locator('[data-do=refresh]').click()
      await expect(page.locator('#status')).toContainText(labels('zh').limited)
      expect(reads).toBe(calls)
    }
  }
})

test('opens the sample from the studio and returns in the selected language without owner access', async ({ page }, info) => {
  test.skip(!existsSync('src/features/installed/launch-assistant.ts'), 'Requires the studio module')
  await page.route('https://a7s.ai/js/a7s.js', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?lang=zh#studio')
  await expect(page.locator('a[href^="/admin"], a[href^="/analytics-preview"]')).toHaveCount(0)
  await page.locator('#access-code').fill(code)
  await page.locator('#access-code').press('Enter')
  await expect(page.locator('#brief')).toBeVisible()
  await page.locator('.mobile-menu').press('Enter')
  await page.getByRole('dialog').locator('a[href="/analytics-preview?lang=zh"]').click()
  await expect(page.locator('#identity')).toHaveText(labels('zh').example)
  await page.screenshot({ path: info.outputPath('growth-zh-390.png') })
  await page.locator('header [data-do=connect]').click()
  await expect(page.locator('a[href^="/admin"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.locator('#locale').selectOption('ja')
  await expect(page.locator('h1')).toHaveText(labels('ja').title)
  await page.locator('header [data-do=menu]').click()
  await page.locator('nav a[href="/?lang=ja#studio"]').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja')
  await expect(page.locator('#brief')).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.locator('a[href^="/admin"]')).toHaveCount(0)
  await page.locator('a[href="/analytics-preview?lang=ja"]').click()
  await expect(page.locator('#identity')).toHaveText(labels('ja').example)
  await page.locator('#locale').selectOption('en')
  await expect(page.locator('h1')).toHaveText(labels('en').title)
  await page.screenshot({ path: info.outputPath('growth-en-1440.png') })
  await page.locator('nav a[href="/?lang=en#studio"]').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('#brief')).toBeVisible()
  expect((await page.request.get('/admin')).status()).toBe(403)
  expect((await page.request.get('/api/admin/analytics')).status()).toBe(403)
})
