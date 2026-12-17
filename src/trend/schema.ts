/**
 * 爆款拆解 TrendLab · 拆解结果 Schema 与轻量运行时校验。
 *
 * 本地渲染机（下载 / ASR / OCR / 多模态 LLM）产出的结构化拆解结果。
 * LLM 输出常见脏格式：markdown 代码围栏、前后解释文字、尾逗号、数字写成字符串、
 * 可选字段漏给 —— 这里统一容错清洗并补默认值。
 * 硬性要求只有两条：
 *   1. hook_3s（前三秒钩子）必须存在且为对象
 *   2. plot_beats（剧情节拍）必须是非空数组（至少 1 项）
 */

export interface TrendTranscriptSegment {
  start: number
  end: number
  text: string
}

export interface TrendVideoMeta {
  platform: string
  url: string
  title?: string
  duration_sec: number
  category?: string
  transcript?: TrendTranscriptSegment[]
}

export interface TrendHook3s {
  time_range: string
  visual_hook: string
  copy_hook: string
  hook_type: string
  strength_score: number
}

export interface TrendPlotBeat {
  role: string
  time_range: string
  emotion: string
  intensity: number
  copy: string
  visual?: string
}

export interface TrendFabe {
  F: string
  A: string
  B: string
  E: string
}

export interface TrendProductPitch {
  first_appear_sec: number
  /** 品牌/商品名（由分享文案的话题标签直填，不依赖模型听写） */
  brand?: string
  fabe: TrendFabe
  is_cause_of_twist: boolean
}

export interface TrendClosingCopy {
  price_anchor: string
  urgency: string
  cta: string
  compliance_risks: string[]
}

export interface TrendAnalysis {
  video_meta: TrendVideoMeta
  hook_3s: TrendHook3s
  plot_beats: TrendPlotBeat[]
  product_pitch: TrendProductPitch
  closing_copy: TrendClosingCopy
  remix_brief: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readText(value: unknown, max = 4000): string {
  if (typeof value === 'string') return value.trim().slice(0, max)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function optionalText(value: unknown, max = 4000): string | undefined {
  return readText(value, max) || undefined
}

/** 容忍 "38.0s" / "14秒" / "8/10" 这类模型常见数字写法 */
function readNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value !== 'string') return fallback
  const match = /-?\d+(?:\.\d+)?/.exec(value.trim())
  if (!match) return fallback
  const parsed = Number(match[0])
  return Number.isFinite(parsed) ? parsed : fallback
}

function readScore(value: unknown): number {
  return Math.max(0, Math.min(10, readNumber(value, 0)))
}

function readSeconds(value: unknown): number {
  return Math.max(0, readNumber(value, 0))
}

function readBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', 'yes', '1', '是'].includes(normalized)) return true
  }
  return false
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(item => readText(item, 500)).filter(Boolean).slice(0, 50)
  }
  const single = readText(value, 2000)
  if (!single) return []
  return single.split(/[、,，;；\n]+/).map(item => item.trim()).filter(Boolean).slice(0, 50)
}

function readArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value
  // 模型偶尔把数组字段二次序列化成 JSON 字符串
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

/** 从模型输出里提取 JSON：支持纯对象、JSON 字符串、```json 围栏、前后夹杂解释文字、尾逗号 */
function extractJson(raw: unknown, depth = 0): unknown {
  if (isRecord(raw) || Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || depth > 2) {
    throw new Error('拆解结果不是有效的 JSON 对象。')
  }
  let text = raw.trim().replace(/^\uFEFF/, '')
  if (!text) throw new Error('拆解结果为空。')
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text)
  if (fenced?.[1]) text = fenced[1].trim()
  try {
    return extractJson(JSON.parse(text), depth + 1)
  } catch (error) {
    if (error instanceof SyntaxError) {
      // 继续尝试截取首尾大括号
    } else {
      throw error
    }
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const slice = text.slice(start, end + 1)
    for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        return extractJson(JSON.parse(candidate), depth + 1)
      } catch {
        // 尝试下一种清洗方式
      }
    }
  }
  throw new Error('拆解结果 JSON 解析失败，不是合法的结构化数据。')
}

function parseVideoMeta(raw: unknown): TrendVideoMeta {
  const meta = isRecord(raw) ? raw : {}
  const title = optionalText(meta.title, 200)
  const category = optionalText(meta.category, 100)
  let transcript: TrendTranscriptSegment[] | undefined
  const rawTranscript = readArray(meta.transcript)
  if (rawTranscript) {
    transcript = rawTranscript
      .filter(isRecord)
      .map(item => ({
        start: readSeconds(item.start),
        end: readSeconds(item.end),
        text: readText(item.text, 2000),
      }))
      .filter(item => item.text)
  } else if (typeof meta.transcript === 'string' && meta.transcript.trim()) {
    transcript = [{ start: 0, end: readSeconds(meta.duration_sec), text: meta.transcript.trim().slice(0, 20000) }]
  }
  return {
    platform: readText(meta.platform, 50),
    url: readText(meta.url, 2048),
    ...(title ? { title } : {}),
    duration_sec: readSeconds(meta.duration_sec),
    ...(category ? { category } : {}),
    ...(transcript ? { transcript } : {}),
  }
}

function parseHook3s(raw: Record<string, unknown>): TrendHook3s {
  return {
    time_range: readText(raw.time_range, 50) || '0.0-3.0s',
    visual_hook: readText(raw.visual_hook, 2000),
    copy_hook: readText(raw.copy_hook, 2000),
    hook_type: readText(raw.hook_type, 100),
    strength_score: readScore(raw.strength_score),
  }
}

function parsePlotBeats(raw: unknown[]): TrendPlotBeat[] {
  return raw.map((item, index) => {
    if (!isRecord(item)) throw new Error(`plot_beats[${index}] 必须是对象。`)
    const visual = optionalText(item.visual, 2000)
    return {
      role: readText(item.role, 100),
      time_range: readText(item.time_range, 50),
      emotion: readText(item.emotion, 100),
      intensity: readScore(item.intensity),
      copy: readText(item.copy, 4000),
      ...(visual ? { visual } : {}),
    }
  })
}

function parseProductPitch(raw: unknown): TrendProductPitch {
  const pitch = isRecord(raw) ? raw : {}
  const fabe = isRecord(pitch.fabe) ? pitch.fabe : {}
  return {
    first_appear_sec: readSeconds(pitch.first_appear_sec),
    ...(readText(pitch.brand, 120) ? { brand: readText(pitch.brand, 120) } : {}),
    fabe: {
      F: readText(fabe.F, 1000),
      A: readText(fabe.A, 1000),
      B: readText(fabe.B, 1000),
      E: readText(fabe.E, 1000),
    },
    is_cause_of_twist: readBoolean(pitch.is_cause_of_twist),
  }
}

function parseClosingCopy(raw: unknown): TrendClosingCopy {
  const closing = isRecord(raw) ? raw : {}
  return {
    price_anchor: readText(closing.price_anchor, 1000),
    urgency: readText(closing.urgency, 1000),
    cta: readText(closing.cta, 1000),
    compliance_risks: readStringList(closing.compliance_risks),
  }
}

/**
 * 校验并规范化拆解结果。
 * 校验失败（非 JSON、缺 hook_3s、plot_beats 为空等）抛出带中文说明的 Error。
 */
export function parseTrendAnalysis(raw: unknown): TrendAnalysis {
  const extracted = extractJson(raw)
  if (!isRecord(extracted)) throw new Error('拆解结果必须是 JSON 对象。')
  // 兼容 { analysis: {...} } / { result: {...} } / { data: {...} } 包装
  const root = !isRecord(extracted.hook_3s)
    ? ([extracted.analysis, extracted.result, extracted.data].find(
        item => isRecord(item) && isRecord(item.hook_3s),
      ) as Record<string, unknown> | undefined) ?? extracted
    : extracted

  if (!isRecord(root.hook_3s)) {
    throw new Error('拆解结果缺少 hook_3s（前三秒钩子）。')
  }
  const beats = readArray(root.plot_beats)
  if (!beats || beats.length === 0) {
    throw new Error('拆解结果缺少 plot_beats（剧情节拍至少 1 项）。')
  }

  return {
    video_meta: parseVideoMeta(root.video_meta),
    hook_3s: parseHook3s(root.hook_3s),
    plot_beats: parsePlotBeats(beats),
    product_pitch: parseProductPitch(root.product_pitch),
    closing_copy: parseClosingCopy(root.closing_copy),
    remix_brief: readText(root.remix_brief, 8000),
  }
}
