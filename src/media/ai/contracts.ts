import type { MediaEnv } from '../contracts'
import type { Work } from '../store'

export class ProviderError extends Error {
  outcome: 'failed' | 'retry' | 'unknown'
  issue: string

  constructor(outcome: 'failed' | 'retry' | 'unknown', issue: string) {
    super(issue)
    this.outcome = outcome
    this.issue = issue
  }
}

export interface TextScript {
  copy: string
  scene: string
  lines: string[]
}

export interface TextGenerationResult {
  script: TextScript
  cost: number | undefined
}

export interface MediaPollResult {
  bytes: Uint8Array
  cost: number | undefined
  currency: 'USD' | 'credits'
}

export type TtsStep = 'voice0' | 'voice1'
export type MediaModality = 'text' | 'image' | 'video' | 'tts'

export interface TextProvider {
  readonly name: string
  isReady?(env: MediaEnv): boolean
  generateCopy(work: Work, idempotencyKey: string): Promise<TextGenerationResult>
}

export interface ImageProvider {
  readonly name: string
  isReady?(env: MediaEnv): boolean
  submit(work: Work, idempotencyKey: string, callbackPath: string): Promise<string>
  poll(work: Work, taskId: string): Promise<MediaPollResult | null>
}

export interface VideoProvider {
  readonly name: string
  isReady?(env: MediaEnv): boolean
  submit(work: Work, idempotencyKey: string, callbackPath: string): Promise<string>
  poll(work: Work, taskId: string): Promise<MediaPollResult | null>
}

export interface TtsProvider {
  readonly name: string
  isReady?(env: MediaEnv): boolean
  submit(work: Work, step: TtsStep, idempotencyKey: string, callbackPath: string): Promise<string>
  poll(work: Work, step: TtsStep, taskId: string): Promise<MediaPollResult | null>
}

export interface AIProviders {
  text?: TextProvider
  image?: ImageProvider
  video?: VideoProvider
  tts?: TtsProvider
}

export interface ProviderBuildContext {
  env: MediaEnv
  fetcher: typeof fetch
}

export type ProviderFactory<T> = (context: ProviderBuildContext) => T
