import { locale, messages } from './messages.ts'

export function commerceSetupPage(request: Request) {
  const url = new URL(request.url)
  const language = locale(url.searchParams.get('lang'))
  const copy = messages[language]
  return new Response(`<!doctype html><html lang="${language}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${copy.setup}</title><style>
body{max-width:48rem;margin:2rem auto;padding:0 1rem;font:15px/1.65 Inter,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#1D1C1A;background:#FAF8F3}
h1{font:600 36px/1.2 Newsreader,"Songti SC",Georgia,serif;letter-spacing:-.035em}p{color:#5C5852}
a{color:#8F2429;text-underline-offset:3px}pre{padding:20px;border:1px solid rgba(29,28,26,.11);background:#F2EFE7;border-radius:12px;white-space:pre-wrap;overflow-wrap:anywhere}
</style><main><a href="/account?lang=${language}">← ${copy.navigation}</a><h1>${copy.setup}</h1>
<p>${copy.setupLocal}</p><pre>pnpm install
node commerce/local.mjs</pre>
<p>${copy.localPayments}</p><p>${copy.setupMail}</p><p>${copy.setupPayment}</p>
<code>commerce/setup${language === 'zh' ? '.zh-CN' : ''}.md</code><p><a href="/">${copy.back}</a></p></main></html>`, {
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" },
  })
}
