import type { MarketingCopy } from './types'

export interface PublicPricingOffer {
  sku: string
  kind: 'subscription' | 'pack' | 'feature'
  /** Set to `false` to hide an offer that is not sold in `COMMERCE_CATALOG`. Defaults to `true`. */
  enabled?: boolean
  interval?: 'monthly' | 'yearly'
  priceDisplay: string
  /** Optional numeric monthly price used for exact yearly savings calculation (falls back to parsing `priceDisplay`). */
  monthlyPriceAmount?: number
  yearlyPriceDisplay?: string
  /**
   * Unambiguous numeric annual total price (e.g. `90` for $90/year) unless `yearlyPriceUnit: 'month'`
   * is explicitly set. When omitted, falls back to parsing `yearlyPriceDisplay`.
   */
  yearlyPriceAmount?: number
  /**
   * Explicit unit for `yearlyPriceAmount`. Defaults to `'year'` (annual total price).
   * Set to `'month'` only when supplying a monthly-equivalent figure (e.g. `7.5` for $7.50/mo billed annually).
   */
  yearlyPriceUnit?: 'year' | 'month'
  yearlySku?: string
  units?: number
  featured?: boolean
}

export interface PublicPricingCapabilities {
  /** Mirrors `COMMERCE_TEAMS === 'true'` in `commerce/bindings.ts` (disabled by default). */
  teams: boolean
  /** Mirrors `COMMERCE_AGENT === 'true'` in `commerce/bindings.ts` (disabled by default). */
  agentApi: boolean
}

export interface PublicPricingConfig {
  /**
   * Set to `true` only after configuring matching SKUs and prices in
   * `COMMERCE_CATALOG` (see `commerce/setup.md`). While `false`, `/pricing`
   * displays illustrative sample pricing and disables live checkout promises.
   */
  catalogConfigured: boolean
  /**
   * Optional runtime capability flags aligned with `commerce/bindings.ts` so `/pricing`
   * only advertises team workspaces or Agent API tokens when actually enabled.
   */
  capabilities: PublicPricingCapabilities
  offers: {
    subscription?: PublicPricingOffer
    credits?: PublicPricingOffer
    feature?: PublicPricingOffer
  }
}

/**
 * Single public pricing configuration shared by `/pricing` and waitlist source tracking.
 * Default values match the illustrative catalog in `commerce/setup.md`:
 * - `pro-monthly` ($9/mo, 100 credits/cycle)
 * - `credits-100` ($5, 100 one-time credits)
 * - `watermark-removal` ($7.50 one-time feature unlock)
 * Yearly billing toggle stays hidden until `yearlySku` and `yearlyPriceDisplay` are configured.
 * Individual offers can be disabled (`enabled: false`) or omitted so `/pricing` never renders
 * checkout buttons for SKUs absent from `COMMERCE_CATALOG`.
 */
export const publicPricingConfig: PublicPricingConfig = {
  catalogConfigured: false,
  capabilities: {
    teams: false,
    agentApi: false,
  },
  offers: {
    subscription: {
      sku: 'pro-monthly',
      kind: 'subscription',
      enabled: true,
      interval: 'monthly',
      priceDisplay: '$9',
      monthlyPriceAmount: 9,
      units: 100,
      featured: true,
    },
    credits: {
      sku: 'credits-100',
      kind: 'pack',
      enabled: true,
      priceDisplay: '$5',
      units: 100,
    },
    feature: {
      sku: 'watermark-removal',
      kind: 'feature',
      enabled: true,
      priceDisplay: '$7.50',
      units: 0,
    },
  },
}

export function isOfferEnabled(offer?: PublicPricingOffer): offer is PublicPricingOffer {
  return Boolean(offer && offer.enabled !== false && offer.sku.trim())
}

export interface ResolvedYearlyOffer {
  sku: string
  annualTotal: number
  monthlyEquivalent: number
  monthlyDisplay: string
  savingsPercent: number | null
}

export interface ParsedCurrencyAmount {
  amount: number
  decimalSeparator: '.' | ','
}

/**
 * Strictly parses unambiguous currency amount strings while preserving decimal separator style (R7-4).
 * Supported formats:
 * - Plain integer or dot decimals (1-2 decimal places): `$9`, `$90`, `$7.50`, `9.5`
 * - English comma thousands + optional dot decimals: `$1,200`, `$1,200.50`
 * - European comma decimals (1-2 decimal places) with optional dot thousands: `9,00 €`, `90,00 €`, `7,50 €`, `1.200,50 €`
 * Rejects ambiguous or malformed strings (e.g. `1,23,45 €`, `90,000,0`, `12.345`, multiple numbers, negative values)
 * by returning `null` so callers hide the yearly toggle instead of rendering mis-scaled numbers.
 */
export function parseStrictCurrencyAmount(raw?: string): ParsedCurrencyAmount | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const numericSegments = trimmed.match(/\d+(?:[.,]\d+)*/g)
  if (numericSegments?.length !== 1) return null
  const token = numericSegments[0]
  const tokenStart = trimmed.indexOf(token)
  const tokenEnd = tokenStart + token.length

  // Reject signed amounts (e.g. `-$90`, `$-90`, `+$90`).
  if (/[+-]/.test(trimmed.slice(0, tokenStart))) return null

  // Reject dangling leading/trailing decimal or grouping punctuation adjacent to the number (e.g. `.90`, `90,`).
  const charBefore = tokenStart > 0 ? trimmed[tokenStart - 1] : ''
  const charAfter = tokenEnd < trimmed.length ? trimmed[tokenEnd] : ''
  if (charBefore === '.' || charBefore === ',' || charAfter === '.' || charAfter === ',') return null

  let amount = Number.NaN
  let decimalSeparator: '.' | ',' = '.'

  if (/^\d+(?:\.\d{1,2})?$/.test(token)) {
    amount = Number(token)
    decimalSeparator = '.'
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(token)) {
    amount = Number(token.replace(/,/g, ''))
    decimalSeparator = '.'
  } else if (/^(?:\d+|\d{1,3}(?:\.\d{3})+),\d{1,2}$/.test(token)) {
    amount = Number(token.replace(/\./g, '').replace(',', '.'))
    decimalSeparator = ','
  } else {
    return null
  }

  return Number.isFinite(amount) && amount > 0 ? { amount, decimalSeparator } : null
}

function formatMonthlyEquivalent(
  monthlyEquivalent: number,
  templateDisplay?: string,
  fallbackDisplay?: string,
  decimalSeparator: '.' | ',' = '.',
): string {
  const rounded = Math.round(monthlyEquivalent * 100) / 100
  const baseFormatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2)
  const formatted = decimalSeparator === ',' ? baseFormatted.replace('.', ',') : baseFormatted
  const template = templateDisplay?.trim() || fallbackDisplay?.trim() || '$'
  const prefix = /^[^0-9]*/.exec(template)?.[0] ?? '$'
  const suffix = /[^0-9.,]*$/.exec(template)?.[0] ?? ''
  return `${prefix}${formatted}${suffix}`
}

/**
 * Unifies unit semantics for BOTH numeric `yearlyPriceAmount` AND display-only `yearlyPriceDisplay`:
 * - Default `yearlyPriceUnit` is strictly `'year'` (annual total price, e.g. `90`, `'$90'`, `'90,00 €'`).
 *   Any sub-monthly figure (`<= monthlyPrice`) without `yearlyPriceUnit: 'month'` is rejected as ambiguous (`null`).
 * - When `yearlyPriceUnit: 'month'` is explicitly set (e.g. `7.5`, `'$7.50'`, `'7,50 €'`), multiplies by 12 to obtain `annualTotal`.
 */
function resolveAnnualTotalAmount(
  offer: PublicPricingOffer,
  monthlyPrice: number,
  parsedYearlyDisplay: ParsedCurrencyAmount | null,
): number | null {
  const rawYearly = typeof offer.yearlyPriceAmount === 'number' && Number.isFinite(offer.yearlyPriceAmount) && offer.yearlyPriceAmount > 0
    ? offer.yearlyPriceAmount
    : (parsedYearlyDisplay?.amount ?? null)
  if (!rawYearly) return null
  if (offer.yearlyPriceUnit === 'month') {
    return rawYearly * 12
  }
  if (rawYearly <= monthlyPrice) {
    return null
  }
  return rawYearly
}

/**
 * Single authoritative yearly-offer resolver (SRP).
 * Controls the interval toggle, yearly SKU link, yearly monthly-equivalent price, and savings badge.
 * Always derives `monthlyDisplay` from `annualTotal / 12` so an annual total string (e.g. `yearlyPriceDisplay: '$90'`
 * or `'90,00 €'`) is rendered as `$7.50 / mo · billed annually` or `7,50 € / mo · billed annually` and never mis-scaled.
 */
export function resolveYearlyOffer(offer?: PublicPricingOffer): ResolvedYearlyOffer | null {
  if (!isOfferEnabled(offer)) return null
  const sku = offer.yearlySku?.trim()
  if (!sku) return null
  const parsedMonthly = parseStrictCurrencyAmount(offer.priceDisplay)
  const monthlyPrice = typeof offer.monthlyPriceAmount === 'number' && offer.monthlyPriceAmount > 0
    ? offer.monthlyPriceAmount
    : (parsedMonthly?.amount ?? null)
  if (!monthlyPrice) return null
  const parsedYearly = parseStrictCurrencyAmount(offer.yearlyPriceDisplay)
  const annualTotal = resolveAnnualTotalAmount(offer, monthlyPrice, parsedYearly)
  if (!annualTotal) return null
  const monthlyEquivalent = annualTotal / 12
  const decimalSeparator = parsedYearly?.decimalSeparator ?? parsedMonthly?.decimalSeparator ?? '.'
  const monthlyDisplay = formatMonthlyEquivalent(
    monthlyEquivalent,
    offer.yearlyPriceDisplay,
    offer.priceDisplay,
    decimalSeparator,
  )
  const rawPercent = (1 - annualTotal / (monthlyPrice * 12)) * 100
  const rounded = Math.round(rawPercent)
  const savingsPercent = rounded > 0 && rounded < 100 ? rounded : null
  return {
    sku,
    annualTotal,
    monthlyEquivalent,
    monthlyDisplay,
    savingsPercent,
  }
}

export function hasYearlyOffer(config: PublicPricingConfig): boolean {
  return resolveYearlyOffer(config.offers.subscription) !== null
}

/**
 * Derives a formatted monthly-equivalent display string (e.g. `$7.50` or `7,50 €`) using the exact same
 * unified unit rules as `resolveYearlyOffer()`, preserving currency prefix/suffix and decimal separator style.
 */
export function deriveYearlyMonthlyDisplay(offer?: PublicPricingOffer): string | null {
  if (!offer) return null
  const parsedMonthly = parseStrictCurrencyAmount(offer.priceDisplay)
  const monthlyPrice = typeof offer.monthlyPriceAmount === 'number' && offer.monthlyPriceAmount > 0
    ? offer.monthlyPriceAmount
    : (parsedMonthly?.amount ?? null)
  if (!monthlyPrice) return null
  const parsedYearly = parseStrictCurrencyAmount(offer.yearlyPriceDisplay)
  const annualTotal = resolveAnnualTotalAmount(offer, monthlyPrice, parsedYearly)
  if (!annualTotal) return null
  const decimalSeparator = parsedYearly?.decimalSeparator ?? parsedMonthly?.decimalSeparator ?? '.'
  return formatMonthlyEquivalent(annualTotal / 12, offer.yearlyPriceDisplay, offer.priceDisplay, decimalSeparator)
}

/**
 * Computes the exact yearly savings percentage using `(1 - annualTotal / (monthlyPrice * 12)) * 100`.
 * Both `yearlyPriceAmount` and `yearlyPriceDisplay` share the identical unit contract:
 * default `'year'` (annual total), or `'month'` ONLY when `yearlyPriceUnit: 'month'` is explicitly declared.
 */
export function computeYearlySavingsPercent(offer?: PublicPricingOffer): number | null {
  if (!offer) return null
  const parsedMonthly = parseStrictCurrencyAmount(offer.priceDisplay)
  const monthlyPrice = typeof offer.monthlyPriceAmount === 'number' && offer.monthlyPriceAmount > 0
    ? offer.monthlyPriceAmount
    : (parsedMonthly?.amount ?? null)
  if (!monthlyPrice) return null

  const parsedYearly = parseStrictCurrencyAmount(offer.yearlyPriceDisplay)
  const annualTotal = resolveAnnualTotalAmount(offer, monthlyPrice, parsedYearly)
  if (!annualTotal) return null

  const rawPercent = (1 - annualTotal / (monthlyPrice * 12)) * 100
  const rounded = Math.round(rawPercent)
  return rounded > 0 && rounded < 100 ? rounded : null
}

/**
 * Generates an accurate meta description reflecting only enabled offers.
 */
export function derivePricingMetaDescription(config: PublicPricingConfig): string {
  const parts: string[] = []
  if (isOfferEnabled(config.offers.subscription)) parts.push('subscriptions')
  if (isOfferEnabled(config.offers.credits)) parts.push('credit packs')
  if (isOfferEnabled(config.offers.feature)) parts.push('one-time unlock')
  if (parts.length === 0) return 'No active pricing plans are currently listed.'
  if (parts.length === 1) return `Transparent ${parts[0]} pricing.`
  if (parts.length === 2) return `Transparent ${parts[0]} and ${parts[1]} pricing.`
  return 'Subscriptions, credit packs, and one-time unlock pricing.'
}

function interpolateUnits(template: string, units: number | undefined, locale: string): string {
  const effectiveUnits = typeof units === 'number' && units > 0 ? units : 100
  const formatted = new Intl.NumberFormat(locale).format(effectiveUnits)
  if (template.includes('{units}')) {
    return template.replaceAll('{units}', formatted)
  }
  return template.replace(/\b100\b/, formatted)
}

function interpolatePercent(template: string, percent: number): string {
  const formatted = String(percent)
  if (template.includes('{percent}')) {
    return template.replaceAll('{percent}', formatted)
  }
  return template.replace(/\b\d{1,2}\b/, formatted)
}

export interface DerivedPricingView {
  subtitle: string
  showIntervalToggle: boolean
  yearlyOffer: ResolvedYearlyOffer | null
  yearlySavingsPercent: number | null
  yearlyMonthlyDisplay: string | null
  saveBadge: string | null
  visibleOffers: {
    subscription: boolean
    credits: boolean
    feature: boolean
  }
  creditsName: string
  creditsLabel: string
  subscriptionFeatures: string[]
  creditsFeatures: string[]
  featureFeatures: string[]
}

function selectPricingSubtitle(
  visible: { subscription: boolean; credits: boolean; feature: boolean },
  copy: MarketingCopy['pricing'],
): string {
  const { subscription: s, credits: c, feature: f } = visible
  const variants = copy.subtitleVariants
  if (s && c && f) return copy.subtitle
  if (s && c && !f) return variants.subscriptionAndCredits
  if (s && !c && f) return variants.subscriptionAndFeature
  if (!s && c && f) return variants.creditsAndFeature
  if (s && !c && !f) return variants.subscriptionOnly
  if (!s && c && !f) return variants.creditsOnly
  if (!s && !c && f) return variants.featureOnly
  return variants.empty
}

/**
 * Derives displayed pricing cards, localized subtitle matching visible offers, parameterized copy,
 * exact yearly savings percentage, and capability-filtered feature bullets directly from
 * `PublicPricingConfig` so `/pricing` never advertises disabled SKUs, stale credit quantities,
 * or disabled capabilities.
 */
export function derivePricingView(
  config: PublicPricingConfig,
  copy: MarketingCopy['pricing'],
  locale: string,
): DerivedPricingView {
  const visibleOffers = {
    subscription: isOfferEnabled(config.offers.subscription),
    credits: isOfferEnabled(config.offers.credits),
    feature: isOfferEnabled(config.offers.feature),
  }
  const subtitle = selectPricingSubtitle(visibleOffers, copy)
  const yearlyOffer = resolveYearlyOffer(config.offers.subscription)
  const showIntervalToggle = yearlyOffer !== null
  const yearlySavingsPercent = yearlyOffer?.savingsPercent ?? null
  const yearlyMonthlyDisplay = yearlyOffer?.monthlyDisplay ?? null
  const saveBadge = yearlySavingsPercent !== null
    ? interpolatePercent(copy.saveBadge, yearlySavingsPercent)
    : null

  const subUnits = config.offers.subscription?.units
  const packUnits = config.offers.credits?.units
  const teamsEnabled = config.capabilities?.teams === true
  const agentEnabled = config.capabilities?.agentApi === true

  const subscriptionFeatures = copy.subscriptionFeatures
    .map((line, index) => (index === 0 ? interpolateUnits(line, subUnits, locale) : line))
    .filter((_, index) => {
      // Index 1 references REST/MCP/Agent API tools; index 2 references team workspaces.
      if (index === 1) return agentEnabled
      if (index === 2) return teamsEnabled
      return true
    })

  const creditsFeatures = copy.creditsFeatures
    .map((line, index) => (index === 0 ? interpolateUnits(line, packUnits, locale) : line))
    .filter((_, index) => {
      if (index === 2) return agentEnabled
      return true
    })

  const featureFeatures = [...copy.featureFeatures]

  return {
    subtitle,
    showIntervalToggle,
    yearlyOffer,
    yearlySavingsPercent,
    yearlyMonthlyDisplay,
    saveBadge,
    visibleOffers,
    creditsName: interpolateUnits(copy.creditsName, packUnits, locale),
    creditsLabel: interpolateUnits(copy.creditsLabel, packUnits, locale),
    subscriptionFeatures,
    creditsFeatures,
    featureFeatures,
  }
}
