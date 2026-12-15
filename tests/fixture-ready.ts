import { chromium, type Response } from '@playwright/test'

export function fixtureOrigin() {
  const port = Number(process.env.STUDIO_FIXTURE_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The Starter E2E server did not report a valid loopback port.')
  }
  return `http://127.0.0.1:${port}`
}

export default async function waitForFixture() {
  const origin = fixtureOrigin()
  const code = process.env.STUDIO_TEST_CODE
  if (!code) throw new Error('The Starter E2E access code was not initialized.')

  const browser = await chromium.launch({
    channel: process.env.STUDIO_TEST_CHROME === 'true' ? 'chrome' : undefined,
  })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    await page.route('**/*', route => {
      return new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    })
    // Start watching hydration before navigation so an early config response
    // is captured, but do not spend the hydration wait on compiling the page.
    const configUrl = origin + '/api/config'
    let hydrated: Response | undefined
    page.on('response', response => {
      if (response.url() === configUrl) hydrated = response
    })
    const home = await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 90_000 })
    if (!home?.ok()) throw new Error(`Fixture home returned HTTP ${home?.status()}.`)
    const initialConfig = hydrated ?? await page.waitForResponse(configUrl, { timeout: 90_000 })
    if (!initialConfig.ok()) throw new Error(`Fixture config returned HTTP ${initialConfig.status()}.`)
    const config = await initialConfig.json()
    if (config.mode !== 'demo' || config.access !== 'code' || config.signedIn !== false || config.protected !== true) {
      throw new Error('Fixture did not start in signed-out protected demo mode.')
    }

    const login = await page.request.post(origin + '/api/session', { data: { code } })
    if (!login.ok()) throw new Error(`Fixture login returned HTTP ${login.status()}.`)
    const authenticatedConfig = await page.request.get(origin + '/api/config')
    if (!authenticatedConfig.ok() || (await authenticatedConfig.json()).signedIn !== true) {
      throw new Error('Fixture login did not establish a signed demo session.')
    }
    console.log(`Starter E2E ready on ${origin}`)
  } finally {
    await browser.close()
  }
}
