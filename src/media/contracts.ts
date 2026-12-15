import type { RateLimitEnv } from '../rate-limit'

export const mediaKinds = ['launch-assistant', 'image', 'video', 'tts', 'agent-api'] as const
export type MediaKind = typeof mediaKinds[number]
export type MediaTtsModel = 'qwen-audio-3.1-tts-flash' | 'doubao-seed-audio-1-0'
export type MediaBookends = 'poster' | 'clip'

export interface MediaBrand {
  product: string
  category: string
  tagline: string
  cta: string
  closing: string
}

export interface MediaInput {
  kind: MediaKind
  intro: string
  music: boolean
}

export interface AccountContext {
  permission?: 'read' | 'media'
  userId: string
  accountId: string
  scopeVersion: string | number
}

export interface D1Statement {
  bind(...params: (string | number | null)[]): D1Statement
  first<T>(): Promise<T | null>
  all<T>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}

export interface D1 { prepare(sql: string): D1Statement }
export type ReservationState = 'held' | 'spent' | 'released'
export type SettleResult = ReservationState | 'account_deleted'
export interface Commerce {
  resolveAccount(request: Request, env: object): Promise<AccountContext | null>
  reserveTask(db: D1, context: AccountContext, request: {
    taskKey: string; inputHash: string; units: number
  }): Promise<{ taskId: string }>
  recoverTaskReservation(db: D1, context: AccountContext, request: {
    taskKey: string; inputHash: string; units: number
  }): Promise<{ taskId: string } | null>
  taskOwner(db: D1, taskId: string, context: AccountContext): Promise<{
    accountId: string; authorized: boolean; state: ReservationState; accountDeleted?: boolean
  } | null>
  canReadTask(db: D1, taskId: string, context: AccountContext): Promise<boolean>
  isAccountDeleted?(db: D1, taskId: string): Promise<boolean>
  settleTask(db: D1, taskId: string): Promise<SettleResult | null>
  releaseTask(db: D1, taskId: string): Promise<ReservationState | null>
  availableCredits?(db: D1, context: AccountContext): Promise<number>
  creditUsageSummary?(db: D1, context: AccountContext): Promise<{
    availableUnits: number
    settledUnits: number
    reservedUnits: number
  } | null>
}

export interface Bucket {
  put(key: string, value: Uint8Array): Promise<unknown>
  head(key: string): Promise<{ size: number } | null>
  get(key: string, options?: { range: { offset: number; length: number } }): Promise<{
    size: number; body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer>
  } | null>
  delete(key: string | string[]): Promise<void>
}

export interface MediaEnv extends RateLimitEnv {
  COMMERCE_DB?: D1
  COMMERCE_AGENT?: string
  COMMERCE_ORIGIN?: string
  OFFICIAL_DEMO?: string
  MEDIA_OWNER_MODE?: string
  MEDIA_OWNER_ORIGIN?: string
  MEDIA_OWNER_DB?: D1
  MEDIA_OWNER_LOGIN_HASH?: string
  MEDIA_BUCKET?: Bucket
  MEDIA_QUEUE?: { send(taskId: string, options?: { delaySeconds: number }): Promise<void> }
  DEMO_MODE?: string
  TEST_PROTECTION?: string
  MEDIA_ACCEPTANCE_ONLY?: string
  MEDIA_ACCEPTANCE_SUBJECT_HASH?: string
  MEDIA_ACCEPTANCE_TASK_KEY?: string
  MEDIA_ACCEPTANCE_QUOTE?: string
  MEDIA_LIVE?: string
  MEDIA_EXTERNAL?: string
  MEDIA_UNITS?: string
  MEDIA_CALLBACK_ORIGIN?: string
  MEDIA_OUTPUT_HOSTS?: string
  MEDIA_TTS_MODEL?: string
  MEDIA_BRAND?: string
  MEDIA_BOOKENDS?: string
  MEDIA_RENDERER?: { getByName(name: string): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } }
  MEDIA_RENDERER_POOL_SIZE?: string
  MEDIA_MUSIC?: string
  MEDIA_TEXT_PROVIDER?: string
  MEDIA_IMAGE_PROVIDER?: string
  MEDIA_VIDEO_PROVIDER?: string
  MEDIA_TTS_PROVIDER?: string
  BF16_API_KEY?: string
  BF16_BASE_URL?: string
  BF16_MODEL?: string
  EVOLINK_API_KEY?: string
  EVOLINK_BASE_URL?: string
}

export const mediaAssets = {
  copy: { name: 'launch-copy.txt', type: 'text/plain; charset=utf-8' },
  image: { name: 'poster.png', type: 'image/png' },
  voice: { name: 'voiceover.mp3', type: 'audio/mpeg' },
  captions: { name: 'captions.vtt', type: 'text/vtt; charset=utf-8' },
  film: { name: 'launch-film.mp4', type: 'video/mp4' },
  clean: { name: 'launch-film-no-music.mp4', type: 'video/mp4' },
  clip: { name: 'source-clip.mp4', type: 'video/mp4' },
  music: { name: 'music.mp3', type: 'audio/mpeg' },
  bundle: { name: 'launch-kit.zip', type: 'application/zip' },
} as const
export type MediaAsset = keyof typeof mediaAssets

export type MediaStatus = 'reserving' | 'queued' | 'processing' | 'needs_review' |
  'settling' | 'releasing' | 'succeeded' | 'failed' | 'canceled'

export interface MediaView {
  taskId: string | null
  taskKey: string
  mode: 'live'
  kind: MediaKind
  status: MediaStatus
  completedSteps: number
  totalSteps: number
  units: number
  assets: { asset: MediaAsset; file: string; path: string }[]
  issue?: string
}

export interface MediaConfig {
  requested: boolean
  ownerFirstRun?: boolean
  external: boolean
  accountReady: boolean
  services: { copy: boolean; image: boolean; video: boolean; tts: boolean; composition: boolean; music: boolean }
  units: Partial<Record<MediaKind, number>>
}

export class MediaError extends Error {
  constructor(public code: string, public status: number) { super(code) }
}

export function object(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export const reservedTaskKeyPrefix = 'admin-adjust-'

export function isReservedTaskKey(value: unknown): boolean {
  return typeof value === 'string' && value.toLowerCase().startsWith(reservedTaskKeyPrefix)
}

export function normalized(value: unknown) {
  const data = object(value)
  const taskKey = data?.taskKey
  const kind = data?.kind
  const intro = typeof data?.intro === 'string' ? data.intro.normalize('NFC').trim() : ''
  const music = data?.music
  if (isReservedTaskKey(taskKey)) throw new MediaError('reserved_task_key', 400)
  if (!data || Object.keys(data).some(key => !['taskKey', 'kind', 'intro', 'music', 'confirmUnits', 'confirmOwnerSpend'].includes(key)) ||
      !validKey(taskKey) || typeof kind !== 'string' || !mediaKinds.includes(kind as MediaKind) ||
      !intro || intro.length > 500 || (music !== undefined && typeof music !== 'boolean') ||
      (music === true && kind !== 'launch-assistant')) throw new MediaError('invalid_request', 400)
  return { taskKey, input: { kind: kind as MediaKind, intro, music: music === true },
    confirmUnits: data.confirmUnits, confirmOwnerSpend: data.confirmOwnerSpend === true }
}

export function validKey(value: unknown): value is string {
  return typeof value === 'string' && !isReservedTaskKey(value) && /^[a-zA-Z0-9_-]{12,96}$/.test(value)
}

export async function digest(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}
