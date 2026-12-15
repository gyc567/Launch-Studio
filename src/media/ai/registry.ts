import type { MediaEnv } from '../contracts'
import { BF16TextProvider } from './bf16-text'
import {
  ProviderError,
  type AIProviders,
  type ImageProvider,
  type MediaModality,
  type ProviderBuildContext,
  type ProviderFactory,
  type TextProvider,
  type TtsProvider,
  type VideoProvider,
} from './contracts'
import { EvoLinkImageProvider, EvoLinkTtsProvider, EvoLinkVideoProvider } from './evolink-media'

const allModalities: readonly MediaModality[] = ['text', 'image', 'video', 'tts']

export function enabledModalitiesFor(installed: (kind: string) => boolean): Set<MediaModality> {
  const modalities = new Set<MediaModality>()
  if (installed('launch-assistant')) {
    modalities.add('text')
    modalities.add('image')
    modalities.add('video')
    modalities.add('tts')
  }
  if (installed('agent-api')) modalities.add('text')
  if (installed('image')) modalities.add('image')
  if (installed('video')) modalities.add('video')
  if (installed('tts')) modalities.add('tts')
  return modalities
}

export function isProviderReady(
  provider: { isReady?(env: MediaEnv): boolean } | undefined,
  env: MediaEnv,
): boolean {
  if (!provider) return false
  return typeof provider.isReady === 'function' ? provider.isReady(env) : true
}

export class ProviderRegistry {
  private readonly text = new Map<string, ProviderFactory<TextProvider>>()
  private readonly image = new Map<string, ProviderFactory<ImageProvider>>()
  private readonly video = new Map<string, ProviderFactory<VideoProvider>>()
  private readonly tts = new Map<string, ProviderFactory<TtsProvider>>()

  registerText(name: string, factory: ProviderFactory<TextProvider>) {
    this.text.set(name.toLowerCase(), factory)
    return this
  }

  registerImage(name: string, factory: ProviderFactory<ImageProvider>) {
    this.image.set(name.toLowerCase(), factory)
    return this
  }

  registerVideo(name: string, factory: ProviderFactory<VideoProvider>) {
    this.video.set(name.toLowerCase(), factory)
    return this
  }

  registerTts(name: string, factory: ProviderFactory<TtsProvider>) {
    this.tts.set(name.toLowerCase(), factory)
    return this
  }

  resolve(
    context: ProviderBuildContext,
    overrides?: Partial<AIProviders>,
    modalities: Iterable<MediaModality> = allModalities,
  ): AIProviders {
    const requested = new Set(modalities)
    const result: AIProviders = {}

    if (requested.has('text')) {
      const textName = (context.env.MEDIA_TEXT_PROVIDER || 'bf16').trim().toLowerCase()
      const textFactory = this.text.get(textName)
      if (!overrides?.text && !textFactory) throw new ProviderError('failed', 'provider_configuration')
      result.text = overrides?.text ?? textFactory!(context)
    }

    if (requested.has('image')) {
      const imageName = (context.env.MEDIA_IMAGE_PROVIDER || 'evolink').trim().toLowerCase()
      const imageFactory = this.image.get(imageName)
      if (!overrides?.image && !imageFactory) throw new ProviderError('failed', 'provider_configuration')
      result.image = overrides?.image ?? imageFactory!(context)
    }

    if (requested.has('video')) {
      const videoName = (context.env.MEDIA_VIDEO_PROVIDER || 'evolink').trim().toLowerCase()
      const videoFactory = this.video.get(videoName)
      if (!overrides?.video && !videoFactory) throw new ProviderError('failed', 'provider_configuration')
      result.video = overrides?.video ?? videoFactory!(context)
    }

    if (requested.has('tts')) {
      const ttsName = (context.env.MEDIA_TTS_PROVIDER || 'evolink').trim().toLowerCase()
      const ttsFactory = this.tts.get(ttsName)
      if (!overrides?.tts && !ttsFactory) throw new ProviderError('failed', 'provider_configuration')
      result.tts = overrides?.tts ?? ttsFactory!(context)
    }

    return result
  }
}

export function createDefaultProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry()
    .registerText('bf16', ({ env, fetcher }) => new BF16TextProvider(env, fetcher))
    .registerImage('evolink', ({ env, fetcher }) => new EvoLinkImageProvider(env, fetcher))
    .registerVideo('evolink', ({ env, fetcher }) => new EvoLinkVideoProvider(env, fetcher))
    .registerTts('evolink', ({ env, fetcher }) => new EvoLinkTtsProvider(env, fetcher))
}

export const defaultProviderRegistry = createDefaultProviderRegistry()

export function resolveAIProviders(
  env: MediaEnv,
  fetcher: typeof fetch = fetch,
  overrides?: Partial<AIProviders>,
  registry: ProviderRegistry = defaultProviderRegistry,
  modalities: Iterable<MediaModality> = allModalities,
): AIProviders {
  return registry.resolve({ env, fetcher }, overrides, modalities)
}
