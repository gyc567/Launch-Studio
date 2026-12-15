import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const pnpm = process.env.npm_execpath
if (!pnpm) throw new Error('Run the generated project checks with pnpm test.')

const commerce = existsSync('src/commerce/entry.ts')
const media = existsSync('src/features/installed/media.ts')
const marketing = existsSync('src/features/installed/marketing.ts')
const sandbox = existsSync('src/features/installed/sandbox.ts')
const render = media && existsSync('src/features/installed/launch-assistant.ts')
const env = {
  ...process.env,
  CF_SEND_TELEMETRY: 'false',
  CLOUDFLARE_CF_FETCH_ENABLED: 'false',
  STARTER_COMMERCE_ACTIVE: 'false',
}
delete env.STARTER_COMMERCE_FIXTURE
if (commerce) env.STARTER_COMMERCE_FIXTURE = process.cwd()

function run(command, args) {
  const result = spawnSync(command, args, { env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(process.execPath, [pnpm, 'run', 'build'])
run(process.execPath, [pnpm, 'run', 'typecheck'])
if (existsSync('tests/media/runtime-hardening.mjs')) run(process.execPath, [pnpm, 'run', 'test:core'])

if (commerce) run(process.execPath, [pnpm, 'run', 'test:commerce'])
if (media) run(process.execPath, [pnpm, 'run', 'test:media'])
if (marketing) run(process.execPath, [pnpm, 'run', 'test:marketing'])
if (sandbox) run(process.execPath, [pnpm, 'run', 'test:sandbox'])
if (render) run('python3', ['tests/media/render_test.py'])
run(process.execPath, [pnpm, 'run', 'test:e2e'])
