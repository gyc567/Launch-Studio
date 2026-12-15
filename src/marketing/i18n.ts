import type { Locale } from '../i18n'
import { de } from './locales/de'
import { en } from './locales/en'
import { es } from './locales/es'
import { fr } from './locales/fr'
import { ja } from './locales/ja'
import { ko } from './locales/ko'
import { pt } from './locales/pt'
import { zh } from './locales/zh'
import type { MarketingCopy } from './types'

export type {
  MarketingCopy,
  MarketingFaqItem,
  MarketingFeatureItem,
  MarketingStepItem,
} from './types'

const marketingLocales: Record<Locale, MarketingCopy> = {
  en,
  zh,
  ja,
  ko,
  de,
  fr,
  es,
  pt,
}

export function marketingCopy(locale: Locale): MarketingCopy {
  return marketingLocales[locale] ?? en
}
