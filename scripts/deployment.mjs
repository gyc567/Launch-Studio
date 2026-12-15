import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { checkRuntime } from './runtime.ts'
import { outputHosts } from '../media/output-hosts.ts'

export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
export const output = resolve('.cloudflare/output/v1')
export const root = join(output, 'workers/default')
export const json = async path => JSON.parse(await readFile(path, 'utf8'))

export function targetOrigin(input, name) {
  const url = new URL(input)
  const host = url.hostname.split('.')
  if (url.protocol !== 'https:' || host.length !== 4 || host[0] !== name || !host[1] ||
      host.slice(2).join('.') !== 'workers.dev' || url.username || url.password || url.port ||
      url.href !== url.origin + '/') throw new Error('Use the exact HTTPS workers.dev origin of this Worker.')
  return url.origin
}

export function validateWorker(site, starter, worker) {
  checkRuntime(site)
  const { env, triggers = [], exports = {} } = worker
  const commerce = process.env.STARTER_COMMERCE_ACTIVE === 'true'
  const media = site.media?.enabled === true
  const owner = media && site.media.ownerMode === true
  const renderer = media && Boolean(site.media.units['launch-assistant'])
  const demo = !commerce && !media
  if (starter.name !== worker.name || !/^[a-z][a-z0-9-]{0,62}$/.test(worker.name) ||
      !worker.workersDev || worker.previewUrls !== false || env.ASSETS?.type !== 'assets' ||
      env.CF_VERSION_METADATA?.type !== 'version-metadata' ||
      env.TEST_PROTECTION?.value !== String(site.testProtection) ||
      env.OFFICIAL_DEMO?.value !== String(site.officialDemo === true) ||
      env.DEMO_MODE?.value !== String(demo) || worker.assets?.runWorkerFirst !== site.testProtection ||
      env.DEMO_ACCESS_CODE?.type !== 'secret' || env.SESSION_SECRET?.type !== 'secret' ||
      (site.testProtection && env.VERSION_READ_TOKEN?.type !== 'secret')) {
    throw new Error('Worker identity, assets, version metadata or access bindings disagree with site.config.json.')
  }
  if (site.testProtection && Object.keys(env).some(name =>
    /^(COMMERCE_|STRIPE_|DODO_|WAFFO_|MEDIA_|BF16_|EVOLINK_)/.test(name) || env[name].type === 'ai')) {
    throw new Error('Remove live service bindings from the protected Demo.')
  }
  const db = owner ? env.MEDIA_OWNER_DB?.id : env.COMMERCE_DB?.id
  if (owner ? !uuid.test(db) || env.MEDIA_OWNER_DB?.type !== 'd1' || db !== process.env.STARTER_MEDIA_OWNER_DB_ID ||
      env.MEDIA_OWNER_MODE?.value !== 'true' || env.MEDIA_OWNER_LOGIN_HASH?.type !== 'secret' ||
      env.MEDIA_EXTERNAL?.value !== 'false' || env.MEDIA_OWNER_ORIGIN?.value !== process.env.STARTER_MEDIA_OWNER_ORIGIN :
      env.MEDIA_OWNER_DB || env.MEDIA_OWNER_MODE) {
    throw new Error('Check independent owner database, origin, login secret and private API settings.')
  }
  if ((commerce ? !uuid.test(db) || db !== process.env.STARTER_COMMERCE_DB_ID ||
      env.COMMERCE_DB?.type !== 'd1' || env.COMMERCE_AUTH_SECRET?.type !== 'secret' ||
      env.COMMERCE_MODE?.value !== process.env.STARTER_COMMERCE_MODE ||
      env.COMMERCE_ORIGIN?.value !== process.env.STARTER_COMMERCE_ORIGIN ||
      !env.COMMERCE_ORIGIN?.value?.startsWith('https://') || env.COMMERCE_LOCAL_PREVIEW : env.COMMERCE_DB)) {
    throw new Error('Check Commerce D1, auth, mode and HTTPS origin. Local preview settings cannot be deployed.')
  }
  const resource = env.MEDIA_BUCKET?.name
  if (media && Object.keys(site.media.units).some(kind => kind !== 'agent-api') &&
      env.MEDIA_OUTPUT_HOSTS?.value !== outputHosts(site.media.outputHosts)?.join(',')) {
    throw new Error('The deployed media output allowlist does not match the exact configured hosts.')
  }
  if (media ? env.MEDIA_LIVE?.value !== 'true' || env.MEDIA_BUCKET?.type !== 'r2' || !resource ||
      env.MEDIA_QUEUE?.type !== 'queue' || env.MEDIA_QUEUE?.name !== resource ||
      !triggers.some(t => t.type === 'queue' && t.name === resource && t.maxBatchSize === 1) ||
      !triggers.some(t => t.type === 'scheduled' && t.schedule === '* * * * *') :
      env.MEDIA_BUCKET || env.MEDIA_QUEUE || env.MEDIA_LIVE || triggers.length) {
    throw new Error('Check media R2, queue producer, consumer and scheduled trigger bindings.')
  }
  if (renderer ? env.MEDIA_RENDERER?.type !== 'durable-object' || env.MEDIA_RENDERER.worker !== worker.name ||
      env.MEDIA_RENDERER.exportName !== 'MediaRenderer' || exports.MediaRenderer?.storage !== 'sqlite' ||
      exports.MediaRenderer.container !== resource : env.MEDIA_RENDERER || exports.MediaRenderer) {
    throw new Error('Check MediaRenderer Durable Object, SQLite storage and Container application.')
  }
  const admin = site.analyticsAdmin
  if (admin?.enabled && (env.A7S_OWNER_EMAIL?.type !== 'secret' ||
      (admin.auth === 'account' && !commerce) ||
      (admin.auth !== 'account' && !(env.A7S_ACCESS_TEAM?.value && env.A7S_ACCESS_AUD?.value)) ||
      (admin.read && !(env.A7S_SITE_ID?.value && env.A7S_STATS_API_KEY?.type === 'secret')))) {
    throw new Error('Check administrator authentication and optional statistics bindings.')
  }
  return { name: worker.name, db, resource, renderer, owner, origin: owner ? env.MEDIA_OWNER_ORIGIN.value : env.COMMERCE_ORIGIN?.value,
    mode: owner ? 'owner' : env.COMMERCE_MODE?.value, protected: site.testProtection, official: site.officialDemo === true,
    secrets: Object.keys(env).filter(key => env[key].type === 'secret').sort() }
}

export async function readSecrets(path) {
  if (!path) return {}
  const file = await realpath(path)
  const rel = relative(process.cwd(), file)
  if (!file.endsWith('.json') || (!rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) &&
      !/^[\w-]+\.secrets\.json$/.test(rel)) || !(await stat(file)).isFile()) {
    throw new Error('Use a private JSON file outside the project or a root *.secrets.json file.')
  }
  try {
    const secrets = await json(file)
    if (secrets && typeof secrets === 'object' && !Array.isArray(secrets)) return secrets
  } catch { /* Never include JSON parse excerpts from a secret file. */ }
  throw new Error('Supply a JSON object of Worker secrets.')
}

export function validateSecrets(plan, values, existing = []) {
  const supplied = Object.keys(values)
  if (supplied.some(key => !plan.secrets.includes(key))) throw new Error('Remove undeclared keys from --secrets-file.')
  const lengths = { DEMO_ACCESS_CODE: 24, SESSION_SECRET: 32, VERSION_READ_TOKEN: 32, COMMERCE_AUTH_SECRET: 32, MEDIA_OWNER_LOGIN_HASH: 32 }
  for (const key of plan.secrets) {
    if (!Object.hasOwn(values, key)) {
      if (!existing.includes(key)) throw new Error('Missing Worker secret ' + key + '. Use --secrets-file.')
    } else if (typeof values[key] !== 'string' || values[key].trim().length < (lengths[key] ?? 1)) {
      throw new Error('Check secret ' + key + ' (minimum ' + (lengths[key] ?? 1) + ' characters).')
    }
  }
  const credentials = Object.keys(lengths).filter(k => supplied.includes(k)).map(k => values[k])
  if (new Set(credentials).size !== credentials.length) throw new Error('Use separate access, session and version credentials.')
}

async function hashTree(hash, directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const path = join(directory, entry.name)
    const key = prefix + '/' + entry.name
    if (entry.isDirectory()) await hashTree(hash, path, key)
    else if (entry.isFile()) {
      let bytes = await readFile(path)
      if (entry.name === 'container.config.json') {
        // Local image tags contain build-specific suffixes. Fingerprint the actual image.
        const config = JSON.parse(bytes)
        const ref = config.image?.localReference
        const image = ref && spawnSync('docker', ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}} {{.Id}}', ref], { encoding: 'utf8' })
        if (image?.status !== 0 || !/^linux\/amd64 sha256:[a-f0-9]{64}$/.test(image.stdout.trim()) ||
            !Number.isSafeInteger(config.maxInstances) || config.maxInstances < 1 || config.maxInstances > 32 ||
            config.instanceType !== 'standard-2') {
          throw new Error('Build a linux/amd64 renderer with 1 to 32 standard-2 instances and check local Docker access.')
        }
        bytes = Buffer.from(JSON.stringify({ ...config, image: image.stdout.trim() }))
      }
      if (key.startsWith('/workers/default/assets/') && bytes.length > 25 * 1024 * 1024) {
        throw new Error('Cloudflare static assets must be at most 25 MiB each.')
      }
      hash.update(JSON.stringify([key, bytes.length])).update(bytes)
    } else throw new Error('Unexpected link in build output.')
  }
}

export async function inspectBuild() {
  const plan = validateWorker(await json('site.config.json'), await json('starter.json'), await json(join(root, 'worker.config.json')))
  const containers = await readdir(join(output, 'containers')).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  if (plan.renderer ? containers.length !== 1 || containers[0] !== plan.resource : containers.length) {
    throw new Error('Unexpected Container output. Check media.units and rebuild.')
  }
  const hash = createHash('sha256')
  await hashTree(hash, output)
  if (plan.official) {
    const source = 'public/sample'
    const samples = await readdir(source)
    const required = ['launch-film.mp4', 'launch-film-no-music.mp4', 'launch-kit.zip', 'launch-copy.txt',
      'captions.vtt', 'voiceover.mp3', 'poster.jpg', 'MEDIA-LICENSE.txt']
    if (required.some(file => !samples.includes(file))) {
      throw new Error('Generate the full launch-assistant preset for the official Demo.')
    }
    for (const file of samples) {
      const bytes = await readFile(join(source, file))
      if (!bytes.length || !bytes.equals(await readFile(join(root, 'assets/sample', file)))) {
        throw new Error('Official sample assets are missing or changed in the build.')
      }
    }
  }
  return { ...plan, tag: 'starter-' + hash.digest('hex').slice(0, 40) }
}
