import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  checkRateLimit,
  clientDimensions,
  MemorySlidingWindowStore,
  rateLimitResponse,
  resetRateLimitStore,
} from '../../src/rate-limit.ts'
import {
  consistentRendererSlot,
  createDefaultProviderRegistry,
  ProviderError,
  Providers,
  RendererPool,
  rendererSlotName,
  resolveRendererPoolSize,
} from '../../src/media/providers.ts'
import { mediaHttp } from '../../src/media/http.ts'
import { ownerSession } from '../../src/media/owner.ts'
import { MediaService, sweepCommerceFilePurges } from '../../src/media/service.ts'
import { configuration } from '../../src/media/config.ts'
import { digest, MediaError, normalized, validKey } from '../../src/media/contracts.ts'
import {
  buildHeadMeta,
  renderRobotsTxt,
  renderSitemapXml,
  resolvePublicOrigin,
  robotsDirective,
} from '../../src/seo.ts'
import { getLegalDocument, legalUi } from '../../src/legal/content.ts'

const origin = 'https://hardening.example'

function localD1(database) {
  return {
    prepare(sql) {
      const stmt = database.prepare(sql)
      function bound(params) {
        return {
          bind: (...values) => bound(values),
          async first() { return stmt.get(...params) ?? null },
          async all() { return { results: stmt.all(...params) } },
          async run() { return { meta: { changes: Number(stmt.run(...params).changes) } } },
        }
      }
      return bound([])
    },
  }
}

test('rate limiter prioritizes Cloudflare binding, supports D1 and memory sliding windows, and returns 429 with Retry-After', async t => {
  resetRateLimitStore()
  const request = new Request(origin + '/api/session', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.55' },
  })

  // 1. Cloudflare binding takes precedence
  const seenKeys = []
  let allow = true
  const binding = {
    async limit({ key }) {
      seenKeys.push(key)
      return { success: allow }
    },
  }
  const allowedDecision = await checkRateLimit(request, 'session', { RATE_LIMIT_AUTH: binding })
  assert.equal(allowedDecision.allowed, true)
  assert.equal(allowedDecision.source, 'binding')
  assert.match(seenKeys[0], /^session:ip:203\.0\.113\.55/)

  allow = false
  const deniedDecision = await checkRateLimit(request, 'session', { RATE_LIMIT_AUTH: binding, RATE_LIMIT_SESSION_WINDOW: '45' })
  assert.equal(deniedDecision.allowed, false)
  assert.equal(deniedDecision.retryAfterSeconds, 45)
  const deniedResponse = rateLimitResponse(deniedDecision)
  assert.equal(deniedResponse.status, 429)
  assert.equal(deniedResponse.headers.get('Retry-After'), '45')
  assert.deepEqual(await deniedResponse.json(), { error: 'rate_limited', retryAfter: 45 })

  // 2. D1 atomic conditional window (from migrations/0001_rate_limits.sql) + independent dimensions + concurrency
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../../migrations/0001_rate_limits.sql', import.meta.url), 'utf8'))
  const now = 90_000
  const d1 = localD1(db)
  const d1Env = { RATE_LIMIT_DB: d1, RATE_LIMIT_MCP_MAX: '2', RATE_LIMIT_MCP_WINDOW: '30' }
  const mcpReq = new Request(origin + '/mcp', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '198.51.100.7', Authorization: 'Bearer token-alpha' },
  })
  const dims = await clientDimensions(mcpReq)
  assert.equal(dims.length, 2)
  assert.equal(dims[0], 'ip:198.51.100.7')
  assert.match(dims[1], /^auth:[a-f0-9]{16}$/)

  assert.equal((await checkRateLimit(mcpReq, 'mcp', d1Env, { now: () => now })).source, 'd1')
  assert.equal((await checkRateLimit(mcpReq, 'mcp', d1Env, { now: () => now + 1000 })).allowed, true)
  const thirdD1 = await checkRateLimit(mcpReq, 'mcp', d1Env, { now: () => now + 2000 })
  assert.equal(thirdD1.allowed, false)
  assert.equal(thirdD1.source, 'd1')
  assert.ok(thirdD1.retryAfterSeconds >= 28 && thirdD1.retryAfterSeconds <= 30)

  // Independent dimension check: same API key from a DIFFERENT IP is still blocked!
  const sameKeyNewIp = new Request(origin + '/mcp', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '198.51.100.99', Authorization: 'Bearer token-alpha' },
  })
  assert.equal((await checkRateLimit(sameKeyNewIp, 'mcp', d1Env, { now: () => now + 2500 })).allowed, false)

  // Independent dimension check: same IP with a DIFFERENT API key is still blocked!
  const sameIpNewKey = new Request(origin + '/mcp', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '198.51.100.7', Authorization: 'Bearer token-beta' },
  })
  assert.equal((await checkRateLimit(sameIpNewKey, 'mcp', d1Env, { now: () => now + 2600 })).allowed, false)

  // Window expiry restores quota
  const afterWindow = await checkRateLimit(mcpReq, 'mcp', d1Env, { now: () => now + 31_000 })
  assert.equal(afterWindow.allowed, true)

  // Concurrent burst against atomic D1 counter never exceeds limit
  const burstEnv = { RATE_LIMIT_DB: d1, RATE_LIMIT_API_MAX: '3', RATE_LIMIT_MEDIA_API_MAX: '3', RATE_LIMIT_MEDIA_API_WINDOW: '60' }
  const burstReq = () => new Request(origin + '/api/v1/media/usage', {
    headers: { 'CF-Connecting-IP': '203.0.113.200' },
  })
  const burstResults = await Promise.all(
    Array.from({ length: 10 }, () => checkRateLimit(burstReq(), 'media_api', burstEnv, { now: () => 240_000 })),
  )
  assert.equal(burstResults.filter(r => r.allowed).length, 3)
  assert.equal(burstResults.filter(r => !r.allowed).length, 7)

  // 3. Memory sliding window fallback
  const mem = new MemorySlidingWindowStore()
  const apiEnv = { RATE_LIMIT_MEDIA_API_MAX: '2', RATE_LIMIT_MEDIA_API_WINDOW: '10' }
  assert.equal((await checkRateLimit(request, 'media_api', apiEnv, { now: () => 50_000, store: mem })).allowed, true)
  assert.equal((await checkRateLimit(request, 'media_api', apiEnv, { now: () => 51_000, store: mem })).allowed, true)
  const blockedMem = await checkRateLimit(request, 'media_api', apiEnv, { now: () => 52_000, store: mem })
  assert.equal(blockedMem.allowed, false)
  assert.equal(blockedMem.retryAfterSeconds, 8)
  assert.equal((await checkRateLimit(request, 'media_api', apiEnv, { now: () => 60_500, store: mem })).allowed, true)
})

test('owner-session and /api/v1/media enforce 429 rate limits on repeated bursts', async t => {
  resetRateLimitStore()
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  for (const path of ['media/migrations/0001_media_jobs.sql', 'media/owner-migrations/0001_owner_media.sql']) {
    db.exec(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'))
  }
  db.exec('CREATE TABLE starter_owner_environment (slot INTEGER PRIMARY KEY, origin TEXT NOT NULL, mode TEXT NOT NULL)')
  db.prepare("INSERT INTO starter_owner_environment VALUES (1, ?, 'owner')").run(origin)
  const code = 'a'.repeat(64)
  const env = {
    DEMO_MODE: 'false',
    MEDIA_LIVE: 'true',
    MEDIA_OWNER_MODE: 'true',
    MEDIA_OWNER_ORIGIN: origin,
    MEDIA_OWNER_DB: localD1(db),
    MEDIA_OWNER_LOGIN_HASH: await digest(code),
    BF16_API_KEY: 'fixture-bf16',
    EVOLINK_API_KEY: 'fixture-evo',
    MEDIA_CALLBACK_ORIGIN: origin,
    MEDIA_QUEUE: { async send() {} },
    MEDIA_BUCKET: { async put() {}, async head() { return null }, async get() { return null }, async delete() {} },
    MEDIA_RENDERER: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
    RATE_LIMIT_OWNER_SESSION_MAX: '2',
    RATE_LIMIT_OWNER_SESSION_WINDOW: '60',
  }

  const attempt = () => ownerSession(
    new Request(origin + '/api/media/owner-session', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.9' },
      body: JSON.stringify({ code: 'b'.repeat(64) }),
    }),
    env,
    () => true,
    req => req.json(),
  )
  assert.equal((await attempt()).status, 401)
  assert.equal((await attempt()).status, 401)
  const throttledOwner = await attempt()
  assert.equal(throttledOwner.status, 429)
  assert.ok(Number(throttledOwner.headers.get('Retry-After')) >= 1)

  // External REST API rate limit
  resetRateLimitStore()
  const commerce = {
    async resolveAccount() { return { userId: 'u1', accountId: 'a1', scopeVersion: 1 } },
    async reserveTask() { return { taskId: 'task-1' } },
    async recoverTaskReservation() { return null },
    async taskOwner() { return null },
    async canReadTask() { return true },
    async settleTask() { return 'spent' },
    async releaseTask() { return 'released' },
  }
  const restEnv = {
    DEMO_MODE: 'false',
    MEDIA_LIVE: 'true',
    MEDIA_EXTERNAL: 'true',
    COMMERCE_AGENT: 'true',
    COMMERCE_ORIGIN: origin,
    COMMERCE_DB: localD1(db),
    MEDIA_UNITS: '{"image":3}',
    MEDIA_CALLBACK_ORIGIN: origin,
    EVOLINK_API_KEY: 'fixture-evo',
    MEDIA_QUEUE: { async send() {} },
    MEDIA_BUCKET: { async put() {}, async head() { return null }, async get() { return null }, async delete() {} },
    RATE_LIMIT_MEDIA_API_MAX: '2',
    RATE_LIMIT_MEDIA_API_WINDOW: '30',
  }
  const service = new MediaService(restEnv, commerce, () => true)
  const hitRest = () => mediaHttp(
    new Request(origin + '/api/v1/media/usage', {
      method: 'GET',
      headers: { Authorization: 'Bearer fixture-token', 'CF-Connecting-IP': '192.0.2.88' },
    }),
    service,
    req => req.json().catch(() => null),
  )
  assert.equal((await hitRest()).status, 200)
  assert.equal((await hitRest()).status, 200)
  const throttledRest = await hitRest()
  assert.equal(throttledRest.status, 429)
  assert.ok(Number(throttledRest.headers.get('Retry-After')) >= 1)
})

test('renderer pool shards deterministically across starter-renderer-<slot>, fails over when busy, and backs off when saturated', async () => {
  assert.equal(resolveRendererPoolSize(undefined), 4)
  assert.equal(resolveRendererPoolSize('8'), 8)
  assert.equal(resolveRendererPoolSize('0'), 4)
  assert.equal(resolveRendererPoolSize('999'), 4)
  assert.equal(rendererSlotName(2), 'starter-renderer-2')

  const slotA = consistentRendererSlot('tenant-alpha:task-1', 4)
  assert.equal(consistentRendererSlot('tenant-alpha:task-1', 4), slotA)
  const observedSlots = new Set(Array.from({ length: 24 }, (_, i) => consistentRendererSlot(`tenant-${i}`, 4)))
  assert.equal(observedSlots.size, 4)

  // Failover when primary slot is busy (503 + X-Renderer-Status: busy)
  const visited = []
  const primaryName = rendererSlotName(slotA)
  const binding = {
    getByName(name) {
      assert.match(name, /^starter-renderer-\d+$/)
      assert.notEqual(name, 'starter-renderer')
      return {
        async fetch() {
          visited.push(name)
          if (name === primaryName) {
            return new Response(null, { status: 503, headers: { 'X-Renderer-Status': 'busy', 'Retry-After': '5' } })
          }
          return Response.json({ ok: true, slot: name })
        },
      }
    },
  }
  const pool = new RendererPool(binding, 4, { backoffMs: 0, maxBusyRounds: 2 })
  const rendered = await pool.render('tenant-alpha:task-1', '{}')
  assert.equal(visited.length, 2)
  assert.equal(visited[0], primaryName)
  assert.notEqual(rendered.name, primaryName)

  // All slots busy triggers backoff and throws retryable renderer_pool_busy
  const sleeps = []
  const busyBinding = {
    getByName() {
      return {
        async fetch() {
          return new Response(null, { status: 503, headers: { 'X-Renderer-Status': 'busy' } })
        },
      }
    },
  }
  const saturated = new RendererPool(busyBinding, 3, {
    backoffMs: 25,
    maxBusyRounds: 2,
    sleep: async ms => { sleeps.push(ms) },
  })
  await assert.rejects(saturated.render('tenant-beta:task-9', '{}'), {
    outcome: 'retry',
    issue: 'renderer_pool_busy',
  })
  assert.deepEqual(sleeps, [25])

  // 422 payload error fails fast without trying other slots
  let calls = 0
  const invalidPool = new RendererPool({
    getByName() {
      return {
        async fetch() {
          calls++
          return new Response(null, { status: 422 })
        },
      }
    },
  }, 4, { backoffMs: 0 })
  await assert.rejects(invalidPool.render('tenant-gamma', '{}'), {
    outcome: 'failed',
    issue: 'composition_failed',
  })
  assert.equal(calls, 1)
})

test('AI provider layer decouples Text/Image/Video/TTS strategies via registry without changing MediaService orchestration', async () => {
  const registry = createDefaultProviderRegistry()
  const calls = []
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1)

  registry.registerText('custom-llm', () => ({
    name: 'custom-llm',
    async generateCopy(work, key) {
      calls.push(['text', work.input.intro, key])
      return { script: { copy: 'Custom copy', scene: 'Custom scene', lines: ['Line 1', 'Line 2'] }, cost: 0.001 }
    },
  }))
  registry.registerImage('custom-img', () => ({
    name: 'custom-img',
    async submit(work) {
      calls.push(['image-submit', work.input.intro])
      return 'custom-img-task'
    },
    async poll() {
      calls.push(['image-poll'])
      return { bytes: png, cost: 0.02, currency: 'USD' }
    },
  }))
  registry.registerVideo('custom-vid', () => ({
    name: 'custom-vid',
    async submit() { return 'custom-vid-task' },
    async poll() { return null },
  }))
  registry.registerTts('custom-tts', () => ({
    name: 'custom-tts',
    async submit(_work, step) {
      calls.push(['tts-submit', step])
      return 'custom-tts-' + step
    },
    async poll(_work, step) {
      calls.push(['tts-poll', step])
      return { bytes: Uint8Array.of(73, 68, 51, 4, 0, 0), cost: 0.005, currency: 'USD' }
    },
  }))

  const providers = new Providers(
    {
      MEDIA_TEXT_PROVIDER: 'custom-llm',
      MEDIA_IMAGE_PROVIDER: 'custom-img',
      MEDIA_VIDEO_PROVIDER: 'custom-vid',
      MEDIA_TTS_PROVIDER: 'custom-tts',
    },
    () => assert.fail('custom providers should not call default fetcher'),
    { registry },
  )

  const work = { input: { kind: 'launch-assistant', intro: 'Desk lamp', music: false }, step: 0, total: 1, source: {}, files: {} }
  const copy = await providers.copy(work, 'idem-1')
  assert.equal(copy.script.copy, 'Custom copy')
  const imgId = await providers.submit(work, 'image', 'idem-2', '/hook')
  assert.equal(imgId, 'custom-img-task')
  const imgResult = await providers.poll(work, 'image', imgId)
  assert.deepEqual(imgResult?.bytes, png)
  assert.equal(await providers.submit(work, 'voice0', 'idem-3', '/hook'), 'custom-tts-voice0')
  assert.equal(await providers.submit(work, 'video', 'idem-4', '/hook'), 'custom-vid-task')
  assert.equal(calls.length, 4)

  assert.throws(
    () => new Providers({ MEDIA_IMAGE_PROVIDER: 'unknown-vendor' }, fetch, { registry }),
    error => error instanceof ProviderError && error.issue === 'provider_configuration',
  )
})

test('dynamic SEO directives, robots.txt, sitemap.xml, and 8-locale legal pages behave safely', () => {
  assert.equal(robotsDirective({ officialDemo: false, testProtection: false }), 'index, follow')
  assert.equal(robotsDirective({ officialDemo: true, testProtection: false }), 'noindex, nofollow')
  assert.equal(robotsDirective({ officialDemo: false, testProtection: true }), 'noindex, nofollow')

  const publicHead = buildHeadMeta({
    title: 'My AI App',
    description: 'Fast AI toolkit.',
    siteName: 'My AI App',
    siteUrl: 'https://my-app.example',
    canonicalPath: '/pricing',
    ogImage: '/sample/poster.jpg',
    robots: { officialDemo: false, testProtection: false },
  })
  assert.ok(publicHead.meta.some(m => m.name === 'robots' && m.content === 'index, follow'))
  assert.ok(publicHead.meta.some(m => m.property === 'og:url' && m.content === 'https://my-app.example/pricing'))
  assert.ok(publicHead.meta.some(m => m.name === 'twitter:card' && m.content === 'summary_large_image'))
  assert.deepEqual(publicHead.links, [{ rel: 'canonical', href: 'https://my-app.example/pricing' }])

  assert.equal(
    resolvePublicOrigin({ siteUrl: '', analyticsDomain: 'app.example.com', requestOrigin: 'https://fallback.workers.dev' }),
    'https://app.example.com',
  )

  const robotsPublic = renderRobotsTxt('https://my-app.example', { officialDemo: false, testProtection: false })
  assert.match(robotsPublic, /Allow: \//)
  assert.match(robotsPublic, /Disallow: \/api\//)
  assert.match(robotsPublic, /Disallow: \/admin\n/)
  assert.match(robotsPublic, /Disallow: \/starter-owner\n/)
  assert.match(robotsPublic, /Disallow: \/owner\/directory\n/)
  assert.match(robotsPublic, /Sitemap: https:\/\/my-app\.example\/sitemap\.xml/)

  const robotsDemo = renderRobotsTxt('https://demo.example', { officialDemo: true, testProtection: true })
  assert.equal(robotsDemo, 'User-agent: *\nDisallow: /\n')

  const sitemap = renderSitemapXml('https://my-app.example', [
    { path: '/' },
    { path: '/privacy' },
    { path: '/terms' },
    { path: '/refund' },
    { path: '/privacy' },
  ])
  assert.match(sitemap, /<loc>https:\/\/my-app\.example\/<\/loc>/)
  assert.match(sitemap, /<loc>https:\/\/my-app\.example\/privacy<\/loc>/)
  assert.equal(sitemap.match(/\/privacy<\/loc>/g)?.length, 1)

  for (const locale of ['en', 'zh', 'ja', 'ko', 'de', 'fr', 'es', 'pt']) {
    assert.ok(legalUi[locale].privacy.length > 0)
    for (const kind of ['privacy', 'terms', 'refund']) {
      const doc = getLegalDocument(locale, kind)
      assert.ok(doc.title.length > 0)
      assert.ok(doc.sections.length >= 4)
      assert.match(doc.templateNotice, /\[/)
    }
  }

  // Missing-page / noindex head omits canonical and enforces noindex, nofollow
  const missingHead = buildHeadMeta({
    title: '404 · My AI App',
    siteUrl: 'https://my-app.example',
    canonicalPath: '/blog/missing',
    noindex: true,
  })
  assert.ok(missingHead.meta.some(m => m.name === 'robots' && m.content === 'noindex, nofollow'))
  assert.deepEqual(missingHead.links, [])
})

test('task key validator rejects reserved admin-adjust- prefix (I5)', () => {
  assert.equal(validKey('admin-adjust-123456'), false)
  assert.equal(validKey('ADMIN-ADJUST-123456'), false)
  assert.equal(validKey('customer-task-123456'), true)
  assert.throws(
    () => normalized({ taskKey: 'admin-adjust-forged-01', kind: 'image', intro: 'A poster' }),
    error => error instanceof MediaError && error.code === 'reserved_task_key' && error.status === 400,
  )
})

test('renderer pool strictly caps total probe duration within 45s budget using fine-grained clock and real AbortSignal timeout (I11)', async () => {
  // Part A: Fine-grained 5s virtual clock step where each slot respects X-Renderer-Budget-Ms.
  let clock = 1_000
  const start = clock
  const budgets = []
  let probeCalls = 0
  const slowBinding = {
    getByName() {
      return {
        async fetch(_url, init) {
          probeCalls++
          const budget = Number(new Headers(init?.headers).get('X-Renderer-Budget-Ms'))
          budgets.push(budget)
          // Advance in fine-grained 5s increments up to the per-slot budget (simulating real AbortSignal.timeout(slotTimeout)).
          let elapsed = 0
          while (elapsed < budget) {
            const step = Math.min(5_000, budget - elapsed)
            clock += step
            elapsed += step
          }
          return new Response(null, { status: 503, headers: { 'X-Renderer-Status': 'readiness-timeout' } })
        },
      }
    },
  }
  const pool = new RendererPool(slowBinding, 4, {
    probeBudgetMs: 45_000,
    slotProbeTimeoutMs: 15_000,
    backoffMs: 400,
    maxBusyRounds: 2,
    now: () => clock,
    sleep: async ms => { clock += ms },
  })
  await assert.rejects(pool.checkHealth('tenant-timeout'), {
    outcome: 'retry',
    issue: 'renderer_probe_timeout',
  })
  assert.equal(probeCalls, 3)
  assert.deepEqual(budgets, [15_000, 15_000, 15_000])
  assert.ok(clock - start <= 45_000, `Total probe duration ${clock - start}ms must stay <= 45000ms`)

  // Part B: Real wall-clock short budget proves AbortSignal.timeout actively cancels hanging probes within budget.
  let realProbes = 0
  const hangingBinding = {
    getByName() {
      return {
        fetch(_url, init) {
          realProbes++
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        },
      }
    },
  }
  const realStart = Date.now()
  const fastPool = new RendererPool(hangingBinding, 4, {
    probeBudgetMs: 140,
    slotProbeTimeoutMs: 50,
    backoffMs: 10,
    maxBusyRounds: 2,
  })
  await assert.rejects(fastPool.checkHealth('real-clock'), {
    outcome: 'retry',
    issue: 'renderer_probe_timeout',
  })
  const realElapsed = Date.now() - realStart
  assert.ok(realProbes >= 2 && realProbes <= 4)
  assert.ok(realElapsed < 500, `Real wall-clock probe elapsed ${realElapsed}ms should terminate promptly`)
})

test('MediaService reclaims orphaned R2 objects on partial write failure or cancel race and terminates repeated storage errors (I11)', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))

  const objects = new Map()
  const deleted = []
  let failOnPutNumber = 0
  let putCount = 0
  let released = 0
  let cancelDuringPut = false
  let serviceRef = null
  let activeTaskId = null

  const bucket = {
    async put(key, data) {
      putCount++
      if (failOnPutNumber > 0 && putCount === failOnPutNumber) {
        throw new Error('R2_WRITE_ERROR: transient backend failure')
      }
      objects.set(key, data)
      if (cancelDuringPut && putCount === 2 && serviceRef && activeTaskId) {
        cancelDuringPut = false
        const current = await serviceRef.store.task(activeTaskId)
        await serviceRef.cancel(current)
      }
    },
    async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null },
    async get(key) {
      const bytes = objects.get(key)
      if (!bytes) return null
      const res = new Response(bytes)
      return { size: bytes.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const key of list) {
        deleted.push(key)
        objects.delete(key)
      }
    },
  }

  let taskCounter = 0
  const commerce = {
    async resolveAccount() { return { userId: 'u1', accountId: 'acc1', scopeVersion: 1 } },
    async reserveTask() { return { taskId: `task-i11-fixture-${++taskCounter}` } },
    async recoverTaskReservation() { return null },
    async taskOwner() { return { accountId: 'acc1', authorized: true, state: 'held' } },
    async canReadTask() { return true },
    async settleTask() { return 'spent' },
    async releaseTask() { released++; return 'released' },
  }

  const fakeRenderer = {
    getByName() {
      return {
        async fetch(url) {
          if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
          const b64 = Buffer.from('encoded-bytes').toString('base64')
          return Response.json({ film: b64, voice: b64, captions: b64, bundle: b64 })
        },
      }
    },
  }

  const env = {
    DEMO_MODE: 'false',
    MEDIA_LIVE: 'true',
    COMMERCE_ORIGIN: origin,
    COMMERCE_DB: localD1(db),
    MEDIA_UNITS: '{"launch-assistant":10}',
    MEDIA_CALLBACK_ORIGIN: origin,
    BF16_API_KEY: 'fixture-bf16',
    EVOLINK_API_KEY: 'fixture-evo',
    MEDIA_QUEUE: { async send() {} },
    MEDIA_BUCKET: bucket,
    MEDIA_RENDERER: fakeRenderer,
  }

  let now = 500_000
  const service = new MediaService(env, commerce, () => true, fetch, () => now)
  serviceRef = service
  const ctx = { userId: 'u1', accountId: 'acc1', scopeVersion: 1 }

  // Case A: Partial R2 put failure during render -> reclaims written keys, and after 3 consecutive storage failures releases credits
  const job1 = await service.submit(ctx, {
    taskKey: 'storage-retry-job-001',
    kind: 'launch-assistant',
    intro: 'Focus timer',
    confirmUnits: 10,
  })
  // Fast-forward job1 to the final 'render' step with a fake script
  const loaded1 = await service.store.task(job1.taskId)
  await service.store.update(loaded1, {
    status: 'processing',
    nextAt: now,
    details: { ...loaded1.details, step: loaded1.details.total - 1, script: { copy: 'c', scene: 's', lines: ['a', 'b'] } },
  })

  for (let attempt = 0; attempt < 3; attempt++) {
    putCount = 0
    failOnPutNumber = 2 // 1st put succeeds, 2nd put throws
    now += 25_000
    await service.process(job1.taskId)
    assert.equal(objects.size, 0, `Orphaned R2 objects must be reclaimed on attempt ${attempt + 1}`)
  }
  const afterFailures = await service.store.task(job1.taskId)
  assert.equal(afterFailures.status, 'releasing')
  assert.equal(afterFailures.details.issue, 'storage_unavailable')
  // Complete releasing -> failed + credit release
  now += 25_000
  await service.process(job1.taskId)
  const final1 = await service.store.task(job1.taskId)
  assert.equal(final1.status, 'failed')
  assert.equal(released, 1)

  // Case B: User cancels concurrently while render writes outputs -> revision conflict reclaims all written R2 objects
  failOnPutNumber = 0
  putCount = 0
  deleted.length = 0
  const job2 = await service.submit(ctx, {
    taskKey: 'cancel-race-job-002',
    kind: 'launch-assistant',
    intro: 'Focus timer',
    confirmUnits: 10,
  })
  activeTaskId = job2.taskId
  const loaded2 = await service.store.task(job2.taskId)
  await service.store.update(loaded2, {
    status: 'processing',
    nextAt: now,
    details: { ...loaded2.details, step: loaded2.details.total - 1, script: { copy: 'c', scene: 's', lines: ['a', 'b'] } },
  })
  cancelDuringPut = true
  now += 25_000
  await service.process(job2.taskId)
  assert.equal(objects.size, 0, 'All R2 objects written before cancel conflict must be deleted')
  assert.ok(deleted.length >= 4)
})

test('single-modality custom ImageProvider works with zero EvoLink or BF16 keys (M6)', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))

  const objects = new Map()
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1)
  const registry = createDefaultProviderRegistry()
  registry.registerImage('local-img', () => ({
    name: 'local-img',
    isReady: () => true,
    async submit() { return 'local-img-task-1' },
    async poll() { return { bytes: png, cost: 0.01, currency: 'USD' } },
  }))

  const commerce = {
    async resolveAccount() { return { userId: 'u1', accountId: 'acc-img', scopeVersion: 1 } },
    async reserveTask() { return { taskId: 'task-img-only-1' } },
    async recoverTaskReservation() { return null },
    async taskOwner() { return { accountId: 'acc-img', authorized: true, state: 'held' } },
    async canReadTask() { return true },
    async settleTask() { return 'spent' },
    async releaseTask() { return 'released' },
  }

  // Note: NO EVOLINK_API_KEY, NO BF16_API_KEY, NO MEDIA_CALLBACK_ORIGIN, NO MEDIA_RENDERER!
  const env = {
    DEMO_MODE: 'false',
    MEDIA_LIVE: 'true',
    COMMERCE_ORIGIN: origin,
    COMMERCE_DB: localD1(db),
    MEDIA_UNITS: '{"image":3}',
    MEDIA_IMAGE_PROVIDER: 'local-img',
    MEDIA_QUEUE: { async send() {} },
    MEDIA_BUCKET: {
      async put(key, data) { objects.set(key, data) },
      async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null },
      async get() { return null },
      async delete() {},
    },
  }

  const installedOnlyImage = kind => kind === 'image'
  const cfg = configuration(env, commerce, installedOnlyImage, { registry })
  assert.equal(cfg.services.image, true)
  assert.equal(cfg.services.copy, false)
  assert.equal(cfg.services.video, false)
  assert.equal(cfg.services.tts, false)
  assert.deepEqual(cfg.units, { image: 3 })

  let now = 100_000
  const service = new MediaService(env, commerce, installedOnlyImage, fetch, () => now, { registry })
  const submitted = await service.submit(
    { userId: 'u1', accountId: 'acc-img', scopeVersion: 1 },
    { taskKey: 'custom-image-only-01', kind: 'image', intro: 'A ceramic teapot', confirmUnits: 3 },
  )
  assert.equal(submitted.taskId, 'task-img-only-1')
  assert.equal(submitted.status, 'queued')

  // Process submit -> poll -> settle
  now += 25_000
  await service.process(submitted.taskId)
  now += 25_000
  await service.process(submitted.taskId)
  now += 25_000
  await service.process(submitted.taskId)
  const done = await service.store.task(submitted.taskId)
  assert.equal(done.status, 'succeeded')
  assert.ok(done.details.files.image)
})

test('NB1 & I6: preserves deliverables on lost DB ack, refuses to charge when deliverable missing, persists failed deletes into pendingKeys, and sweeps starter_file_purges', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
  db.exec(`CREATE TABLE IF NOT EXISTS starter_file_purges (
    account_id TEXT NOT NULL, task_id TEXT NOT NULL, asset TEXT NOT NULL, object_key TEXT NOT NULL,
    PRIMARY KEY(account_id, task_id, asset)
  )`)

  const objects = new Map()
  let failPutOnCount = 0
  let putCount = 0
  let failDeletes = false
  let settled = 0
  let released = 0

  const bucket = {
    async put(key, data) {
      putCount++
      if (failPutOnCount > 0 && putCount === failPutOnCount) throw new Error('R2_PUT_TRANSIENT')
      objects.set(key, data)
    },
    async head(key) {
      const val = objects.get(key)
      return val ? { size: val.length } : null
    },
    async get(key) {
      const val = objects.get(key)
      if (!val) return null
      const res = new Response(val)
      return { size: val.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
    },
    async delete(keys) {
      if (failDeletes) throw new Error('R2_DELETE_TRANSIENT')
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key)
    },
  }

  let taskSeq = 0
  const taskStates = new Map()
  const commerce = {
    async resolveAccount() { return { userId: 'u1', accountId: 'acc-nb1', scopeVersion: 1 } },
    async reserveTask() {
      const id = `task-nb1-fixture-${++taskSeq}`
      taskStates.set(id, 'held')
      return { taskId: id }
    },
    async recoverTaskReservation() { return null },
    async taskOwner(_db, taskId) { return { accountId: 'acc-nb1', authorized: true, state: taskStates.get(taskId) ?? 'held' } },
    async canReadTask() { return true },
    async settleTask(_db, taskId) { settled++; taskStates.set(taskId, 'spent'); return 'spent' },
    async releaseTask(_db, taskId) { released++; taskStates.set(taskId, 'released'); return 'released' },
  }

  const fakeRenderer = {
    getByName() {
      return {
        async fetch(url) {
          if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
          const b64 = Buffer.from('encoded-deliverable').toString('base64')
          return Response.json({ film: b64, voice: b64, captions: b64, bundle: b64 })
        },
      }
    },
  }

  const d1 = localD1(db)
  const env = {
    DEMO_MODE: 'false',
    MEDIA_LIVE: 'true',
    COMMERCE_ORIGIN: origin,
    COMMERCE_DB: d1,
    MEDIA_UNITS: '{"launch-assistant":10}',
    MEDIA_CALLBACK_ORIGIN: origin,
    BF16_API_KEY: 'fixture-bf16',
    EVOLINK_API_KEY: 'fixture-evo',
    MEDIA_QUEUE: { async send() {} },
    MEDIA_BUCKET: bucket,
    MEDIA_RENDERER: fakeRenderer,
  }

  let now = 800_000
  const service = new MediaService(env, commerce, () => true, fetch, () => now)
  const ctx = { userId: 'u1', accountId: 'acc-nb1', scopeVersion: 1 }

  // Case 1: DB commits settling+files, then throws simulated lost ack once -> MUST NOT delete the 4 deliverables!
  const job1 = await service.submit(ctx, {
    taskKey: 'nb1-lost-ack-job-001',
    kind: 'launch-assistant',
    intro: 'Focus timer',
    confirmUnits: 10,
  })
  const loaded1 = await service.store.task(job1.taskId)
  await service.store.update(loaded1, {
    status: 'processing',
    nextAt: now,
    details: { ...loaded1.details, step: loaded1.details.total - 1, script: { copy: 'c', scene: 's', lines: ['a', 'b'] } },
  })
  const origUpdate = service.store.update.bind(service.store)
  let dropAckOnce = true
  service.store.update = async (job, patch) => {
    const committed = await origUpdate(job, patch)
    if (dropAckOnce && patch.status === 'settling' && patch.details?.files) {
      dropAckOnce = false
      throw new Error('D1_ACK_LOST_AFTER_COMMIT')
    }
    return committed
  }
  now += 5_000
  await service.process(job1.taskId)
  assert.equal(objects.size, 4, 'Committed deliverables must NOT be deleted on lost DB ack')
  now += 5_000
  await service.process(job1.taskId)
  const done1 = await service.store.task(job1.taskId)
  assert.equal(done1.status, 'succeeded')
  assert.equal(settled, 1)
  assert.equal(Object.keys(done1.details.files).length, 4)
  for (const key of Object.values(done1.details.files)) {
    assert.ok(objects.has(key), `Deliverable ${key} must exist and be readable`)
  }

  // Case 2: If a deliverable disappears from R2 before settling, complete() MUST NOT charge credits.
  const job2 = await service.submit(ctx, {
    taskKey: 'nb1-missing-file-002',
    kind: 'launch-assistant',
    intro: 'Focus timer',
    confirmUnits: 10,
  })
  const loaded2 = await service.store.task(job2.taskId)
  await service.store.update(loaded2, {
    status: 'settling',
    nextAt: now,
    details: { ...loaded2.details, step: loaded2.details.total, files: { film: 'media/missing/film' } },
  })
  now += 5_000
  await service.process(job2.taskId)
  const done2 = await service.store.task(job2.taskId)
  assert.equal(done2.status, 'failed')
  assert.equal(done2.details.issue, 'deliverable_missing')
  assert.equal(settled, 1)
  assert.equal(released, 1)

  // Case 3: Partial put failure + R2 delete failure persists pendingKeys across retries and clears to 0 on sweep().
  objects.clear()
  failDeletes = true
  const job3 = await service.submit(ctx, {
    taskKey: 'nb1-delete-fail-003',
    kind: 'launch-assistant',
    intro: 'Focus timer',
    confirmUnits: 10,
  })
  const loaded3 = await service.store.task(job3.taskId)
  await service.store.update(loaded3, {
    status: 'processing',
    nextAt: now,
    details: { ...loaded3.details, step: loaded3.details.total - 1, script: { copy: 'c', scene: 's', lines: ['a', 'b'] } },
  })
  for (let round = 1; round <= 3; round++) {
    putCount = 0
    failPutOnCount = 2
    now += 25_000
    await service.process(job3.taskId)
    assert.equal(objects.size, round)
  }
  failPutOnCount = 0
  now += 25_000
  await service.process(job3.taskId)
  const failed3 = await service.store.task(job3.taskId)
  assert.equal(failed3.status, 'failed')
  assert.ok((failed3.details.pendingKeys?.length ?? 0) >= 3, 'All failed-delete orphan keys (plus staged candidate keys) must be persisted in pendingKeys')
  for (const key of objects.keys()) {
    assert.ok(failed3.details.pendingKeys?.includes(key), `Persisted R2 orphan ${key} must be tracked in pendingKeys`)
  }

  // Case 4 (I6): Seed deleted-user file purge rows in starter_file_purges, restore R2 delete, then sweep() clears BOTH!
  objects.set('media/deleted-user/poster.png', new Uint8Array([1, 2, 3]))
  objects.set('media/team-shared/poster.png', new Uint8Array([4, 5, 6]))
  db.prepare("INSERT INTO starter_file_purges VALUES ('acc-del', 'task-del', 'image', 'media/deleted-user/poster.png')").run()
  failDeletes = false
  await service.sweep()
  assert.equal(objects.has('media/deleted-user/poster.png'), false)
  assert.equal(objects.has('media/team-shared/poster.png'), true, 'Team files must stay untouched')
  assert.equal(objects.size, 1)
  assert.equal((db.prepare('SELECT count(*) AS n FROM starter_file_purges').get()).n, 0)
  const afterSweep3 = await service.store.task(job3.taskId)
  assert.equal(afterSweep3.details.pendingKeys, undefined)
  // Standalone helper also handles clean empty queue gracefully.
  assert.equal(await sweepCommerceFilePurges(d1, bucket), 0)
})

test('I11 round-3: Write-Ahead stagedKeys leaves 0 orphans on rolled-back commit + failed readback and on put-after-store throw, and RendererPool rejects 45007ms late ok response', async t => {
  // Part A: Strict <= 45000ms deadline check in RendererPool.checkHealth (virtual clock).
  {
    let clock = 10_000
    let slotCalls = 0
    const lateThirdSlot = {
      getByName() {
        return {
          async fetch() {
            slotCalls++
            if (slotCalls < 3) {
              clock += 15_000
              return new Response(null, { status: 503 })
            }
            // Third slot responds 204 ok at 45007ms (7ms past the 45000ms deadline!).
            clock += 15_007
            return new Response(null, { status: 204 })
          },
        }
      },
    }
    const pool = new RendererPool(lateThirdSlot, 4, {
      probeBudgetMs: 45_000,
      slotProbeTimeoutMs: 15_000,
      backoffMs: 400,
      maxBusyRounds: 2,
      now: () => clock,
      sleep: async ms => { clock += ms },
    })
    await assert.rejects(pool.checkHealth('late-45007'), {
      outcome: 'retry',
      issue: 'renderer_probe_timeout',
    })
    assert.equal(slotCalls, 3)
  }

  // Part B: Write-Ahead Object Manifest eliminates orphans in both Codex I11 scenarios.
  const runOrphanScenario = async scenario => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))

    const objects = new Map()
    let throwAfterFirstPutStore = scenario === 'put_stores_then_throws'
    const bucket = {
      async put(key, data) {
        objects.set(key, data)
        if (throwAfterFirstPutStore) {
          throwAfterFirstPutStore = false
          throw new Error('R2_WRITE_ERROR_AFTER_PERSIST')
        }
      },
      async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null },
      async get(key) {
        const val = objects.get(key)
        if (!val) return null
        const res = new Response(val)
        return { size: val.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
      },
      async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k) },
    }
    const taskStates = new Map()
    const commerce = {
      async resolveAccount() { return { userId: 'u1', accountId: 'acc-wao', scopeVersion: 1 } },
      async reserveTask() { const id = `task-wao-${scenario}`; taskStates.set(id, 'held'); return { taskId: id } },
      async recoverTaskReservation() { return null },
      async taskOwner(_db, id) { return { accountId: 'acc-wao', authorized: true, state: taskStates.get(id) ?? 'held' } },
      async canReadTask() { return true },
      async settleTask(_db, id) { taskStates.set(id, 'spent'); return 'spent' },
      async releaseTask(_db, id) { taskStates.set(id, 'released'); return 'released' },
    }
    const fakeRenderer = {
      getByName() {
        return {
          async fetch(url) {
            if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
            const b64 = Buffer.from('wao-bytes').toString('base64')
            return Response.json({ film: b64, voice: b64, captions: b64, bundle: b64 })
          },
        }
      },
    }
    const env = {
      DEMO_MODE: 'false',
      MEDIA_LIVE: 'true',
      COMMERCE_ORIGIN: origin,
      COMMERCE_DB: localD1(db),
      MEDIA_UNITS: '{"launch-assistant":10}',
      MEDIA_CALLBACK_ORIGIN: origin,
      BF16_API_KEY: 'fixture-bf16',
      EVOLINK_API_KEY: 'fixture-evo',
      MEDIA_QUEUE: { async send() {} },
      MEDIA_BUCKET: bucket,
      MEDIA_RENDERER: fakeRenderer,
    }
    let clock = 700_000
    const service = new MediaService(env, commerce, () => true, fetch, () => clock)
    const ctx = { userId: 'u1', accountId: 'acc-wao', scopeVersion: 1 }
    const job = await service.submit(ctx, {
      taskKey: `wao-${scenario.slice(0, 12)}-001`,
      kind: 'launch-assistant',
      intro: 'Focus timer',
      confirmUnits: 10,
    })
    const loaded = await service.store.task(job.taskId)
    await service.store.update(loaded, {
      status: 'processing',
      nextAt: clock,
      details: { ...loaded.details, step: loaded.details.total - 1, script: { copy: 'c', scene: 's', lines: ['a', 'b'] } },
    })

    if (scenario === 'rollback_and_readback_fail') {
      const origUpdate = service.store.update.bind(service.store)
      const origGet = service.store.get.bind(service.store)
      let failSettlingOnce = true
      let failReadbackOnce = true
      service.store.update = async (j, patch) => {
        if (failSettlingOnce && patch.status === 'settling') {
          failSettlingOnce = false
          throw new Error('SIMULATED_TX_ROLLBACK')
        }
        return origUpdate(j, patch)
      }
      service.store.get = async id => {
        if (!failSettlingOnce && failReadbackOnce) {
          failReadbackOnce = false
          throw new Error('SIMULATED_READBACK_ERROR')
        }
        return origGet(id)
      }
    }

    // Attempt 1 hits injected fault; Attempt 2 retries render -> settling; Attempt 3 settles -> succeeded; sweep clears any leftover.
    clock += 1_000
    await service.process(job.taskId)
    clock += 25_000
    await service.process(job.taskId)
    clock += 25_000
    await service.process(job.taskId)
    await service.sweep()

    const done = await service.store.task(job.taskId)
    assert.equal(done.status, 'succeeded', `${scenario} must succeed on retry`)
    assert.equal(Object.keys(done.details.files).length, 4)
    assert.equal(objects.size, 4, `${scenario}: bucket must contain strictly 4 objects (0 orphans), got ${objects.size}`)
    for (const key of Object.values(done.details.files)) {
      assert.ok(objects.has(key))
    }
    assert.equal(done.details.pendingKeys, undefined)
    assert.equal(done.details.stagedKeys, undefined)
  }

  await runOrphanScenario('rollback_and_readback_fail')
  await runOrphanScenario('put_stores_then_throws')
})

test('Turnstile opt-in verifier passes through when unconfigured and enforces canonical siteverify checks when enabled', async () => {
  const { isTurnstileEnabled, parseAllowedHostnames, turnstilePublicSiteKey, verifyTurnstileToken } =
    await import('../../src/turnstile.ts')
  const req = new Request('https://product.example/api/commerce/login', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '198.51.100.42' },
  })

  // 1) Unconfigured -> silent pass-through
  assert.equal(isTurnstileEnabled({}), false)
  assert.equal(turnstilePublicSiteKey({}), undefined)
  assert.deepEqual(
    await verifyTurnstileToken(req, {}, { token: undefined, expectedAction: 'login' }),
    { ok: true },
  )

  const enabledEnv = {
    TURNSTILE_SITE_KEY: '0x4AAAAAA_site_key',
    TURNSTILE_SECRET_KEY: '0x4AAAAAA_secret_key',
    TURNSTILE_HOSTNAMES: 'product.example, localhost',
  }
  assert.equal(isTurnstileEnabled(enabledEnv), true)
  assert.equal(turnstilePublicSiteKey(enabledEnv), '0x4AAAAAA_site_key')
  // Non-local production mode strips localhost from allowlist
  assert.deepEqual([...parseAllowedHostnames(enabledEnv.TURNSTILE_HOSTNAMES)], ['product.example'])
  assert.deepEqual([...parseAllowedHostnames(enabledEnv.TURNSTILE_HOSTNAMES, { allowLocalDev: true })], ['product.example', 'localhost'])

  // 2) Valid token -> ok
  let seenBody = null
  const okResult = await verifyTurnstileToken(req, enabledEnv, {
    token: 'valid-token-123',
    expectedAction: 'login',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
      seenBody = JSON.parse(String(init?.body))
      return Response.json({ success: true, action: 'login', hostname: 'product.example' })
    },
  })
  assert.deepEqual(okResult, { ok: true })
  assert.equal(seenBody.secret, '0x4AAAAAA_secret_key')
  assert.equal(seenBody.response, 'valid-token-123')
  assert.equal(seenBody.remoteip, '198.51.100.42')
  assert.ok(seenBody.idempotency_key)

  // 3) Missing token -> 403
  assert.deepEqual(
    await verifyTurnstileToken(req, enabledEnv, { token: '', expectedAction: 'login' }),
    { ok: false, code: 'turnstile_token_missing', status: 403 },
  )

  // 4) Action mismatch -> 403
  assert.deepEqual(
    await verifyTurnstileToken(req, enabledEnv, {
      token: 'tok-wrong-action',
      expectedAction: 'signup',
      fetchImpl: async () => Response.json({ success: true, action: 'login', hostname: 'product.example' }),
    }),
    { ok: false, code: 'turnstile_action_mismatch', status: 403 },
  )

  // 5) Hostname mismatch (and localhost rejected outside local dev) -> 403
  assert.deepEqual(
    await verifyTurnstileToken(req, enabledEnv, {
      token: 'tok-wrong-host',
      expectedAction: 'login',
      fetchImpl: async () => Response.json({ success: true, action: 'login', hostname: 'evil.example' }),
    }),
    { ok: false, code: 'turnstile_hostname_mismatch', status: 403 },
  )
  assert.deepEqual(
    await verifyTurnstileToken(req, { ...enabledEnv, TURNSTILE_HOSTNAMES: 'localhost, 127.0.0.1' }, {
      token: 'tok-local-in-prod',
      expectedAction: 'login',
      allowLocalDev: false,
    }),
    { ok: false, code: 'turnstile_hostname_mismatch', status: 403 },
  )

  // 6) Network / timeout failure -> fail-closed 403
  assert.deepEqual(
    await verifyTurnstileToken(req, enabledEnv, {
      token: 'tok-timeout',
      expectedAction: 'login',
      fetchImpl: async () => {
        throw new DOMException('Timed out', 'TimeoutError')
      },
    }),
    { ok: false, code: 'turnstile_verification_failed', status: 403 },
  )
})
