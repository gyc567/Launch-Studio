import { voiceModels } from '../acceptance'
import { allowedOutputHosts, configuredTtsModel, mediaOrigin, ownerMode, secureOrigin } from '../config'
import { object, type MediaEnv } from '../contracts'
import type { Work } from '../store'
import {
  ProviderError,
  type ImageProvider,
  type MediaPollResult,
  type TtsProvider,
  type TtsStep,
  type VideoProvider,
} from './contracts'
import {
  amount,
  downloadVerifiedAsset,
  endpoint,
  providerId,
  readObject,
  resultLink,
  wire,
} from './http-transport'

const defaultImageModel = 'doubao-seedream-5.0-flash'
const defaultVideoModel = 'wan2.6-text-to-video'

abstract class EvoLinkBaseProvider {
  readonly name = 'evolink'
  protected readonly env: MediaEnv
  protected readonly fetcher: typeof fetch

  constructor(env: MediaEnv, fetcher: typeof fetch = fetch) {
    this.env = env
    this.fetcher = fetcher
  }

  isReady(env: MediaEnv = this.env): boolean {
    const owner = ownerMode(env)
    return Boolean(
      env.EVOLINK_API_KEY &&
      secureOrigin(env.EVOLINK_BASE_URL ?? 'https://api.evolink.ai') &&
      secureOrigin(env.MEDIA_CALLBACK_ORIGIN) &&
      allowedOutputHosts(env) &&
      (!owner || secureOrigin(env.MEDIA_CALLBACK_ORIGIN) === mediaOrigin(env)),
    )
  }

  protected async submitTask(
    path: string,
    body: Record<string, unknown>,
    idempotencyKey: string,
    callbackPath: string,
  ): Promise<string> {
    const response = await wire(
      this.fetcher,
      endpoint(this.env.EVOLINK_BASE_URL, 'https://api.evolink.ai', path),
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.env.EVOLINK_API_KEY,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ ...body, callback_url: endpoint(this.env.MEDIA_CALLBACK_ORIGIN, '', callbackPath) }),
      },
      'submit',
    )
    const data = await readObject(response)
    if (!providerId(data?.id)) throw new ProviderError('unknown', 'upstream_unavailable')
    return data.id
  }

  protected async pollTask(
    work: Work,
    taskId: string,
    expectedModel: string,
    modality: 'image' | 'video' | 'audio',
  ): Promise<MediaPollResult | null> {
    const response = await wire(
      this.fetcher,
      endpoint(this.env.EVOLINK_BASE_URL, 'https://api.evolink.ai', '/v1/tasks/' + taskId),
      {
        headers: { Authorization: 'Bearer ' + this.env.EVOLINK_API_KEY },
      },
      'read',
    )
    const data = await readObject(response)
    if (data?.id !== taskId || data?.model !== expectedModel) {
      throw new ProviderError('retry', 'unrecognized_task')
    }
    if (['failed', 'canceled', 'cancelled'].includes(String(data.status))) {
      throw new ProviderError('failed', 'upstream_failed')
    }
    if (data.status !== 'completed') return null
    const usage = object(data.usage)
    const usd = amount(object(usage?.cost)?.usd)
    const cost = usd === undefined ? amount(usage?.credits_used) : usd
    if (work.acceptance && cost === undefined) {
      throw new ProviderError('retry', 'acceptance_cost_unconfirmed')
    }
    const result = resultLink(data, modality)
    const bytes = await downloadVerifiedAsset(this.env, this.fetcher, result, modality)
    return { bytes, cost, currency: usd === undefined ? 'credits' : 'USD' }
  }
}

export class EvoLinkImageProvider extends EvoLinkBaseProvider implements ImageProvider {
  submit(work: Work, idempotencyKey: string, callbackPath: string): Promise<string> {
    return this.submitTask(
      '/v1/images/generations',
      {
        model: defaultImageModel,
        prompt: work.script?.scene ?? work.input.intro,
        size: '9:16',
        quality: '2K',
        n: 1,
      },
      idempotencyKey,
      callbackPath,
    )
  }

  poll(work: Work, taskId: string): Promise<MediaPollResult | null> {
    return this.pollTask(work, taskId, defaultImageModel, 'image')
  }
}

export class EvoLinkVideoProvider extends EvoLinkBaseProvider implements VideoProvider {
  submit(work: Work, idempotencyKey: string, callbackPath: string): Promise<string> {
    return this.submitTask(
      '/v1/videos/generations',
      {
        model: defaultVideoModel,
        prompt: work.script?.scene ?? work.input.intro,
        aspect_ratio: '9:16',
        quality: '720p',
        duration: 5,
        prompt_extend: false,
      },
      idempotencyKey,
      callbackPath,
    )
  }

  poll(work: Work, taskId: string): Promise<MediaPollResult | null> {
    return this.pollTask(work, taskId, defaultVideoModel, 'video')
  }
}

export class EvoLinkTtsProvider extends EvoLinkBaseProvider implements TtsProvider {
  override isReady(env: MediaEnv = this.env): boolean {
    return super.isReady(env) && Boolean(configuredTtsModel(env))
  }

  private modelFor(work: Work) {
    return work.acceptance?.voiceModel ?? work.ttsModel ?? voiceModels[0]
  }

  submit(work: Work, step: TtsStep, idempotencyKey: string, callbackPath: string): Promise<string> {
    const model = this.modelFor(work)
    const prompt = work.script?.lines[step === 'voice0' ? 0 : 1] ?? work.input.intro
    const body = model === voiceModels[1]
      ? { model, prompt, format: 'mp3', ...(work.input.kind === 'launch-assistant' ? { speech_rate: 1.2 } : {}) }
      : { model, prompt, voice: 'Emily_v3.1', response_format: 'mp3' }
    return this.submitTask('/v1/audios/generations', body, idempotencyKey, callbackPath)
  }

  poll(work: Work, _step: TtsStep, taskId: string): Promise<MediaPollResult | null> {
    return this.pollTask(work, taskId, this.modelFor(work), 'audio')
  }
}
