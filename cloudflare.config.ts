import { commerceBindings } from './commerce/bindings.ts'
import { existsSync } from 'node:fs'
import { bindings, defineConfig } from 'cf/config'
import starter from './starter.json' with { type: 'json' }
import site from './site.config.json' with { type: 'json' }
import { adminBindings, type AdminSettings } from './src/admin/bindings.ts'
import { mediaCloudflare, type MediaSiteSettings } from './media/config.ts'
import { checkRuntime } from './scripts/runtime.ts'

checkRuntime(site)
const mediaInstalled = existsSync(new URL('./src/features/installed/media.ts', import.meta.url))
const media = mediaCloudflare(mediaInstalled ? (site as { media?: MediaSiteSettings }).media : undefined,
  starter.name, site.testProtection)
const rateLimitDbId = (site as { officialDemo?: boolean }).officialDemo === true
  ? undefined
  : process.env.STARTER_RATE_LIMIT_DB_ID?.trim()
const validUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const rateLimitBindings = rateLimitDbId && validUuid.test(rateLimitDbId)
  ? { RATE_LIMIT_DB: bindings.d1({ id: rateLimitDbId }) }
  : {}
const turnstileSiteKey = (site as { officialDemo?: boolean }).officialDemo === true
  ? ''
  : (process.env.STARTER_TURNSTILE_SITE_KEY?.trim() ?? '')
// 渲染机（媒体层）指向：公网部署时 Worker 要能访问到渲染机。
// 未设置这两个变量就不绑定 —— 本机开发时渲染机在 127.0.0.1:8788，行为不变。
const renderAgentUrl = process.env.STARTER_RENDER_AGENT_URL?.trim() || '';
const renderAgentToken = process.env.STARTER_RENDER_AGENT_TOKEN?.trim() || '';
const renderAgentBindings = renderAgentUrl
  ? {
      RENDER_AGENT_URL: bindings.text(renderAgentUrl),
      ...(renderAgentToken ? { RENDER_AGENT_TOKEN: bindings.secret() } : {}),
    }
  : {};

const turnstileBindings = turnstileSiteKey
  ? {
      TURNSTILE_SITE_KEY: bindings.text(turnstileSiteKey),
      TURNSTILE_HOSTNAMES: bindings.text(process.env.STARTER_TURNSTILE_HOSTNAMES?.trim() ?? ''),
      TURNSTILE_SECRET_KEY: bindings.secret(),
    }
  : {}

export default defineConfig({
  containers: media.containers,
  worker: {
    name: starter.name,
    entrypoint: './src/starter-combined.ts',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: true,
    previewUrls: false,
    assets: { runWorkerFirst: site.testProtection },
    triggers: media.triggers,
    exports: media.exports,
    env: {
      ...media.env,
      ...rateLimitBindings,
      ...renderAgentBindings,
      ...turnstileBindings,
      ...adminBindings(existsSync(new URL('./src/features/installed/a7s.ts', import.meta.url))
        ? (site as { analyticsAdmin?: AdminSettings }).analyticsAdmin : undefined),
      ASSETS: bindings.assets(),
      CF_VERSION_METADATA: bindings.versionMetadata(),
      DEMO_MODE: bindings.text('true'),
      ...commerceBindings(),
      ...(media.enabled ? { DEMO_MODE: bindings.text('false') } : {}),
      DEMO_ACCESS_CODE: bindings.secret(),
      SESSION_SECRET: bindings.secret(),
      ...(site.testProtection ? { VERSION_READ_TOKEN: bindings.secret() } : {}),
      TEST_PROTECTION: bindings.text(String(site.testProtection)),
      OFFICIAL_DEMO: bindings.text(String((site as { officialDemo?: boolean }).officialDemo === true)),
      PUBLIC_AGENT_GUIDE: bindings.text(String(site.publicAgentGuide)),
      SITE_URL: bindings.text((site as { seo?: { siteUrl?: string } }).seo?.siteUrl ?? ''),
      A7S_ENABLED: bindings.text(String(site.analytics.enabled)),
      A7S_DOMAIN: bindings.text(site.analytics.domain ?? ''),
      A7S_SITE_KEY: bindings.text(site.analytics.siteKey),
      A7S_COOKIELESS: bindings.text(String(site.analytics.cookieless)),
    },
    observability: { enabled: false },
  },
})
