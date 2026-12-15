import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const builtWorker = join(projectRoot, '.cloudflare/output/v1/workers/default/bundle/index.js')
const viteBin = join(projectRoot, 'node_modules/.bin/vite')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForPreview(baseUrl) {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`${baseUrl}/robots.txt`)
      if (res.ok) return
    } catch { /* wait for server boot */ }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('Local Vite preview failed to start')
}

test('built SSR HTML emits at most one canonical per page, returns true 404 + noindex for missing blog posts, and keeps /studio reachable from /landing', async t => {
  // Always assert source-level SEO and studio routing contracts
  const rootRoute = readFileSync(join(projectRoot, 'src/routes/__root.tsx'), 'utf8')
  assert.doesNotMatch(rootRoute, /canonicalPath\s*:\s*['"]\/['"]/, '__root.tsx must not inject root canonical')
  assert.ok(existsSync(join(projectRoot, 'src/routes/studio.tsx')), '/studio route must exist')
  const landingSource = readFileSync(join(projectRoot, 'src/marketing/LandingView.tsx'), 'utf8')
  assert.match(landingSource, /studioPath\s*=\s*defaultStudioPath/)

  if (!existsSync(builtWorker) || !existsSync(viteBin)) {
    return
  }

  const site = JSON.parse(readFileSync(join(projectRoot, 'site.config.json'), 'utf8'))
  const configuredOrigin = typeof site?.seo?.siteUrl === 'string' && site.seo.siteUrl.trim()
    ? site.seo.siteUrl.trim().replace(/\/+$/, '')
    : ''

  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const server = spawn(viteBin, ['preview', '--port', String(port), '--host', '127.0.0.1'], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    server.kill('SIGTERM')
  })

  await waitForPreview(baseUrl)

  const routes = [
    '/',
    '/studio',
    '/landing',
    '/pricing',
    '/blog',
    '/blog/launching-faster-on-cloudflare-workers',
    '/blog/launching-faster-on-cloudflare-workers-zh',
    '/changelog',
    '/waitlist',
    '/privacy',
    '/terms',
    '/refund',
  ]

  for (const path of routes) {
    const res = await fetch(`${baseUrl}${path}`)
    assert.equal(res.status, 200, `Expected HTTP 200 for ${path}`)
    const html = await res.text()
    const canonicals = [...html.matchAll(/<link[^>]+rel="canonical"[^>]*>/gi)].map(match => match[0])
    if (configuredOrigin) {
      assert.equal(canonicals.length, 1, `${path} expected 1 canonical, got ${canonicals.length}`)
      assert.ok(
        canonicals[0].includes(`href="${configuredOrigin}${path}"`),
        `${path} canonical mismatch: ${canonicals[0]}`,
      )
    } else {
      assert.ok(canonicals.length <= 1, `${path} must never emit duplicate canonicals`)
    }
  }

  // Missing blog article must return real HTTP 404 + noindex, nofollow + zero canonical
  const missing = await fetch(`${baseUrl}/blog/not-a-real-post-slug`)
  assert.equal(missing.status, 404, 'Missing blog slug must return HTTP 404')
  assert.match(missing.headers.get('x-robots-tag') ?? '', /noindex/i)
  const missingHtml = await missing.text()
  assert.equal([...missingHtml.matchAll(/<link[^>]+rel="canonical"[^>]*>/gi)].length, 0)
  assert.match(missingHtml, /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i)

  // /landing studio buttons must route to /studio and render the real studio shell
  const landingHtml = await (await fetch(`${baseUrl}/landing`)).text()
  const studioLinks = [...landingHtml.matchAll(/href="(\/studio\?lang=[^"]+)"/g)].map(match => match[1])
  assert.ok(studioLinks.length >= 3, 'Landing page must route all Studio CTAs to /studio')
  assert.doesNotMatch(landingHtml, /href="\/\?lang=/, 'Landing CTAs must not loop back to /')
  const studioHtml = await (await fetch(`${baseUrl}${studioLinks[0]}`)).text()
  assert.match(studioHtml, /class="studio/, '/studio must render the real studio view')
})
