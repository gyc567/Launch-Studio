import { readFileSync } from 'node:fs'
import { expect } from '@playwright/test'
import { fixture, seedIdentity } from '../commerce/tests/fixture.ts'
import { createTeam } from '../src/commerce/accounts.ts'
import { digest, token } from '../src/commerce/db.ts'
import { commerce } from '../src/commerce/worker.ts'
import { locales } from '../src/commerce/messages.ts'
import { resourceCopy } from '../src/commerce/resource-copy.ts'
import { test } from './fixtures'
import site from '../site.config.json' with { type: 'json' }

test.skip('officialDemo' in site && site.officialDemo === true, 'Self-hosted accounts only.')

test('private files and one-time keys follow the active session across tabs', async ({ page, baseURL }, info) => {
  test.setTimeout(90_000)
  const { sqlite, db, env } = fixture()
  sqlite.exec(readFileSync('commerce/migrations/0005_resources.sql', 'utf8'))
  sqlite.exec(readFileSync('media/migrations/0001_media_jobs.sql', 'utf8'))
  sqlite.prepare('UPDATE starter_environment SET origin = ?').run(baseURL!)
  const { context, cookie } = await seedIdentity(sqlite, 'local')
  const team = await createTeam(db, context, token())
  const task = crypto.randomUUID(), job = crypto.randomUUID()
  const key = 'media/' + await digest(context.accountId) + '/' + job + '/3/copy.txt'
  sqlite.prepare(`INSERT INTO starter_tasks (id, account_id, actor, task_key, input_hash, units, state, created)
    VALUES (?, ?, ?, 'offline-output', 'input', 0, 'spent', unixepoch())`).run(task, context.accountId, context.userId)
  sqlite.prepare(`INSERT INTO starter_media_jobs (id, task_id, account_id, task_key, input_hash, status, units, details, next_at, created_at)
    VALUES (?, ?, ?, 'offline-output', 'input', 'succeeded', 1, ?, 0, ?)`)
    .run(job, task, context.accountId, JSON.stringify({ files: { copy: key } }), Date.now())
  const bucket = {
    async get(name: string) { return name === key ? { body: new Response('test').body!, size: 4 } : null },
    async delete() {},
  }
  const [name, value] = cookie.split('=')
  await page.context().addCookies([{ name, value, url: baseURL!, httpOnly: true }])
  let fail = false
  let scoped = 0
  await page.context().route('**/api/commerce/**', async route => {
    const browser = route.request()
    const request = new Request(browser.url(), { method: browser.method(), headers: await browser.allHeaders(), body: browser.postData() })
    if (/\/(files|keys)\b/.test(new URL(request.url).pathname)) {
      expect(request.headers.has('X-Account-Scope') && request.headers.has('X-Account-Session')).toBe(true)
      scoped++
      if (fail) {
        fail = false
        return route.fulfill({ status: 503, json: { error: 'commerce_retry' } })
      }
    }
    const response = await commerce(request, { ...env, COMMERCE_ORIGIN: baseURL, MEDIA_BUCKET: bucket })
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) })
  })
  await page.goto('/account?lang=en#files')
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 })
    for (const lang of locales) {
      await page.locator('header select').selectOption(lang)
      const t = resourceCopy(lang)
      await expect(page.locator('#files h2')).toHaveText(t.files)
      await expect(page.locator('#keys h2')).toHaveText(t.keys)
      await expect(page.locator('#files li')).toHaveCount(1)
      await expect(page.locator('#keys [role=status]')).toHaveText(t.empty)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    }
  }
  await page.locator('header select').selectOption('en')
  await page.locator('#files select').selectOption('image')
  await expect(page.locator('#files [role=status]')).toHaveText(resourceCopy('en').empty)
  fail = true
  await page.locator('#files select').selectOption('copy')
  await page.locator('#files [role=status] button').press('Enter')
  const download = page.waitForEvent('download')
  await page.locator('#files li button').first().click()
  expect((await download).suggestedFilename()).toBe('launch-copy.txt')
  await page.locator('#files li button').last().press('Enter')
  await expect(page.locator('#files dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('#files dialog')).toBeHidden()
  const second = await page.context().newPage()
  await second.goto('/account?lang=en#keys')
  await expect(second.locator('#keys input')).toBeEditable()
  await page.locator('#keys input').fill('Notebook')
  await page.locator('#keys input').press('Enter')
  await expect(page.locator('#keys dialog')).toBeVisible()
  expect(await page.locator('#keys output').evaluate(e => e.textContent?.length)).toBe(64)
  const switcher = '.commerce-account-controls select'
  await second.locator(switcher).selectOption(team)
  await expect(page.locator(switcher)).toHaveValue(team)
  await expect(page.locator('#keys output, #keys li, #files li')).toHaveCount(0)
  await expect(page.locator('#keys input')).toHaveValue('')
  await second.locator(switcher).selectOption(context.accountId)
  await expect(page.locator('#keys li')).toContainText('Notebook')
  await expect(page.locator('#keys output')).toHaveCount(0)
  await page.locator('#keys li button').press('Enter')
  await page.locator('#keys dialog button').last().click()
  await expect(page.locator('#keys li')).toContainText('Revoked')
  await page.locator('#keys').screenshot({ path: info.outputPath('revoked-mobile.png') })
  await second.locator('.commerce-account-controls button').click()
  await expect(page.locator('input[type=email]')).toBeVisible()
  await expect(page.locator('#keys, #files')).toHaveCount(0)
  expect(scoped).toBeGreaterThan(4)
  await second.close()
})
