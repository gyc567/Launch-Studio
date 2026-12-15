import { resultAssets, type StudioMode, type StudioResult } from './catalog'

export interface GenerationRequest {
  kind: StudioMode
  intro: string
}

/**
 * This server-only boundary serves the bundled campaign. A self-hosted
 * integration can add its own provider here and dispatch to it from a separate
 * authenticated mode. Keep the official DEMO_MODE branch on this function.
 */
export function generateDemo({ kind }: GenerationRequest): StudioResult {
  return { mode: 'demo', id: crypto.randomUUID(), assets: resultAssets[kind] }
}
