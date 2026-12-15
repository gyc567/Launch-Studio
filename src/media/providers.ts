import { Buffer } from 'node:buffer'
import { paidSteps } from './acceptance'
import { BF16TextProvider } from './ai/bf16-text'
import {
  ProviderError,
  type AIProviders,
  type ImageProvider,
  type MediaModality,
  type MediaPollResult,
  type ProviderBuildContext,
  type ProviderFactory,
  type TextGenerationResult,
  type TextProvider,
  type TextScript,
  type TtsProvider,
  type TtsStep,
  type VideoProvider,
} from './ai/contracts'
import { EvoLinkImageProvider, EvoLinkTtsProvider, EvoLinkVideoProvider } from './ai/evolink-media'
import { fileFormat, imageExtension, providerId, readBytes, readObject } from './ai/http-transport'
import {
  createDefaultProviderRegistry,
  defaultProviderRegistry,
  enabledModalitiesFor,
  isProviderReady,
  ProviderRegistry,
  resolveAIProviders,
} from './ai/registry'
import type { MediaAsset, MediaEnv, MediaInput } from './contracts'
import {
  consistentRendererSlot,
  defaultProbeBudgetMs,
  defaultRendererPoolSize,
  defaultRenderTimeoutMs,
  defaultSlotProbeTimeoutMs,
  maxRendererPoolSize,
  RendererPool,
  rendererSlotName,
  rendererSlotPrefix,
  resolveRendererPoolSize,
  type RendererPoolOptions,
} from './renderer-pool'
import type { Work } from './store'

export {
  BF16TextProvider,
  consistentRendererSlot,
  createDefaultProviderRegistry,
  defaultProbeBudgetMs,
  defaultProviderRegistry,
  defaultRendererPoolSize,
  defaultRenderTimeoutMs,
  defaultSlotProbeTimeoutMs,
  enabledModalitiesFor,
  EvoLinkImageProvider,
  EvoLinkTtsProvider,
  EvoLinkVideoProvider,
  fileFormat,
  imageExtension,
  isProviderReady,
  maxRendererPoolSize,
  ProviderError,
  providerId,
  ProviderRegistry,
  readBytes,
  RendererPool,
  rendererSlotName,
  rendererSlotPrefix,
  resolveAIProviders,
  resolveRendererPoolSize,
}
export type {
  AIProviders,
  ImageProvider,
  MediaModality,
  MediaPollResult,
  ProviderBuildContext,
  ProviderFactory,
  RendererPoolOptions,
  TextGenerationResult,
  TextProvider,
  TextScript,
  TtsProvider,
  TtsStep,
  VideoProvider,
}

export const steps = {
  'launch-assistant': ['probe', ...paidSteps, 'render'],
  'agent-api': ['copy'],
  image: ['image'],
  video: ['video'],
  tts: ['voice0'],
} as const

/**
 * Authoritative required deliverable asset keys for each media task kind.
 * Used both by the renderer output validator and final settlement/recovery verification
 * so a corrupted or truncated manifest can never succeed with missing deliverables.
 */
export function requiredDeliverablesFor(input: MediaInput): readonly MediaAsset[] {
  switch (input.kind) {
    case 'launch-assistant':
      return input.music
        ? (['film', 'clean', 'voice', 'captions', 'music', 'bundle'] as const)
        : (['film', 'voice', 'captions', 'bundle'] as const)
    case 'agent-api':
      return ['copy'] as const
    case 'image':
      return ['image'] as const
    case 'video':
      return ['film'] as const
    case 'tts':
      return ['voice'] as const
  }
}

export interface ProvidersOptions {
  ai?: Partial<AIProviders>
  registry?: ProviderRegistry
  modalities?: Iterable<MediaModality>
  rendererPool?: RendererPool
  rendererPoolOptions?: RendererPoolOptions
}

export class Providers {
  readonly ai: AIProviders
  readonly rendererPool: RendererPool

  constructor(env: MediaEnv, fetcher: typeof fetch = fetch, options?: ProvidersOptions) {
    this.ai = resolveAIProviders(
      env,
      fetcher,
      options?.ai,
      options?.registry ?? defaultProviderRegistry,
      options?.modalities,
    )
    this.rendererPool = options?.rendererPool ?? new RendererPool(
      env.MEDIA_RENDERER,
      env.MEDIA_RENDERER_POOL_SIZE,
      options?.rendererPoolOptions,
    )
  }

  copy(work: Work, key: string): Promise<TextGenerationResult> {
    if (!this.ai.text) throw new ProviderError('failed', 'provider_configuration')
    return this.ai.text.generateCopy(work, key)
  }

  submit(work: Work, name: string, key: string, callbackPath: string): Promise<string> {
    switch (name) {
      case 'image':
        if (!this.ai.image) throw new ProviderError('failed', 'provider_configuration')
        return this.ai.image.submit(work, key, callbackPath)
      case 'video':
        if (!this.ai.video) throw new ProviderError('failed', 'provider_configuration')
        return this.ai.video.submit(work, key, callbackPath)
      case 'voice0':
      case 'voice1':
        if (!this.ai.tts) throw new ProviderError('failed', 'provider_configuration')
        return this.ai.tts.submit(work, name, key, callbackPath)
      default:
        throw new ProviderError('failed', 'provider_configuration')
    }
  }

  poll(work: Work, name: string, id: string): Promise<MediaPollResult | null> {
    switch (name) {
      case 'image':
        if (!this.ai.image) throw new ProviderError('failed', 'provider_configuration')
        return this.ai.image.poll(work, id)
      case 'video':
        if (!this.ai.video) throw new ProviderError('failed', 'provider_configuration')
        return this.ai.video.poll(work, id)
      case 'voice0':
      case 'voice1':
        if (!this.ai.tts) throw new ProviderError('failed', 'provider_configuration')
        return this.ai.tts.poll(work, name, id)
      default:
        throw new ProviderError('failed', 'provider_configuration')
    }
  }

  async checkRenderer(seed = 'health') {
    await this.rendererPool.checkHealth(seed)
  }

  async render(work: Work, source: Record<string, string>, seed?: string) {
    const routingKey = seed || work.account?.accountId || work.stage?.callback || 'default'
    const { response } = await this.rendererPool.render(
      routingKey,
      JSON.stringify({
        source,
        lines: work.script!.lines,
        copy: work.script!.copy,
        music: work.input.music,
        brand: work.brand,
        bookends: work.bookends,
      }),
    )
    const data = await readObject(response, 18 * 1024 * 1024)
    const required = requiredDeliverablesFor(work.input)
    return required.map(asset => {
      const encoded = data?.[asset]
      if (typeof encoded !== 'string' || !encoded) throw new ProviderError('failed', 'invalid_composition')
      const bytes = Buffer.from(encoded, 'base64')
      if (!bytes.length || bytes.toString('base64') !== encoded) throw new ProviderError('failed', 'invalid_composition')
      return [asset, bytes] as const
    })
  }
}
