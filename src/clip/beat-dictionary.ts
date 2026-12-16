/**
 * 题材节拍词表 —— M5。
 *
 * 通用词表能认出「突然 / 根本不在 / 第二天」这种跨题材的信号，
 * 但**每种短剧题材的钩子根本不是一套词**：
 * 甜宠的钩子是「脸红 / 宝贝」，复仇的钩子是「还回来 / 欠我的」，
 * 悬疑的钩子是「凶手 / 证据」。用错词表，节拍就认不出来 —— 切点自然退回均分。
 *
 * 这一层做成**可配置**：题材内置 + 用户自定义叠加。
 *   生效词表 = 基础词表 ⊕ 题材词表 ⊕ 用户自定义词
 * 界面必须显示当前用的是哪套词表（不能悄悄换掉用户的输入）。
 */

import { baseDictionary, type BeatDictionary, type BeatType } from './beats'

export interface BeatGenre {
  id: string
  label: string
  /** 一句话说明这个词表偏向什么题材 */
  hint: string
  /** 该题材追加的触发短语（按节拍类型） */
  phrases: Partial<Record<BeatType, string[]>>
  /** 该题材可覆盖的权重（没写就用基础权重） */
  weights?: Partial<Record<BeatType, number>>
}

/**
 * 内置题材。短语要挑「这个题材的高频钩子」，
 * 并且**不能和别的类型语义重叠**（否则 detectBeats 会按「最长命中词」判错类型）。
 */
export const BEAT_GENRES: BeatGenre[] = [
  {
    id: 'general',
    label: '通用',
    hint: '跨题材的基础词表，适合不确定题材时用',
    phrases: {},
  },
  {
    id: 'romance',
    label: '甜宠恋爱',
    hint: '心动、暧昧、表白、宠溺这类钩子',
    phrases: {
      setup: ['脸红', '躲开了目光', '不敢看我', '手忙脚乱', '结巴'],
      false_solution: ['我喜欢你', '做我女朋友', '做我男朋友', '在一起', '亲一下'],
      real_problem: ['我配不上', '你只是玩玩', '他有别人', '她有别人', '我们不合适'],
      landing: ['原来喜欢一个人', '第一次心动', '我等了你好久'],
      hook: ['他突然来找我', '她约我吃饭', '要不要在一起'],
    },
  },
  {
    id: 'revenge',
    label: '复仇逆袭',
    hint: '打脸、翻盘、还债、旧账这类钩子',
    phrases: {
      setup: ['你还记得吗', '当年你', '现在轮到你', '我回来了'],
      false_solution: ['这一次不一样', '我有准备', '该我了'],
      real_problem: ['她还在', '他还在', '代价太大', '来不及了'],
      landing: ['欠我的', '该还了', '我早就知道', '我的仇报了'],
      hook: ['下一轮', '还有后手', '别高兴太早'],
    },
    weights: { real_problem: 1.2, landing: 1.25 },
  },
  {
    id: 'mystery',
    label: '悬疑推理',
    hint: '真相、线索、凶手、撒谎这类钩子',
    phrases: {
      setup: ['不对劲', '监控', '谁动过', '少了一样东西', '不是他做的'],
      false_solution: ['我知道凶手是谁', '找到证据了', '有办法证明'],
      real_problem: ['线索断了', '他在撒谎', '不是她', '是假的'],
      landing: ['真相只有一个', '原来是他', '一切都说得通了'],
      hook: ['第二个人呢', '下一个是谁', '还有谁在说谎'],
    },
    weights: { landing: 1.25, real_problem: 1.2 },
  },
  {
    id: 'rebirth',
    label: '重生复仇',
    hint: '上一世、这辈子、命运改写这类钩子',
    phrases: {
      setup: ['上一世', '我重活了一遍', '回到了那天', '我记得接下来会发生什么'],
      false_solution: ['这次我提前知道', '我准备好了', '我能改'],
      real_problem: ['他怎么也知道', '还是来不及', '命运没变'],
      landing: ['这一世我不等了', '这次换我来选'],
      hook: ['这一次', '第二次重来'],
    },
    weights: { setup: 1.15, real_problem: 1.2 },
  },
  {
    id: 'family',
    label: '家庭伦理',
    hint: '父母、养老、房子、亲情这类钩子',
    phrases: {
      setup: ['妈老了', '爸住院', '房子被占了', '户口本', '养老钱'],
      false_solution: ['我先垫上', '我来照顾', '签字吧'],
      real_problem: ['弟弟要娶', '姐姐不认', '分家产', '偏心'],
      landing: ['妈还是疼我的', '这个家散了', '我把房子还给她'],
      hook: ['她回来了', '葬礼那天', '遗嘱'],
    },
  },
  {
    id: 'workplace',
    label: '职场商战',
    hint: '合同、对手、翻盘、上市这类钩子',
    phrases: {
      setup: ['被踢出局', '对手来了', '项目被抢', '董事会'],
      false_solution: ['我有底牌', '还留了一手', '可以翻盘'],
      real_problem: ['证据没了', '被反咬一口', '资金链断了'],
      landing: ['我赢了这一局', '公司回来了'],
      hook: ['下一轮谈判', '新的对手'],
    },
  },
  {
    id: 'horror',
    label: '恐怖灵异',
    hint: '别过来、影子、消失这类钩子',
    phrases: {
      setup: ['门后有东西', '影子动了', '别过来', '有人在叫我名字', '它不见了'],
      false_solution: ['只是错觉', '我先开灯', '应该没事'],
      real_problem: ['它跟着我', '不是人', '躲不掉'],
      landing: ['原来它一直在这', '从那天起'],
      hook: ['敲门声', '楼下站着一个人'],
    },
    weights: { setup: 1.15, landing: 1.2 },
  },
]

export const DEFAULT_GENRE_ID = 'general'

export function getGenre(id: string | undefined | null): BeatGenre {
  const found = BEAT_GENRES.find(genre => genre.id === id)
  // 未知题材 id → 回退到通用，但**必须如实告知**（调用方拿到 genre.label）
  return found ?? BEAT_GENRES[0]
}

/** 用户自定义词（前端收集，按节拍类型分组） */
export type CustomBeats = Partial<Record<BeatType, string[]>>

export interface ResolvedDictionary extends BeatDictionary {
  /** 题材 id */
  genreId: string
  /** 题材名 */
  genreLabel: string
  /** 用户自定义词条数 */
  customCount: number
  /** 实际生效的每类词条数（界面显示用） */
  counts: Record<BeatType, number>
}

/**
 * 合成生效词表：基础 ⊕ 题材 ⊕ 用户自定义。
 * 重复短语去重；用户自定义权重最高（用户的判断优先于题材）。
 */
export function resolveDictionary(options?: {
  genreId?: string | null
  custom?: CustomBeats | null
}): ResolvedDictionary {
  const base = baseDictionary()
  const genre = getGenre(options?.genreId)
  const custom = options?.custom ?? {}

  const phrases = {} as Record<BeatType, string[]>
  const weights = {} as Record<BeatType, number>
  const counts = {} as Record<BeatType, number>
  const types: BeatType[] = ['setup', 'false_solution', 'real_problem', 'landing', 'hook']

  for (const type of types) {
    const merged: string[] = []
    const push = (list: string[] | undefined) => {
      for (const word of list ?? []) {
        const trimmed = word.trim()
        if (!trimmed || merged.includes(trimmed)) continue
        merged.push(trimmed)
      }
    }
    push(base.phrases[type])
    push(genre.phrases[type])
    push(custom[type])
    phrases[type] = merged
    counts[type] = merged.length
    weights[type] = custom[type]?.length
      ? base.weights[type]
      : (genre.weights?.[type] ?? base.weights[type])
  }

  const customCount = types.reduce((sum, type) => sum + (custom[type]?.length ?? 0), 0)
  return {
    phrases,
    weights,
    label: customCount ? `${genre.label} + 自定义` : genre.label,
    genreId: genre.id,
    genreLabel: genre.label,
    customCount,
    counts,
  }
}
