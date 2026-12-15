import { existsSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { fixtureOrigin } from './fixture-ready'
import { languageNames, type Locale } from '../src/i18n'
import { ownerCopy } from '../src/media/owner-copy'
import site from '../site.config.json' with { type: 'json' }

const official = 'officialDemo' in site && site.officialDemo === true
test.skip(!existsSync(new URL('../src/routes/media.tsx', import.meta.url)) ||
  !existsSync(new URL('../src/features/installed/launch-assistant.ts', import.meta.url)), 'Install the full media preset')

test('the protected official fixture keeps both injected provider bindings in demo', async ({ request }) => {
  const origin = fixtureOrigin()
  const signed = await request.post(origin + '/api/session', { data: { code: process.env.STUDIO_TEST_CODE } })
  expect(signed.ok()).toBe(true)
  const locked = await request.post(origin + '/api/media/owner-session', {
    headers: { Origin: origin }, data: { code: 'a'.repeat(64) },
  })
  expect(locked.status()).toBe(404)
  const response = await request.post(origin + '/api/generate', { data: { kind: 'launch-assistant', intro: 'Demo fixture' } })
  expect(response.ok()).toBe(true)
  expect(await response.json()).toMatchObject({ mode: 'demo' })
})

test('the owner sees a private login and explicitly confirms spending before submitting', async ({ page }) => {
  test.skip(official, 'The owner studio is available only on the self-hosted preset')
  const origin = fixtureOrigin()
  const code = '9'.repeat(64)
  let authenticated = false
  let posted = 0
  let accepted = false
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/api/config') {
      return route.fulfill({ json: { signedIn: true, mode: 'demo', media: { requested: true, ownerFirstRun: true,
        accountReady: true, external: false, units: { 'launch-assistant': 1 }, services: { music: true } } } })
    }
    if (url.pathname === '/api/media/owner-session') {
      expect(request.postDataJSON()).toEqual({ code })
      authenticated = true
      return route.fulfill({ status: 204 })
    }
    if (url.pathname === '/api/media/tasks' && request.method() === 'POST') {
      expect(authenticated).toBe(true)
      expect(request.postDataJSON()).toMatchObject({ confirmOwnerSpend: true, intro: 'A timer for focus' })
      expect(request.postDataJSON()).not.toHaveProperty('confirmUnits')
      posted++
      accepted = true
      return route.fulfill({ status: 202, json: { status: 'queued' } })
    }
    if (url.pathname === '/api/media/tasks') {
      if (!authenticated) return route.fulfill({ status: 401 })
      if (url.searchParams.has('taskKey')) return route.fulfill({ status: 404 })
      return route.fulfill({ json: { scope: 'fixture-owner-scope', tasks: accepted ? [{ taskKey: 'fixture-task',
        taskId: 'fixture-job', kind: 'launch-assistant', status: 'succeeded',
        assets: [{ asset: 'bundle', file: 'launch-kit.zip', path: '/api/media/tasks/fixture-job/assets/bundle' }],
      }] : [] } })
    }
    if (url.pathname === '/api/media/usage') return route.fulfill({ json: { settledUnits: posted, reservedUnits: 0 } })
    return route.continue()
  })

  await page.goto(origin + '/?sample=1&lang=zh')
  const ownerEntry = page.getByRole('link', { name: '站主工作室' })
  await expect(ownerEntry).toBeVisible()
  await ownerEntry.click()
  await expect(page.getByRole('heading', { name: '站主工作室' })).toBeVisible()
  await page.getByLabel('一次性站主码').fill(code)
  await page.getByRole('button', { name: '解锁工作室' }).click()
  await page.getByLabel('产品介绍').fill('A timer for focus')
  await expect(page.getByText(/预计约 0.40 美元/)).toBeVisible()
  await expect(page.getByRole('button', { name: '生成真实短片' })).toBeDisabled()
  await page.getByRole('checkbox', { name: /我确认本次任务/ }).check()
  await page.getByRole('button', { name: '生成真实短片' }).click()
  await expect(page.getByRole('link', { name: /launch-kit\.zip/ })).toBeVisible()
  expect(posted).toBe(1)
  await expect(page.getByRole('checkbox', { name: /我确认本次任务/ })).not.toBeChecked()
  for (const locale of Object.keys(languageNames) as Locale[]) {
    await page.locator('select').selectOption(locale)
    const words = ownerCopy(locale)
    await expect(page.getByRole('heading', { name: words.title })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: words.allow })).not.toBeChecked()
  }
})
