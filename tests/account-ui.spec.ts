import { existsSync } from 'node:fs'
import { expect } from '@playwright/test'
import { test } from './fixtures'
import { languageNames } from '../src/i18n'
import site from '../site.config.json' with { type: 'json' }

test.skip(('officialDemo' in site && site.officialDemo === true) || !existsSync('src/routes/account.tsx'), 'Requires a self-hosted account module.')

test('shows scoped balances, handles a read failure, and removes owner actions for a member', async ({ page }, info) => {
  const spaces = [
    { id: 'personal', kind: 'personal', role: 'owner' },
    { id: 'team', kind: 'team', role: 'member' },
  ]
  let index = 0
  let unavailable = true
  const writes: string[] = []
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/config', route => route.fulfill({
    json: { signedIn: true, access: 'local', protected: false, analytics: null, mode: 'demo' },
  }))
  await page.route('**/api/commerce/**', async route => {
    const request = route.request()
    const action = new URL(request.url()).pathname.split('/').pop()!
    const space = spaces[index]
    if (request.method() === 'POST') writes.push(action)
    if (action === 'status') return route.fulfill({ json: { status: 'local' } })
    if (action === 'account') return route.fulfill({ json: {
      ...space, accountId: space.id, accounts: spaces, scopeVersion: index, teams: true, agent: false,
    } })
    expect(request.headers()['x-account-scope']).toBe(space.id + ':' + index)
    if (action === 'switch') {
      expect(request.postDataJSON()).toEqual({ accountId: 'team' })
      index = 1
      return route.fulfill({ json: {} })
    }
    if (action === 'entitlements') return route.fulfill({ json: { units: index ? 17 : 42, features: [], subscriptions: [] } })
    if (action === 'billing') {
      if (unavailable) {
        unavailable = false
        return route.abort()
      }
      return route.fulfill({ json: { products: [], orders: [] } })
    }
    throw new Error('Unexpected account action ' + action)
  })
  await page.goto('/')
  await expect(page.locator('.wish')).toHaveCount(0)
  const nav = page.locator('#account-tools nav')
  await expect(nav).toContainText('42')
  await nav.getByRole('link').click()
  await page.getByRole('status').getByRole('button').click()
  await expect(page.locator('.commerce-balance')).toContainText('42')
  await expect(page.locator('#credits')).toBeVisible()
  for (const locale of Object.keys(languageNames)) {
    await page.locator('header select').selectOption(locale)
    await expect(page.locator('html')).toHaveAttribute('lang', locale)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  }
  await page.locator('header select').selectOption('zh')
  await page.screenshot({ path: info.outputPath('account-zh-390.png'), fullPage: true })
  await page.locator('.commerce-account-controls select').selectOption('team')
  await expect(page.locator('.commerce-balance')).toContainText('17')
  await expect(page.locator('#credits')).toHaveCount(0)
  await expect(page.locator('.commerce-balance')).not.toContainText('42')
  await page.locator('.commerce-return').click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh')
  await expect(nav).toContainText('17')
  expect(writes).toEqual(['switch'])
})
