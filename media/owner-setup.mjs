import { outputHosts } from './output-hosts.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const safeName = /^[a-z][a-z0-9-]{1,61}[a-z0-9]$/
const credentialName = 'owner-access.json'
const validSecret = value => typeof value === 'string' && /^\S{16,1024}$/.test(value)
const inside = (parent, file) => {
  const path = relative(parent, file)
  return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith('../'))
}

function workerOrigin(value, name) {
  try {
    const url = new URL(value)
    if (url.origin === value && url.protocol === 'https:' &&
        url.hostname.split('.').length === 4 && url.hostname.startsWith(name + '.') &&
        url.hostname.endsWith('.workers.dev')) return url.origin
  } catch {}
  throw new Error('Provide the generated Worker’s HTTPS workers.dev origin with --url.')
}

async function privateJson(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await fd.stat()
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.uid !== process.getuid() || info.size > 16_384) {
      throw new Error('Credential files must belong to you and have permissions 0600.')
    }
    return JSON.parse(await fd.readFile('utf8'))
  } finally { await fd.close() }
}

async function readIfPresent(path) {
  try { return await privateJson(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function credential(origin) {
  return {
    origin, code: randomBytes(32).toString('hex'),
    sampleCode: randomBytes(24).toString('hex'), sampleSecret: randomBytes(32).toString('hex'),
  }
}

function invoke(args, options) {
  const result = spawnSync(process.execPath, ['scripts/deploy.mjs', ...args], {
    ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(args.includes('--discover-url')
      ? 'Could not discover the Cloudflare address. Supply --url with the workers.dev origin.'
      : 'Cloudflare deployment did not complete. Check account access, Containers availability and the local Docker engine, then repeat the same command.')
  }
  return result.stdout
}

function workspaceRoot(project) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
  catch { return project }
}

async function configure(path, old, next) {
  const temp = path + '.owner-' + randomBytes(6).toString('hex')
  try {
    await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' })
    if (await readFile(path, 'utf8') !== old) throw new Error('site.config.json changed during setup. Run the command again.')
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}

export async function ownerSetup(project, options, deploy = invoke, env = process.env) {
  const starter = JSON.parse(await readFile(join(project, 'starter.json'), 'utf8'))
  if (!safeName.test(starter.name ?? '')) throw new Error('Run this command in a generated a7S Builder project.')
  for (const module of ['launch-assistant', 'media']) {
    if (!await lstat(join(project, 'src/features/installed', module + '.ts')).then(info => info.isFile(), () => false)) {
      throw new Error('Install the full launch-assistant preset, or add both launch-assistant and media.')
    }
  }
  const path = join(project, 'site.config.json')
  if (!(await lstat(path)).isFile()) throw new Error('Use a regular site.config.json file.')
  const old = await readFile(path, 'utf8')
  const site = JSON.parse(old)
  if (site.officialDemo === true || site.testProtection === true || env.OFFICIAL_DEMO === 'true' ||
      env.TEST_PROTECTION === 'true') throw new Error('Official Demo sites cannot enable provider keys.')
  if (env.STARTER_COMMERCE_ACTIVE === 'true' || (site.media?.enabled === true && site.media.ownerMode !== true)) {
    throw new Error('Choose a separate self-hosted project for owner mode. The existing Commerce setup has its own media access.')
  }
  const hosts = outputHosts(site.media?.outputHosts)
  if (!hosts) throw new Error('Specify one or more exact hostnames in media.outputHosts.')
  const next = { ...site, media: { ...site.media, enabled: true, ownerMode: true, external: false, acceptanceOnly: false,
    music: true, units: { 'launch-assistant': 1 }, bookends: 'clip', ttsModel: 'doubao-seed-audio-1-0',
    outputHosts: hosts } }
  delete next.media.bf16Model
  if (options['dry-run']) {
    return { mode: 'owner', worker: starter.name, deploy: false, origin: options.url ? workerOrigin(options.url, starter.name) : undefined }
  }
  const resumeImage = options['resume-image-tag']
  if (resumeImage !== undefined && (!resumeImage || options['secrets-file'] || options.rotate)) {
    throw new Error('Resume a previously uploaded image without new secrets or credential rotation.')
  }
  const root = await realpath(workspaceRoot(project))
  let keys
  if (!resumeImage) {
    if (!options['secrets-file']) throw new Error('Pass --secrets-file with a private JSON containing BF16_API_KEY and EVOLINK_API_KEY.')
    const keyPath = resolve(options['secrets-file'])
    if (inside(root, await realpath(keyPath))) throw new Error('Keep provider keys outside the project repository.')
    keys = await privateJson(keyPath)
    if (!keys || Object.keys(keys).length !== 2 || !validSecret(keys.BF16_API_KEY) || !validSecret(keys.EVOLINK_API_KEY)) {
      throw new Error('The secret JSON must contain exactly BF16_API_KEY and EVOLINK_API_KEY.')
    }
  }

  const profile = options.profile ? ['--profile', options.profile] : []
  const child = { cwd: project, env: { ...env } }
  const observed = options.url ?? JSON.parse(deploy([...profile, '--discover-url'], child)).origin
  const origin = workerOrigin(observed, starter.name)
  const stateRoot = await realpath(options['credential-root'] ?? homedir())
  if (inside(root, stateRoot)) throw new Error('Keep the owner credential directory outside the project repository.')
  const host = new URL(origin).hostname
  const folder = join(stateRoot, '.a7s-builder-owner', host)
  const legacyFolder = join(stateRoot, '.a7s-starter-owner', host)
  await mkdir(folder, { mode: 0o700, recursive: true })
  if (inside(root, await realpath(folder)) || (await lstat(folder)).isSymbolicLink()) {
    throw new Error('Use a private local credential directory.')
  }
  await chmod(folder, 0o700)
  const activePath = join(folder, credentialName)
  const pendingPath = join(folder, 'owner-access.pending.json')
  const active = (await readIfPresent(activePath)) ?? (await readIfPresent(join(legacyFolder, credentialName)))
  let pending = await readIfPresent(pendingPath)
  if (resumeImage && !active && !pending) throw new Error('Resume from the machine that holds this Worker’s saved owner setup.')
  if (!pending && (!active || options.rotate)) {
    pending = credential(origin)
    await writeFile(pendingPath, JSON.stringify(pending) + '\n', { mode: 0o600, flag: 'wx' })
  }
  const access = pending ?? active
  if (!access || access.origin !== origin || !/^[0-9a-f]{64}$/.test(access.code) ||
      !validSecret(access.sampleCode) || !validSecret(access.sampleSecret)) {
    throw new Error('The saved owner credential does not match this Worker.')
  }
  if (JSON.stringify(site) !== JSON.stringify(next)) await configure(path, old, next)
  const args = [...profile, '--url', origin, '--create-missing', '--apply-migrations',
    ...(options['reuse-media'] ? ['--reuse-media'] : []), ...(options['init-empty'] ? ['--init-empty'] : [])]
  const optionsForDeploy = { ...child, env: { ...child.env, STARTER_MEDIA_OWNER_ORIGIN: origin } }
  if (resumeImage) deploy([...args, '--resume-image-tag', resumeImage], optionsForDeploy)
  else {
    const temp = await mkdtemp(join(tmpdir(), 'starter-owner-'))
    try {
      const secrets = join(temp, 'deploy.secrets.json')
      await writeFile(secrets, JSON.stringify({
        BF16_API_KEY: keys.BF16_API_KEY, EVOLINK_API_KEY: keys.EVOLINK_API_KEY,
        MEDIA_OWNER_LOGIN_HASH: createHash('sha256').update(access.code).digest('hex'),
        DEMO_ACCESS_CODE: access.sampleCode, SESSION_SECRET: access.sampleSecret,
      }), { mode: 0o600, flag: 'wx' })
      deploy([...args, '--secrets-file', secrets], optionsForDeploy)
    } finally { await rm(temp, { recursive: true, force: true }) }
  }
  if (pending) await rename(pendingPath, activePath)
  return { mode: 'owner', origin, studio: origin + '/media', credential: activePath }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      profile: { type: 'string' }, url: { type: 'string' }, 'secrets-file': { type: 'string' },
      rotate: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'reuse-media': { type: 'boolean' },
      'init-empty': { type: 'boolean' }, 'resume-image-tag': { type: 'string' },
    } })
    console.log(JSON.stringify(await ownerSetup(process.cwd(), values), null, 2))
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Could not read the owner setup configuration.' : error.message)
    process.exitCode = 1
  }
}
