import { outputHosts } from './output-hosts.ts'
import { createHash } from 'node:crypto'
import { bindings, defineContainer, exports, triggers } from 'cf/config'
import type { MediaBookends, MediaBrand, MediaTtsModel } from '../src/media/contracts.ts'

export interface MediaSiteSettings {
  enabled?: boolean
  ownerMode?: boolean
  external?: boolean
  acceptanceOnly?: boolean
  music?: boolean
  callbackOrigin?: string
  outputHosts?: string[]
  bf16Model?: string
  ttsModel?: MediaTtsModel
  brand?: MediaBrand
  bookends?: MediaBookends
  rendererPoolSize?: number
  units?: Record<string, number>
}

export const defaultRendererPoolSize = 4
export const maxRendererPoolSize = 32

function poolSize(value?: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= maxRendererPoolSize
    ? value : defaultRendererPoolSize
}

export function mediaCloudflare(site: MediaSiteSettings | undefined, name: string, protectedSite: boolean) {
  const enabled = site?.enabled === true && !protectedSite
  const owner = enabled && site.ownerMode === true
  const db = process.env.STARTER_MEDIA_OWNER_DB_ID
  const origin = process.env.STARTER_MEDIA_OWNER_ORIGIN
  if (owner && (!db || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(db) ||
      !origin?.startsWith('https://') || new URL(origin).origin !== origin)) {
    throw new Error('Set STARTER_MEDIA_OWNER_DB_ID and STARTER_MEDIA_OWNER_ORIGIN or run media:owner.')
  }
  const resource = name.length <= 57
    ? name + '-media'
    : name.slice(0, 42) + '-' + createHash('sha256').update(name).digest('hex').slice(0, 12) + '-media'
  const prices = site?.units ?? {}
  const rendererPool = poolSize(site?.rendererPoolSize)
  const renderer = enabled && prices['launch-assistant'] ? defineContainer({
    name: resource,
    image: { dockerfile: './media/Dockerfile', buildContext: './media' },
    instanceType: 'standard-2', maxInstances: rendererPool,
    observability: { logs: { enabled: false } },
  }) : undefined
  return {
    containers: renderer ? [renderer] : [],
    exports: renderer ? { MediaRenderer: exports.durableObject({ storage: 'sqlite', container: renderer }) } : undefined,
    enabled,
    env: enabled ? {
      MEDIA_LIVE: bindings.text('true'),
      ...(owner ? {
        MEDIA_OWNER_MODE: bindings.text('true'),
        MEDIA_OWNER_ORIGIN: bindings.text(origin!),
        MEDIA_OWNER_DB: bindings.d1({ id: db! }),
        MEDIA_OWNER_LOGIN_HASH: bindings.secret(),
      } : {}),
      ...(site.acceptanceOnly === true ? {
        MEDIA_ACCEPTANCE_ONLY: bindings.text('true'),
        MEDIA_ACCEPTANCE_SUBJECT_HASH: bindings.secret(),
        MEDIA_ACCEPTANCE_TASK_KEY: bindings.secret(),
        MEDIA_ACCEPTANCE_QUOTE: bindings.secret(),
      } : {}),
      MEDIA_EXTERNAL: bindings.text(String(site.external === true)),
      MEDIA_MUSIC: bindings.text(String(site.music === true)),
      MEDIA_UNITS: bindings.text(JSON.stringify(prices)),
      MEDIA_CALLBACK_ORIGIN: bindings.text(owner ? origin! : site.callbackOrigin ?? ''),
      MEDIA_OUTPUT_HOSTS: bindings.text((outputHosts(site.outputHosts) ?? []).join(',')),
      ...(site.ttsModel ? { MEDIA_TTS_MODEL: bindings.text(site.ttsModel) } : {}),
      ...(site.brand ? { MEDIA_BRAND: bindings.text(JSON.stringify(site.brand)) } : {}),
      ...(site.bookends ? { MEDIA_BOOKENDS: bindings.text(site.bookends) } : {}),
      ...(site.bf16Model ? { BF16_MODEL: bindings.text(site.bf16Model) } : {}),
      ...(prices['launch-assistant'] || prices['agent-api'] ? { BF16_API_KEY: bindings.secret() } : {}),
      ...(prices['launch-assistant'] || prices.image || prices.video || prices.tts ? { EVOLINK_API_KEY: bindings.secret() } : {}),
      MEDIA_RENDERER: renderer ? bindings.durableObject({ worker: name, exportName: 'MediaRenderer' }) : false,
      ...(renderer ? { MEDIA_RENDERER_POOL_SIZE: bindings.text(String(rendererPool)) } : {}),
      MEDIA_BUCKET: bindings.r2({ name: resource }),
      MEDIA_QUEUE: bindings.queue({ name: resource }),
    } : {},
    triggers: enabled ? [
      triggers.queue({ name: resource, maxBatchSize: 1, maxRetries: 5, retryDelay: 30,
        ...(renderer ? { maxConcurrency: rendererPool } : {}) }),
      triggers.scheduled({ schedule: '* * * * *' }),
    ] : [],
  }
}
