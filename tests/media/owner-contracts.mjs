import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ownerSetup } from '../../media/owner-setup.mjs'
import { allowedOutputHosts, configuration } from '../../src/media/config.ts'
import { defaultEvoLinkOutputHosts } from '../../media/output-hosts.ts'
import { digest } from '../../src/media/contracts.ts'
import { mediaHttp } from '../../src/media/http.ts'
import { ownerEntitlement, ownerSession } from '../../src/media/owner.ts'
import { Providers } from '../../src/media/providers.ts'
import { MediaService } from '../../src/media/service.ts'

const origin = 'https://fixture-launch.example'
const code = 'a'.repeat(64)
const demoCode = 'b'.repeat(64)
const installed = () => true
const body = request => request.json()
const zipPath = process.env.STARTER_OWNER_MEDIA_FIXTURE

function binding(sqlite) {
  return { prepare(sql) {
    const statement = sqlite.prepare(sql)
    function bound(params) {
      return {
        bind: (...values) => bound(values),
        async first() { return statement.get(...params) ?? null },
        async all() { return { results: statement.all(...params) } },
        async run() { return { meta: { changes: Number(statement.run(...params).changes) } } },
      }
    }
    return bound([])
  } }
}

async function fixture(t, wire, render) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  for (const path of ['media/migrations/0001_media_jobs.sql', 'media/owner-migrations/0001_owner_media.sql']) {
    db.exec(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'))
  }
  db.exec("CREATE TABLE starter_owner_environment (slot INTEGER PRIMARY KEY, origin TEXT NOT NULL, mode TEXT NOT NULL)")
  db.prepare("INSERT INTO starter_owner_environment VALUES(1, ?, 'owner')").run(origin)
  const queued = []
  const files = new Map()
  const env = {
    DEMO_MODE: 'false', MEDIA_LIVE: 'true', MEDIA_OWNER_MODE: 'true', MEDIA_OWNER_ORIGIN: origin,
    MEDIA_OWNER_DB: binding(db), MEDIA_OWNER_LOGIN_HASH: await digest(code),
    DEMO_ACCESS_CODE: demoCode, SESSION_SECRET: 'fixture-demo-session-signature-only',
    BF16_API_KEY: 'fixture-bf16-key', EVOLINK_API_KEY: 'fixture-evo-key',
    MEDIA_CALLBACK_ORIGIN: origin, MEDIA_MUSIC: 'true',
    MEDIA_EXTERNAL: 'true', COMMERCE_AGENT: 'true',
    COMMERCE_DB: { prepare() { assert.fail('Owner mode touched the Commerce DB') } },
    MEDIA_QUEUE: { async send(task) { queued.push(task) } },
    MEDIA_BUCKET: {
      async put(key, data) { files.set(key, data) },
      async head(key) { return files.has(key) ? { size: files.get(key).length } : null },
      async get(key, options) {
        const bytes = files.get(key)
        if (!bytes) return null
        const range = options?.range
        const part = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes
        const data = new Response(part)
        return { size: bytes.length, body: data.body, arrayBuffer: () => data.arrayBuffer() }
      },
      async delete(keys) { for (const key of keys) files.delete(key) },
    },
    MEDIA_RENDERER: { getByName: () => ({ fetch: render ?? (() => new Response(null, { status: 204 })) }) },
  }
  let now = 120_000
  const service = new MediaService(env, ownerEntitlement, installed, wire, () => now)
  return { env, service, db, queued, tick: id => { now += 21_000; return service.process(id) } }
}

function request(path, method, input, headers = {}) {
  return new Request(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    ...(input ? { body: JSON.stringify(input) } : {}) })
}

async function login(env) {
  return ownerSession(request('/api/media/owner-session', 'POST', { code }), env, installed, body)
}

async function auth(f) {
  const signed = await login(f.env)
  assert.equal(signed.status, 204)
  assert.match(signed.headers.get('Set-Cookie'), /Secure; HttpOnly; SameSite=Strict/)
  const Cookie = signed.headers.get('Set-Cookie').split(';')[0]
  const list = await mediaHttp(request('/api/media/tasks', 'GET', null, { Cookie }), f.service, body)
  assert.equal(list.status, 200)
  const { scope } = await list.json()
  return { Cookie, 'X-Media-Scope': scope }
}

const launch = { kind: 'launch-assistant', taskKey: 'fixture-first-run-key', intro: 'A timer for focus', music: true }
const submit = (f, data, headers) => mediaHttp(request('/api/media/tasks', 'POST', data, headers), f.service, body)
const readTask = (f, id, headers) => mediaHttp(request('/api/media/tasks/' + id, 'GET', null, headers), f.service, body)

test('one-time owner login is isolated from demo, cross-origin, API and disabled environments', async t => {
  const f = await fixture(t, () => assert.fail('fixture unexpectedly requested inference'))
  assert.equal((await submit(f, { ...launch, confirmOwnerSpend: true }, { Cookie: 'launch_demo=' + demoCode })).status, 401)
  assert.equal((await ownerSession(request('/api/media/owner-session', 'POST', { code }, { Origin: 'https://elsewhere.example' }),
    f.env, installed, body)).status, 403)
  assert.equal((await ownerSession(request('/api/media/owner-session', 'POST', { code: demoCode }), f.env, installed, body)).status, 401)
  for (const settings of [{ OFFICIAL_DEMO: 'true' }, { TEST_PROTECTION: 'true' }, { BF16_API_KEY: undefined }, { EVOLINK_API_KEY: undefined }]) {
    const env = { ...f.env, ...settings }
    assert.equal(configuration(env, ownerEntitlement, installed).requested, false)
    assert.equal((await login(env)).status, 404)
  }
  for (const field of ['MEDIA_OWNER_DB', 'MEDIA_OWNER_LOGIN_HASH', 'MEDIA_QUEUE', 'MEDIA_BUCKET', 'MEDIA_RENDERER']) {
    const env = { ...f.env, [field]: undefined }
    assert.equal((await login(env)).status, 404, field)
  }
  const same = await Promise.all([login(f.env), login(f.env)])
  assert.deepEqual(same.map(response => response.status).sort(), [204, 409])
  const cookies = same.find(response => response.status === 204).headers.get('Set-Cookie')
  assert.doesNotMatch(await same.find(response => response.status === 409).text(), new RegExp(code))
  const Cookie = cookies.split(';')[0]
  assert.equal((await mediaHttp(request('/api/v1/media/tasks', 'GET', null, { Cookie, Authorization: 'Bearer anything' }),
    f.service, body)).status, 404)
  const scope = await f.service.account(request('/api/media/tasks', 'GET', null, { Cookie }), false)
  const task = await ownerEntitlement.reserveTask(f.env.MEDIA_OWNER_DB, scope, {
    taskKey: 'private-demo-only', inputHash: await digest('offline'), units: 1,
  })
  const canRead = () => ownerEntitlement.canReadTask(f.env.MEDIA_OWNER_DB, task.taskId, scope)
  assert.equal(await canRead(), true)
  assert.equal((await ownerSession(request('/api/media/owner-session', 'DELETE', null, { Cookie }),
    f.env, installed, body)).status, 204)
  assert.equal(await canRead(), false)
  assert.equal((await login(f.env)).status, 409)
  assert.equal((await submit(f, { ...launch, confirmOwnerSpend: true }, { Cookie })).status, 401)
  f.db.prepare('UPDATE starter_owner_environment SET origin = ?').run('https://different.example')
  const rotated = 'c'.repeat(64)
  assert.equal((await ownerSession(request('/api/media/owner-session', 'POST', { code: rotated }),
    { ...f.env, MEDIA_OWNER_LOGIN_HASH: await digest(rotated) }, installed, body)).status, 503)
})

test('failed and uncertain work replays the same request and confirmed later work stays available', async t => {
  let posts = 0
  const f = await fixture(t, async () => {
    posts++
    return new Response(null, { status: posts === 1 ? 400 : 500 })
  })
  const headers = await auth(f)
  assert.equal(f.service.config.ownerFirstRun, true)
  assert.equal(f.service.config.external, false)
  assert.equal((await submit(f, launch, headers)).status, 409)
  assert.equal((await submit(f, { ...launch, confirmUnits: 1 }, headers)).status, 409)
  const candidates = [{ ...launch, confirmOwnerSpend: true },
    { ...launch, confirmOwnerSpend: true, taskKey: 'fixture-other-task-key' }]
  const competing = await Promise.all(candidates.map(data => submit(f, data, headers)))
  assert.deepEqual(competing.map(response => response.status).sort(), [202, 409])
  const winner = competing.findIndex(response => response.status === 202)
  const options = candidates[winner]
  const task = await competing[winner].json()
  for (let n = 0; n < 3; n++) await f.tick(task.taskId)
  const failed = await (await readTask(f, task.taskId, headers)).json()
  assert.equal(failed.status, 'failed')
  const replay = await (await submit(f, options, headers)).json()
  assert.equal(replay.taskId, task.taskId)
  assert.equal(replay.status, 'failed')
  assert.equal(posts, 1)
  assert.equal((await submit(f, { ...options, intro: 'changed' }, headers)).status, 409)
  const nextOptions = { ...options, taskKey: 'fixture-next-task-key' }
  const next = await (await submit(f, nextOptions, headers)).json()
  assert.notEqual(next.taskId, task.taskId)
  await f.tick(next.taskId)
  await f.tick(next.taskId)
  const review = await (await submit(f, nextOptions, headers)).json()
  assert.equal(review.taskId, next.taskId)
  assert.equal(review.status, 'needs_review')
  await f.tick(next.taskId)
  assert.equal(posts, 2)
})

test('owner downloads stay private across range reads and logout during object retrieval', async t => {
  const f = await fixture(t, () => assert.fail('no provider request expected'))
  const headers = await auth(f)
  const { taskId } = await (await submit(f, { ...launch, confirmOwnerSpend: true }, headers)).json()
  const job = await f.service.store.task(taskId)
  const key = 'offline-output'
  await f.env.MEDIA_BUCKET.put(key, new TextEncoder().encode('local'))
  await ownerEntitlement.settleTask(f.env.MEDIA_OWNER_DB, taskId)
  await f.service.store.update(job, { status: 'succeeded', details: { ...job.details, files: { copy: key } } })
  const item = await (await readTask(f, taskId, headers)).json()
  const path = item.assets[0].path
  const read = (method, credentials) => mediaHttp(request(path, method, null, credentials), f.service, body)
  assert.equal((await read('GET', { Cookie: 'starter_account=' + code })).status, 401)
  assert.equal((await read('HEAD', headers)).status, 200)
  const range = await read('GET', { ...headers, Range: 'bytes=1-3' })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), 'oca')
  const get = f.env.MEDIA_BUCKET.get
  f.env.MEDIA_BUCKET.get = async (...args) => {
    const response = await get(...args)
    const logout = await ownerSession(request('/api/media/owner-session', 'DELETE', null, headers), f.env, installed, body)
    assert.equal(logout.status, 204)
    return response
  }
  assert.equal((await read('GET', headers)).status, 404)
  assert.equal((await read('HEAD', headers)).status, 401)
})

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function buildSyntheticZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, data] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8')
    const content = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const crc = crc32(content)
    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(content.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)
    localParts.push(local, content)

    const central = Buffer.alloc(46 + nameBytes.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(content.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)
    centralParts.push(central)
    offset += local.length + content.length
  }
  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralDir, eocd])
}

function syntheticArchiveFixture() {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
  const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d])
  const mp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00])])
  const entries = {
    'poster.jpg': jpeg,
    'source-clip.mp4': mp4,
    'voice-01.mp3': mp3,
    'voice-02.mp3': Buffer.concat([mp3, Buffer.from([0x01])]),
    'launch-copy.txt': Buffer.from('A calm timer built for focused tea sessions.', 'utf8'),
    'captions.vtt': Buffer.from(
      'WEBVTT\n\n00:00:00.167 --> 00:00:04.200\nBrew every cup with calm timing.\n\n00:00:08.000 --> 00:00:12.400\nTry Focus Timer today.\n',
      'utf8',
    ),
    'launch-film.mp4': Buffer.concat([mp4, Buffer.from('film')]),
    'launch-film-no-music.mp4': Buffer.concat([mp4, Buffer.from('clean')]),
    'voiceover.mp3': Buffer.concat([mp3, Buffer.from('mix')]),
    'music.mp3': Buffer.concat([mp3, Buffer.from('bgm')]),
  }
  const zip = buildSyntheticZip(entries)
  return {
    zip,
    member: name => {
      const value = entries[name]
      assert.ok(value, `Missing synthetic archive member: ${name}`)
      return value
    },
  }
}

test('owner launch traverses providers, queue, render binding and private downloads with synthetic or authorized archive', async t => {
  let zip
  let member
  if (zipPath) {
    zip = readFileSync(zipPath)
    assert.equal(createHash('sha256').update(zip).digest('hex'), 'f12d2d0516ba63477aead4f3f69fc1e151f4fcd2ce541a85b86487d044f808d4')
    member = name => execFileSync('unzip', ['-p', zipPath, name], { maxBuffer: 8 * 1024 * 1024 })
  } else {
    const synthetic = syntheticArchiveFixture()
    zip = synthetic.zip
    member = synthetic.member
  }
  const keys = { image: 'poster.jpg', video: 'source-clip.mp4', voice0: 'voice-01.mp3', voice1: 'voice-02.mp3' }
  const submitted = []
  const tasks = new Map()
  let videoDownloads = 0
  const f = await fixture(t, async (address, options) => {
    const url = new URL(address)
    if (url.hostname === 'files.evolink.ai') {
      assert.equal(new Headers(options.headers).has('Authorization'), false)
      assert.equal(options.redirect, 'error')
      const key = url.pathname.slice(1)
      if (key === 'video' && ++videoDownloads === 1) {
        tasks.get('provider-local-video').results[0] = 'https://files.evolink.ai/video?fixture=refreshed'
        return new Response(null, { status: 403 })
      }
      if (key === 'video') assert.equal(url.searchParams.get('fixture'), 'refreshed')
      return new Response(member(keys[key]), { headers: { 'Content-Type': key.startsWith('voice') ? 'audio/mpeg'
        : key === 'image' ? 'image/jpeg' : 'video/mp4' } })
    }
    assert.equal(options.redirect, 'error')
    if (url.hostname === 'api.bf16.ai') {
      assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer fixture-bf16-key')
      const input = JSON.parse(options.body)
      assert.equal(input.model, 'deepseek/deepseek-v4.1-flash-uncensored')
      assert.equal(input.max_tokens, 540)
      assert.equal(input.reasoning_effort, 'none')
      assert.equal(options.method, 'POST')
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        copy: member('launch-copy.txt').toString().trim(), scene: 'A focus timer',
        lines: [...member('captions.vtt').toString().matchAll(/-->[^\n]+\n([^\n]+)/g)].map(match => match[1]),
      }) } }] })
    }
    assert.equal(url.hostname, 'api.evolink.ai')
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer fixture-evo-key')
    if (!options.method || options.method === 'GET') return Response.json(tasks.get(url.pathname.split('/').at(-1)))
    const input = JSON.parse(options.body)
    const key = ['image', 'voice0', 'voice1', 'video'][submitted.length]
    const model = key === 'image' ? 'doubao-seedream-5.0-flash'
      : key === 'video' ? 'wan2.6-text-to-video' : 'doubao-seed-audio-1-0'
    assert.equal(input.model, model)
    assert.ok(input.callback_url.startsWith(origin + '/api/media-hooks/'))
    if (key === 'video') {
      assert.equal(url.pathname, '/v1/videos/generations')
      assert.deepEqual([input.quality, input.duration, input.aspect_ratio, input.prompt_extend], ['720p', 5, '9:16', false])
    } else if (key === 'image') {
      assert.equal(url.pathname, '/v1/images/generations')
      assert.deepEqual([input.quality, input.size, input.n], ['2K', '9:16', 1])
    } else {
      assert.equal(url.pathname, '/v1/audios/generations')
      assert.deepEqual([input.format, input.speech_rate], ['mp3', 1.2])
    }
    submitted.push(key)
    const id = 'provider-local-' + key
    const href = 'https://files.evolink.ai/' + key + '?fixture=original'
    const payload = key === 'image' ? { results: [{ url: href }] } : key === 'voice0' ? { results: [href] }
      : key === 'voice1' ? { result_data: [{ audio_url: href, format: 'mp3' }] } : { results: [href] }
    tasks.set(id, { id, model, status: 'completed', progress: 100, ...payload })
    return Response.json({ id, model, status: 'pending' })
  }, async (address, options) => {
    if (new URL(address).pathname === '/health') return new Response(null, { status: 204 })
    const input = JSON.parse(options.body)
    assert.equal(input.bookends, 'clip')
    for (const [name, filename] of Object.entries(keys)) {
      assert.deepEqual(Buffer.from(input.source[name], 'base64'), member(filename))
    }
    const fixtures = { film: 'launch-film.mp4', clean: 'launch-film-no-music.mp4', voice: 'voiceover.mp3',
      captions: 'captions.vtt', music: 'music.mp3' }
    return Response.json({ ...Object.fromEntries(Object.entries(fixtures).map(([key, name]) => [key, member(name).toString('base64')])),
      bundle: zip.toString('base64') })
  })
  const headers = await auth(f)
  const options = { ...launch, confirmOwnerSpend: true }
  const created = await (await submit(f, options, headers)).json()
  let response
  for (let attempt = 0; attempt < 15; attempt++) {
    const id = f.queued.shift()
    assert.equal(id, created.taskId)
    await f.tick(id)
    response = await (await readTask(f, id, headers)).json()
    if (response.status === 'succeeded') break
  }
  assert.equal(response.status, 'succeeded')
  assert.equal(response.mode, 'live')
  const archive = response.assets.find(item => item.asset === 'bundle')
  const noAuth = await mediaHttp(request(archive.path, 'GET'), f.service, body)
  assert.equal(noAuth.status, 401)
  const download = await mediaHttp(request(archive.path + '?download', 'GET', null, headers), f.service, body)
  assert.match(download.headers.get('Content-Disposition'), /^attachment/)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), zip)
  assert.deepEqual(submitted, ['image', 'voice0', 'voice1', 'video'])
  assert.equal(videoDownloads, 2)
  const duplicate = await (await submit(f, options, headers)).json()
  assert.equal(duplicate.taskId, created.taskId)
  assert.equal(duplicate.status, 'succeeded')

  const rotation = 'c'.repeat(64)
  f.env.MEDIA_OWNER_LOGIN_HASH = await digest(rotation)
  assert.equal((await readTask(f, created.taskId, headers)).status, 401)
  const relogin = await ownerSession(request('/api/media/owner-session', 'POST', { code: rotation }), f.env, installed, body)
  assert.equal(relogin.status, 204)
  assert.equal((await readTask(f, created.taskId, { Cookie: relogin.headers.get('Set-Cookie').split(';')[0] })).status, 200)
})

test('the owner command hands only the two provider credentials and generated secrets to the deployment layer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'starter-owner-contract-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'app')
  const featureDir = join(project, 'src/features/installed')
  await mkdir(featureDir, { recursive: true })
  await Promise.all(['media', 'launch-assistant'].map(name => writeFile(join(featureDir, name + '.ts'), 'export {}\n')))
  await writeFile(join(project, 'starter.json'), '{"name":"fixture-launch"}')
  const site = join(project, 'site.config.json')
  await writeFile(site, '{"analytics":{"limits":"kept"}}')
  const path = join(root, 'source.json')
  await writeFile(path, '{"BF16_API_KEY":"fixture-bf16-only-outside-repo","EVOLINK_API_KEY":"fixture-evo-only-outside-repo"}', { mode: 0o600 })
  const opts = { 'secrets-file': path, 'credential-root': root }
  const checks = []
  const deploy = (args, child) => {
    if (args.includes('--discover-url')) return '{"origin":"https://fixture-launch.example.workers.dev"}'
    assert.equal(child.env.STARTER_MEDIA_OWNER_ORIGIN, 'https://fixture-launch.example.workers.dev')
    assert.ok(args.includes('--create-missing') && args.includes('--apply-migrations'))
    if (args.includes('--resume-image-tag')) {
      assert.equal(args.includes('--secrets-file'), false)
      checks.push({ image: args[args.indexOf('--resume-image-tag') + 1] })
      return
    }
    const secrets = args[args.indexOf('--secrets-file') + 1]
    checks.push({ secrets, payload: JSON.parse(readFileSync(secrets, 'utf8')) })
  }
  await ownerSetup(project, { 'dry-run': true }, () => assert.fail('dry run dispatched'), {})
  const first = await ownerSetup(project, opts, deploy, {})
  assert.equal((await stat(first.credential)).mode & 0o777, 0o600)
  const firstCode = JSON.parse(await readFile(first.credential, 'utf8')).code
  assert.equal(await digest(firstCode), checks[0].payload.MEDIA_OWNER_LOGIN_HASH)
  assert.equal(checks[0].payload.BF16_API_KEY, 'fixture-bf16-only-outside-repo')
  assert.equal(checks[0].payload.EVOLINK_API_KEY, 'fixture-evo-only-outside-repo')
  assert.equal(Object.keys(checks[0].payload).length, 5)
  await assert.rejects(stat(checks[0].secrets), { code: 'ENOENT' })
  assert.equal(JSON.parse(await readFile(site, 'utf8')).analytics.limits, 'kept')
  const media = JSON.parse(await readFile(site, 'utf8')).media
  assert.deepEqual(media.units, { 'launch-assistant': 1 })
  assert.deepEqual(media.outputHosts, ['files.evolink.ai', 'cdn.evolink.ai'])
  const second = await ownerSetup(project, opts, deploy, {})
  assert.equal(second.credential, first.credential)
  assert.equal(checks[1].payload.MEDIA_OWNER_LOGIN_HASH, checks[0].payload.MEDIA_OWNER_LOGIN_HASH)
  await ownerSetup(project, { ...opts, rotate: true }, deploy, {})
  assert.notEqual(checks[2].payload.MEDIA_OWNER_LOGIN_HASH, checks[0].payload.MEDIA_OWNER_LOGIN_HASH)
  await writeFile(site, JSON.stringify({ media: { ...media, outputHosts: ['owner-results.example.org'] } }))
  await ownerSetup(project, opts, deploy, {})
  assert.deepEqual(JSON.parse(await readFile(site, 'utf8')).media.outputHosts, ['owner-results.example.org'])
  await ownerSetup(project, { 'credential-root': root, 'resume-image-tag': 'verified-fixture-image' }, deploy, {})
  assert.deepEqual(checks.at(-1), { image: 'verified-fixture-image' })
  await writeFile(site, '{"officialDemo":true}')
  await assert.rejects(ownerSetup(project, opts, () => assert.fail('official host dispatched'), {}), /Official Demo/)
})

test('media output downloads pin hostnames, strip credentials and distinguish unavailable signed links', async () => {
  assert.deepEqual(allowedOutputHosts({}), defaultEvoLinkOutputHosts)
  const work = { input: launch }
  const id = 'provider-host-fixture'
  let fetched = []
  const testPoll = (link, status = 200, hostList) => {
    fetched = []
    const client = new Providers({ EVOLINK_API_KEY: 'local-test-key', MEDIA_OUTPUT_HOSTS: hostList }, async (url, options) => {
      fetched.push(url)
      if (url.startsWith('https://api.evolink.ai/')) {
        return Response.json({ id, model: 'doubao-seedream-5.0-flash', status: 'completed', results: [link] })
      }
      assert.equal(options.redirect, 'error')
      assert.equal(options.credentials, 'omit')
      assert.equal(new Headers(options.headers).has('authorization'), false)
      return new Response(status === 200 ? Uint8Array.of(255, 216, 255, 0) : null, { status })
    })
    return client.poll(work, 'image', id)
  }
  for (const host of ['files.evolink.ai', 'cdn.evolink.ai']) {
    await testPoll('https://' + host + '/image.jpg')
    assert.equal(fetched.length, 2)
  }
  for (const link of ['http://files.evolink.ai/file', 'https://files.evolink.ai:8443/file', 'https://u:p@files.evolink.ai/file',
    'https://x.files.evolink.ai/file', 'https://files.evolink.ai.evil.example/file', 'https://unlisted.evolink.ai/file']) {
    await assert.rejects(testPoll(link), { outcome: 'failed', issue: 'invalid_asset_host' })
    assert.equal(fetched.length, 1)
  }
  await testPoll('https://owner-results.example.org/image.jpg', 200, 'owner-results.example.org')
  await assert.rejects(testPoll('https://files.evolink.ai/image.jpg', 200, 'owner-results.example.org'), { issue: 'invalid_asset_host' })
  await assert.rejects(testPoll('https://files.evolink.ai/image.jpg', 200, '*.evolink.ai'), { issue: 'invalid_asset_host' })
  for (const status of [403, 404, 410]) {
    await assert.rejects(testPoll('https://files.evolink.ai/expired', status), { outcome: 'retry', issue: 'result_expired' })
  }
  for (const status of [206, 302]) {
    await assert.rejects(testPoll('https://files.evolink.ai/result', status), { outcome: 'failed', issue: 'invalid_asset' })
  }
})
