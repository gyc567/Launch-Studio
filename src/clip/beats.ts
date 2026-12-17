/**
 * 剧情节拍引擎 —— M4 的核心，也是 AutoClip 抄不了的那一层。
 *
 * AutoClip 的语义单元是「话语轮次」（谁在说话、谁在回答）；
 * 短剧的语义单元是**剧情节拍**：立靶子 → 假解决 → 真问题 → 落点。
 * 一条能发的短视频，不是「按时间均分」，也不是「按说话人切」，
 * 而是**以一个节拍为中心**的一段戏。
 *
 * 本模块只做三件事，全部是确定性计算（零模型、零网络）：
 *   1. detectBeats()      从字幕里识别节拍（类型、位置、权重）
 *   2. buildBeatCurve()   把节拍展开成一条「爆点曲线」，让强度随时间可视化
 *   3. planBeatSegments() 以节拍为边界切段，并按爆点强度排序选段
 *
 * 词表是按**中文短剧**调的（不是通用情绪词典）。
 * 命中不了就返回 null，由调用方回退到通用切段逻辑 —— 不静默假装识别成功。
 */

export interface BeatCue {
  index: number
  start: number
  end: number
  text: string
}

export type BeatType = 'setup' | 'false_solution' | 'real_problem' | 'landing' | 'hook'

export interface Beat {
  type: BeatType
  /** 中文标签，界面直接显示 */
  label: string
  at: number
  end: number
  cueIndex: number
  text: string
  /** 命中的词（用于给用户解释「为什么这里是爆点」） */
  matched: string[]
  weight: number
}

export interface BeatCurve {
  /** 每个采样点的间隔（秒） */
  step: number
  /** 曲线值，长度 = ceil(duration / step) */
  values: number[]
  max: number
  /** 曲线上局部峰值的时间点（秒），按强度降序 */
  peaks: { at: number; value: number }[]
}

/**
 * 节拍类型与基础权重。
 * 权重 = 「这段戏值不值得单独剪出来」：
 *   落点(1.2) > 真问题(1.15) > 催更(1.05) > 立靶子(1.0) > 假解决(0.85)
 * 假解决权重最低 —— 它通常是铺垫，不是爆点。
 */
const BEAT_META: Record<BeatType, { label: string; weight: number }> = {
  setup: { label: '立靶子', weight: 1.0 },
  false_solution: { label: '假解决', weight: 0.85 },
  real_problem: { label: '真问题', weight: 1.15 },
  landing: { label: '落点', weight: 1.2 },
  hook: { label: '催更', weight: 1.05 },
}

/** 各类节拍的触发短语。短语优先于单词 —— 单个「停」「走」太容易误命中。 */
/** 基础词表 —— 通用中文短剧。题材词表在 beat-dictionary.ts 里叠加。 */
export const BASE_PHRASES: Record<BeatType, string[]> = {
  setup: [
    '急刹', '急停', '猛踩', '突然', '忽然', '竟然', '居然', '不对劲', '怎么回事',
    '消失', '不见了', '没了', '静音', '安静得', '诡异', '怪了', '愣住', '卡在',
    '停在十二点', '是死', '凭空',
  ],
  false_solution: [
    '可用一次', '就能', '只要', '终于', '办法', '有救', '看清', '解锁', '亮了一下',
    '能用', '可以', '来得及', '终于能',
  ],
  real_problem: [
    '根本不在', '根本没有他', '根本没有她', '不是他', '不是她', '但是', '可是', '没想到',
    '反而', '代价', '忘了', '想不起', '明明', '结果是', '错了', '并不是',
  ],
  landing: [
    '丢的不是', '是一个人的名字', '是一个人的脸', '真正的', '最后才发现', '才知道',
    '原来', '最后他', '最后她',
  ],
  hook: [
    '第二天', '来敲门', '敲他的门', '敲她的门', '后来', '想知道', '下一集', '如果你',
    '来敲',
  ],
}

/** 生效中的词表：每类节拍的触发短语 */
export interface BeatDictionary {
  phrases: Record<BeatType, string[]>
  weights: Record<BeatType, number>
  /** 词表来源说明（界面显示用） */
  label: string
}

/** 基础词表（未叠加任何题材） */
export function baseDictionary(): BeatDictionary {
  return {
    phrases: {
      setup: [...BASE_PHRASES.setup],
      false_solution: [...BASE_PHRASES.false_solution],
      real_problem: [...BASE_PHRASES.real_problem],
      landing: [...BASE_PHRASES.landing],
      hook: [...BASE_PHRASES.hook],
    },
    weights: {
      setup: BEAT_META.setup.weight,
      false_solution: BEAT_META.false_solution.weight,
      real_problem: BEAT_META.real_problem.weight,
      landing: BEAT_META.landing.weight,
      hook: BEAT_META.hook.weight,
    },
    label: '通用',
  }
}

/** 同类型的节拍在这个窗口内合并（秒）—— 避免「三连靶子」把片子切碎 */
const MERGE_WINDOW_SEC = 6

/** 爆点曲线的高斯核宽度（秒） */
const CURVE_SIGMA = 1.5

export function beatLabel(type: BeatType): string {
  return BEAT_META[type].label
}

/**
 * 识别节拍。
 * 一条字幕最多算一个节拍（取命中最强的类型），但可以记录多个命中词。
 */
export function detectBeats(cues: BeatCue[], dictionary?: BeatDictionary): Beat[] {
  const dict = dictionary ?? baseDictionary()
  const raw: Beat[] = []
  for (const cue of cues) {
    const text = cue.text
    const hits: { type: BeatType; word: string }[] = []
    for (const type of Object.keys(dict.phrases) as BeatType[]) {
      for (const phrase of dict.phrases[type]) {
        if (phrase && text.includes(phrase)) hits.push({ type, word: phrase })
      }
    }
    if (!hits.length) continue

    // 同一条字幕里多个类型命中时，取「命中词最长 + 权重最高」的那个
    hits.sort(
      (a, b) => b.word.length - a.word.length || dict.weights[b.type] - dict.weights[a.type],
    )
    const best = hits[0]
    const matched = hits.filter(h => h.type === best.type).map(h => h.word)
    // 同一类型命中多个不同短语 → 更可能是真的重点，权重微增
    const bonus = Math.min(0.15, (matched.length - 1) * 0.05)
    raw.push({
      type: best.type,
      label: BEAT_META[best.type].label,
      at: cue.start,
      end: cue.end,
      cueIndex: cue.index,
      text,
      matched,
      weight: Number((dict.weights[best.type] + bonus).toFixed(3)),
    })
  }
  return mergeBeats(raw)
}

/** 同类型且靠得很近的节拍合并成一个（取第一个的位置，end 延到最后一个） */
function mergeBeats(beats: Beat[]): Beat[] {
  const out: Beat[] = []
  for (const beat of beats) {
    const last = out[out.length - 1]
    if (last && last.type === beat.type && beat.at - last.end <= MERGE_WINDOW_SEC) {
      last.end = Math.max(last.end, beat.end)
      last.matched = [...new Set([...last.matched, ...beat.matched])]
      last.weight = Math.max(last.weight, beat.weight)
      continue
    }
    out.push({ ...beat })
  }
  return out
}

/**
 * 爆点曲线：每个节拍在它的位置放一个高斯峰，强度按节拍权重。
 * 曲线是**连续**的，所以界面可以画成一条曲线，用户能一眼看出爆点在哪。
 */
export function buildBeatCurve(beats: Beat[], durationSec: number, step = 0.25): BeatCurve {
  const count = Math.max(1, Math.ceil(durationSec / step))
  const values = new Array<number>(count).fill(0)
  for (const beat of beats) {
    const center = beat.at
    const sigma = CURVE_SIGMA
    const from = Math.max(0, Math.floor((center - sigma * 3) / step))
    const to = Math.min(count - 1, Math.ceil((center + sigma * 3) / step))
    for (let i = from; i <= to; i++) {
      const t = i * step
      const d = (t - center) / sigma
      values[i] += beat.weight * Math.exp(-0.5 * d * d)
    }
  }
  const max = values.reduce((m, v) => Math.max(m, v), 0)

  // 局部峰值：比左右邻居都高，且高于平均值的 1.2 倍
  const peaks: { at: number; value: number }[] = []
  const avg = values.reduce((s, v) => s + v, 0) / (values.length || 1)
  for (let i = 1; i < values.length - 1; i++) {
    if (values[i] >= values[i - 1] && values[i] > values[i + 1] && values[i] > avg * 1.2) {
      peaks.push({ at: i * step, value: values[i] })
    }
  }
  peaks.sort((a, b) => b.value - a.value)
  return { step, values, max, peaks: peaks.slice(0, 12) }
}

export interface BeatSegment {
  start: number
  end: number
  duration: number
  /** 段内最强节拍 */
  beat: Beat | null
  /** 段内全部节拍 */
  beats: Beat[]
  /** 语速密度归一化（0–1），合并后重算分数要用 */
  densityNorm: number
  /** 爆点曲线在段内的峰值 */
  peak: number
  /** 段内曲线均值 */
  mean: number
  score: number
}

export interface BeatPlanOptions {
  /** 要切几条 */
  wanted: number
  /** 每段最短时长（秒） */
  minSec: number
  /** 素材总长 */
  durationSec: number
}

/**
 * 以节拍为边界切段，按爆点强度排序选段。
 * 返回 null = 没识别出节拍 → 调用方应回退到通用切段（不假装成功）。
 */
export function planBeatSegments(
  cues: BeatCue[],
  beats: Beat[],
  options: BeatPlanOptions,
): BeatSegment[] | null {
  if (!beats.length || !cues.length) return null
  const { wanted, minSec, durationSec } = options

  // 节拍边界：每个节拍开启一个新段（用字幕边界对齐，不切在字中间）
  const boundaries = beats
    .map(b => cues.find(c => c.index === b.cueIndex))
    .filter((c): c is BeatCue => Boolean(c))
    .map(c => c.start)
    .sort((a, b) => a - b)

  const segments: BeatSegment[] = []
  const firstCue = cues[0]
  const lastCue = cues[cues.length - 1]
  for (let i = 0; i < boundaries.length; i++) {
    const start = i === 0 ? firstCue.start : boundaries[i]
    const end = i + 1 < boundaries.length ? boundaries[i + 1] : lastCue.end
    const span = end - start
    if (span <= 0.2) continue
    const inSegment = beats.filter(b => b.at >= start - 0.001 && b.at < end)
    const beat = inSegment.reduce<Beat | null>((best, b) => (!best || b.weight > best.weight ? b : best), null)
    segments.push({
      start,
      end,
      duration: span,
      beat,
      beats: inSegment,
      densityNorm: 0,
      peak: beat?.weight ?? 0,
      mean: inSegment.reduce((s, b) => s + b.weight, 0) / Math.max(inSegment.length, 1),
      score: 0,
    })
  }
  if (!segments.length) return null

  // 打分：爆点强度为主，节拍密度与语速密度为辅（密度仍沿用 AutoClip 的思路）
  const densities = segments.map(seg => {
    const text = cues.filter(c => c.start >= seg.start && c.start < seg.end).map(c => c.text).join('')
    const span = Math.max(seg.duration, 0.001)
    const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
    const words = (text.match(/[A-Za-z][A-Za-z'-]*/g) ?? []).length
    return (cjk + words * 1.4) / span
  })
  const sortedDensities = [...densities].filter(d => d > 0).sort((a, b) => a - b)
  const medianDensity = sortedDensities.length
    ? sortedDensities[Math.floor(sortedDensities.length / 2)]
    : 0
  segments.forEach((seg, i) => {
    const densityRatio = medianDensity > 0 ? Math.min(2.0, densities[i] / medianDensity) : 1
    const densityNorm = Math.min(1, densityRatio / 1.6)
    const beatDensity = Math.min(1, seg.beats.length / 3)
    seg.densityNorm = densityNorm
    seg.score = Number((0.55 * seg.peak + 0.25 * beatDensity + 0.20 * densityNorm).toFixed(4))
  })

  // ── 关键一步：太短的段没有发出去的资格，必须并进邻段 ──────────
  // 爆点最强的两段往往恰好最短（落点、催更通常只有两三秒），
  // 直接按强度排序会选出两条 2 秒的碎片 —— 那不是短视频。
  // 做法：把不足「可用时长」的段并进邻段（优先并进下一段，没有下一段就并进上一段）。
  // 剧情上这也是对的：**落点与催更本就是同一场戏的收尾**，不该被切成两条。
  const usableMin = minSec * 0.6
  let groups: BeatSegment[] = []
  for (const seg of segments) {
    const last = groups[groups.length - 1]
    if (last && last.duration < usableMin) {
      groups[groups.length - 1] = mergeSegments(last, seg)
      continue
    }
    groups.push(seg)
  }
  // 最后一段太短 → 并进上一段
  if (groups.length > 1 && groups[groups.length - 1].duration < usableMin) {
    const last = groups.pop()!
    groups[groups.length - 1] = mergeSegments(groups[groups.length - 1], last)
  }
  // 合并后重新算分（段变了，节拍密度也变了）
  for (const seg of groups) {
    seg.beats = beats.filter(b => b.at >= seg.start - 0.001 && b.at < seg.end)
    seg.beat = seg.beats.reduce<Beat | null>((best, b) => (!best || b.weight > best.weight ? b : best), null)
    seg.peak = seg.beat?.weight ?? 0
    seg.mean = seg.beats.reduce((sum, b) => sum + b.weight, 0) / Math.max(seg.beats.length, 1)
    const beatDensity = Math.min(1, seg.beats.length / 3)
    seg.score = Number((0.55 * seg.peak + 0.25 * beatDensity + 0.20 * seg.densityNorm).toFixed(4))
  }

  // 合并后段数不够（想切两条却只合成一条）→ 在节拍最多的那段内部再切一刀
  if (groups.length < wanted) {
    const split = splitRichestGroup(groups, beats, cues, wanted, usableMin)
    if (split) groups = split
  }

  // 取分数最高的 N 段（组之间本来就不重叠）
  let picked = [...groups].sort((a, b) => b.score - a.score).slice(0, Math.max(1, wanted))

  // 扩展到可用时长（优先往更空的一侧扩）
  picked = picked.map(seg => expandSegment(seg, groups, cues, usableMin, durationSec))

  // 去重叠：按时间排序，后面的段起点被压到前一段终点；压完太短就丢弃
  picked.sort((a, b) => a.start - b.start)
  const resolved: BeatSegment[] = []
  for (const seg of picked) {
    const prev = resolved[resolved.length - 1]
    if (!prev) {
      resolved.push(seg)
      continue
    }
    if (seg.start < prev.end) {
      const start = prev.end
      if (start >= seg.end - 0.2) continue
      seg.start = start
      seg.duration = Number((seg.end - seg.start).toFixed(3))
    }
    resolved.push(seg)
  }
  if (!resolved.length) return null
  return resolved
}

/** 合并两个相邻段 */
function mergeSegments(a: BeatSegment, b: BeatSegment): BeatSegment {
  const beats = [...a.beats, ...b.beats]
  const beat = beats.reduce<Beat | null>((best, x) => (!best || x.weight > best.weight ? x : best), null)
  return {
    start: a.start,
    end: b.end,
    duration: Number((b.end - a.start).toFixed(3)),
    beat,
    beats,
    densityNorm: a.densityNorm,
    peak: beat?.weight ?? 0,
    mean: beats.reduce((sum, x) => sum + x.weight, 0) / Math.max(beats.length, 1),
    score: 0,
  }
}

/** 在节拍最多的那一段内部，按节拍边界再切一刀（凑够条数） */
function splitRichestGroup(
  groups: BeatSegment[],
  beats: Beat[],
  cues: BeatCue[],
  wanted: number,
  minSec = 0,
): BeatSegment[] | null {
  let target: BeatSegment | null = null
  for (const seg of groups) {
    if (!target || seg.beats.length > target.beats.length) target = seg
  }
  if (!target || target.beats.length < 2) return null
  // 切点仍然必须落在**剧情节拍**上（这是 M4 的价值），但不能只挑权重最高的那个：
  // 权重最高的节拍常常紧挨片尾（落点/催更），在那里切一刀必然切出几秒的碎片段。
  // 所以按权重从高到低遍历候选节拍，取**第一个切得均衡的**——
  // 两段都不短于「均分长度的 60%」。
  const evenSec = (target.duration / 2) * 0.6
  const floor = Math.max(1, minSec > 0 ? Math.min(minSec, evenSec) : evenSec)
  let cut: number | null = null
  for (const inner of [...target.beats].sort((a, b) => b.weight - a.weight)) {
    const boundary = cues.find(c => c.index === inner.cueIndex)
    if (!boundary) continue
    const at = boundary.start
    if (at - target.start < floor || target.end - at < floor) continue
    cut = at
    break
  }
  if (cut === null) return null

  const left: BeatSegment = {
    ...target,
    end: cut,
    duration: Number((cut - target.start).toFixed(3)),
    beats: target.beats.filter(b => b.at < cut),
  }
  const right: BeatSegment = {
    ...target,
    start: cut,
    duration: Number((target.end - cut).toFixed(3)),
    beats: target.beats.filter(b => b.at >= cut),
  }
  for (const seg of [left, right]) {
    seg.beat = seg.beats.reduce<Beat | null>((best, b) => (!best || b.weight > best.weight ? b : best), null)
    seg.peak = seg.beat?.weight ?? 0
    seg.mean = seg.beats.reduce((sum, b) => sum + b.weight, 0) / Math.max(seg.beats.length, 1)
  }
  const out = [...groups]
  const index = out.indexOf(target)
  out.splice(index, 1, left, right)
  return out
}

/** 把段落扩展到最短时长：优先扩向相邻段落更远的一侧 */
function expandSegment(
  seg: BeatSegment,
  all: BeatSegment[],
  cues: BeatCue[],
  minSec: number,
  durationSec: number,
): BeatSegment {
  const out = { ...seg }
  if (out.duration >= minSec) return out
  const others = all.filter(s => s !== seg)
  const prevEnd = others.filter(s => s.end <= out.start + 0.001).reduce((m, s) => Math.max(m, s.end), 0)
  const nextStart = others.filter(s => s.start >= out.end - 0.001).reduce((m, s) => Math.min(m, s.start), durationSec)
  const roomBefore = out.start - prevEnd
  const roomAfter = nextStart - out.end
  const need = minSec - out.duration
  // 优先往后扩：往后扩不会与前一段重叠，往前扩会。
  // 往后扩到成片末尾 —— 片尾那几秒是画面不是字幕，留着不用等于白扔时长。
  if (roomAfter >= need) {
    // 尽量往后扩满（受 nextStart 约束）：片尾那几秒是画面不是字幕，
    // 留着不用等于白扔一段能做内容的时长。
    out.end = Math.min(nextStart, out.end + Math.max(need, roomAfter))
  } else if (roomBefore >= need) {
    out.start = Math.max(prevEnd, out.start - need)
  }
  out.duration = Number((out.end - out.start).toFixed(3))
  return out
}

/** 给一段生成「爆点说明」，界面直接显示给用户看 */
export function describeBeat(seg: BeatSegment): string {
  if (!seg.beat) return '本段没有识别到剧情节拍'
  const words = seg.beat.matched.length ? `（命中「${seg.beat.matched.join('、')}」）` : ''
  return `爆点：${seg.beat.label}「${seg.beat.text}」${words}`
}
