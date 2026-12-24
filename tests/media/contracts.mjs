import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { mediaHttp, liveTools, scopeTag, liveGuide, mediaHook } from '../../src/media/http.ts'
import { configuration } from '../../src/media/config.ts'
import { MediaService } from '../../src/media/service.ts'
import { liveMcpResponse } from '../../src/media/rpc.ts'

const origin = 'https://studio.test'
const me = { userId: 'person', accountId: 'primary', scopeVersion: 1 }
const team = { ...me, accountId: 'team' }
const fixtureSettings = {
  DEMO_MODE: 'false', MEDIA_LIVE: 'true', MEDIA_EXTERNAL: 'true', COMMERCE_AGENT: 'true', COMMERCE_ORIGIN: origin,
  MEDIA_UNITS: '{"image":3,"launch-assistant":10}', MEDIA_CALLBACK_ORIGIN: origin,
  EVOLINK_API_KEY: 'local-fixture', BF16_API_KEY: 'local-fixture',
  MEDIA_OUTPUT_HOSTS: 'outputs.test',
}
const form = { taskKey: 'test-media-key-001', kind: 'image', intro: 'Tidal calendar', confirmUnits: 3 }
const json = request => request.json().catch(() => null)
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 5)

function localD1(database) {
  return {
    prepare(sql) {
      const stmt = database.prepare(sql)
      function bound(values) {
        return {
          bind: (...params) => bound(params),
          async first() { return stmt.get(...values) ?? null },
          async all() { return { results: stmt.all(...values) } },
          async run() { return { meta: { changes: Number(stmt.run(...values).changes) } } },
        }
      }
      return bound([])
    },
  }
}

function fixture(t, wire, renderer, settings = {}) {
  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  database.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
  const ledger = new Map()
  const files = new Map()
  const queue = []
  const revoked = new Set()
  let now = 1_800_000
  const commerce = {
    resolveAccount: async request => {
      const authorization = request.headers.get('Authorization')
      if (authorization === 'Bearer team') return team
      if (authorization === 'Bearer personal' && !revoked.has(me.accountId)) return me
      if (!authorization && request.headers.get('Cookie') === 'account=personal' && !revoked.has(me.accountId)) return me
      return null
    },
    async reserveTask(_db, context, { taskKey, units }) {
      const existing = [...ledger.values()].find(task => task.taskKey === taskKey && task.accountId === context.accountId)
      if (existing) return { taskId: existing.taskId }
      const taskId = crypto.randomUUID()
      ledger.set(taskId, { taskId, taskKey, units, accountId: context.accountId, state: 'held', charges: 0 })
      return { taskId }
    },
    async recoverTaskReservation(_db, context, { taskKey, units }) {
      const existing = [...ledger.values()].find(task => task.taskKey === taskKey &&
        task.accountId === context.accountId && task.units === units)
      return existing ? { taskId: existing.taskId } : null
    },
    async taskOwner(_db, id) {
      const task = ledger.get(id)
      return task && { ...task, authorized: !revoked.has(task.accountId) }
    },
    async canReadTask(_db, id, context) { return ledger.get(id)?.accountId === context.accountId },
    async settleTask(_db, id) {
      const task = ledger.get(id)
      if (task.state === 'held') { task.state = 'spent'; task.charges++ }
      return task.state
    },
    async releaseTask(_db, id) {
      const task = ledger.get(id)
      if (task.state === 'held') task.state = 'released'
      return task.state
    },
    async availableCredits(_db, context) {
      return 100 - [...ledger.values()].filter(task => task.accountId === context.accountId && task.state !== 'released')
        .reduce((sum, task) => sum + task.units, 0)
    },
  }
  const env = { ...fixtureSettings, ...settings, MEDIA_RENDERER: renderer && { getByName: () => ({ fetch: renderer }) },
    MEDIA_MUSIC: 'true', COMMERCE_DB: localD1(database),
    MEDIA_QUEUE: { async send(taskId) { queue.push(taskId) } },
    MEDIA_BUCKET: {
      async put(key, bytes) { files.set(key, bytes) },
      async delete(keys) { for (const key of keys) files.delete(key) },
      async head(key) { const bytes = files.get(key); return bytes ? { size: bytes.length } : null },
      async get(key, options) {
        const bytes = files.get(key)
        if (!bytes) return null
        const slice = options ? bytes.subarray(options.range.offset, options.range.offset + options.range.length) : bytes
        const response = new Response(slice)
        return { size: bytes.length, body: response.body, arrayBuffer: () => response.arrayBuffer() }
      },
    },
  }
  const service = new MediaService(env, commerce, () => true, wire, () => now)
  const tick = (taskId, ms = 0) => { now += ms; return service.process(taskId) }
  const call = async (method, path, body, authorization = 'Bearer personal', extra = {}) =>
    mediaHttp(new Request(origin + path, {
      method, headers: { Authorization: authorization, 'Content-Type': 'application/json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), service, json)
  const rpc = async (method, params) => {
    const ctx = await service.account(new Request(origin + '/mcp', { headers: { Authorization: 'Bearer personal' } }), true)
    const reply = await liveMcpResponse({ jsonrpc: '2.0', id: 1, method, params }, '2025-11-25', liveTools(service, ctx))
    return reply.json()
  }
  return { service, env, commerce, ledger, files, tick, call, rpc, revoked, queue }
}

test('MCP timeout, REST replay, web history, private file ranges, and identical usage', async t => {
  let posts = 0
  const f = fixture(t, async (address, options) => {
    if (options.method === 'POST') {
      posts++
      assert.equal(new URL(address).pathname, '/v1/images/generations')
      assert.equal(JSON.parse(options.body).model, 'doubao-seedream-5.0-flash')
      return Response.json({ id: 'provider-image-one' })
    }
    if (address.includes('/tasks/')) {
      return Response.json({ id: 'provider-image-one', model: 'doubao-seedream-5.0-flash',
        status: 'completed', results: ['https://outputs.test/image.png'] })
    }
    return new Response(png)
  })
  const tool = await f.rpc('tools/call', { name: 'submit_media', arguments: form })
  const submitted = tool.result.structuredContent
  const recovered = await (await f.call('POST', '/api/v1/media/tasks', { ...form, intro: '  Tidal calendar  ' })).json()
  assert.equal(recovered.taskId, submitted.taskId)
  assert.equal(f.ledger.size, 1)
  assert.equal((await f.call('POST', '/api/v1/media/tasks', { ...form, intro: 'Different calendar' })).status, 409)
  await Promise.all([f.tick(submitted.taskId), f.tick(submitted.taskId)])
  assert.equal(posts, 1)
  await f.tick(submitted.taskId, 20_000)
  await f.tick(submitted.taskId)
  await f.tick(submitted.taskId)
  assert.equal(f.ledger.get(submitted.taskId).charges, 1)
  const web = { Cookie: 'account=personal', Origin: origin }
  const history = await (await f.call('GET', '/api/media/tasks', undefined, '', web)).json()
  assert.equal(history.tasks.length, 1)
  assert.equal(history.tasks[0].status, 'succeeded')
  const publicPath = '/api/v1/media/tasks/' + submitted.taskId
  assert.equal((await f.call('GET', publicPath, undefined, 'Bearer team')).status, 404)
  assert.equal((await f.call('GET', publicPath + '/assets/image', undefined, 'Bearer team')).status, 404)
  const image = await f.call('GET', publicPath + '/assets/image', undefined, 'Bearer personal', { Range: 'bytes=4-7' })
  assert.equal(image.status, 206)
  assert.equal(image.headers.get('Content-Range'), 'bytes 4-7/9')
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), png.slice(4, 8))
  const usage = { settledUnits: 3, reservedUnits: 0, availableUnits: 97 }
  assert.deepEqual((await f.rpc('tools/call', { name: 'get_media_usage' })).result.structuredContent, usage)
  assert.deepEqual(await (await f.call('GET', '/api/v1/media/usage')).json(), usage)
  assert.deepEqual(await (await f.call('GET', '/api/media/usage', undefined, '', web)).json(), usage)
  assert.equal((await f.call('POST', '/api/media/tasks', form, '', { ...web, 'X-Media-Scope': 'stale' })).status, 409)
  assert.equal((await f.call('POST', '/api/media/tasks', form, '', { ...web, 'X-Media-Scope': await scopeTag(me) })).status, 202)
  f.revoked.add(me.accountId)
  assert.equal((await f.call('GET', publicPath + '/assets/image')).status, 401)
})

test('read-only account keys cannot submit, cancel or start work over either API', async t => {
  const f = fixture(t, () => assert.fail('no external request expected'))
  f.commerce.resolveAccount = async () => ({ ...me, permission: 'read' })
  const listed = await f.rpc('tools/list', {})
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['get_media_task', 'get_media_usage'])
  for (const name of ['submit_media', 'cancel_media_task']) {
    assert.equal((await f.rpc('tools/call', { name, arguments: form })).error.code, -32602)
  }
  for (const path of ['/api/v1/media/tasks', '/api/v1/media/tasks/test-media-key-001/cancel', '/api/media/tasks']) {
    assert.equal((await f.call('POST', path, form, 'Bearer personal', { Origin: origin })).status, 403)
  }
  assert.equal((await f.call('GET', '/api/v1/media/usage')).status, 200)
  assert.equal(f.ledger.size, 0)
})

test('unknown paid submission waits for the original callback and checks provider state without another POST', async t => {
  let hint
  let posts = 0
  const f = fixture(t, async (address, options) => {
    if (options.method === 'POST') {
      posts++
      hint = JSON.parse(options.body).callback_url
      throw new Error('fixture disconnect')
    }
    assert.match(address, /\/tasks\/provider-timed-out$/)
    return Response.json({ id: 'provider-timed-out', model: 'doubao-seedream-5.0-flash', status: 'failed' })
  })
  const job = await f.service.submit(me, form)
  await f.tick(job.taskId)
  assert.equal((await f.service.store.task(job.taskId)).status, 'needs_review')
  assert.equal(f.ledger.get(job.taskId).state, 'held')
  await f.service.submit(me, form)
  await f.tick(job.taskId, 20_000)
  assert.equal(posts, 1)
  const callback = new Request(hint, { method: 'POST', body: JSON.stringify({ id: 'provider-timed-out', status: 'completed' }) })
  assert.equal((await mediaHook(callback, f.service, json)).status, 204)
  await f.tick(job.taskId)
  await f.tick(job.taskId)
  assert.equal((await f.service.store.task(job.taskId)).status, 'failed')
  assert.equal(f.ledger.get(job.taskId).state, 'released')
  assert.equal(posts, 1)
})

test('authorization revoked before execution and cancellation both release a reservation', async t => {
  const f = fixture(t, async () => { throw new Error('no paid requests should run') })
  assert.equal((await f.call('POST', '/api/v1/media/tasks', { ...form, confirmUnits: 2 })).status, 409)
  assert.equal(f.ledger.size, 0)
  const personal = await f.service.submit(me, form)
  const other = await f.service.submit(team, form)
  assert.notEqual(personal.taskId, other.taskId)
  f.revoked.add(me.accountId)
  await f.tick(personal.taskId)
  await f.tick(personal.taskId)
  await f.service.cancel(other)
  await f.tick(other.taskId)
  const own = await f.service.store.task(personal.taskId)
  assert.equal(own.status, 'failed')
  assert.equal(own.details.input.intro, '')
  assert.equal(f.ledger.get(personal.taskId).state, 'released')
  assert.equal((await f.service.store.task(other.taskId)).status, 'canceled')
  assert.equal(f.ledger.get(other.taskId).state, 'released')
})

test('protected official preset, missing billing, and external opt-in stay closed', t => {
  const f = fixture(t, async () => { throw new Error('fixture does not connect') })
  const forced = configuration({ ...f.env, TEST_PROTECTION: 'true' }, f.commerce, () => true)
  assert.equal(forced.requested, false)
  assert.equal(forced.external, false)
  assert.equal(forced.services.copy, false)
  const missing = configuration(f.env, null, () => true)
  assert.equal(missing.requested, true)
  assert.equal(missing.external, false)
  assert.deepEqual(missing.units, {})
  assert.equal(configuration({ ...f.env, COMMERCE_AGENT: 'false' }, f.commerce, () => true).external, false)
  assert.match(liveGuide(f.service.config), /image · 3 credits/)
  assert.doesNotMatch(liveGuide(f.service.config), /local-fixture|renderer.test/)
})

test('concurrent terminal callbacks can win the submit response race without running the step twice', async t => {
  let deliver
  let entered
  let posts = 0
  let polls = 0
  const started = new Promise(resolve => { entered = resolve })
  const f = fixture(t, async (address, options) => {
    if (options.method === 'POST') {
      posts++
      const waiting = new Promise(resolve => { deliver = resolve })
      entered(JSON.parse(options.body).callback_url)
      return waiting
    }
    if (address.includes('/tasks/')) {
      polls++
      return Response.json({ id: 'provider-image-two', model: 'doubao-seedream-5.0-flash',
        status: 'completed', results: ['https://outputs.test/image.png'] })
    }
    return new Response(png)
  })
  const job = await f.service.submit(me, form)
  const inFlight = f.tick(job.taskId)
  const callbackUrl = await started
  const sendCallback = () => mediaHook(new Request(callbackUrl, {
    method: 'POST', body: JSON.stringify({ id: 'provider-image-two' }),
  }), f.service, json)
  const callbacks = await Promise.all([sendCallback(), sendCallback(), sendCallback()])
  assert.ok(callbacks.some(response => response.status === 204))
  deliver(Response.json({ id: 'provider-image-two' }))
  await inFlight
  await Promise.all([f.tick(job.taskId), f.tick(job.taskId)])
  await f.tick(job.taskId)
  assert.equal(posts, 1)
  assert.equal(polls, 1)
  assert.equal(f.ledger.get(job.taskId).charges, 1)
  assert.equal((await f.service.store.task(job.taskId)).status, 'succeeded')
})

test('the actual commerce adapter can refund a committed reservation after an interrupted write and revocation', {
  skip: !process.env.STARTER_COMMERCE_FIXTURE,
}, async t => {
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { adaptCommerce } = await import('../../src/media/commerce.ts')
  const { digest } = await import('../../src/media/contracts.ts')
  const root = resolve(process.env.STARTER_COMMERCE_FIXTURE)
  const ledger = await import(pathToFileURL(resolve(root, 'src/commerce/tasks.ts')).href)
  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  for (const migration of ['0001_identity.sql', '0002_billing.sql']) {
    database.exec(readFileSync(resolve(root, 'commerce/migrations', migration), 'utf8'))
  }
  database.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
  database.exec(`
    INSERT INTO starter_users VALUES ('person', 'fixture-login-hash');
    INSERT INTO starter_accounts VALUES ('personal', 'personal', 'person'), ('team', 'team', NULL);
    INSERT INTO starter_members VALUES ('personal', 'person', 'owner'), ('team', 'person', 'owner');
    INSERT INTO starter_orders
      (id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind,
       units, minor_amount, currency, created)
      VALUES ('order', 'team', 'person', 'fixture-order', 'stripe', 'test', 'fixture-sku',
              'fixture-sku', 'pack', 30, 100, 'usd', unixepoch());
    INSERT INTO starter_charges
      (id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('charge', 'order', 'stripe', 'test', 'fixture-payment', 'one', 100, 'usd', 30);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
      VALUES ('charge', 'team', 30, unixepoch() - 1);
  `)
  const token = 'a'.repeat(64)
  const browserToken = 'b'.repeat(64)
  database.prepare(`INSERT INTO starter_agent_tokens VALUES (?, 'person', 'team', unixepoch() + 300)`).run(await digest(token))
  database.prepare(`INSERT INTO starter_sessions VALUES (?, 'person', 'team', 1, unixepoch() + 300)`).run(await digest(browserToken))
  const f = fixture(t, async () => assert.fail('unexpected upstream request'))
  const env = { ...f.env, COMMERCE_DB: localD1(database), COMMERCE_TEAMS: 'true' }
  const commerce = adaptCommerce(ledger)
  assert.ok(commerce)
  let reserveCommit
  let simulateFailure = true
  let now = Date.now()
  const service = new MediaService(env, {
    ...commerce,
    async reserveTask(...args) {
      const result = await commerce.reserveTask(...args)
      if (simulateFailure) {
        simulateFailure = false
        reserveCommit = result.taskId
        throw new Error('simulated interruption after committed hold')
      }
      return result
    },
  }, () => true, async () => assert.fail('revoked authorization should block inference'), () => now)
  const external = new Request(origin, { headers: { Authorization: 'Bearer ' + token } })
  const browser = new Request(origin, { headers: { Cookie: 'starter_account=' + browserToken } })
  const first = await service.account(external, true)
  const web = await service.account(browser, false)
  const pending = await service.submit(first, form)
  assert.equal((await service.submit(web, form)).id, pending.id)
  assert.equal(pending.taskId, null)
  const before = () => database.prepare('SELECT action FROM starter_credit_ledger WHERE task_id = ? ORDER BY action').all(reserveCommit)
    .map(row => row.action)
  assert.deepEqual(before(), ['hold'])
  database.exec("DELETE FROM starter_agent_tokens WHERE account_id = 'team'")
  await assert.rejects(() => service.account(external, true), { code: 'sign_in_required' })
  now += 151_000
  await Promise.all([service.sweep(), service.sweep()])
  await Promise.all([service.process(reserveCommit), service.process(reserveCommit)])
  assert.equal((await service.find(web, { taskKey: form.taskKey })).status, 'failed')
  assert.deepEqual(before(), ['hold', 'release'])
  assert.deepEqual(await service.usage(web), { availableUnits: 30, reservedUnits: 0, settledUnits: 0 })

  const next = await service.submit(web, { ...form, taskKey: 'fixture-revocation-002' })
  database.exec("DELETE FROM starter_members WHERE account_id = 'team'")
  await service.process(next.taskId)
  await service.process(next.taskId)
  assert.equal((await service.store.task(next.taskId)).status, 'failed')
  const switched = await service.account(browser, false)
  assert.equal(switched.accountId, 'personal')
  await assert.rejects(() => service.find(switched, { taskId: next.taskId }), { code: 'not_found' })
})

const sample = file => fileURLToPath(new URL('../../public/sample/' + file, import.meta.url))
const ffmpegBin = [
  process.env.FFMPEG_PATH,
  '/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg',
  '/usr/local/opt/ffmpeg-full/bin/ffmpeg',
  'ffmpeg',
].find(candidate => candidate && (candidate === 'ffmpeg' || existsSync(candidate))) || 'ffmpeg'
test('launch runs all configured stages and stores the actual private 15-second film and asset bundle', {
  skip: !existsSync(sample('launch-film.mp4')),
}, async t => {
  const { digest } = await import('../../src/media/contracts.ts')
  const rendererDir = fileURLToPath(new URL('../../media', import.meta.url))
  const code = [
    'from render import render',
    'from tempfile import TemporaryDirectory',
    'from pathlib import Path',
    'import json, sys',
    'with TemporaryDirectory() as work:',
    '  print(json.dumps(render(json.load(sys.stdin), Path(work))))',
  ].join('\n')
  const posted = []
  const providerAssets = {
    image: readFileSync(sample('poster.jpg')),
    video: execFileSync(ffmpegBin, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=270x480:r=30:d=5',
      '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']),
    voice: execFileSync(ffmpegBin, ['-v', 'error', '-ss', '0.5', '-i', sample('voiceover.mp3'), '-t', '2',
      '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1']),
  }
  const tasks = new Map()
  const f = fixture(t, async (address, options) => {
    const url = new URL(address)
    if (url.hostname === 'outputs.test') return new Response(providerAssets[url.pathname.slice(1)])
    if (options.method === 'POST') {
      const { model, ...body } = JSON.parse(options.body)
      posted.push(url.pathname)
      if (url.pathname === '/v1/chat/completions') {
        assert.equal(body.max_tokens, 768)
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          copy: 'Fixture launch copy', scene: 'Clean product scene', lines: ['Product introduction', 'Try the demo today'],
        }) } }] }, { headers: { 'X-BF16-Cost-USD': '0.00023' } })
      }
      const id = 'provider-stage-' + posted.length
      const type = url.pathname.includes('images') ? 'image' : url.pathname.includes('videos') ? 'video' : 'voice'
      if (type === 'video') assert.equal(body.duration, 5)
      if (type === 'voice') {
        assert.equal(model, 'doubao-seed-audio-1-0')
        assert.equal(body.format, 'mp3')
        assert.ok(body.prompt.length <= 65)
      }
      tasks.set(id, { id, model, status: 'completed', results: ['https://outputs.test/' + type], usage: { credits_used: 1 } })
      return Response.json({ id })
    }
    return Response.json(tasks.get(url.pathname.split('/').at(-1)))
  }, async (address, options) => {
    if (new URL(address).pathname === '/health') return new Response(null, { status: 204 })
    assert.equal(JSON.parse(options.body).bookends, 'clip')
    return new Response(execFileSync('python3', ['-c', code], {
      cwd: rendererDir, input: options.body, maxBuffer: 18 * 1024 * 1024,
    }))
  }, { MEDIA_BOOKENDS: 'clip' })
  Object.assign(f.env, {
    MEDIA_ACCEPTANCE_ONLY: 'true', MEDIA_ACCEPTANCE_TASK_KEY: form.taskKey,
    MEDIA_ACCEPTANCE_QUOTE: JSON.stringify({ validUntil: 2700000, maxUsdNanos: 500_000_000, voiceModel: 'doubao-seed-audio-1-0', usdNanosPerCredit: 20_000_000,
      ceilings: { copy: 2_000_000, image: 30_000_000, voice0: 360_000_000, voice1: 360_000_000, video: 350_000_000 } }),
    MEDIA_ACCEPTANCE_SUBJECT_HASH: await digest(JSON.stringify([me.userId, me.accountId])),
  })
  const checked = { ...form, kind: 'launch-assistant', music: true, confirmUnits: 10 }
  await assert.rejects(() => f.service.submit(me, { ...checked, taskKey: 'different-acceptance-key' }), { code: 'acceptance_scope_required' })
  await assert.rejects(() => f.service.submit(team, checked), { code: 'acceptance_scope_required' })
  const accepted = await f.rpc('tools/call', { name: 'submit_media', arguments: {
    ...checked,
  } })
  assert.equal(accepted.result.isError, false)
  const { taskId } = accepted.result.structuredContent
  let status
  for (let attempt = 0; attempt < 15; attempt++) {
    await f.tick(taskId, 21_000)
    const result = await f.call('GET', '/api/v1/media/tasks/' + taskId)
    status = await result.json()
    if (status.status === 'succeeded') break
  }
  assert.equal(status.status, 'succeeded')
  assert.equal(status.mode, 'live')
  assert.equal(f.ledger.get(taskId).charges, 1)
  const audit = (await f.service.store.task(taskId)).details.audit
  assert.equal(audit.length, 5)
  assert.ok(audit.every(stage => stage.sha256.length === 64 && stage.bytes > 0))
  assert.equal(audit[0].providerCost, 0.00023)
  assert.equal(audit[1].currency, 'credits')
  assert.deepEqual(posted, ['/v1/chat/completions', '/v1/images/generations', '/v1/audios/generations',
    '/v1/audios/generations', '/v1/videos/generations'])
  assert.deepEqual(status.assets.map(file => file.asset).sort(),
    ['bundle', 'captions', 'clean', 'clip', 'copy', 'film', 'image', 'music', 'voice'])
  const bundle = status.assets.find(file => file.asset === 'bundle')
  const zip = await f.call('GET', bundle.path)
  assert.equal(zip.headers.get('Content-Type'), 'application/zip')
  assert.equal(Buffer.from(await zip.arrayBuffer()).toString('hex', 0, 4), '504b0304')
})

test('the acceptance budget checks settled narration and price ceilings before allowing the last video request', async () => {
  const { readAcceptanceQuote, verifyNextStage } = await import('../../src/media/acceptance.ts')
  const input = { validUntil: 1000, voiceModel: 'qwen-audio-3.1-tts-flash', usdNanosPerCredit: 15_000_000, maxUsdNanos: 500_000_000,
    ceilings: { copy: 2_000_000, image: 20_000_000, voice0: 10_000_000, voice1: 10_000_000, video: 350_000_000 } }
  const quote = readAcceptanceQuote(JSON.stringify(input))
  assert.ok(quote)
  assert.ok(readAcceptanceQuote(JSON.stringify({ ...input, maxUsdNanos: 10_000_000_000 })))
  assert.equal(readAcceptanceQuote(JSON.stringify({ ...input, maxUsdNanos: 10_000_000_001 })), null)
  assert.equal(readAcceptanceQuote(JSON.stringify({ ...input, maxUsdNanos: 300_000_000 })), null)
  const audit = [
    { step: 'copy', usdNanos: 500_000 }, { step: 'image', usdNanos: 15_000_000 },
    { step: 'voice0', usdNanos: 1_000_000 },
  ]
  assert.equal(verifyNextStage(quote, audit, 'video', 200), 'acceptance_cost_unconfirmed')
  assert.equal(verifyNextStage(quote, [...audit, { step: 'voice1', usdNanos: 20_000_001 }], 'video', 200), 'acceptance_stage_exceeded')
  assert.equal(verifyNextStage(quote, [...audit, { step: 'voice1', usdNanos: 2_000_000 }], 'video', 200), null)
  assert.equal(verifyNextStage(quote, [...audit, { step: 'voice1', usdNanos: 2_000_000 }], 'video', 1100), 'acceptance_window_closed')
  const seed = readAcceptanceQuote(JSON.stringify({ ...input, voiceModel: 'doubao-seed-audio-1-0',
    ceilings: { ...input.ceilings, voice0: 360_000_000, voice1: 360_000_000 } }))
  assert.ok(seed)
  assert.equal(verifyNextStage(seed, [...audit.slice(0, 2), { step: 'voice0', usdNanos: 180_000_000 }],
    'voice1', 200), 'acceptance_budget_exceeded')

})

test('live film completion emits the growth marker only once and never includes the task ID', async t => {
  const { reportCompletion } = await import('../../src/media/completion.ts')
  const { startAnalytics } = await import('../../src/analytics.ts')
  const storage = new Map()
  globalThis.window = { localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } }
  globalThis.document = { querySelector: () => null, createElement: () => ({ dataset: {}, isConnected: true,
    addEventListener() {} }), head: { append() {} } }
  startAnalytics({ siteKey: 's_fixture', cookieless: true })
  const tracker = Reflect.get(globalThis.window, 'a7s')
  if (!tracker.q) tracker.q = []
  const signals = tracker.q
  t.after(() => { delete globalThis.window; delete globalThis.document })
  const before = { mode: 'live', status: 'processing', taskId: 'test-analytics-task', kind: 'launch-assistant' }
  const after = { ...before, status: 'succeeded', assets: [{ asset: 'film' }] }
  reportCompletion(undefined, after, 's_fixture')
  reportCompletion(before, { ...after, mode: 'demo' }, 's_fixture')
  reportCompletion(before, { ...after, assets: [] }, 's_fixture')
  reportCompletion(before, after, 's_different_site')
  assert.deepEqual(signals, [])
  reportCompletion(before, after, 's_fixture')
  reportCompletion(before, after, 's_fixture')
  assert.deepEqual(signals, [['studio_render_completed', { real_completion_v1: true }]])
})

test('self-hosted Seed Audio and default Qwen each use the pinned model and deliver authenticated MP3', async t => {
  for (const selected of [undefined, 'doubao-seed-audio-1-0']) {
    const model = selected ?? 'qwen-audio-3.1-tts-flash'
    const mp3 = Uint8Array.of(73, 68, 51, 4, 0, 0, 0, 0, 0, 0)
    let posts = 0
    const f = fixture(t, async (address, options) => {
      const url = new URL(address)
      if (options.method === 'POST') {
        posts++
        assert.equal(url.pathname, '/v1/audios/generations')
        const payload = JSON.parse(options.body)
        assert.equal(payload.model, model)
        assert.equal(payload.prompt, 'One brief line')
        assert.equal(selected ? payload.format : payload.response_format, 'mp3')
        return Response.json({ id: 'fixture-narration-job', status: 'pending' })
      }
      if (url.hostname === 'outputs.test') return new Response(mp3)
      assert.equal(url.pathname, '/v1/tasks/fixture-narration-job')
      return Response.json({ id: 'fixture-narration-job', model, status: 'completed', results: ['https://outputs.test/voice.mp3'] })
    }, undefined, { MEDIA_UNITS: '{"tts":2}', MEDIA_TTS_MODEL: selected })
    const job = await f.service.submit(me, { taskKey: 'fixture-voice-standard', kind: 'tts', intro: 'One brief line', confirmUnits: 2 })
    assert.equal(job.details.ttsModel, model)
    f.env.MEDIA_TTS_MODEL = selected ? undefined : 'doubao-seed-audio-1-0'
    await f.tick(job.taskId)
    assert.equal((await f.service.store.task(job.taskId)).status, 'processing')
    await f.tick(job.taskId, 20_000)
    await f.tick(job.taskId)
    assert.equal(posts, 1)
    assert.equal(f.ledger.get(job.taskId).charges, 1)
    const readback = await f.call('GET', '/api/v1/media/tasks/' + job.taskId + '/assets/voice')
    assert.equal(readback.headers.get('Content-Type'), 'audio/mpeg')
    assert.deepEqual(new Uint8Array(await readback.arrayBuffer()), mp3)
  }
})

test('NB1 real commerce ledger: lost DB ack after committing settling+files settles once for 10 credits with all 4 R2 deliverables readable', {
  skip: !process.env.STARTER_COMMERCE_FIXTURE,
}, async t => {
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { adaptCommerce } = await import('../../src/media/commerce.ts')
  const { digest } = await import('../../src/media/contracts.ts')
  const root = resolve(process.env.STARTER_COMMERCE_FIXTURE)
  const ledger = await import(pathToFileURL(resolve(root, 'src/commerce/tasks.ts')).href)
  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  database.exec('PRAGMA foreign_keys = ON')
  for (const migration of [
    '0001_identity.sql', '0002_billing.sql', '0003_dodo_portal.sql', '0004_account_settings.sql',
    '0005_resources.sql', '0006_auth_and_audit.sql', '0007_integrity_and_verification.sql',
    '0008_consistency_and_hardening.sql',
  ]) {
    database.exec(readFileSync(resolve(root, 'commerce/migrations', migration), 'utf8'))
  }
  database.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
  const credential = await digest('nb1-real-session-token')
  database.exec(`
    INSERT INTO starter_environment VALUES (1, '${origin}', 'test');
    INSERT INTO starter_users(id, login_hash, email_verified) VALUES ('nb1-user', 'nb1-hash', 1);
    INSERT INTO starter_accounts VALUES ('nb1-acc', 'personal', 'nb1-user');
    INSERT INTO starter_members VALUES ('nb1-acc', 'nb1-user', 'owner');
    INSERT INTO starter_sessions VALUES ('${credential}', 'nb1-user', 'nb1-acc', 0, unixepoch() + 3600);
    INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
      VALUES ('nb1-ord', 'nb1-acc', 'nb1-user', 'nb1-rk', 'stripe', 'test', 'pack60', 'price_60', 'pack', 60, 600, 'USD', 'paid', unixepoch() - 60);
    INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('nb1-chg', 'nb1-ord', 'stripe', 'test', 'nb1-pay', 'one', 600, 'USD', 60);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
      VALUES ('nb1-chg', 'nb1-acc', 60, unixepoch() - 60);
  `)

  const objects = new Map()
  const bucket = {
    async put(key, data) { objects.set(key, data) },
    async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null },
    async get(key) {
      const val = objects.get(key)
      if (!val) return null
      const res = new Response(val)
      return { size: val.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
    },
    async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k) },
  }
  const fakeRenderer = {
    getByName() {
      return {
        async fetch(url) {
          if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
          const b64 = Buffer.from('real-commerce-nb1-bytes').toString('base64')
          return Response.json({ film: b64, voice: b64, captions: b64, bundle: b64 })
        },
      }
    },
  }

  let clock = 900_000
  const env = {
    DEMO_MODE: 'false',
    MEDIA_LIVE: 'true',
    COMMERCE_ORIGIN: origin,
    COMMERCE_DB: localD1(database),
    MEDIA_UNITS: '{"launch-assistant":10}',
    MEDIA_CALLBACK_ORIGIN: origin,
    BF16_API_KEY: 'fixture-bf16',
    EVOLINK_API_KEY: 'fixture-evo',
    MEDIA_QUEUE: { async send() {} },
    MEDIA_BUCKET: bucket,
    MEDIA_RENDERER: fakeRenderer,
  }
  const realCommerce = adaptCommerce(ledger)
  const service = new MediaService(env, realCommerce, () => true, fetch, () => clock)
  const ctx = { userId: 'nb1-user', accountId: 'nb1-acc', scopeVersion: 0, credential, source: 'session' }
  const job = await service.submit(ctx, {
    taskKey: 'nb1-real-commerce-001',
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

  const origUpdate = service.store.update.bind(service.store)
  let dropOnce = true
  service.store.update = async (current, patch) => {
    const committed = await origUpdate(current, patch)
    if (dropOnce && patch.status === 'settling' && patch.details?.files) {
      dropOnce = false
      throw new Error('SIMULATED_LOST_ACK')
    }
    return committed
  }

  clock += 5_000
  await service.process(job.taskId)
  clock += 5_000
  await service.process(job.taskId)

  const finished = await service.store.task(job.taskId)
  assert.equal(finished.status, 'succeeded')
  assert.equal(Object.keys(finished.details.files).length, 4)
  assert.equal(objects.size, 4)
  for (const key of Object.values(finished.details.files)) {
    const obj = await bucket.get(key)
    assert.ok(obj && obj.size > 0, `Deliverable ${key} must be readable`)
  }
  const balance = database.prepare('SELECT available, spent, held FROM starter_batch_balance WHERE id = ?').get('nb1-chg')
  assert.deepEqual({ available: balance.available, spent: balance.spent, held: balance.held }, { available: 50, spent: 10, held: 0 })
})

test('NB1 round-3 real commerce ledger: spent-ack-lost recovery succeeds after logout or session expiry, preserves 4 deliverables, rejects old session, and serves byte-exact 200 to new session', {
  skip: !process.env.STARTER_COMMERCE_FIXTURE,
}, async t => {
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { adaptCommerce } = await import('../../src/media/commerce.ts')
  const { digest } = await import('../../src/media/contracts.ts')
  const root = resolve(process.env.STARTER_COMMERCE_FIXTURE)
  const ledger = await import(pathToFileURL(resolve(root, 'src/commerce/tasks.ts')).href)

  for (const mode of ['logout', 'expired']) {
    const database = new DatabaseSync(':memory:')
    t.after(() => database.close())
    database.exec('PRAGMA foreign_keys = ON')
    for (const migration of [
      '0001_identity.sql', '0002_billing.sql', '0003_dodo_portal.sql', '0004_account_settings.sql',
      '0005_resources.sql', '0006_auth_and_audit.sql', '0007_integrity_and_verification.sql',
      '0008_consistency_and_hardening.sql',
    ]) {
      database.exec(readFileSync(resolve(root, 'commerce/migrations', migration), 'utf8'))
    }
    database.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
    const rawOld = 'a'.repeat(64)
    const oldCred = await digest(rawOld)
    const rawNew = 'b'.repeat(64)
    const newCred = await digest(rawNew)
    database.exec(`
      INSERT INTO starter_environment VALUES (1, '${origin}', 'test');
      INSERT INTO starter_users(id, login_hash, email_verified) VALUES ('u-nb1', 'h-nb1', 1);
      INSERT INTO starter_accounts VALUES ('acc-nb1', 'personal', 'u-nb1');
      INSERT INTO starter_members VALUES ('acc-nb1', 'u-nb1', 'owner');
      INSERT INTO starter_sessions VALUES ('${oldCred}', 'u-nb1', 'acc-nb1', 0, unixepoch() + 3600);
      INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
        VALUES ('ord-nb1', 'acc-nb1', 'u-nb1', 'rk-nb1', 'stripe', 'test', 'pack60', 'price_60', 'pack', 60, 600, 'USD', 'paid', unixepoch() - 60);
      INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
        VALUES ('chg-nb1', 'ord-nb1', 'stripe', 'test', 'pay-nb1', 'one', 600, 'USD', 60);
      INSERT INTO starter_credit_batches(id, account_id, units, starts)
        VALUES ('chg-nb1', 'acc-nb1', 60, unixepoch() - 60);
    `)

    const objects = new Map()
    const bucket = {
      async put(key, data) { objects.set(key, data) },
      async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null },
      async get(key) {
        const val = objects.get(key)
        if (!val) return null
        const res = new Response(val)
        return { size: val.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
      },
      async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k) },
    }
    const payloadBytes = {
      film: Buffer.from(`film-${mode}-bytes`),
      voice: Buffer.from(`voice-${mode}-bytes`),
      captions: Buffer.from(`captions-${mode}-bytes`),
      bundle: Buffer.from(`bundle-${mode}-bytes`),
    }
    const fakeRenderer = {
      getByName() {
        return {
          async fetch(url) {
            if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
            return Response.json(Object.fromEntries(Object.entries(payloadBytes).map(([k, v]) => [k, v.toString('base64')])))
          },
        }
      },
    }

    let clock = 900_000
    const env = {
      DEMO_MODE: 'false',
      MEDIA_LIVE: 'true',
      COMMERCE_ORIGIN: origin,
      COMMERCE_DB: localD1(database),
      MEDIA_UNITS: '{"launch-assistant":10}',
      MEDIA_CALLBACK_ORIGIN: origin,
      BF16_API_KEY: 'fixture-bf16',
      EVOLINK_API_KEY: 'fixture-evo',
      MEDIA_QUEUE: { async send() {} },
      MEDIA_BUCKET: bucket,
      MEDIA_RENDERER: fakeRenderer,
    }
    const baseCommerce = adaptCommerce(ledger)
    let dropSettleAckOnce = true
    const wrappedCommerce = {
      ...baseCommerce,
      async settleTask(db, id) {
        const res = await baseCommerce.settleTask(db, id)
        if (dropSettleAckOnce && res === 'spent') {
          dropSettleAckOnce = false
          throw new Error('SIMULATED_SETTLE_ACK_LOST')
        }
        return res
      },
    }
    const service = new MediaService(env, wrappedCommerce, () => true, fetch, () => clock)
    const oldCtx = { userId: 'u-nb1', accountId: 'acc-nb1', scopeVersion: 0, credential: oldCred, source: 'session' }
    const job = await service.submit(oldCtx, {
      taskKey: `nb1-spent-${mode}-001`,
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

    // Step 1: render -> settling (4 files stored).
    clock += 1_000
    await service.process(job.taskId)
    // Step 2: settleTask commits 'spent' in DB then throws once (lost ack).
    clock += 1_000
    await assert.rejects(() => service.process(job.taskId), /SIMULATED_SETTLE_ACK_LOST/)
    assert.equal(objects.size, 4)

    // Step 3: user logs out OR original session expires before lease retry.
    if (mode === 'logout') {
      database.prepare('DELETE FROM starter_sessions WHERE token_hash = ?').run(oldCred)
    } else {
      database.prepare('UPDATE starter_sessions SET expires = unixepoch() - 10 WHERE token_hash = ?').run(oldCred)
    }

    // Step 4: advance 151s past lease and retry process -> MUST converge to succeeded & preserve all 4 files!
    clock += 151_000
    await service.process(job.taskId)

    const finished = await service.store.task(job.taskId)
    assert.equal(finished.status, 'succeeded', `${mode}: spent task must recover to succeeded`)
    assert.equal(Object.keys(finished.details.files).length, 4)
    assert.equal(objects.size, 4)
    const balance = database.prepare("SELECT available, spent, held FROM starter_batch_balance WHERE id = 'chg-nb1'").get()
    assert.deepEqual({ available: balance.available, spent: balance.spent, held: balance.held }, { available: 50, spent: 10, held: 0 })

    // Old session must be rejected on asset access; new session downloads all 4 assets HTTP 200 byte-for-byte.
    await assert.rejects(() => service.find(oldCtx, { taskId: job.taskId }), { code: 'not_found' })
    database.prepare("INSERT INTO starter_sessions VALUES (?, 'u-nb1', 'acc-nb1', 0, unixepoch() + 3600)").run(newCred)
    const newCtx = { userId: 'u-nb1', accountId: 'acc-nb1', scopeVersion: 0, credential: newCred, source: 'session' }
    const found = await service.find(newCtx, { taskId: job.taskId })
    for (const [asset, expected] of Object.entries(payloadBytes)) {
      const res = await service.asset(found, asset, new Request(`${origin}/api/media/tasks/${job.taskId}/assets/${asset}`), newCtx)
      assert.equal(res.status, 200)
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), expected)
    }
  }
})

test('I6 round-3 real commerce ledger: deleteSelfAccount racing inside first bucket.head prevents charge, leaves 0 personal objects, and keeps team objects intact', {
  skip: !process.env.STARTER_COMMERCE_FIXTURE,
}, async t => {
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { adaptCommerce } = await import('../../src/media/commerce.ts')
  const { digest } = await import('../../src/media/contracts.ts')
  const root = resolve(process.env.STARTER_COMMERCE_FIXTURE)
  const ledger = await import(pathToFileURL(resolve(root, 'src/commerce/tasks.ts')).href)
  const accountsMod = await import(pathToFileURL(resolve(root, 'src/commerce/accounts.ts')).href)

  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  database.exec('PRAGMA foreign_keys = ON')
  for (const migration of [
    '0001_identity.sql', '0002_billing.sql', '0003_dodo_portal.sql', '0004_account_settings.sql',
    '0005_resources.sql', '0006_auth_and_audit.sql', '0007_integrity_and_verification.sql',
    '0008_consistency_and_hardening.sql',
  ]) {
    database.exec(readFileSync(resolve(root, 'commerce/migrations', migration), 'utf8'))
  }
  database.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
  const rawToken = 'c'.repeat(64)
  const cred = await digest(rawToken)
  database.exec(`
    INSERT INTO starter_environment VALUES (1, '${origin}', 'test');
    INSERT INTO starter_users(id, login_hash, email_verified) VALUES ('u-i6', 'h-i6', 1), ('u-team-owner', 'h-to', 1);
    INSERT INTO starter_accounts VALUES ('acc-i6-personal', 'personal', 'u-i6'), ('acc-i6-team', 'team', NULL);
    INSERT INTO starter_members VALUES ('acc-i6-personal', 'u-i6', 'owner'), ('acc-i6-team', 'u-team-owner', 'owner');
    INSERT INTO starter_sessions VALUES ('${cred}', 'u-i6', 'acc-i6-personal', 0, unixepoch() + 3600);
    INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
      VALUES ('ord-i6', 'acc-i6-personal', 'u-i6', 'rk-i6', 'stripe', 'test', 'pack60', 'price_60', 'pack', 60, 600, 'USD', 'paid', unixepoch() - 60);
    INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
      VALUES ('chg-i6', 'ord-i6', 'stripe', 'test', 'pay-i6', 'one', 600, 'USD', 60);
    INSERT INTO starter_credit_batches(id, account_id, units, starts)
      VALUES ('chg-i6', 'acc-i6-personal', 60, unixepoch() - 60);
  `)

  // Seed an independent team job + shared object that MUST stay untouched.
  const teamObjKey = 'media/team/shared-film.mp4'
  database.prepare(`INSERT INTO starter_media_jobs(id, task_id, account_id, task_key, input_hash, status, units, details, revision, next_at, created_at)
    VALUES ('job-team', 'task-team', 'acc-i6-team', 'team-key-001', 'h', 'succeeded', 10, ?, 1, 0, 100)`)
    .run(JSON.stringify({ input: { kind: 'image', intro: '', music: false }, step: 1, total: 1, source: {}, files: { film: teamObjKey } }))

  const d1 = localD1(database)
  // Full Database adapter with batch() for deleteSelfAccount
  const commerceDb = {
    prepare: q => d1.prepare(q),
    async batch(stmts) {
      database.exec('BEGIN')
      try {
        const res = []
        for (const s of stmts) res.push(await s.run())
        database.exec('COMMIT')
        return res
      } catch (e) {
        database.exec('ROLLBACK')
        throw e
      }
    },
  }

  const objects = new Map([[teamObjKey, Buffer.from('team-shared-bytes')]])
  const ctx = { userId: 'u-i6', accountId: 'acc-i6-personal', scopeVersion: 0, credential: cred, kind: 'personal', role: 'owner', source: 'session' }
  let deleteOnFirstHead = true
  const bucket = {
    async put(key, data) { objects.set(key, data) },
    async head(key) {
      const val = objects.get(key)
      if (deleteOnFirstHead) {
        deleteOnFirstHead = false
        // Race: deleteSelfAccount commits right inside the first bucket.head() call!
        await accountsMod.deleteSelfAccount(commerceDb, ctx, new URL(`${origin}/account`), 'DELETE', {
          async delete() { throw new Error('TRANSIENT_R2_DELETE_DURING_ACCOUNT_DELETE') },
        })
      }
      return val ? { size: val.length } : null
    },
    async get(key) {
      const val = objects.get(key)
      if (!val) return null
      const res = new Response(val)
      return { size: val.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
    },
    async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k) },
  }
  const fakeRenderer = {
    getByName() {
      return {
        async fetch(url) {
          if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
          const b64 = Buffer.from('i6-personal-bytes').toString('base64')
          return Response.json({ film: b64, voice: b64, captions: b64, bundle: b64 })
        },
      }
    },
  }

  let clock = 950_000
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
  const service = new MediaService(env, adaptCommerce(ledger), () => true, fetch, () => clock)
  const job = await service.submit(ctx, {
    taskKey: 'i6-settle-delete-race-001',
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

  // Render -> settling (4 personal objects + 1 team object = 5).
  clock += 1_000
  await service.process(job.taskId)
  assert.equal(objects.size, 5)

  // Settle: deleteSelfAccount fires inside first bucket.head -> DB trigger blocks credit charge (0 spent!).
  clock += 1_000
  await service.process(job.taskId)
  await service.sweep()

  const balance = database.prepare("SELECT available, spent, held FROM starter_batch_balance WHERE id = 'chg-i6'").get()
  assert.deepEqual({ available: balance.available, spent: balance.spent, held: balance.held }, { available: 60, spent: 0, held: 0 })
  assert.equal((database.prepare('SELECT deleted_at FROM starter_user_status WHERE user_id = ?').get('u-i6')).deleted_at !== null, true)
  // Personal objects must be strictly 0; team object must remain 100% intact.
  assert.deepEqual([...objects.keys()], [teamObjKey])
  assert.equal((database.prepare('SELECT count(*) AS n FROM starter_file_purges').get()).n, 0)
  const teamJob = JSON.parse((database.prepare("SELECT details FROM starter_media_jobs WHERE id = 'job-team'").get()).details)
  assert.equal(teamJob.files.film, teamObjKey)
})

test('NB1 round-4 hardening: needs_review stays stable across 301s+, service.usage matches spent ledger, and truncated manifests fail/review instead of succeeding with 3 assets', {
  skip: !process.env.STARTER_COMMERCE_FIXTURE,
}, async t => {
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { adaptCommerce } = await import('../../src/media/commerce.ts')
  const { digest } = await import('../../src/media/contracts.ts')
  const root = resolve(process.env.STARTER_COMMERCE_FIXTURE)
  const ledger = await import(pathToFileURL(resolve(root, 'src/commerce/tasks.ts')).href)

  const setupRealLedger = async (dropSettleAck) => {
    const database = new DatabaseSync(':memory:')
    t.after(() => database.close())
    database.exec('PRAGMA foreign_keys = ON')
    for (const migration of [
      '0001_identity.sql', '0002_billing.sql', '0003_dodo_portal.sql', '0004_account_settings.sql',
      '0005_resources.sql', '0006_auth_and_audit.sql', '0007_integrity_and_verification.sql',
      '0008_consistency_and_hardening.sql',
    ]) {
      database.exec(readFileSync(resolve(root, 'commerce/migrations', migration), 'utf8'))
    }
    database.exec(readFileSync(new URL('../../media/migrations/0001_media_jobs.sql', import.meta.url), 'utf8'))
    const cred = await digest('c'.repeat(64))
    database.exec(`
      INSERT INTO starter_environment VALUES (1, '${origin}', 'test');
      INSERT INTO starter_users(id, login_hash, email_verified) VALUES ('u-r4', 'h-r4', 1);
      INSERT INTO starter_accounts VALUES ('acc-r4', 'personal', 'u-r4');
      INSERT INTO starter_members VALUES ('acc-r4', 'u-r4', 'owner');
      INSERT INTO starter_sessions VALUES ('${cred}', 'u-r4', 'acc-r4', 0, unixepoch() + 3600);
      INSERT INTO starter_orders(id, account_id, buyer_id, request_key, provider, environment, sku, product_ref, kind, units, minor_amount, currency, status, created)
        VALUES ('ord-r4', 'acc-r4', 'u-r4', 'rk-r4', 'stripe', 'test', 'pack60', 'price_60', 'pack', 60, 600, 'USD', 'paid', unixepoch() - 60);
      INSERT INTO starter_charges(id, order_id, provider, environment, payment_ref, cycle_ref, minor_amount, currency, units)
        VALUES ('chg-r4', 'ord-r4', 'stripe', 'test', 'pay-r4', 'one', 600, 'USD', 60);
      INSERT INTO starter_credit_batches(id, account_id, units, starts)
        VALUES ('chg-r4', 'acc-r4', 60, unixepoch() - 60);
    `)
    const objects = new Map()
    const bucket = {
      async put(key, data) { objects.set(key, data) },
      async head(key) { return objects.has(key) ? { size: objects.get(key).length } : null },
      async get(key) {
        const val = objects.get(key)
        if (!val) return null
        const res = new Response(val)
        return { size: val.length, body: res.body, arrayBuffer: () => res.arrayBuffer() }
      },
      async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k) },
    }
    const fakeRenderer = {
      getByName() {
        return {
          async fetch(url) {
            if (String(url).endsWith('/health')) return new Response(null, { status: 204 })
            const b64 = Buffer.from('r4-nb1-bytes').toString('base64')
            return Response.json({ film: b64, voice: b64, captions: b64, bundle: b64 })
          },
        }
      },
    }
    let clock = 1_000_000
    const baseCommerce = adaptCommerce(ledger)
    let dropOnce = dropSettleAck
    const wrappedCommerce = {
      ...baseCommerce,
      async settleTask(db, id) {
        const res = await baseCommerce.settleTask(db, id)
        if (dropOnce && res === 'spent') {
          dropOnce = false
          throw new Error('SIMULATED_SETTLE_ACK_LOST')
        }
        return res
      },
    }
    const env = {
      DEMO_MODE: 'false',
      MEDIA_LIVE: 'true',
      COMMERCE_ORIGIN: origin,
      COMMERCE_DB: localD1(database),
      MEDIA_UNITS: '{"launch-assistant":10}',
      MEDIA_CALLBACK_ORIGIN: origin,
      BF16_API_KEY: 'fixture-bf16',
      EVOLINK_API_KEY: 'fixture-evo',
      MEDIA_QUEUE: { async send() {} },
      MEDIA_BUCKET: bucket,
      MEDIA_RENDERER: fakeRenderer,
    }
    const service = new MediaService(env, wrappedCommerce, () => true, fetch, () => clock)
    const ctx = { userId: 'u-r4', accountId: 'acc-r4', scopeVersion: 0, credential: cred, source: 'session' }
    const prepareSettling = async (taskKey) => {
      const job = await service.submit(ctx, { taskKey, kind: 'launch-assistant', intro: 'Focus timer', confirmUnits: 10 })
      const loaded = await service.store.task(job.taskId)
      await service.store.update(loaded, {
        status: 'processing',
        nextAt: clock,
        details: { ...loaded.details, step: loaded.details.total - 1, script: { copy: 'c', scene: 's', lines: ['a', 'b'] } },
      })
      clock += 1_000
      await service.process(job.taskId)
      return service.store.task(job.taskId)
    }
    return {
      database, objects, service, ctx, prepareSettling,
      advanceClock: ms => { clock += ms },
    }
  }

  // Case 1: Spent + missing R2 film -> 151s -> needs_review, usage matches ledger 50/10/0, advancing 301s+ NEVER jumps to releasing/authorization_revoked.
  {
    const s = await setupRealLedger(true)
    const settling = await s.prepareSettling('nb1-r4-stable-001')
    s.advanceClock(1_000)
    await assert.rejects(() => s.service.process(settling.taskId), /SIMULATED_SETTLE_ACK_LOST/)
    // Remove film object from R2.
    s.objects.delete(settling.details.files.film)

    s.advanceClock(151_000)
    await s.service.process(settling.taskId)
    const afterFirst = await s.service.store.task(settling.taskId)
    assert.equal(afterFirst.status, 'needs_review')
    assert.equal(afterFirst.details.issue, 'spent_deliverable_missing')
    assert.deepEqual(await s.service.usage(s.ctx), { settledUnits: 10, reservedUnits: 0, availableUnits: 50 })

    // Advance 301s and run both sweep() and process(): MUST stay strictly in needs_review!
    s.advanceClock(301_000)
    await s.service.sweep()
    await s.service.process(settling.taskId)
    const afterLater = await s.service.store.task(settling.taskId)
    assert.equal(afterLater.status, 'needs_review')
    assert.equal(afterLater.details.issue, 'spent_deliverable_missing')
    assert.equal(s.objects.size, 3)
    assert.deepEqual(await s.service.usage(s.ctx), { settledUnits: 10, reservedUnits: 0, availableUnits: 50 })
    // Fallback store.usage() without commerce summary must ALSO count spent needs_review as settled, not reserved.
    assert.deepEqual(await s.service.store.usage('acc-r4'), { settledUnits: 10, reservedUnits: 0 })
  }

  // Case 2a: Removing BOTH R2 film object AND details.files.film before first settle -> failed / deliverable_missing, 0 spent (60/0/0).
  {
    const s = await setupRealLedger(false)
    const settling = await s.prepareSettling('nb1-r4-trunc-held-001')
    s.objects.delete(settling.details.files.film)
    const truncatedFiles = { ...settling.details.files }
    delete truncatedFiles.film
    await s.service.store.update(settling, { details: { ...settling.details, files: truncatedFiles } })

    s.advanceClock(1_000)
    await s.service.process(settling.taskId)
    const finalJob = await s.service.store.task(settling.taskId)
    assert.equal(finalJob.status, 'failed')
    assert.equal(finalJob.details.issue, 'deliverable_missing')
    const balance = s.database.prepare("SELECT available, spent, held FROM starter_batch_balance WHERE id = 'chg-r4'").get()
    assert.deepEqual({ available: balance.available, spent: balance.spent, held: balance.held }, { available: 60, spent: 0, held: 0 })
  }

  // Case 2b: Removing BOTH R2 film object AND details.files.film after spent ack loss -> needs_review / spent_deliverable_missing (NEVER succeeded with 3 files!).
  {
    const s = await setupRealLedger(true)
    const settling = await s.prepareSettling('nb1-r4-trunc-spent-001')
    s.advanceClock(1_000)
    await assert.rejects(() => s.service.process(settling.taskId), /SIMULATED_SETTLE_ACK_LOST/)
    const current = await s.service.store.task(settling.taskId)
    s.objects.delete(current.details.files.film)
    const truncatedFiles = { ...current.details.files }
    delete truncatedFiles.film
    await s.service.store.update(current, { details: { ...current.details, files: truncatedFiles } })

    s.advanceClock(151_000)
    await s.service.process(settling.taskId)
    const recovered = await s.service.store.task(settling.taskId)
    assert.equal(recovered.status, 'needs_review')
    assert.equal(recovered.details.issue, 'spent_deliverable_missing')
    assert.deepEqual(recovered.details.compensation.missingAssets, ['film'])
    assert.deepEqual(await s.service.usage(s.ctx), { settledUnits: 10, reservedUnits: 0, availableUnits: 50 })
  }
})
