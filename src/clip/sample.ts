/**
 * 样片媒体事实。
 *
 * ⚠️ 这些数字是**实测值**（ffprobe 2026-12-15 核对 `public/sample/launch-film.mp4`）。
 * 样片是本机用 AI 生成画面合制的中文短剧《倒转五秒》（30 秒），不是上游的英文模板素材。
 * 不是估计值。渲染机在渲染前会独立 ffprobe 源文件，一旦对不上会报
 * `source_duration_mismatch` 失败 —— 所以这份常量是「快速路径」，
 * 渲染机的复核才是「权威路径」，两者不一致时以渲染机为准并报错。
 */

export const SAMPLE_MEDIA = {
  /** 成片文件（public/sample/ 下） */
  film: {
    file: 'launch-film.mp4',
    urlPath: '/sample/launch-film.mp4',
    durationSec: 30.0,
    width: 1280,
    height: 720,
    fps: 24,
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioSampleRate: 48000,
  },
  /** 字幕（VTT） */
  captions: {
    file: 'captions.vtt',
    urlPath: '/sample/captions.vtt',
    cueCount: 11,
  },
  /** 配音 */
  voice: {
    file: 'voiceover.mp3',
    urlPath: '/sample/voiceover.mp3',
    durationSec: 26.713,
  },
  /** 文案 */
  copy: {
    file: 'launch-copy.txt',
    urlPath: '/sample/launch-copy.txt',
  },
  /** 海报 */
  poster: {
    file: 'poster.jpg',
    urlPath: '/sample/poster.jpg',
    width: 1280,
    height: 720,
  },
} as const
