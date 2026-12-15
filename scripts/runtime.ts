import { outputHosts } from '../media/output-hosts.ts'
import { existsSync } from 'node:fs'
import type { MediaSiteSettings } from '../media/config.ts'

type Site = { testProtection: boolean, officialDemo?: boolean, media?: MediaSiteSettings }
const enabled = (name: string) => process.env[name] === 'true'
const installed = (name: string) => existsSync(new URL('../src/features/installed/' + name + '.ts', import.meta.url))

// Check at config evaluation too. Direct cf builds must respect the same protection as deploy.
export function checkRuntime(site: Site) {
  const official = site.officialDemo === true
  const commerce = enabled('STARTER_COMMERCE_ACTIVE')
  const media = site.media
  if (typeof site.testProtection !== 'boolean' ||
      (site.officialDemo !== undefined && typeof site.officialDemo !== 'boolean') ||
      (media?.ownerMode !== undefined && typeof media.ownerMode !== 'boolean') ||
      (media?.enabled !== undefined && typeof media.enabled !== 'boolean')) {
    throw new Error('Use JSON booleans for officialDemo, testProtection and media.enabled.')
  }
  if (official && !site.testProtection) throw new Error('officialDemo requires testProtection=true.')
  if (site.testProtection && (commerce || media?.enabled || media?.ownerMode || Object.entries(process.env).some(([key, value]) =>
    /^STARTER_(STRIPE|DODO|WAFFO)_(ENABLED|KEEP_EXISTING)$/.test(key) && value === 'true'))) {
    throw new Error('A protected Demo requires inactive Commerce, payments and live media. Use a separate Worker.')
  }
  if (commerce && !existsSync(new URL('../src/commerce/entry.ts', import.meta.url))) {
    throw new Error('Install Commerce before setting STARTER_COMMERCE_ACTIVE=true.')
  }
  const owner = media?.ownerMode === true
  if (owner && (!media.enabled || commerce || media.external || media.acceptanceOnly ||
      process.env.STARTER_MEDIA_OWNER_DB_ID && process.env.STARTER_MEDIA_OWNER_DB_ID === process.env.STARTER_COMMERCE_DB_ID)) {
    throw new Error('Owner mode requires enabled media, a separate D1 and inactive Commerce, external API and acceptance mode.')
  }
  if (!media?.enabled) return
  if (!installed('media') || (!owner && !commerce)) throw new Error('Install media and select active Commerce or owner mode.')
  const prices = Object.entries(media.units ?? {})
  if (!prices.length || prices.some(([key, value]) => !['launch-assistant', 'image', 'video', 'tts', 'agent-api'].includes(key)
      || !installed(key) || !Number.isSafeInteger(value) || value <= 0 || value > 1_000_000)) {
    throw new Error('Set media.units to positive integer prices for installed features only (maximum 1000000).')
  }
  if (media.external && !(installed('agent-api') && enabled('STARTER_COMMERCE_AGENT'))) {
    throw new Error('External media requires agent-api and STARTER_COMMERCE_AGENT=true.')
  }
  if (prices.some(([key]) => key !== 'agent-api')) {
    const origin = owner ? process.env.STARTER_MEDIA_OWNER_ORIGIN : process.env.STARTER_COMMERCE_ORIGIN
    if (!origin?.startsWith('https://') || (owner ? media.callbackOrigin && media.callbackOrigin !== origin : media.callbackOrigin !== origin) ||
        !outputHosts(media.outputHosts)) {
      throw new Error('Match media.callbackOrigin to the HTTPS site origin and specify exact media.outputHosts.')
    }
  }
  if (media.ttsModel && !['doubao-seed-audio-1-0', 'qwen-audio-3.1-tts-flash'].includes(media.ttsModel)) {
    throw new Error('Use a supported media.ttsModel. See media/setup.md.')
  }
  if (media.bookends && !['poster', 'clip'].includes(media.bookends)) throw new Error('Use poster or clip for media.bookends.')
  if (media.rendererPoolSize !== undefined && (!Number.isSafeInteger(media.rendererPoolSize) || media.rendererPoolSize < 1 || media.rendererPoolSize > 32)) {
    throw new Error('Set media.rendererPoolSize to an integer between 1 and 32.')
  }
  if (media.brand && (['product', 'category', 'tagline', 'cta', 'closing'] as const).some(key => {
    const value = media.brand?.[key]
    return typeof value !== 'string' || !value.trim() || value.length > 44 || /[\r\n]/.test(value)
  })) throw new Error('Complete all five media.brand labels with 1 to 44 characters each.')
}
