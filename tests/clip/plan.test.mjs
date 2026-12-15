import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseVtt, speechDensity, hookHits, segmentCues, mergeToPublishable, buildClipPlan, buildCopy, fit, cleanTitle } from '../../src/clip/plan.ts'
import { clipEntitlement, CLIP_PRICING } from '../../src/clip/entitlement.ts'
import { PLATFORM_PRESETS, getPreset } from '../../src/clip/presets.ts'

const root = new URL('../../', import.meta.url)
const sampleVtt = readFileSync(fileURLToPath(new URL('public/sample/captions.vtt', root)), 'utf8')

test('parseVtt 解析出真实样片的 3 条字幕', () => {
  const cues = parseVtt(sampleVtt)
  assert.equal(cues.length, 3)
  assert.ok(Math.abs(cues[0].start - 0.32) < 0.01)
  assert.ok(Math.abs(cues[0].end - 2.806) < 0.01)
  assert.ok(Math.abs(cues[2].end - 13.709) < 0.01)
  assert.match(cues[1].text, /Focal Arc/)
})

test('parseVtt 对空输入与乱格式不抛错', () => {
  assert.deepEqual(parseVtt(''), [])
  assert.deepEqual(parseVtt('WEBVTT\n\nnot a cue\n'), [])
})

test('speechDensity 按 CJK 字数 + 英文词数×1.4 计', () => {
  // 4 个中文字 / 2 秒 = 2.0
  assert.ok(Math.abs(speechDensity('倒转五秒', 2) - 2) < 1e-6)
  // 2 个英文词 × 1.4 = 2.8 / 2 秒 = 1.4
  assert.ok(Math.abs(speechDensity('make space', 2) - 1.4) < 1e-6)
})

test('hookHits 命中中文短剧钩子词', () => {
  assert.ok(hookHits('你猜怎么着？').includes('？'))
  assert.ok(hookHits('其实真相只有一个').includes('其实'))
  assert.ok(hookHits('没想到他竟然消失了').length >= 2)
  assert.deepEqual(hookHits('今天天气不错'), [])
})

test('segmentCues 按句末标点/停顿切段', () => {
  const cues = [
    { start: 0, end: 4, text: '第一句。' },
    { start: 4.1, end: 8, text: '第二句。' },
    { start: 20, end: 24, text: '第三句。' },
  ]
  const groups = segmentCues(cues)
  assert.equal(groups.length, 3)
})

test('mergeToPublishable 把碎片合并到平台最短时长（3 秒碎片不是短视频）', () => {
  const groups = [
    [{ start: 0, end: 2.5, text: 'a。' }],
    [{ start: 5.3, end: 9, text: 'b。' }],
    [{ start: 10.3, end: 13.7, text: 'c。' }],
  ]
  const merged = mergeToPublishable(groups, 15)
  assert.equal(merged.length, 1)
  assert.ok(merged[0][merged[0].length - 1].end - merged[0][0].start >= 15 - 3)
  // 已经够长的相邻段不该被硬拼到一起
  const long = [
    [{ start: 0, end: 20, text: 'a。' }],
    [{ start: 21, end: 41, text: 'b。' }],
  ]
  assert.equal(mergeToPublishable(long, 15).length, 2)
})

test('cleanTitle 取首个 ≥4 字短句并截断到 24 字', () => {
  assert.equal(cleanTitle('短句'), '短句')
  const long = '这是一句非常非常长的话需要被截断掉否则超过限制了'
  assert.ok(cleanTitle(long).length <= 24)
})

test('fit 优先在标点处切，切点不足则硬切', () => {
  assert.equal(fit('短文本', 30), '短文本')
  const text = '第一句。第二句。第三句。第四句。第五句。'
  const cut = fit(text, 10)
  assert.ok(cut.length <= 10)
  assert.ok(!cut.endsWith('第'))
})

test('buildClipPlan 对真实样片产出可用的计划', () => {
  const cues = parseVtt(sampleVtt)
  const plan = buildClipPlan({
    platform: 'douyin',
    cues,
    durationSec: 15,
    sourceUrl: 'http://localhost:5173/sample/launch-film.mp4',
    sourceName: 'launch-film.mp4',
    premise: '一个送餐员在雨夜路口急停，回头看信号灯时，发现自己丢了一秒记忆。',
  })
  assert.equal(plan.platform, 'douyin')
  assert.ok(plan.segments.length >= 1)
  const seg = plan.segments[0]
  assert.ok(seg.end > seg.start)
  assert.ok(seg.score >= 0.62 && seg.score <= 0.88, `score 越界: ${seg.score}`)
  // 15 秒素材不能被切成 3 秒碎片 —— 至少要有一段接近整片
  assert.ok(seg.duration >= 13, `片段过短: ${seg.duration}`)
  // 字幕必须落在**自己所属片段**内，且时间相对该段起点
  for (const segment of plan.segments) {
    const own = plan.captions.filter(c => c.start >= 0 && c.end <= segment.duration + 0.01)
    for (const cap of own) {
      assert.ok(cap.start >= 0)
      assert.ok(cap.end > cap.start)
      assert.equal(cap.fontSize, PLATFORM_PRESETS.douyin.subtitle.fontSize)
      assert.equal(cap.y, 1400)
      assert.equal(cap.maxWidth, 968)
    }
  }
  assert.equal(plan.captions.length, cues.length)
  assert.equal(plan.cover.width, 1080)
  assert.equal(plan.cover.height, 1920)
  assert.ok(plan.copy.title.length <= 30)
  // 素材比平台最短成片还短 → 必须如实告知，而不是悄悄切碎
  assert.ok(plan.warnings.some(w => w.includes('按整片输出')))
})

test('buildCopy 的话题词必须逐字出现在证据里（反幻觉）', () => {
  const copy = buildCopy({
    title: '倒转五秒',
    premise: '一个送餐员在雨夜路口急停',
    cues: [{ start: 0, end: 1, text: '送餐员在雨夜路口急停' }],
    platform: PLATFORM_PRESETS.douyin,
  })
  const evidence = '一个送餐员在雨夜路口急停送餐员在雨夜路口急停'
  for (const tag of copy.tags) {
    assert.ok(evidence.includes(tag), `话题词 ${tag} 不在证据里`)
  }
  assert.ok(copy.tags.length <= 5)
})

test('buildCopy 没有证据时不给编造的话题词', () => {
  const copy = buildCopy({
    title: 'x',
    premise: '',
    cues: [],
    platform: PLATFORM_PRESETS.douyin,
  })
  assert.deepEqual(copy.tags, [])
})

test('平台预设的关键数值与 AutoClip 实测口径一致', () => {
  const douyin = getPreset('douyin')
  const channels = getPreset('wechat_channels')
  assert.equal(douyin.width, 1080)
  assert.equal(douyin.height, 1920)
  assert.equal(douyin.layout, 'blur')
  assert.equal(douyin.minSec, 15)
  assert.equal(douyin.recMaxSec, 90)
  assert.equal(douyin.loudness.i, -14)
  assert.equal(douyin.loudness.tp, -1)
  assert.equal(douyin.video.bitrate, 8000000)
  assert.equal(douyin.audio.bitrate, '160k')
  assert.equal(channels.titleStyle, 'card')
  assert.equal(douyin.titleStyle, 'comic')
  assert.equal(getPreset('tiktok'), null)
})

test('订阅门禁：commerce 未启用 → 放行；启用但没订阅 → 锁住', () => {
  const demo = clipEntitlement({ commerceEnabled: false })
  assert.equal(demo.allowed, true)
  assert.equal(demo.reason, 'demo')

  const locked = clipEntitlement({ commerceEnabled: true, subscriptionStatus: null })
  assert.equal(locked.allowed, false)
  assert.equal(locked.reason, 'subscription_required')

  const ended = clipEntitlement({ commerceEnabled: true, subscriptionStatus: 'ended' })
  assert.equal(ended.allowed, false)
  assert.equal(ended.reason, 'subscription_expired')

  const active = clipEntitlement({ commerceEnabled: true, subscriptionStatus: 'active' })
  assert.equal(active.allowed, true)
  assert.equal(active.reason, 'subscribed')
})

test('定价：39.9 元/月订阅', () => {
  assert.equal(CLIP_PRICING.price, 39.9)
  assert.equal(CLIP_PRICING.currency, 'CNY')
  assert.equal(CLIP_PRICING.period, 'month')
  assert.equal(CLIP_PRICING.kind, 'subscription')
})
