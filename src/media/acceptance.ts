import { object, type MediaTtsModel } from './contracts'

export const paidSteps = ['copy', 'image', 'voice0', 'voice1', 'video'] as const
type PaidStep = typeof paidSteps[number]
export const voiceModels = ['qwen-audio-3.1-tts-flash', 'doubao-seed-audio-1-0'] as const satisfies readonly MediaTtsModel[]

export interface AcceptanceQuote {
  validUntil: number
  usdNanosPerCredit: number
  maxUsdNanos: number
  voiceModel: typeof voiceModels[number]
  ceilings: Record<PaidStep, number>
}

export interface Evidence {
  step: string
  sha256: string
  bytes: number
  providerCost?: number
  currency?: 'USD' | 'credits'
  usdNanos?: number
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function readAcceptanceQuote(raw?: string): AcceptanceQuote | null {
  let quote: Record<string, unknown> | null = null
  try { quote = object(JSON.parse(raw ?? 'null')) } catch { return null }
  const ceilings = object(quote?.ceilings)
  const { maxUsdNanos, validUntil, usdNanosPerCredit, voiceModel } = quote ?? {}
  if (!ceilings || !positiveInteger(validUntil) || !positiveInteger(usdNanosPerCredit) ||
      !positiveInteger(maxUsdNanos) || maxUsdNanos > 10_000_000_000 ||
      (voiceModel !== voiceModels[0] && voiceModel !== voiceModels[1])) return null
  for (const step of paidSteps) {
    const ceiling = ceilings[step]
    if (!positiveInteger(ceiling) || ceiling > maxUsdNanos) return null
  }
  return { ceilings: ceilings as AcceptanceQuote['ceilings'], maxUsdNanos, validUntil, usdNanosPerCredit, voiceModel }
}

export function verifyNextStage(quote: AcceptanceQuote, audit: readonly Evidence[], next: string, now: number) {
  const index = next === 'render' ? paidSteps.length : paidSteps.findIndex(step => step === next)
  if (index < 0) return null
  let spent = 0
  for (const step of paidSteps.slice(0, index)) {
    const found = audit.find(evidence => evidence.step === step)
    if (found?.usdNanos === undefined) return 'acceptance_cost_unconfirmed'
    if (found.usdNanos > quote.ceilings[step]) return 'acceptance_stage_exceeded'
    spent += found.usdNanos
  }
  if (next !== 'render' && now >= quote.validUntil) return 'acceptance_window_closed'
  if (spent + (quote.ceilings[paidSteps[index]] ?? 0) > quote.maxUsdNanos) return 'acceptance_budget_exceeded'
  return null
}
