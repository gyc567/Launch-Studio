import { voiceModels } from './acceptance'
import type { AIProviders, MediaModality } from './ai/contracts'
import {
  defaultProviderRegistry,
  enabledModalitiesFor,
  isProviderReady,
  type ProviderRegistry,
} from './ai/registry'
import { mediaKinds, object, type Commerce, type MediaBookends, type MediaBrand, type MediaConfig, type MediaEnv } from './contracts'

export interface ConfigurationProviderOptions {
  ai?: Partial<AIProviders>
  registry?: ProviderRegistry
}

export function configuredBookends(env: MediaEnv): MediaBookends | undefined {
  const mode = env.MEDIA_BOOKENDS ?? 'poster'
  if (mode === 'poster' || mode === 'clip') return mode
}

export function configuredTtsModel(env: MediaEnv) {
  if (ownerMode(env)) return voiceModels[1]
  if (!env.MEDIA_TTS_MODEL) return voiceModels[0]
  return voiceModels.find(model => model === env.MEDIA_TTS_MODEL)
}

export function configuredBrand(value?: string) {
  if (!value) return undefined
  try {
    const content = object(JSON.parse(value))
    if (!content) return null
    const brand = {} as MediaBrand
    for (const field of ['product', 'category', 'tagline', 'cta', 'closing'] as const) {
      const fieldValue = content[field]
      if (typeof fieldValue !== 'string' || !fieldValue.trim() || fieldValue.length > 44 || /[\r\n]/.test(fieldValue)) return null
      brand[field] = fieldValue.trim()
    }
    return brand
  } catch { return null }
}

export function secureOrigin(value?: string) {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === '/' && url.hostname.includes('.') ? url.origin : null
  } catch { return null }
}

export function ownerMode(env: MediaEnv) {
  return env.MEDIA_OWNER_MODE === 'true'
}

export function mediaDatabase(env: MediaEnv) {
  return ownerMode(env) ? env.MEDIA_OWNER_DB : env.COMMERCE_DB
}

export function mediaOrigin(env: MediaEnv) {
  return ownerMode(env) ? secureOrigin(env.MEDIA_OWNER_ORIGIN) : env.COMMERCE_ORIGIN
}

export function liveRequested(env: MediaEnv) {
  return env.MEDIA_LIVE === 'true' && env.DEMO_MODE === 'false' && env.TEST_PROTECTION !== 'true' && env.OFFICIAL_DEMO !== 'true' &&
    (!ownerMode(env) || Boolean(env.BF16_API_KEY?.trim() && env.EVOLINK_API_KEY?.trim()))
}

// Define the same fallback as the deployment config without loading the
// config-side module into the Worker dev module graph.
export function allowedOutputHosts(env: MediaEnv) {
  const hosts = (env.MEDIA_OUTPUT_HOSTS ?? 'files.evolink.ai,cdn.evolink.ai').split(',')
    .map(host => host.trim().toLowerCase())
  const exactName = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i
  return hosts.every(host => host.length <= 253 && exactName.test(host)) ? hosts : null
}

export async function ownerEnvironment(env: MediaEnv) {
  if (!ownerMode(env)) return true
  const origin = mediaOrigin(env)
  if (!origin || !env.MEDIA_OWNER_DB) return false
  const row = await env.MEDIA_OWNER_DB.prepare(
    "SELECT origin FROM starter_owner_environment WHERE slot = 1 AND mode = 'owner' AND origin = ?",
  ).bind(origin).first<{ origin: string }>()
  return row?.origin === origin
}

function resolveModalityReady(
  modality: MediaModality,
  enabled: Set<MediaModality>,
  env: MediaEnv,
  providerOptions?: ConfigurationProviderOptions,
): boolean {
  if (!enabled.has(modality)) return false
  try {
    const registry = providerOptions?.registry ?? defaultProviderRegistry
    const resolved = registry.resolve({ env, fetcher: fetch }, providerOptions?.ai, [modality])
    return isProviderReady(resolved[modality], env)
  } catch {
    return false
  }
}

export function configuration(
  env: MediaEnv,
  commerce: Commerce | null,
  installed: (kind: string) => boolean,
  providerOptions?: ConfigurationProviderOptions,
): MediaConfig {
  const requested = liveRequested(env)
  const ownerFirstRun = requested && ownerMode(env)
  const accountReady = requested && Boolean(commerce && mediaDatabase(env) && mediaOrigin(env) && env.MEDIA_BUCKET && env.MEDIA_QUEUE) &&
    (!ownerFirstRun || (/^[a-f0-9]{64}$/.test(env.MEDIA_OWNER_LOGIN_HASH ?? '') && !env.BF16_BASE_URL && !env.EVOLINK_BASE_URL &&
      !env.BF16_MODEL && env.MEDIA_ACCEPTANCE_ONLY !== 'true' && installed('launch-assistant')))
  const enabledModalities = enabledModalitiesFor(installed)
  const copy = requested && resolveModalityReady('text', enabledModalities, env, providerOptions)
  const image = requested && resolveModalityReady('image', enabledModalities, env, providerOptions)
  const video = requested && resolveModalityReady('video', enabledModalities, env, providerOptions)
  const tts = requested && resolveModalityReady('tts', enabledModalities, env, providerOptions)
  const composition = requested && Boolean(env.MEDIA_RENDERER && configuredBookends(env)) && configuredBrand(env.MEDIA_BRAND) !== null
  const services = { copy, image, video, tts, composition, music: composition && env.MEDIA_MUSIC === 'true' }
  const supported = {
    'launch-assistant': copy && image && video && tts && composition,
    image,
    video,
    tts,
    'agent-api': copy,
  }
  let prices: Record<string, unknown> | null
  try { prices = object(JSON.parse(env.MEDIA_UNITS ?? '{}')) } catch { prices = null }
  const units: MediaConfig['units'] = {}
  for (const kind of mediaKinds) {
    const price = ownerFirstRun ? (kind === 'launch-assistant' ? 1 : undefined) : prices?.[kind]
    if (accountReady && installed(kind) && supported[kind] && typeof price === 'number' && Number.isSafeInteger(price) && price > 0 && price <= 1_000_000) {
      units[kind] = price
    }
  }
  const external = !ownerFirstRun && accountReady && env.MEDIA_EXTERNAL === 'true' && env.COMMERCE_AGENT === 'true' &&
    installed('agent-api') && Object.keys(units).length > 0
  return { requested, ...(ownerFirstRun ? { ownerFirstRun } : {}), external, accountReady, services, units }
}
