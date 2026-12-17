/**
 * 剪辑计划器 —— 纯计算，零依赖，零模型。
 *
 * 算法直接沿用 AutoClip `backend/pipeline/local_fallback_slicer.py` 的确定性切片逻辑：
 *   打分   raw   = 0.45*密度 + 0.30*能量 + 0.25*钩子（有能量）
 *          raw   = 0.60*密度 + 0.40*钩子（无能量分支 —— 我们走这条）
 *          final = 0.62 + 0.26 * raw        （刻意落在 [0.62, 0.88]，不评满分）
 *   切点   b_score = pause_bonus(1.6/0.7) + turn_bonus(1.2) + sent_bonus(0.9) − dist_penalty
 *
 * 差异：我们不需要 ASR —— 输入自带 VTT 字幕，「语速密度」直接从字幕算，
 * 「钩子」用中文短剧钩子词表命中。
 */

import { getPreset, type ClipPlatform, type PlatformPreset } from './presets'
import {
  buildBeatCurve,
  describeBeat,
  detectBeats,
  planBeatSegments,
  type Beat,
  type BeatCue,
} from './beats'
import { resolveDictionary, type CustomBeats } from './beat-dictionary'

export interface ClipCue {
  start: number
  end: number
  text: string
}

export interface ClipSegment {
  index: number
  start: number
  end: number
  duration: number
  score: number
  title: string
  reason: string
  hooks: string[]
  density: number
  /** 本段自己的字幕（时间相对本段起点）—— 每条成片各烧各的 */
  captions: ClipCaption[]
  /** 本段自己的发布文案（标题/描述/话题） */
  copy: ClipCopy
  /** 本段识别到的剧情节拍（没有则 null） */
  beat: { type: string; label: string; text: string; matched: string[]; weight: number } | null
}

/** 选段阶段的中间结构（通用路径与节拍路径共用） */
interface PlanCandidate {
  start: number
  end: number
  span: number
  density: number
  hooks: string[]
  score: number
  title: string
  reason: string
  beat?: Beat | null
}

export interface ClipCaption {
  start: number
  end: number
  text: string
  fontSize: number
  strokeWidth: number
  strokeColor: string
  fillColor: string
  align: 'center' | 'left'
  x: number
  y: number
  maxWidth: number
}

export interface ClipCover {
  atSec: number
  title: string
  subtitle: string
  width: number
  height: number
  titleFontSize: number
  subtitleFontSize: number
  /** 标题/副标题字数上限（英文按词切，中文按标点切） */
  titleMaxChars: number
  subtitleMaxChars: number
}

export interface ClipCopy {
  title: string
  description: string
  tags: string[]
}

export interface ClipPlan {
  platform: ClipPlatform
  preset: PlatformPreset
  source: { url: string; name: string }
  segments: ClipSegment[]
  captions: ClipCaption[]
  cover: ClipCover
  copy: ClipCopy
  /** 诚实记录：素材本身带来的限制（例如片子太短、缺音频） */
  warnings: string[]
  stats: {
    cueCount: number
    durationSec: number
    medianDensity: number
    candidates: number
    selected: number
  }
  /** 识别到的剧情节拍（M4） */
  beats: Beat[]
  /** 爆点曲线（M4）：界面画成 sparkline，让用户看见爆点在哪 */
  beatCurve: { step: number; values: number[]; max: number } | null
  /** 选段方式：剧情节拍优先，识别不到才回退到通用切段 */
  strategy: 'beats' | 'generic'
  /** 本次用的是哪套节拍词表（M5）—— 界面必须显示出来 */
  dictionary: {
    genreId: string
    genreLabel: string
    label: string
    customCount: number
    counts: Record<string, number>
  }
}

/** 句末标点（中英文都要 —— 样片可能是英文） */
const SENTENCE_END = /[。！？!?…；;.]$/
/** 停顿边界（秒）—— AutoClip PAUSE_BOUNDARY_SEC */
const PAUSE_BOUNDARY_SEC = 1.2

/**
 * 钩子正则：AutoClip 英文表的中文化 + 短剧专属词。
 * 数字单位规则保留（`3秒` `两倍` `50%` 之类是短剧常用的钩子形态）。
 */
const HOOK_PATTERN = [
  '[?？!！]',
  '\\d+(?:[%％万亿倍个年月日秒分钟小时]|[MmBbKk])',
  '其实|关键|核心|为什么|但是|然而|真相|秘密|一定|千万|建议|总结',
  '反转|没想到|竟然|原来|最后|直到|千万别|别告诉|消失了|少了',
  'actually|however|secret|key|why|never|always|important|truth|lesson',
].join('|')
const HOOK_RE = new RegExp(HOOK_PATTERN, 'gi')

const CJK_RE = /[\u4e00-\u9fff]/
const LATIN_WORD_RE = /[A-Za-z][A-Za-z'-]*/g

/** 语速密度：(CJK 字数 + 英文词数×1.4) / 秒 */
export function speechDensity(text: string, seconds: number): number {
  if (seconds <= 0) return 0
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const words = (text.match(LATIN_WORD_RE) ?? []).length
  return (cjk + words * 1.4) / seconds
}

export function hookHits(text: string): string[] {
  const hits: string[] = []
  const re = new RegExp(HOOK_RE.source, HOOK_RE.flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    hits.push(m[0])
    if (hits.length >= 8) break
  }
  return hits
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

/** 解析 SRT / VTT → 字幕条目 */
export function parseVtt(raw: string): ClipCue[] {
  const cues: ClipCue[] = []
  const blocks = raw.replace(/\r/g, '').split(/\n{2,}/)
  const timeRe = /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/
  for (const block of blocks) {
    const lines = block.split('\n').filter(line => line.trim() !== '')
    if (lines.length === 0) continue
    const timeIndex = lines.findIndex(line => timeRe.test(line))
    if (timeIndex === -1) continue
    const match = timeRe.exec(lines[timeIndex])
    if (!match) continue
    const start = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4].padEnd(3, '0')) / 1000
    const end = Number(match[5]) * 3600 + Number(match[6]) * 60 + Number(match[7]) + Number(match[8].padEnd(3, '0')) / 1000
    const text = lines.slice(timeIndex + 1).join(' ').trim()
    if (!text) continue
    cues.push({ start, end, text })
  }
  return cues.sort((a, b) => a.start - b.start)
}

/** 候选分段：按停顿边界与句末标点切 */
export function segmentCues(cues: ClipCue[], minSegmentSec = 3): ClipCue[][] {
  const groups: ClipCue[][] = []
  let current: ClipCue[] = []
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]
    const next = cues[i + 1]
    current.push(cue)
    if (!next) break
    const gap = next.start - cue.end
    const endsSentence = SENTENCE_END.test(cue.text.trim())
    if (gap >= PAUSE_BOUNDARY_SEC || endsSentence) {
      groups.push(current)
      current = []
    }
  }
  if (current.length) groups.push(current)
  // 过短的段并入相邻段
  const merged: ClipCue[][] = []
  for (const group of groups) {
    const span = group[group.length - 1].end - group[0].start
    if (span < minSegmentSec && merged.length) {
      merged[merged.length - 1].push(...group)
      continue
    }
    if (span < minSegmentSec && !merged.length) {
      merged.push(group)
      continue
    }
    merged.push(group)
  }
  return merged
}

/**
 * 把候选段合并成**可发布的片段**（时长 ≥ minSec）。
 * 按字幕行切出来的碎片（两三秒）不是短视频 —— 必须合并到平台最短时长。
 */
export function mergeToPublishable(groups: ClipCue[][], minSec: number): ClipCue[][] {
  if (!groups.length) return []
  const out: ClipCue[][] = []
  let current: ClipCue[] = []
  for (const group of groups) {
    if (!current.length) {
      current = [...group]
      continue
    }
    const mergedSpan = group[group.length - 1].end - current[0].start
    const currentSpan = current[current.length - 1].end - current[0].start
    // 当前段已经够长且合并后会超上限 → 收口，开始新段
    if (currentSpan >= minSec && mergedSpan > minSec * 1.6) {
      out.push(current)
      current = [...group]
      continue
    }
    current.push(...group)
  }
  if (current.length) out.push(current)
  return out
}

/** 切点打分 —— 沿用 AutoClip `_segment_rows` 的四项 */
export interface CutPoint {
  /** 切点时间（= 前一条字幕的结束） */
  at: number
  score: number
  reason: string
  pauseBonus: number
  sentBonus: number
  turnBonus: number
  distPenalty: number
}

const SENTENCE_TAIL = /[。！？!?…；;.]$/

/**
 * 给一个候选切点打分。
 * - pause_bonus：停顿 ≥1.2s → 1.6；≥0.5s → 0.7（AutoClip PAUSE_BOUNDARY_SEC=1.2）
 * - turn_bonus：下一句是新轮次 → 1.2（我们没有说话人聚类，用「停顿 ≥1.0s」近似）
 * - sent_bonus：当前句以句末标点收尾 → 0.9
 * - dist_penalty：离理想切点越远扣得越多
 */
export function scoreCutPoint(
  prev: ClipCue,
  next: ClipCue,
  ideal: number,
  totalSpan: number,
): CutPoint {
  const gap = Math.max(0, next.start - prev.end)
  const pauseBonus = gap >= PAUSE_BOUNDARY_SEC ? 1.6 : gap >= 0.5 ? 0.7 : 0
  const turnBonus = gap >= 1.0 ? 1.2 : 0
  const sentBonus = SENTENCE_TAIL.test(prev.text.trim()) ? 0.9 : 0
  const distPenalty = totalSpan > 0 ? Math.abs(prev.end - ideal) / totalSpan : 0
  const score = pauseBonus + turnBonus + sentBonus - distPenalty
  const reasons: string[] = []
  if (pauseBonus) reasons.push(`停顿 ${gap.toFixed(1)}s`)
  if (sentBonus) reasons.push('句子收尾')
  if (turnBonus && !pauseBonus) reasons.push('新轮次')
  return {
    at: prev.end,
    score: Number(score.toFixed(3)),
    reason: reasons.length ? reasons.join(' + ') : '普通切点',
    pauseBonus,
    sentBonus,
    turnBonus,
    distPenalty: Number(distPenalty.toFixed(3)),
  }
}

/**
 * 把素材切成 `wanted` 段，**切点选在最佳位置**（而不是均分）。
 * 做法：算出理想切点（均分），在理想切点附近的候选边界里挑分最高的那个。
 * 这是「每次导出 2 条」的实现基础 —— 30 秒源切出 2 条 15 秒，每条都卡在剧情断点上。
 */
export function splitAtBestBoundaries(cues: ClipCue[], wanted: number, minSec: number): ClipCue[][] {
  if (!cues.length) return []
  const start = cues[0].start
  const end = cues[cues.length - 1].end
  const total = end - start
  // 条数按「素材总长 ÷ 最短成片」四舍五入 —— 不能用 floor：
  // 29.5 秒的源片 floor(29.5/15)=1 就只能出一条，用户要的「两条」会消失。
  const byLength = Math.round(total / Math.max(minSec, 0.001))
  const target = Math.max(1, Math.min(wanted, byLength || 1))
  if (target <= 1) return [cues]

  // 候选切点：每条字幕之后。**内容分与距离分分开算** ——
  // 距离理想切点多远，只有在选定第 k 个切点时才知道（那时才知道理想位置）。
  const candidates: { index: number; content: number; at: number; reason: string }[] = []
  for (let i = 0; i < cues.length - 1; i++) {
    const point = scoreCutPoint(cues[i], cues[i + 1], 0, 1)
    candidates.push({ index: i, content: point.pauseBonus + point.turnBonus + point.sentBonus, at: point.at, reason: point.reason })
  }
  if (!candidates.length) return [cues]

  const window = (total / target) * 0.3
  // 每段最短时长：素材比平台推荐成片还短时（30 秒片切 2 条），minSec 根本不可能满足，
  // 这时按「均分长度的 70%」兜底 —— 至少不能切出 7 秒的碎片段（对用户毫无价值）。
  const minSegmentSec = Math.min(minSec, (total / target) * 0.7)
  const chosen: number[] = []
  for (let k = 1; k < target; k++) {
    const ideal = start + (total / target) * k
    const pool = candidates.filter(c => {
      if (chosen.includes(c.index)) return false
      if (Math.abs(c.at - ideal) > window) return false
      // 切点两侧都得够长，否则会切出碎片段
      if (c.at - start < minSegmentSec) return false
      if (end - c.at < minSegmentSec) return false
      return true
    })
    if (!pool.length) continue
    // 内容分高的优先，同分取离理想位置近的
    pool.sort((a, b) => {
      const scoreA = a.content - Math.abs(a.at - ideal) / total
      const scoreB = b.content - Math.abs(b.at - ideal) / total
      return scoreB - scoreA
    })
    chosen.push(pool[0].index)
  }
  chosen.sort((a, b) => a - b)

  const groups: ClipCue[][] = []
  let current: ClipCue[] = []
  for (let i = 0; i < cues.length; i++) {
    current.push(cues[i])
    if (chosen.includes(i)) {
      groups.push(current)
      current = []
    }
  }
  if (current.length) groups.push(current)

  // 只有「短到不可用」(< minSec*0.6) 的段才并入邻段。
  // 略短于推荐时长（比如 13.9s vs 推荐 15s）的段要**保留** ——
  // 用户明确要了 2 条，合并回去就只剩 1 条，短一点也是 2 条可用素材，
  // 并且由 buildClipPlan 如实告警「短于平台推荐时长」。
  const merged: ClipCue[][] = []
  for (const group of groups) {
    const span = group[group.length - 1].end - group[0].start
    if (span < minSec * 0.6 && merged.length) {
      merged[merged.length - 1].push(...group)
      continue
    }
    merged.push(group)
  }
  return merged
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** 取首个 ≥4 字的短句作标题，截断到 24 字 */
export function cleanTitle(text: string, limit = 24): string {
  const sentences = text.split(/(?<=[。！？!?…])/).map(s => s.trim()).filter(Boolean)
  const candidate = sentences.find(s => s.length >= 4) ?? text.trim()
  const cleaned = candidate.replace(/^[\s、，。！？!?]+/, '')
  return cleaned.length > limit ? cleaned.slice(0, limit) : cleaned
}

export interface PlanInput {
  platform: ClipPlatform
  cues: ClipCue[]
  durationSec: number
  sourceUrl: string
  sourceName: string
  /** 用户输入的剧情设定，作为文案的「证据」来源 */
  premise?: string
  /** 期望导出的条数 */
  maxClips?: number
  /** 题材 id（M5）：不同题材用不同钩子词表 */
  genreId?: string | null
  /** 用户自定义词（M5）：叠加在题材词表之上 */
  customBeats?: CustomBeats | null
}

export function buildClipPlan(input: PlanInput): ClipPlan {
  const preset = getPreset(input.platform)
  if (!preset) throw new Error(`unknown platform: ${input.platform}`)
  const warnings: string[] = []
  const cues = input.cues
  const duration = input.durationSec

  if (!cues.length) warnings.push('没有可用字幕：本次不做字幕烧录与钩子打分，仅按整片输出')

  const wanted = Math.max(1, Math.min(input.maxClips ?? preset.maxClips, preset.maxClips))

  // ── M4：先看能不能读出剧情节拍 ──────────────────────────────
  // 读得出来就以节拍为边界切段（而不是按时间均分、也不是按说话人切）；
  // 读不出来才回退到通用切段，并如实标注用了哪条路径。
  const beatCues: BeatCue[] = cues.map((c, i) => ({ index: i, start: c.start, end: c.end, text: c.text }))
  // M5：词表 = 基础 ⊕ 题材 ⊕ 用户自定义
  const dictionary = resolveDictionary({ genreId: input.genreId, custom: input.customBeats })
  const beats = detectBeats(beatCues, dictionary)
  const beatCurve = beats.length ? buildBeatCurve(beats, duration) : null
  const beatSegments = beats.length
    ? planBeatSegments(beatCues, beats, { wanted, minSec: preset.minSec, durationSec: duration })
    : null

  // 切成几条：源片够长就按「条数」在最佳断点切；不够长就整片一条
  const groups = splitAtBestBoundaries(cues, wanted, preset.minSec)
  const densities = groups.map(group => {
    const span = group[group.length - 1].end - group[0].start
    const text = group.map(c => c.text).join('')
    return speechDensity(text, span)
  })
  const medianDensity = median(densities.filter(d => d > 0))

  const candidates: PlanCandidate[] = groups.map((group, i) => {
    const start = group[0].start
    const end = group[group.length - 1].end
    const span = Math.max(end - start, 0.001)
    const text = group.map(c => c.text).join('')
    const density = densities[i]
    const hooks = hookHits(text)

    const densityRatio = medianDensity > 0 ? Math.min(2.0, density / medianDensity) : 1
    const densityNorm = clamp(densityRatio / 1.6, 0, 1)
    const hookNorm = Math.min(1.0, hooks.length / 4.0)
    // 无能量数据分支（AutoClip 的 fallback）
    const raw = 0.6 * densityNorm + 0.4 * hookNorm
    const score = Number((0.62 + 0.26 * raw).toFixed(3))

    const title = cleanTitle(group[0].text)
    const reason = `语速密度 ${densityNorm.toFixed(2)} / 钩子 ${hooks.length} 处${hooks.length ? `（${hooks.slice(0, 3).join(' ')}）` : ''}`
    return { start, end, span, density, hooks, score, title, reason }
  })

  // ── 选段：节拍路径优先 ──────────────────────────────────────
  let selected: PlanCandidate[]
  if (beatSegments && beatSegments.length) {
    selected = beatSegments.map((seg, i) => {
      const ownCues = cues.filter(c => c.start >= seg.start && c.start < seg.end)
      const text = ownCues.map(c => c.text).join('')
      const span = Math.max(seg.duration, 0.001)
      const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
      const words = (text.match(/[A-Za-z][A-Za-z'-]*/g) ?? []).length
      return {
        start: seg.start,
        end: seg.end,
        span,
        density: (cjk + words * 1.4) / span,
        hooks: seg.beat?.matched ?? [],
        // 分数口径与通用路径保持一致（0.62–0.88，越高越值得单独剪出来）
        score: Number((0.62 + 0.26 * Math.min(1, seg.peak / 1.2)).toFixed(3)),
        title: seg.beat?.text ?? cleanTitle(ownCues[0]?.text ?? ''),
        reason: describeBeat(seg),
        beat: seg.beat,
      }
    })
  } else {
    selected = candidates.filter(c => c.span >= preset.minSec * 0.6)
  }
  // 短于平台推荐时长（但仍可发布）的段落要如实告知，而不是悄悄丢掉
  const shortOnes = selected.filter(c => c.span < preset.minSec)
  if (shortOnes.length) {
    warnings.push(
      `有 ${shortOnes.length} 段短于平台推荐时长 ${preset.minSec}s（${shortOnes.map(c => c.span.toFixed(1) + 's').join('、')}），` +
      '已按实际时长导出',
    )
  }
  if (!selected.length) {
    // 素材整体就比平台最短成片还短 → 出一段整片，别切出碎片
    const start = cues.length ? Math.min(...cues.map(c => c.start)) : 0
    const end = cues.length ? Math.max(...cues.map(c => c.end)) : duration
    selected = [{
      start,
      end: Math.max(end, duration),
      span: Math.max(end, duration) - start,
      density: medianDensity,
      hooks: hookHits(cues.map(c => c.text).join('')),
      score: 0.62,
      title: cleanTitle(cues.map(c => c.text).join('')) || '整片',
      reason: '素材总长短于平台最短成片，按整片输出',
      beat: null,
    }]
    warnings.push(`素材总长 ${duration.toFixed(1)}s 短于平台最短成片 ${preset.minSec}s，已按整片输出`)
  }
  selected = selected.sort((a, b) => a.start - b.start)

  const segments: ClipSegment[] = selected.map((c, i) => ({
    index: i + 1,
    start: Number(c.start.toFixed(3)),
    end: Number(c.end.toFixed(3)),
    duration: Number(c.span.toFixed(3)),
    score: c.score,
    title: c.title || `片段 ${i + 1}`,
    reason: c.reason,
    hooks: c.hooks,
    density: Number(c.density.toFixed(3)),
    beat: c.beat
      ? {
          type: c.beat.type,
          label: c.beat.label,
          text: c.beat.text,
          matched: c.beat.matched,
          weight: c.beat.weight,
        }
      : null,
    // 下面按段填充字幕与文案
    captions: [],
    copy: { title: '', description: '', tags: [] },
  }))

  // 字幕按段裁剪，时间平移到**段内相对时间** —— 每段独立成片，各自烧各自的字幕
  const captions: ClipCaption[] = []
  for (const segment of segments) {
    const own: ClipCaption[] = []
    for (const cue of cues) {
      if (cue.end <= segment.start || cue.start >= segment.end) continue
      const start = Math.max(cue.start, segment.start) - segment.start
      const end = Math.min(cue.end, segment.end) - segment.start
      if (end - start < 0.15) continue
      own.push({
        start: Number(start.toFixed(3)),
        end: Number(end.toFixed(3)),
        text: cue.text,
        fontSize: preset.subtitle.fontSize,
        strokeWidth: preset.subtitle.strokeWidth,
        strokeColor: preset.subtitle.strokeColor,
        fillColor: preset.subtitle.fillColor,
        align: preset.subtitle.align,
        x: preset.subtitle.x,
        y: preset.subtitle.y,
        maxWidth: preset.subtitle.maxWidth,
      })
    }
    segment.captions = own
    captions.push(...own)
  }
  if (!captions.length && cues.length) {
    warnings.push('字幕与所选片段时间不重叠，字幕不会出现在成片里')
  }

  // 每段各配一套发布文案（标题取本段首句，话题从本段证据里取）
  for (const segment of segments) {
    const ownCues = cues.filter(c => c.end > segment.start && c.start < segment.end)
    segment.copy = buildCopy({
      title: segment.title,
      premise: input.premise ?? '',
      cues: ownCues,
      platform: preset,
    })
  }
  const first = segments[0]
  const copy = first?.copy ?? buildCopy({ title: '', premise: input.premise ?? '', cues, platform: preset })

  const cover: ClipCover = {
    atSec: Number((first ? first.start + Math.min(2, first.duration / 3) : 0).toFixed(3)),
    title: fit(copy.title, preset.cover.titleMaxChars),
    subtitle: fit(copy.description, preset.cover.subtitleMaxChars),
    width: preset.cover.width,
    height: preset.cover.height,
    titleFontSize: preset.cover.titleFontSize,
    subtitleFontSize: preset.cover.subtitleFontSize,
    titleMaxChars: preset.cover.titleMaxChars,
    subtitleMaxChars: preset.cover.subtitleMaxChars,
  }

  return {
    platform: preset.id,
    preset,
    source: { url: input.sourceUrl, name: input.sourceName },
    segments,
    captions,
    cover,
    copy,
    warnings,
    stats: {
      cueCount: cues.length,
      durationSec: Number(duration.toFixed(3)),
      medianDensity: Number(medianDensity.toFixed(3)),
      candidates: candidates.length,
      selected: segments.length,
    },
    beats,
    beatCurve: beatCurve ? { step: beatCurve.step, values: beatCurve.values, max: beatCurve.max } : null,
    strategy: beatSegments && beatSegments.length ? 'beats' : 'generic',
    dictionary: {
      genreId: dictionary.genreId,
      genreLabel: dictionary.genreLabel,
      label: dictionary.label,
      customCount: dictionary.customCount,
      counts: dictionary.counts as unknown as Record<string, number>,
    },
  }
}

/**
 * 发布文案 —— 沿用 AutoClip `post_copy.py` 的反幻觉校验：
 * 话题词必须是字幕/剧情设定里**逐字出现**过的词。
 */
export function buildCopy(input: {
  title: string
  premise: string
  cues: ClipCue[]
  platform: PlatformPreset
}): ClipCopy {
  const evidence = [input.premise, ...input.cues.map(c => c.text)].filter(Boolean).join('\n')
  const title = input.title || '未命名片段'

  const descriptionSource = input.premise.trim() || input.cues.map(c => c.text).join(' ').trim()
  const description = fit(descriptionSource, 60)

  // 话题词候选：从证据里按标点切出的**短语**里取（而不是任意 2–6 字碎片）
  // 中文：去掉虚词头尾，长度 2–8；英文：只取完整单词，绝不切半个词
  const tags: string[] = []
  const seen = new Set<string>()
  const phrases = evidence.split(/[，。！？、；：\n\r,.;:!?]+/).map(p => p.trim()).filter(Boolean)
  const FUNCTION_PREFIX = /^(一个|一些|这个|那个|这些|那些|我们|你们|他们|在|了|的|是|和|与|把|被|就|都|也|还|很|太|最|自己|然后|但是|因为|所以|如果|就是|已经|正在|可以|没有|不是|这样|那样)/
  const FUNCTION_SUFFIX = /(在了时的和与就都也还很太最着过给)$/
  const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'are', 'was',
    'its', 'his', 'her', 'their', 'they', 'them', 'have', 'has', 'had', 'been', 'will', 'would', 'can', 'but',
    'not', 'all', 'one', 'two', 'get', 'got', 'give', 'gives', 'next', 'session', 'clear', 'beginning'])
  const addTag = (word: string) => {
    if (tags.length >= 5) return
    if (!word || word.length < 2) return
    const key = word.toLowerCase()
    if (seen.has(key)) return
    if (!evidence.toLowerCase().includes(word.toLowerCase())) return
    seen.add(key)
    tags.push(word)
  }
  for (const phrase of phrases) {
    if (tags.length >= 5) break
    if (/[\u4e00-\u9fff]/.test(phrase)) {
      // 取名词性前缀：在第一个虚词/动词处断开（"送餐员在雨夜路口" → "送餐员"）
      const head = phrase.replace(FUNCTION_PREFIX, '')
      const cut = head.split(/[在了时就都也还很太最着过和与把被看说想听给]/)[0] ?? ''
      let word = cut.length >= 2 ? cut : head.replace(FUNCTION_SUFFIX, '')
      if (word.length > 6) word = word.slice(0, 6)
      if (word.length < 2) word = head.slice(0, 4)
      addTag(word)
    } else {
      for (const word of phrase.match(LATIN_WORD_RE) ?? []) {
        const lower = word.toLowerCase()
        if (STOP_WORDS.has(lower) || lower.length < 3) continue
        addTag(word)
        if (tags.length >= 5) break
      }
    }
  }
  const latin = evidence.match(LATIN_WORD_RE) ?? []
  for (const word of latin) {
    if (tags.length >= 5) break
    const lower = word.toLowerCase()
    if (seen.has(lower)) continue
    if (!/^(the|and|for|with|that|this|from|your|you|are|was)$/i.test(word)) {
      seen.add(lower)
      tags.push(lower)
    }
  }

  return {
    title: fit(title, 30),
    description,
    tags: tags.slice(0, 5),
  }
}

/** 超长时优先在标点处切，切点不足 60% 则硬切 */
export function fit(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  const marks = ['。', '！', '？', '!', '?', '；', ';', '，', ',', ' ', '、']
  for (let i = limit; i >= Math.floor(limit * 0.6); i--) {
    if (marks.includes(clean[i - 1])) return clean.slice(0, i).trim()
  }
  return clean.slice(0, limit)
}

export function isCjk(text: string): boolean {
  return CJK_RE.test(text)
}
