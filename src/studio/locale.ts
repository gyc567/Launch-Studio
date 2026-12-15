import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { languageNames, type Locale } from '../i18n'

export function supportedLanguage(value: string | null) {
  const key = value?.trim().toLowerCase().split('-')[0]
  return key && Object.hasOwn(languageNames, key) ? key as Locale : undefined
}

function preferredLanguage(header: string | null): Locale {
  let choice: Locale = 'en'
  let best = 0
  for (const entry of header?.split(',') ?? []) {
    const [tag, weight] = entry.trim().split(/\s*;\s*q=/i)
    const locale = supportedLanguage(tag)
    const quality = weight === undefined ? 1 : Number(weight)
    if (locale && quality > best && quality <= 1) {
      best = quality
      choice = locale
    }
  }
  return choice
}

// Use the request only on the server. The document records the exact same
// initial choice for hydration, even when navigator.language differs.
export const initialLocale = createIsomorphicFn()
  .server((): Locale => {
    const request = getRequest()
    const url = new URL(request.url)
    return supportedLanguage(url.searchParams.get('lang')) ?? preferredLanguage(request.headers.get('accept-language'))
  })
  .client((): Locale => supportedLanguage(document.documentElement.lang) ?? 'en')
