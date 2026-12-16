import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

process.env.STUDIO_TEST_CODE ??= randomBytes(24).toString('hex')
const session = randomBytes(32).toString('hex')
process.env.STUDIO_TEST_VERSION_TOKEN ??= randomBytes(32).toString('hex')

// 本地 D1 id：.dev.vars 是运行时变量，而 cloudflare.config.ts 在构建期读 process.env，
// 所以配置阶段要自己把 .dev.vars 里的 id 读出来导出。
if (!process.env.STARTER_RATE_LIMIT_DB_ID) {
  try {
    const devVars = readFileSync(new URL('./.dev.vars', import.meta.url), 'utf8')
    const match = devVars.match(/^STARTER_RATE_LIMIT_DB_ID\s*=\s*(.+)$/m)
    if (match) process.env.STARTER_RATE_LIMIT_DB_ID = match[1].trim()
  } catch {
    // 没有 .dev.vars 就跳过（fixture 里的 D1 用例会 skip）
  }
}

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
      // 本地 D1（一键剪辑词表持久化）：从 .dev.vars 读出来传给 fixture server，
      // 否则 E2E 里词表那条用例会永远 skip（存不了也就验不了）。
      ...(process.env.STARTER_RATE_LIMIT_DB_ID
        ? { STARTER_RATE_LIMIT_DB_ID: process.env.STARTER_RATE_LIMIT_DB_ID }
        : {}),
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
