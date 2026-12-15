import { bindings } from 'cf/config'

export function commerceBindings() {
  const vars = process.env
  if (vars.STARTER_COMMERCE_ACTIVE !== 'true') return {}
  const id = vars.STARTER_COMMERCE_DB_ID
  const origin = vars.STARTER_COMMERCE_ORIGIN
  const mode = vars.STARTER_COMMERCE_MODE
  if (!id || !/^[a-f0-9-]{36}$/.test(id) || !origin || (mode !== 'test' && mode !== 'live')) {
    throw new Error('Set STARTER_COMMERCE_DB_ID, STARTER_COMMERCE_ORIGIN and STARTER_COMMERCE_MODE.')
  }
  const url = new URL(origin)
  if (url.origin !== origin || (url.protocol !== 'https:' && !(mode === 'test' && url.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new Error('Set an exact commerce origin.')
  const stripe = vars.STARTER_STRIPE_ENABLED === 'true'
  const stripeArchive = vars.STARTER_STRIPE_KEEP_EXISTING === 'true'
  const dodo = vars.STARTER_DODO_ENABLED === 'true'
  const dodoArchive = vars.STARTER_DODO_KEEP_EXISTING === 'true'
  const waffo = vars.STARTER_WAFFO_ENABLED === 'true'
  const waffoArchive = vars.STARTER_WAFFO_KEEP_EXISTING === 'true'
  const mailProvider = vars.STARTER_COMMERCE_MAIL_PROVIDER?.trim().toLowerCase()
  const useCloudflareMail = (vars.STARTER_COMMERCE_EMAIL === 'true' && (!mailProvider || mailProvider === 'cloudflare')) || mailProvider === 'cloudflare'
  const useResend = vars.STARTER_COMMERCE_RESEND === 'true' || mailProvider === 'resend'
  const useSmtpRelay = vars.STARTER_COMMERCE_SMTP_RELAY === 'true' || mailProvider === 'smtp_relay'
  const hasAnyMail = useCloudflareMail || useResend || useSmtpRelay
  return {
    DEMO_MODE: bindings.text('false'),
    COMMERCE_MODE: bindings.text(mode),
    COMMERCE_ORIGIN: bindings.text(origin),
    COMMERCE_DB: bindings.d1({ id }),
    COMMERCE_AUTH_SECRET: bindings.secret(),
    ...(mode === 'test' && url.protocol === 'http:' && vars.STARTER_COMMERCE_LOCAL_PREVIEW === 'true'
      ? { COMMERCE_LOCAL_PREVIEW: bindings.text('true') } : {}),
    COMMERCE_TEAMS: bindings.text(String(vars.STARTER_COMMERCE_TEAMS === 'true')),
    COMMERCE_AGENT: bindings.text(String(vars.STARTER_COMMERCE_AGENT === 'true')),
    ...(vars.STARTER_COMMERCE_PASSWORD === 'true' ? { COMMERCE_PASSWORD_AUTH: bindings.text('true') } : {}),
    ...(vars.STARTER_COMMERCE_GOOGLE === 'true' && url.protocol === 'https:' ? {
      COMMERCE_GOOGLE_ID: bindings.secret(), COMMERCE_GOOGLE_SECRET: bindings.secret(),
    } : {}),
    ...(hasAnyMail ? {
      COMMERCE_EMAIL_FROM: bindings.secret(),
      ...(mailProvider ? { COMMERCE_MAIL_PROVIDER: bindings.text(mailProvider) } : {}),
      ...(useCloudflareMail ? { COMMERCE_EMAIL: bindings.sendEmail() } : {}),
      ...(useResend ? { COMMERCE_RESEND_API_KEY: bindings.secret() } : {}),
      ...(useSmtpRelay ? {
        COMMERCE_SMTP_RELAY_URL: bindings.secret(),
        ...(vars.STARTER_COMMERCE_SMTP_RELAY_AUTH === 'true' ? { COMMERCE_SMTP_RELAY_TOKEN: bindings.secret() } : {}),
      } : {}),
    } : {}),
    ...(vars.STARTER_COMMERCE_REVIEW === 'true' ? { COMMERCE_REVIEW_OWNER: bindings.secret() } : {}),
    ...(stripe || dodo || waffo || stripeArchive || dodoArchive || waffoArchive || vars.STARTER_COMMERCE_CATALOG === 'true' ? { COMMERCE_CATALOG: bindings.secret() } : {}),
    ...(stripe || stripeArchive ? {
      STRIPE_ENABLED: bindings.text(String(stripe)), STRIPE_KEEP_EXISTING: bindings.text(String(stripeArchive)), STRIPE_SECRET_KEY: bindings.secret(), STRIPE_WEBHOOK_SECRET: bindings.secret(),
    } : {}),
    ...(dodo || dodoArchive ? {
      DODO_ENABLED: bindings.text(String(dodo)), DODO_KEEP_EXISTING: bindings.text(String(dodoArchive)), DODO_API_KEY: bindings.secret(),
      DODO_WEBHOOK_SECRET: bindings.secret(), DODO_BUSINESS_ID: bindings.secret(),
    } : {}),
    ...(waffo || waffoArchive ? {
      WAFFO_ENABLED: bindings.text(String(waffo)), WAFFO_KEEP_EXISTING: bindings.text(String(waffoArchive)), WAFFO_MERCHANT_ID: bindings.secret(),
      WAFFO_PRIVATE_KEY: bindings.secret(), WAFFO_STORE_ID: bindings.secret(),
      ...(vars.STARTER_WAFFO_CUSTOM_WEBHOOK_KEY === 'true' ? { WAFFO_WEBHOOK_PUBLIC_KEY: bindings.secret() } : {}),
    } : {}),
  }
}
