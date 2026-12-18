import type { MediaConfig } from './media/contracts'

export const eventName = 'asset_download_success'
export const sampleEventName = 'demo_sample_ready'
export const modules = ['launch-assistant', 'image', 'video', 'tts', 'agent-api', 'a7s'] as const
export const modes = ['launch-assistant', 'image', 'video', 'tts', 'agent-api'] as const
export type StudioMode = typeof modes[number]

export const assets = {
  bundle: { file: 'launch-kit.zip', type: 'application/zip' },
  copy: { file: 'launch-copy.txt', type: 'text/plain; charset=utf-8' },
  image: { file: 'poster.jpg', type: 'image/jpeg' },
  voice: { file: 'voiceover.mp3', type: 'audio/mpeg' },
  captions: { file: 'captions.vtt', type: 'text/vtt; charset=utf-8' },
  film: { file: 'launch-film.mp4', type: 'video/mp4' },
  clean: { file: 'launch-film-no-music.mp4', type: 'video/mp4' },
} as const

export type Asset = keyof typeof assets
export const resultAssets: Record<StudioMode, Asset[]> = {
  'launch-assistant': ['bundle', 'copy', 'image', 'voice', 'captions', 'film', 'clean'],
  image: ['image'],
  video: ['film', 'clean', 'captions'],
  tts: ['voice', 'captions'],
  'agent-api': ['copy'],
}

export interface StudioResult {
  mode: 'demo'
  id: string
  assets: Asset[]
}

export interface StudioConfig {
  mode: 'demo'
  media?: MediaConfig
  canAdmin?: boolean
  adminSignIn?: boolean
  /** 是否显示订阅/购买入口（默认显示；后端按 SHOW_SUBSCRIBE 下发） */
  showSubscribe?: boolean
  signedIn: boolean
  protected: boolean
  ownerSetup: boolean
  agentGuidePublic: boolean
  access: 'local' | 'code' | 'unavailable'
  analytics: { siteKey: string; cookieless: boolean } | null
}
