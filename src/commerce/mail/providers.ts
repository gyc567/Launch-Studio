import { CommerceError } from '../db.ts'
import type { MailChannel, MailEnv, MailMessage, MailProvider } from './types.ts'

export function cloudflareMailProvider(
  binding: NonNullable<MailEnv['COMMERCE_EMAIL']>,
): MailProvider {
  return {
    channel: 'cloudflare',
    async send(message: MailMessage) {
      await binding.send(message)
    },
  }
}

export function resendMailProvider(apiKey: string, fetcher: typeof fetch = fetch): MailProvider {
  return {
    channel: 'resend',
    async send(message: MailMessage) {
      const response = await fetcher('https://api.resend.com/emails', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: message.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      })
      if (!response.ok) {
        throw new CommerceError('mail_unavailable', 503)
      }
    },
  }
}

function validRelayUrl(raw: string, mode?: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new CommerceError('mail_provider_misconfigured', 503)
  }
  const localLoopback = mode === 'test' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !localLoopback) || url.username || url.password) {
    throw new CommerceError('mail_provider_misconfigured', 503)
  }
  return url.href
}

export function smtpRelayMailProvider(
  relayUrl: string,
  token?: string,
  mode?: string,
  fetcher: typeof fetch = fetch,
): MailProvider {
  const endpoint = validRelayUrl(relayUrl, mode)
  return {
    channel: 'smtp_relay',
    async send(message: MailMessage) {
      const response = await fetcher(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: JSON.stringify({
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      })
      if (!response.ok) {
        throw new CommerceError('mail_unavailable', 503)
      }
    },
  }
}

export function resolveMailProvider(env: MailEnv, fetcher: typeof fetch = fetch): MailProvider | null {
  const from = env.COMMERCE_EMAIL_FROM?.trim()
  if (!from) return null
  const requested = env.COMMERCE_MAIL_PROVIDER?.trim().toLowerCase() as MailChannel | '' | undefined

  if (requested) {
    if (requested === 'cloudflare') {
      if (!env.COMMERCE_EMAIL) throw new CommerceError('mail_provider_misconfigured', 503)
      return cloudflareMailProvider(env.COMMERCE_EMAIL)
    }
    if (requested === 'resend') {
      const key = env.COMMERCE_RESEND_API_KEY?.trim()
      if (!key) throw new CommerceError('mail_provider_misconfigured', 503)
      return resendMailProvider(key, fetcher)
    }
    if (requested === 'smtp_relay') {
      const url = env.COMMERCE_SMTP_RELAY_URL?.trim()
      if (!url) throw new CommerceError('mail_provider_misconfigured', 503)
      return smtpRelayMailProvider(url, env.COMMERCE_SMTP_RELAY_TOKEN?.trim(), env.COMMERCE_MODE, fetcher)
    }
    throw new CommerceError('mail_provider_misconfigured', 503)
  }

  if (env.COMMERCE_EMAIL) return cloudflareMailProvider(env.COMMERCE_EMAIL)
  if (env.COMMERCE_RESEND_API_KEY?.trim()) return resendMailProvider(env.COMMERCE_RESEND_API_KEY.trim(), fetcher)
  if (env.COMMERCE_SMTP_RELAY_URL?.trim()) {
    return smtpRelayMailProvider(env.COMMERCE_SMTP_RELAY_URL.trim(), env.COMMERCE_SMTP_RELAY_TOKEN?.trim(), env.COMMERCE_MODE, fetcher)
  }
  return null
}

export function mailEnabled(env: MailEnv): boolean {
  try {
    return resolveMailProvider(env) !== null
  } catch {
    return false
  }
}
