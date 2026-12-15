import { existsSync } from 'node:fs'
import { expect } from '@playwright/test'
import site from '../site.config.json' with { type: 'json' }
import { test } from './fixtures'

const official = 'officialDemo' in site && site.officialDemo === true
const enabled = official && 'officialLaunchLink' in site && site.officialLaunchLink === true
const analytics = existsSync('src/features/installed/a7s.ts')

test('only the official opt-in exposes the fixed independent demo and local growth sample', async ({ page }) => {
  await page.route('https://a7s.ai/js/a7s.js', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.setViewportSize({ width: 390, height: 844 })
  await Promise.all([page.waitForResponse('**/api/config'), page.goto('/?lang=zh')])
  const launch = page.locator('a[href^="https://launch.a7s.ai"]')
  const growth = page.locator('.wish-links button')
  if (!enabled) {
    await expect(launch).toHaveCount(0)
    await expect(growth).toHaveCount(0)
    return
  }
  await expect(page.locator('.wish .primary')).toBeInViewport({ ratio: 1 })
  await expect(launch).toBeInViewport({ ratio: 1 })
  await page.locator('.wish textarea').fill('My local draft')
  // Inspect the navigation contract without visiting the other host.
  await expect(launch).toHaveAttribute('href', 'https://launch.a7s.ai/')
  await expect(launch).toHaveAttribute('referrerpolicy', 'no-referrer')
  await expect(launch).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(launch).toHaveAttribute('target', '_blank')
  await expect(growth).toHaveCount(analytics ? 1 : 0)
  if (!analytics) return
  await expect(growth).toBeInViewport({ ratio: 1 })
  expect((await page.request.get('/analytics-preview')).status()).toBe(403)
  await growth.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(growth).toBeFocused()
  await expect(page.locator('.wish textarea')).toHaveValue('My local draft')
  await growth.click()
  await page.locator('#access-code').fill(process.env.STUDIO_TEST_CODE!)
  await page.locator('#access-code').press('Enter')
  await expect(page.locator('#identity')).not.toBeEmpty()
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe('/analytics-preview?lang=zh')
  await expect(page.locator('a[href^="/admin"]')).toHaveCount(0)
  await page.goto('/?lang=en')
  await expect(page.locator('.wish .primary')).toBeEnabled()
  await growth.click()
  await expect(page).toHaveURL(/\/analytics-preview\?lang=en$/)
})
