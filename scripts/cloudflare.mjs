import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { json, targetOrigin, uuid } from './deployment.mjs'

export async function client(profile) {
  if (!/^[\w][\w.-]{0,63}$/.test(profile)) throw new Error('Choose a valid cf --profile name.')
  const manifest = fileURLToPath(import.meta.resolve('cf/package.json'))
  const { bin, version } = await json(manifest)
  const cli = resolve(dirname(manifest), bin.cf)
  console.error('Using project cf ' + version + '.')
  return function cf(args, { text = false, allowMissingWorker = false } = {}) {
    const env = { ...process.env, CI: 'true', CF_SEND_TELEMETRY: 'false' }
    // Environment credentials can silently override a selected CLI profile.
    for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_ZONE_ID', 'CF_API_TOKEN', 'CF_ACCOUNT_ID', 'STARTER_VERSION_READ_TOKEN']) delete env[key]
    // cf can evaluate project configuration even for whoami. Discover the origin
    // and database before their required config variables have been populated.
    const discovery = args[0] === 'auth' || (['workers', 'd1'].includes(args[0]) && ['list', 'get'].includes(args[1]))
    const cwd = discovery ? mkdtempSync(resolve(tmpdir(), 'starter-discovery-')) : undefined
    let result
    try {
      result = spawnSync(process.execPath, [cli, ...args, '--profile', profile], {
        stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env, cwd,
      })
    } finally {
      if (cwd) rmSync(cwd, { recursive: true, force: true })
    }
    if (result.error || result.status !== 0) {
      const message = result.stderr + '\n' + result.stdout
      if (allowMissingWorker && /\b10007\b|\b10090\b|\b10069\b|worker (?:does not exist|not found)|could not find (?:worker|the specified worker)/i.test(message)) return null
      const hint = /docker|buildx/i.test(message) ? 'Check Docker, linux/amd64 and media/Dockerfile.' :
        args[0] === 'build' ? 'Run pnpm build with the same profile to inspect the local build.' :
        args[0] === 'd1' ? 'Check D1 identity, permissions, migration SQL and history.' :
        args[0] === 'deploy' ? 'Review build, profile and bindings. Check the active version before retrying.' :
        'Check cf authentication, profile permissions and command compatibility.'
      // cf may echo account IDs, binding values, provider errors or secret file paths.
      throw new Error('cf ' + args.slice(0, 2).filter(a => /^[a-z][a-z-]+$/.test(a)).join(' ') + ' failed. ' + hint)
    }
    if (text) return result.stdout + '\n' + result.stderr
    try { return JSON.parse(result.stdout) }
    catch { throw new Error('Expected JSON from cf ' + args[0] + '. Check the installed cf version.') }
  }
}

export function verifyProfile(cf, profile) {
  const who = cf(['auth', 'whoami', '--json'])
  if (!who.authenticated || who.tokenValid === false || who.profile?.name !== profile ||
      who.profile.overridden || who.accounts?.length !== 1 || !who.accounts[0]?.id) {
    throw new Error('Use an authenticated, single-account cf --profile without credential overrides.')
  }
  return who.accounts[0].id
}

export function activeVersion(cf, name) {
  const result = cf(['workers', 'deployments', 'list', '--worker', name, '--per-page', '1'])
  const versions = (result.deployments ?? result)[0]?.versions
  if (versions?.length !== 1 || versions[0].percentage !== 100 || !uuid.test(versions[0].version_id)) {
    throw new Error('Expected one active Worker version at 100%. Review deployments before continuing.')
  }
  return versions[0].version_id
}

export function versionTag(cf, name, version) {
  const info = cf(['workers', 'versions', 'get', version, '--worker', name])
  if (info.id !== version) throw new Error('Worker version identity changed. Recheck the selected account.')
  return info.annotations?.['workers/tag']
}

export function discoverOrigin(cf, name, worker) {
  // A new Worker can reuse its account's workers.dev suffix. Never create a subdomain.
  if (worker) return targetOrigin(worker.subdomain?.url, name)
  const result = cf(['workers', 'list', '--per-page', '1'])
  const sample = (result.workers ?? result)[0]
  if (!sample?.name || !sample.subdomain?.url) throw new Error('Could not discover an existing workers.dev suffix. Supply --url.')
  const suffix = new URL(targetOrigin(sample.subdomain.url, sample.name)).hostname.split('.')[1]
  return targetOrigin('https://' + name + '.' + suffix + '.workers.dev', name)
}

export function secretNames(cf, name) {
  const secrets = cf(['workers', 'secrets', 'list', '--worker', name])
  if (!Array.isArray(secrets)) throw new Error('Cannot inspect Worker secret names.')
  return secrets.map(secret => secret.name)
}

async function get(origin, path, token, method = 'GET') {
  return fetch(new URL(path, origin), { method, redirect: 'error', cache: 'no-store',
    headers: token ? { Authorization: 'Bearer ' + token } : {}, signal: AbortSignal.timeout(8000) })
}

export async function readVersion(origin, token, active) {
  const response = await get(origin, '/api/version', token)
  if (response.status === 401) throw new Error('Check STARTER_VERSION_READ_TOKEN for the currently active Worker.')
  if (!response.ok) throw new Error('Version readback returned HTTP ' + response.status + '. Check the Worker origin.')
  const version = await response.json()
  if (!uuid.test(active) || version.worker !== active) throw new Error('Worker origin and active deployment disagree.')
  return version
}

export async function confirmOwnerUpgrade(origin, secrets, active, starter) {
  if (active.starter !== starter.version || secrets.some(name => !['DEMO_ACCESS_CODE', 'SESSION_SECRET'].includes(name))) {
    throw new Error('Only an unprotected a7S Builder Demo without other credentials can be enabled for owner generation.')
  }
  const config = await get(origin, '/api/config')
  const settings = config.ok ? await config.json() : null
  if (settings?.mode !== 'demo' || settings.protected !== false || settings.media?.requested) {
    throw new Error('Owner upgrade requires the verified unprotected a7S Builder Demo on this origin.')
  }
}

export async function verifyActivation(cf, plan, origin, token, previous) {
  const worker = cf(['workers', 'get', plan.name])
  if (worker.subdomain?.enabled !== true || worker.subdomain.previews_enabled !== false ||
      discoverOrigin(cf, plan.name, worker) !== origin) throw new Error('Unexpected workers.dev address or preview policy.')
  const active = activeVersion(cf, plan.name)
  if (versionTag(cf, plan.name, active) !== plan.tag) throw new Error('Cloudflare has not activated the requested tag.')
  const version = await readVersion(origin, token, active)
  const starter = await json('starter.json')
  if (version.tag !== plan.tag || version.build !== starter.source || version.starter !== starter.version || active === previous) {
    throw new Error('The requested Worker build is not active yet.')
  }
  if (plan.protected) {
    for (const path of ['/api/version', ...(plan.official ? ['/sample/launch-kit.zip', '/api/assets/bundle'] : [])]) {
      const result = await get(origin, path, undefined, path.startsWith('/sample/') ? 'HEAD' : 'GET')
      await result.body?.cancel()
      if (result.status !== 401) throw new Error('Anonymous access check failed for ' + path + '. Review Demo protection.')
    }
    const config = await (await get(origin, '/api/config')).json()
    if (config.access !== 'code' || !config.protected || config.signedIn) throw new Error('Demo access code protection unavailable.')
  }
  if (plan.owner) {
    const response = await get(origin, '/api/config')
    const { media, protected: protectedDemo } = response.ok ? await response.json() : {}
    if (protectedDemo || !media?.ownerFirstRun || !media.accountReady || !media.units?.['launch-assistant'] || media.external) {
      throw new Error('Owner media is unavailable. Verify both provider secrets and the required server bindings.')
    }
    const tasks = await get(origin, '/api/media/tasks')
    await tasks.body?.cancel()
    if (tasks.status !== 401) throw new Error('Owner media does not report an authenticated workspace.')
  }
  const names = secretNames(cf, plan.name)
  if (plan.secrets.some(key => !names.includes(key))) throw new Error('Worker secret binding readback failed.')
  return active
}
