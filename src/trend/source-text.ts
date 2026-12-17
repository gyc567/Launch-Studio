/**
 * 抖音 / 小红书「分享文案」的解析与归一化。
 *
 * 用户粘进投喂框的是**整段分享文本**，不是一条干净的链接：
 *
 *   7.48 :4pm b@n dN eBt:/ 04/09 刷完牙千万别漱口！# usmile色修牙膏 # 牙齿美白
 *   https://v.douyin.com/AOKiDBd4KTM/ 复制此链接，打开Dou音搜索，直接观看视频！
 *
 * 其中 `#usmile色修牙膏` 是**品牌与品类的第一手信息** —— 语音转录经常把「色修」
 * 听成「生物霉」，只传链接的话模型只能靠猜。所以原文要跟链接一起进拆解管线。
 *
 * 本模块只做纯函数，不依赖运行环境：Worker（src/）与 Studio 前端共用；
 * Node 侧的渲染机/管线在 scripts/trend-pipeline.mjs 里有同款实现。
 */

/** 分享文案最多保留多少字符（Worker 与渲染机都按这个上限截断） */
export const MAX_SOURCE_TEXT_LENGTH = 1000

/** 分享文案里的第一个 http(s) 链接 */
const LINK_RE = /https?:\/\/[^\s，。；、！"'<>）)】\]]+/i

/** 链接尾部的常见标点（分享文本里链接后面常直接跟逗号/句号） */
const LINK_TAIL_PUNCT = /[.,;，。；]+$/

/**
 * 分享文案尾部的引导语。从标记处吃到句末为止。
 * 形如「复制此链接，打开Dou音搜索，直接观看视频！」——它不是标题文案，别喂给模型。
 */
const SHARE_TAIL_PATTERNS: RegExp[] = [
  /复制(?:此|本|下|该)?(?:条)?(?:链接|口令|信息|内容|地址)[，,]?[^。！？!?]*[。！？!?]?/g,
  /点击(?:下方|此)?链接[^。！？!?]*[。！？!?]?/g,
  /打开(?:抖音|Dou音|小红书|快手|哔哩哔哩)[^。！？!?]{0,20}搜索[^。！？!?]*[。！？!?]?/g,
]

/**
 * 抖音分享前缀：作者名被打散 + 发布日期，形如 `7.48 :4pm b@n dN eBt:/ 04/09`。
 *
 * 只认「非中文 + `:/` + 日期」这一种形态 —— 少了日期这一节就可能被当成真标题，
 * 宁可留着噪声，也不能把用户的标题文案删掉。
 */
const DOUYIN_PREFIX_RE = /^[^\u4e00-\u9fa5]{0,120}?:\/\s*\d{1,4}\/\d{1,2}(?:\/\d{1,2})?\s*/

/** 归一化分享文案：压空白、去首尾、超长截断（尽量不把话题标签拦腰砍断） */
export function normalizeSourceText(value: unknown, maxLength = MAX_SOURCE_TEXT_LENGTH): string {
  if (typeof value !== 'string') return ''
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLength) return collapsed
  const cut = collapsed.slice(0, maxLength)
  // 截断点落在话题标签中间的话，往回退到标签开头（#usmile色修 → #usmile）
  const hash = cut.lastIndexOf('#')
  return (hash > maxLength * 0.5 ? cut.slice(0, hash) : cut).trim()
}

/**
 * 把用户粘的整段分享文案拆成「视频链接 + 原文文案」。
 *
 * - 链接给下载用
 * - 原文（含 `#话题标签`）给拆解模型纠错用
 * - 只有纯链接时，原文为空字符串
 */
export function splitTrendSourceText(raw: string): { url: string | null; sourceText: string } {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return { url: null, sourceText: '' }

  const match = LINK_RE.exec(trimmed)
  const url = match ? normalizeLink(match[0]) : null

  // 链接之外的文字才是原文：先摘掉链接，再去掉抖音口令前缀与尾部引导语
  let rest = match ? trimmed.replace(match[0], ' ') : trimmed
  rest = rest.replace(DOUYIN_PREFIX_RE, '')
  for (const pattern of SHARE_TAIL_PATTERNS) {
    rest = rest.replace(pattern, ' ')
  }

  return { url, sourceText: normalizeSourceText(rest) }
}

/** 链接归一化：去掉尾部标点，只接受 http/https */
function normalizeLink(raw: string): string | null {
  const candidate = raw.replace(LINK_TAIL_PUNCT, '')
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}
