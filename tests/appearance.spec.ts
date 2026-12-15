import { existsSync } from 'node:fs'
import { expect } from '@playwright/test'
import site from '../site.config.json' with { type: 'json' }
import { translations } from '../src/i18n'
import { test } from './fixtures'

const official = 'officialDemo' in site && site.officialDemo === true
const role = official ? 'official' : 'product'
const dark = 'rgb(20, 19, 17)'
const light = 'rgb(250, 248, 243)'
const surface = 'rgb(35, 33, 29)'

for (const lang of ['zh', 'en'] as const) {
  for (const width of [1440, 390]) {
    test(role + ' follows system appearance in ' + lang + ' at ' + width, async ({ page }, info) => {
      test.skip(!existsSync('src/features/installed/launch-assistant.ts'), 'Requires the launch assistant.')
      const text = translations[lang]
      const shot = (name: string, fullPage = false) => page.screenshot({
        path: info.outputPath([role, name, lang, width].join('-') + '.png'), fullPage,
      })
      const root = page.locator('html')
      const action = page.locator('.composer .primary')
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.route('https://a7s.ai/js/a7s.js', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
      await page.addInitScript(value => localStorage.setItem('starter.language', value), lang === 'zh' ? 'en' : 'zh')
      await Promise.all([page.waitForResponse('**/api/config'), page.goto('/?lang=' + lang)])
      await expect(root).toHaveAttribute('lang', lang)
      await expect(root).toHaveCSS('background-color', dark)
      if (official) {
        await expect(page.locator('.brand')).toHaveText('a7S Builder')
        await expect(page).toHaveTitle('a7S Builder')
        await expect(action).toBeEnabled()
        await expect(page.locator('.wish')).toHaveCSS('background-color', surface)
        await expect(action).toHaveCSS('color', dark)
        await expect(action).toBeInViewport({ ratio: 1 })
        await shot('wish-dark')
        const idea = page.locator('.wish textarea')
        const sample = await idea.inputValue()
        expect(sample.length).toBeGreaterThan(10)
        await page.emulateMedia({ colorScheme: 'light' })
        await expect(root).toHaveCSS('background-color', light)
        await expect(idea).toHaveValue(sample)
        await shot('wish-light')
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.locator('.try-tool').click()
      } else {
        await expect(page.locator('.wish, .start-links')).toHaveCount(0)
      }
      const login = page.locator('.login-panel')
      await expect(login).toHaveCSS('background-color', surface)
      await expect(page.getByLabel(text.code)).toBeVisible()
      await shot('login-dark')
      await page.getByLabel(text.code).fill(process.env.STUDIO_TEST_CODE!)
      await login.getByRole('button', { name: text.login }).click()
      await expect(page.getByLabel(text.brief)).toBeVisible()
      await expect(page.locator('.composer')).toHaveCSS('background-color', surface)
      await expect(action).toBeDisabled()
      await page.getByRole('button', { name: text.useExample }).click()
      await expect(action).toBeEnabled()
      await expect(action).toHaveCSS('color', dark)
      await shot('studio-dark')
      await page.emulateMedia({ colorScheme: 'light' })
      await expect(root).toHaveCSS('background-color', light)
      await expect(action).toHaveCSS('background-color', 'rgb(29, 28, 26)')
      await expect(page.getByLabel(text.brief)).toHaveValue(text.samplePrompt)
      await shot('studio-light')
      await page.emulateMedia({ colorScheme: 'dark' })
      await action.click()
      await expect(page.locator('.result')).toHaveCSS('background-color', surface)
      await expect.poll(() => page.locator('video').evaluate(v => (v as HTMLVideoElement).duration)).toBeCloseTo(15, 2)
      await expect(page.getByRole('button', { name: text.bundle })).toBeEnabled()
      expect(await root.evaluate(el => el.scrollWidth)).toBe(width)
      await page.evaluate(() => window.scrollTo(0, 0))
      await shot('result-dark', true)
    })
  }
}
