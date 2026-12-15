import { expect } from '@playwright/test'
import { test } from './fixtures'
import site from '../site.config.json' with { type: 'json' }
import { existsSync } from 'node:fs'
import type { MediaView } from '../src/media/contracts'

const enabled = existsSync(new URL('../src/features/installed/media.ts', import.meta.url)) &&
  existsSync(new URL('../src/features/installed/launch-assistant.ts', import.meta.url))

test.skip(('officialDemo' in site && site.officialDemo === true) || !enabled, 'Live generation UI is exercised on the full media preset')

test('recovers a browser submission by key and keeps the demo separate', async ({ page }) => {
  const scope = 'current-account-scope'
  let task: MediaView | null = null
  let posts = 0
  await page.route('**/api/config', route => route.fulfill({ json: {
    access: 'local', agentGuidePublic: true, signedIn: true, protected: false,
    media: { requested: true, accountReady: true, external: true,
      services: { copy: true, image: true, video: true, tts: true, composition: true, music: true },
      units: { 'launch-assistant': 10 },
    },
  } }))
  await page.route('**/api/media/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname.endsWith('/usage')) {
      return route.fulfill({ json: { availableUnits: 30, reservedUnits: 0, settledUnits: 0 } })
    }
    if (request.method() === 'POST') {
      posts++
      const input = request.postDataJSON()
      expect(request.headers()['x-media-scope']).toBe(scope)
      expect(input).toMatchObject({ kind: 'launch-assistant', confirmUnits: 10, music: true })
      task = {
        taskId: 'test-media-task-123', taskKey: input.taskKey, kind: 'launch-assistant', mode: 'live',
        status: 'succeeded', completedSteps: 7, totalSteps: 7, units: 10,
        assets: [{ asset: 'bundle', file: 'launch-kit.zip', path: '/api/media/tasks/test-media-task-123/assets/bundle' }],
      }
      return route.abort()
    }
    const key = url.searchParams.get('taskKey')
    if (key) return key === task?.taskKey ? route.fulfill({ json: task }) : route.fulfill({ status: 404 })
    return route.fulfill({ json: { scope, tasks: task ? [task] : [] } })
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Live generation' })).toBeVisible()
  await page.getByRole('textbox', { name: 'Product description' }).fill('A calendar for the tides')
  await page.getByRole('checkbox', { name: 'Add background music' }).check()
  await page.getByRole('button', { name: 'Confirm and generate · 10 credits' }).click()
  await expect(page.getByRole('alert')).toHaveText('Submission status is unknown. Check the task list before submitting again.')
  await page.getByRole('button', { name: 'Confirm and generate · 10 credits' }).click()
  await expect(page.getByRole('textbox', { name: 'Product description' })).toHaveValue('')
  await expect(page.getByRole('link', { name: /launch-kit.zip/ })).toHaveAttribute('href',
    '/api/media/tasks/test-media-task-123/assets/bundle?download')
  expect(posts).toBe(1)
  await page.getByRole('button', { name: 'Try the sample' }).click()
  await expect(page.getByRole('heading', { name: 'Live generation' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Return to live generation' })).toBeVisible()
})

test('shows only the active account during live retries and separates localized pricing from free previews', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  let state = 'unavailable'
  await page.route('**/api/config', route => route.fulfill({ json: {
    access: 'local', signedIn: true, protected: false, analytics: null,
    media: { requested: true, accountReady: true, external: false, services: { music: false }, units: { 'launch-assistant': 9 } },
  } }))
  await page.route('**/api/media/**', async route => {
    expect(route.request().method()).toBe('GET')
    if (state === 'unavailable') return route.fulfill({ status: 503 })
    if (state === 'guest') return route.fulfill({ status: 401 })
    if (route.request().url().endsWith('/usage')) return route.fulfill({ json: {
      reservedUnits: 0, settledUnits: 0, availableUnits: state === 'personal' ? 50 : 22,
    } })
    return route.fulfill({ json: { scope: state, tasks: [] } })
  })
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
  state = 'personal'
  await page.getByRole('button', { name: 'Retry' }).click()
  const brief = page.locator('#media-brief')
  await brief.fill('Personal draft')
  for (const locale of ['en', 'zh', 'ja', 'ko', 'fr', 'de', 'es', 'pt']) {
    await page.locator('select').selectOption(locale)
    await expect(page.locator('.live-studio .primary')).toContainText('9')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  }
  await expect(brief).toHaveValue('Personal draft')
  state = 'team'
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(page.locator('.live-studio')).toContainText('22')
  await expect(brief).toBeEmpty()
  state = 'guest'
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(brief).toHaveCount(0)
  await expect(page.locator('.live-studio')).not.toContainText('22')
  await expect(page.locator('.live-studio a[href="/account?lang=pt"]')).toBeVisible()
})
