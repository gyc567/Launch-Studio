import { isOwner, type AdminEnv } from './auth.ts'
import { readReport } from './report.ts'
import { labels, languages } from './copy.ts'

const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex, nofollow',
}

export function panel(url: URL, mode: 'owner' | 'preview' | 'denied', css: string, client: string, account = false, adminSignIn = false, directory = false) {
  const requested = url.searchParams.get('lang') ?? ''
  const lang = Object.hasOwn(languages, requested) ? requested as keyof typeof languages : 'en'
  const copy = labels(lang)
  const nonce = crypto.randomUUID()
  const payload = JSON.stringify({ copy, languages, lang, mode, account, adminSignIn, directory }).replaceAll('<', '\\u003c')
  const script = mode === 'denied' ? '' : `<script nonce="${nonce}">const options=${payload};\n${client}</script>`
  const login = account ? `<a class="primary" href="/account?lang=${lang}">${copy.signIn}</a>` : ''
  const denied = url.pathname === '/analytics-preview' ? copy.login : copy.denied
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="UTF-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>A7s.ai · ${copy.title}</title>
    <style nonce="${nonce}">${css}</style></head><body>
    <div id="app"><main class="intro"><h1>A7s.ai · ${copy.title}</h1>
      <p>${mode === 'denied' ? denied : copy.loading}</p>
      ${login} <a class="soft" href="/?lang=${lang}#studio">${copy.back}</a>
    </main></div>${script}</body></html>`
  return new Response(html, { status: mode === 'denied' ? 403 : 200, headers: {
    ...privateHeaders, 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; connect-src ${mode === 'owner' ? "'self'" : "'none'"}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
  } })
}

export async function adminRoute(request: Request, env: AdminEnv, css: string, client: string, accounts?: unknown, get = fetch) {
  const url = new URL(request.url)
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...privateHeaders, Allow: 'GET' } })
  const page = url.pathname === '/admin'
  const account = env.A7S_ADMIN_AUTH === 'account'
  if (!await isOwner(request, env, accounts, get)) {
    return page ? panel(url, 'denied', css, '', account) : Response.json({ status: 'denied' }, { status: 403, headers: privateHeaders })
  }
  if (page) {
    const directory = !!accounts && !!env.COMMERCE_DB && env.DEMO_MODE === 'false' && env.MEDIA_OWNER_MODE !== 'true' &&
      env.TEST_PROTECTION !== 'true' && env.COMMERCE_LOCAL_PREVIEW !== 'true'
    return panel(url, 'owner', css, client, account, false, directory)
  }
  if (url.pathname !== '/api/admin/analytics' || (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin) ||
      (request.headers.has('Sec-Fetch-Site') && request.headers.get('Sec-Fetch-Site') !== 'same-origin')) {
    return Response.json({ status: 'denied' }, { status: 403, headers: privateHeaders })
  }
  const days = url.searchParams.get('days') ?? '7'
  if (url.searchParams.size > 1 || [...url.searchParams.keys()].some(k => k !== 'days') || !['7', '14', '30'].includes(days)) {
    return Response.json({ status: 'invalid' }, { status: 400, headers: privateHeaders })
  }
  const result = await readReport(env, Number(days), get)
  const status = result.status === 'limited' ? 429 : ['ok', 'setup'].includes(result.status) ? 200 : 502
  return Response.json(result, { status, headers: {
    ...privateHeaders, ...('retry' in result && result.retry ? { 'Retry-After': String(result.retry) } : {}),
  } })
}
