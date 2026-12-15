import starterWorker from '../server'
import { commerce, localPreview } from './worker.ts'
import { commerceSetupPage } from './setup-page.ts'
import type { BillingEnv } from './billing.ts'
import { installed } from '../features'
import { officialDemo } from '../studio/site'
import { directory } from './directory.ts'
import panelCss from '../admin/panel.css?raw'
import directoryCss from './directory.css?raw'
import directoryClient from './directory.js?raw'

/** Compose at the final Worker entrypoint, preserving its other event handlers. */
export function withCommerce<Env, Args extends unknown[], Base extends {
  fetch(request: Request, env: Env, ...args: Args): Response | Promise<Response>
}>(base: Base & { fetch(request: Request, env: Env, ...args: Args): Response | Promise<Response> }) {
  return {
    ...base,
    fetch(request: Request, env: Env & BillingEnv, ...args: Args) {
      const path = new URL(request.url).pathname
      if (path === '/owner/directory' || path === '/api/owner/directory' || path.startsWith('/api/owner/directory/')) {
        if (officialDemo || !installed('a7s')) return new Response(null, { status: 404 })
        return directory(request, env, panelCss + directoryCss, directoryClient)
      }
      if (path.startsWith('/api/commerce/')) return commerce(request, env)
      if (path === '/account/setup' && ['GET', 'HEAD'].includes(request.method) && env.TEST_PROTECTION !== 'true') {
        const response = commerceSetupPage(request)
        return request.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response
      }
      // The loopback preview uses the same freely available samples as an unprotected Starter.
      if (localPreview(request, env)) {
        return base.fetch(request, { ...env, DEMO_ACCESS_CODE: undefined, SESSION_SECRET: undefined }, ...args)
      }
      return base.fetch(request, env, ...args)
    },
  }
}

export default withCommerce(starterWorker)
