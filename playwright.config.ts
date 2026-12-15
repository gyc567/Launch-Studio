import { randomBytes } from 'node:crypto'
import { defineConfig } from '@playwright/test'

process.env.STUDIO_TEST_CODE ??= randomBytes(24).toString('hex')
const session = randomBytes(32).toString('hex')
process.env.STUDIO_TEST_VERSION_TOKEN ??= randomBytes(32).toString('hex')

export default defineConfig({
  testDir: 'tests',
  // One browser worker shares the same Vite and workerd runtime. Projects can run concurrently.
  workers: 1,
  globalSetup: './tests/fixture-ready.ts',
  timeout: 45_000,
  expect: { timeout: 30_000 },
  use: {
    browserName: 'chromium', serviceWorkers: 'block',
    channel: process.env.STUDIO_TEST_CHROME === 'true' ? 'chrome' : undefined,
  },
  webServer: {
    command: 'pnpm exec cf dev -- --config tests/vite.fixture.ts --host 127.0.0.1 --port 0 --strictPort',
    env: {
      STUDIO_TEST_CODE: process.env.STUDIO_TEST_CODE, STUDIO_TEST_SESSION: session,
      STUDIO_TEST_VERSION_TOKEN: process.env.STUDIO_TEST_VERSION_TOKEN,
      STARTER_COMMERCE_ACTIVE: 'false',
      CF_SEND_TELEMETRY: 'false',
      CLOUDFLARE_CF_FETCH_ENABLED: 'false',
    },
    wait: { stdout: /Starter E2E listening on (?<STUDIO_FIXTURE_PORT>[0-9]+)/ },
    reuseExistingServer: false,
    // A cold CF/Vite build compiles both environments before it reports the port.
    timeout: 240_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 4_000 },
    stdout: 'pipe',
    stderr: 'pipe',
  },
})
