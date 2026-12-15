import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { setTimeout } from 'node:timers/promises'
import { client, verifyProfile, activeVersion, discoverOrigin, secretNames, readVersion, verifyActivation, versionTag,
  confirmOwnerUpgrade } from './cloudflare.mjs'
import { inspectBuild, json, output, readSecrets, targetOrigin, validateSecrets } from './deployment.mjs'
import { createDatabase, findDatabase, histories, migrate, ensureMedia, mediaStatus, registryImage } from './resources.mjs'
import { checkRuntime } from './runtime.ts'

const flag = { type: 'boolean' }
const { values } = parseArgs({ options: {
  profile: { type: 'string', default: 'default' }, url: { type: 'string' }, 'secrets-file': { type: 'string' },
  'dry-run': flag, 'local-db': flag, 'remote-check': flag, 'create-missing': flag, 'init-empty': flag,
  'apply-migrations': flag, 'reuse-media': flag, 'repair-triggers': flag, 'discover-url': flag,
  'resume-image-tag': { type: 'string' },
} })
const dry = values['dry-run']
const check = values['remote-check']
const create = values['create-missing']
const apply = values['apply-migrations']
const file = values['secrets-file']
const resumeImage = values['resume-image-tag']
const receiptPath = '.cloudflare/starter-resources.json'
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function build(cf) {
  cf(['build'], { text: true })
  const plan = await inspectBuild()
  if (plan.db) await histories(plan)
  const stats = cf(['workers', 'check', '--prebuilt', '--outfile', '.cloudflare/starter-startup.cpuprofile'])
  console.log('Local Worker gzip: ' + stats.bundle.gzipSizeBytes + ' bytes. Bindings require: ' + plan.secrets.join(', '))
  cf(['deploy', '--prebuilt', '--no-provision', '--tag', plan.tag, '--dry-run'], { text: true })
  console.log('Build and cf deploy --dry-run passed · ' + plan.tag)
  return plan
}

async function deploy() {
  if (resumeImage !== undefined && (dry || check || values['discover-url'] || !resumeImage || file)) {
    throw new Error('Resume a previously uploaded image on deployment only, without uploading new secrets.')
  }
  if ((dry && check) || (!dry && values['local-db']) ||
      ((dry || check) && (create || apply || values['init-empty'] || values['repair-triggers']))) {
    throw new Error('Separate local --dry-run [--local-db], read-only --remote-check and deployment flags.')
  }
  const { name } = await json('starter.json')
  const cf = await client(values.profile)
  if (values['discover-url']) {
    if (dry || check || create || apply || file) throw new Error('Use --discover-url with --profile alone.')
    verifyProfile(cf, values.profile)
    const worker = cf(['workers', 'get', name], { allowMissingWorker: true })
    console.log(JSON.stringify({ origin: discoverOrigin(cf, name, worker) }))
    return
  }
  const site = await json('site.config.json')
  checkRuntime(site)
  const commerce = process.env.STARTER_COMMERCE_ACTIVE === 'true'
  const owner = site.media?.ownerMode === true
  const database = owner || commerce
  const dbKey = owner ? 'STARTER_MEDIA_OWNER_DB_ID' : 'STARTER_COMMERCE_DB_ID'
  const origin = owner ? process.env.STARTER_MEDIA_OWNER_ORIGIN : process.env.STARTER_COMMERCE_ORIGIN
  const requested = values.url ?? (database ? origin : undefined)
  let url = requested && targetOrigin(requested, name)
  if (database && !dry && (!url || origin !== url)) throw new Error('Match the exact deployment origin and --url.')
  if (values['local-db'] && !database) throw new Error('--local-db requires Commerce or owner mode.')
  const secrets = await readSecrets(file)
  const account = dry ? undefined : verifyProfile(cf, values.profile)
  const databaseName = name + (owner ? '-owner' : '-commerce')
  const explicit = process.env[dbKey]
  let db = database && !dry ? findDatabase(cf, databaseName, explicit) : explicit
  if (database) process.env[dbKey] = db || randomUUID()
  let plan = await build(cf)
  if (dry) {
    if (file) validateSecrets(plan, secrets)
    else console.log('Secret names only. No values or remote readiness verified.')
    if (values['local-db']) await migrate(cf, plan, { local: true, initialize: true, apply: true })
    return
  }
  const worker = cf(['workers', 'get', name], { allowMissingWorker: true })
  if (worker && worker.name !== name) throw new Error('Unexpected Worker identity. Check --profile.')
  url ??= discoverOrigin(cf, name, worker)
  if (worker && discoverOrigin(cf, name, worker) !== url) throw new Error('The active profile and --url do not match.')
  const previous = worker && activeVersion(cf, name)
  const token = plan.protected ? secrets.VERSION_READ_TOKEN ?? process.env.STARTER_VERSION_READ_TOKEN : undefined
  if (plan.protected && !(token?.length >= 32)) throw new Error('Supply a valid STARTER_VERSION_READ_TOKEN for protected readback.')
  const existing = worker ? secretNames(cf, name) : []
  validateSecrets(plan, secrets, existing)
  if (plan.protected && existing.some(key => /^(COMMERCE_|MEDIA_|BF16_|EVOLINK_|STRIPE_|DODO_|WAFFO_)/.test(key))) {
    throw new Error('Choose a dedicated protected Demo Worker without live credentials.')
  }
  const identity = fingerprint([account, name, url, plan.mode])
  const receipt = await readFile(receiptPath, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return {}
    throw error
  })
  const currentTag = previous && versionTag(cf, name, previous)
  const pending = previous && receipt.pendingTag === currentTag && currentTag === plan.tag
  if (resumeImage && !pending) throw new Error('Image recovery requires the same pending Worker build, profile and local receipt.')
  const reference = resumeImage && registryImage(cf, plan, account, resumeImage)
  // A failed image push can leave an active version before routes and containers exist.
  const active = previous && !pending && await readVersion(url,
    plan.protected ? process.env.STARTER_VERSION_READ_TOKEN ?? token : undefined, previous)
  if (active && active.tag !== currentTag) throw new Error('Cloudflare and the application report different version tags.')
  const previousDemo = fingerprint([account, name, url, undefined])
  const localDemo = receipt.identity === previousDemo && !receipt.db && !receipt.bucket && !receipt.queue && !receipt.app &&
    receipt.version === previous
  const ownerUpgrade = owner && create && apply && !check && active &&
    (localDemo || !receipt.identity && active.build === (await json('starter.json')).source)
  if (ownerUpgrade) await confirmOwnerUpgrade(url, existing, active, await json('starter.json'))
  if (receipt.identity && identity !== receipt.identity && !ownerUpgrade) {
    throw new Error('Workspace belongs to another deployment. Use a separate checkout.')
  }
  if (owner && previous && !receipt.identity && !ownerUpgrade) {
    throw new Error('The existing Worker is not a verified a7S Builder Demo from this project. Use a fresh Worker name.')
  }
  async function record(update) {
    Object.assign(receipt, { identity }, update)
    await mkdir('.cloudflare', { recursive: true })
    const temp = receiptPath + '.' + randomUUID()
    await writeFile(temp, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
    await rename(temp, receiptPath)
  }
  const resources = plan.resource && mediaStatus(cf, plan)
  const bindingIDs = state => ({ bucket: state.bucket?.creation_date, queue: state.queue?.queue_id, app: state.app?.id })
  if (resources) {
    for (const [key, id] of Object.entries(bindingIDs(resources))) {
      if (receipt[key] && receipt[key] !== id) throw new Error('Saved media resource changed or disappeared. Review ' + key + ' before retrying.')
      if (id && !receipt[key] && !values['reuse-media']) throw new Error('Confirm ownership of the existing ' + key + ' before --reuse-media.')
    }
    if ((!resources.bucket || !resources.queue || (plan.renderer && !resources.app)) && !create) {
      throw new Error('Media resources missing. Authorize --create-missing after reviewing the resource names.')
    }
  }
  if (database) {
    if (receipt.db && db !== receipt.db) throw new Error('D1 identity changed. Verify the database before proceeding.')
    if (!db) {
      if (!create || !apply) throw new Error('D1 missing. Provide its UUID or use --create-missing --apply-migrations.')
      db = await createDatabase(cf, databaseName)
      await record({ db, initializing: true })
      process.env[dbKey] = db
      plan = await build(cf)
    }
    await migrate(cf, plan, { apply, initialize: values['init-empty'] || receipt.initializing })
    if (!check) await record({ db, initializing: false })
  }
  if (resources) {
    ensureMedia(cf, plan, resources, create)
    if (!check) await record(bindingIDs(mediaStatus(cf, plan)))
  }
  if (check) {
    if (plan.resource) mediaStatus(cf, plan, true)
    console.log('Remote preflight passed. Active build matches: ' + Boolean(active && active.tag === plan.tag))
    return
  }

  const same = (pending || active?.tag === plan.tag) && !file && !reference && (!plan.renderer || resources?.app)
  if (!same) {
    const args = ['deploy', '--prebuilt', '--no-provision', '--tag', plan.tag]
    if (file) args.push('--secrets-file', file)
    await record({ pendingTag: plan.tag })
    if (!reference) cf(args, { text: true })
    else {
      // Reuse an already pushed image after an interrupted cf deploy. Never edit the source config.
      const path = output + '/containers/' + plan.resource + '/container.config.json'
      const saved = await readFile(path)
      try {
        await writeFile(path, JSON.stringify({ ...JSON.parse(saved), image: { reference } }))
        cf([...args, '--dry-run'], { text: true })
        cf(args, { text: true })
      } finally { await writeFile(path, saved) }
    }
  } else if (values['repair-triggers']) cf(['workers', 'triggers', 'deploy', '--prebuilt'], { text: true })
  let version
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      version = await verifyActivation(cf, plan, url, token, same ? undefined : previous)
      break
    } catch (error) {
      if (attempt === 3) throw new Error(error.message + ' Inspect --remote-check before resuming. Omit already uploaded secrets.')
      await setTimeout(1500)
    }
  }
  if (plan.resource) {
    const confirmed = mediaStatus(cf, plan, true)
    if (reference && confirmed.app?.configuration?.image !== reference) throw new Error('Container has not selected the requested image.')
    await record(bindingIDs(confirmed))
  }
  await record({ version, pendingTag: null })
  console.log((same ? 'Already active' : 'Verified active') + ' · ' + version)
  if (plan.renderer) console.log('Container application present. Confirm image rollout and rendering separately.')
  if (plan.resource) console.log('Verify Cron execution and a complete media task separately.')
}

try { await deploy() }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
