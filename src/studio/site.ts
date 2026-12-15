import type { SiteSeoConfig } from '../seo'

// Only these public settings cross the build boundary. The rest of the site settings stay on the server.
declare const __OFFICIAL_DEMO__: boolean
export const officialDemo = typeof __OFFICIAL_DEMO__ !== 'undefined' && __OFFICIAL_DEMO__ === true

declare const __OFFICIAL_LAUNCH_LINK__: boolean
export const officialLaunchLink = officialDemo && typeof __OFFICIAL_LAUNCH_LINK__ !== 'undefined' && __OFFICIAL_LAUNCH_LINK__ === true

declare const __TEST_PROTECTION__: boolean
export const testProtection = typeof __TEST_PROTECTION__ !== 'undefined' && __TEST_PROTECTION__ === true

declare const __SITE_SEO__: SiteSeoConfig | undefined
export const siteSeo: SiteSeoConfig = typeof __SITE_SEO__ !== 'undefined' && __SITE_SEO__ ? __SITE_SEO__ : {}
