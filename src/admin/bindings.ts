import { bindings } from 'cf/config'

export interface AdminSettings {
  enabled?: boolean
  auth?: 'account' | 'access'
  team?: string
  aud?: string
  read?: boolean
  siteId?: string
  verifiedFrom?: string
}

// No required secrets for the default build or for installations without a7S.
export function adminBindings(settings?: AdminSettings) {
  if (settings?.enabled !== true) return {}
  return {
    A7S_ADMIN_AUTH: bindings.text(settings.auth ?? 'access'),
    ...(settings.auth === 'account' ? {} : {
      A7S_ACCESS_TEAM: bindings.text(settings.team ?? ''),
      A7S_ACCESS_AUD: bindings.text(settings.aud ?? ''),
    }),
    A7S_OWNER_EMAIL: bindings.secret(),
    ...(settings.read === true ? {
      A7S_SITE_ID: bindings.text(settings.siteId ?? ''),
      A7S_STATS_API_KEY: bindings.secret(),
      A7S_LIVE_VERIFIED_FROM: bindings.text(settings.verifiedFrom ?? ''),
    } : {}),
  }
}
