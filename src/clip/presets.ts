/**
 * 平台预设表 —— 数值全部来自 AutoClip `backend/services/platform_strategy.py::_STRATEGIES`
 * 与 `video_encoder.py`（2026-12 实测核对），不要凭印象改。
 *
 * 竖屏 1080×1920 画布的字幕安全区：左右各留 56px，底部留 190px（避开平台交互区）。
 * 单行容量 = (1080 - 2*inset) / font_px。
 */

export type ClipPlatform = 'douyin' | 'wechat_channels'

export interface SubtitleStyle {
  fontSize: number
  strokeWidth: number
  strokeColor: string
  fillColor: string
  align: 'center' | 'left'
  /** PNG 左上角锚点（竖屏画布坐标） */
  x: number
  y: number
  maxWidth: number
}

export interface CoverStyle {
  width: number
  height: number
  titleFontSize: number
  subtitleFontSize: number
  /** 封面标题字数上限 */
  titleMaxChars: number
  /** 封面副标题字数上限 */
  subtitleMaxChars: number
}

export interface VideoStyle {
  bitrate: number
  maxrate: number
  bufsize: number
  crf: number
  preset: string
  pixFmt: string
}

export interface AudioStyle {
  bitrate: string
  sampleRate: number
  channels: number
}

export interface LoudnessStyle {
  i: number
  tp: number
  lra: number
}

export interface PlatformPreset {
  id: ClipPlatform
  label: string
  width: number
  height: number
  fps: number
  layout: 'blur' | 'crop' | 'pad'
  /** 最短成片时长（秒） */
  minSec: number
  /** 推荐上限（秒） */
  recMaxSec: number
  /** 一次最多导出几条（2026-12-15 用户定：2 条 —— 完整版 + 爆点版） */
  maxClips: number
  subtitle: SubtitleStyle
  cover: CoverStyle
  video: VideoStyle
  audio: AudioStyle
  loudness: LoudnessStyle
  /** 标题样式：抖音 comic / 视频号 card */
  titleStyle: 'comic' | 'card'
}

const VERTICAL_VIDEO: VideoStyle = {
  // max(1.5Mbps, W*H*fps*0.13) → 1080*1920*30*0.13 ≈ 8.08Mbps
  bitrate: 8_000_000,
  maxrate: 12_000_000,
  bufsize: 16_000_000,
  crf: 20,
  preset: 'veryfast',
  pixFmt: 'yuv420p',
}

const VERTICAL_AUDIO: AudioStyle = { bitrate: '160k', sampleRate: 48000, channels: 2 }

// 所有平台统一 loudnorm 目标（AutoClip PlatformStrategy.loudness_target 默认值）
const LOUDNESS: LoudnessStyle = { i: -14.0, tp: -1.0, lra: 11 }

export const PLATFORM_PRESETS: Record<ClipPlatform, PlatformPreset> = {
  douyin: {
    id: 'douyin',
    label: '抖音 9:16',
    width: 1080,
    height: 1920,
    fps: 30,
    layout: 'blur',
    minSec: 15,
    recMaxSec: 90,
    maxClips: 2,
    subtitle: {
      fontSize: 82,
      strokeWidth: 5,
      strokeColor: '#000000',
      fillColor: '#FFFFFF',
      align: 'center',
      x: 56,
      y: 1400,
      maxWidth: 968,
    },
    cover: { width: 1080, height: 1920, titleFontSize: 96, subtitleFontSize: 44, titleMaxChars: 24, subtitleMaxChars: 20 },
    video: VERTICAL_VIDEO,
    audio: VERTICAL_AUDIO,
    loudness: LOUDNESS,
    titleStyle: 'comic',
  },
  wechat_channels: {
    id: 'wechat_channels',
    label: '微信视频号 9:16',
    width: 1080,
    height: 1920,
    fps: 30,
    layout: 'blur',
    minSec: 15,
    recMaxSec: 90,
    maxClips: 2,
    subtitle: {
      fontSize: 82,
      strokeWidth: 5,
      strokeColor: '#000000',
      fillColor: '#FFFFFF',
      align: 'center',
      x: 56,
      y: 1400,
      maxWidth: 968,
    },
    cover: { width: 1080, height: 1920, titleFontSize: 96, subtitleFontSize: 44, titleMaxChars: 24, subtitleMaxChars: 20 },
    video: VERTICAL_VIDEO,
    audio: VERTICAL_AUDIO,
    loudness: LOUDNESS,
    titleStyle: 'card',
  },
}

export const CLIP_PLATFORMS = Object.keys(PLATFORM_PRESETS) as ClipPlatform[]

export function getPreset(platform: string): PlatformPreset | null {
  return PLATFORM_PRESETS[platform as ClipPlatform] ?? null
}
