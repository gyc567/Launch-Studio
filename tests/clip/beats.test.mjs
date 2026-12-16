import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseVtt, buildClipPlan } from '../../src/clip/plan.ts'
import { detectBeats, buildBeatCurve, planBeatSegments, describeBeat } from '../../src/clip/beats.ts'

const root = new URL('../../', import.meta.url)
const sampleVtt = readFileSync(fileURLToPath(new URL('public/sample/captions.vtt', root)), 'utf8')
const cues = parseVtt(sampleVtt)
const beatCues = cues.map((c, i) => ({ index: i, start: c.start, end: c.end, text: c.text }))

test('在真实中文样片上识别出完整剧情节拍链', () => {
  const beats = detectBeats(beatCues)
  assert.ok(beats.length >= 5, `节拍太少: ${beats.length}`)
  const types = beats.map(b => b.type)
  assert.ok(types.includes('setup'), '缺立靶子')
  assert.ok(types.includes('false_solution'), '缺假解决')
  assert.ok(types.includes('real_problem'), '缺真问题')
  assert.ok(types.includes('landing'), '缺落点')
  assert.ok(types.includes('hook'), '缺催更')
  // 顺序必须是剧情顺序
  const order = types.indexOf('setup') < types.indexOf('false_solution')
    && types.indexOf('false_solution') < types.indexOf('real_problem')
    && types.indexOf('real_problem') < types.indexOf('landing')
  assert.ok(order, `节拍顺序不对: ${types.join(' → ')}`)
  // 落点权重最高（最值得单独剪出来）
  const landing = beats.find(b => b.type === 'landing')
  const setup = beats.find(b => b.type === 'setup')
  assert.ok(landing.weight > setup.weight, '落点权重应高于立靶子')
  // 命中词要能解释为什么
  assert.ok(landing.matched.length > 0, '落点没有命中词')
})

test('同类型且靠得很近的节拍会合并（不把片子切碎）', () => {
  const beats = detectBeats([
    { index: 0, start: 0, end: 2, text: '他突然停住了。' },
    { index: 1, start: 2.2, end: 4, text: '突然又停了一下。' },
    { index: 2, start: 20, end: 22, text: '他突然停住了。' },
  ])
  assert.equal(beats.length, 2, `应合并成 2 个，实际 ${beats.length}`)
})

test('识别不出节拍时返回空（由调用方回退，不假装成功）', () => {
  const beats = detectBeats([
    { index: 0, start: 0, end: 2, text: 'Make space for the work.' },
    { index: 1, start: 2, end: 4, text: 'Start with one session.' },
  ])
  assert.deepEqual(beats, [])
  assert.equal(planBeatSegments(beats, beats, { wanted: 2, minSec: 15, durationSec: 20 }), null)
})

test('爆点曲线的峰值落在真实节拍上', () => {
  const beats = detectBeats(beatCues)
  const curve = buildBeatCurve(beats, 27.2)
  assert.ok(curve.values.length > 100, '曲线点数太少')
  assert.ok(curve.max > 1, '曲线没有峰值')
  const peakTimes = curve.peaks.map(p => p.at)
  const landing = beats.find(b => b.type === 'landing')
  const problem = beats.find(b => b.type === 'real_problem')
  assert.ok(peakTimes.some(t => Math.abs(t - landing.at) < 2), '落点处没有曲线峰值')
  assert.ok(peakTimes.some(t => Math.abs(t - problem.at) < 2), '真问题处没有曲线峰值')
  // 峰值按强度降序
  for (let i = 1; i < curve.peaks.length; i++) {
    assert.ok(curve.peaks[i - 1].value >= curve.peaks[i].value)
  }
})

test('选段：以节拍为边界，且每段都有可用时长', () => {
  const beats = detectBeats(beatCues)
  const segments = planBeatSegments(beatCues, beats, { wanted: 2, minSec: 15, durationSec: 27.2 })
  assert.ok(segments, '应选出段')
  assert.equal(segments.length, 2)
  const usable = 15 * 0.6
  for (const seg of segments) {
    assert.ok(seg.duration >= usable, `片段太短: ${seg.duration}`)
    assert.ok(seg.beat, '片段没有爆点')
  }
  // 两段不重叠
  assert.ok(segments[0].end <= segments[1].start + 0.001, '两段重叠了')
})

test('切点必须落在剧情转折上（这是 M4 与通用切段的分界）', () => {
  const beats = detectBeats(beatCues)
  const segments = planBeatSegments(beatCues, beats, { wanted: 2, minSec: 15, durationSec: 27.2 })
  // 第二段必须从「真问题」节拍开始 —— 也就是剪辑点在转折处
  const problem = beats.find(b => b.type === 'real_problem')
  assert.ok(segments, '应选出段')
  const cut = segments[1].start
  assert.ok(Math.abs(cut - problem.at) < 0.5, `切点 ${cut} 没落在真问题 ${problem.at} 上`)
})

test('describeBeat 给出人话解释', () => {
  const beats = detectBeats(beatCues)
  const segments = planBeatSegments(beatCues, beats, { wanted: 2, minSec: 15, durationSec: 27.2 })
  const text = describeBeat(segments[1])
  assert.match(text, /爆点：/)
  assert.match(text, /落点|真问题/)
})

test('buildClipPlan：中文样片走节拍路径，英文样片回退通用路径', () => {
  const cn = buildClipPlan({
    platform: 'douyin',
    cues,
    durationSec: 27.2,
    sourceUrl: 'x',
    sourceName: 'y',
    premise: '一个送餐员在雨夜路口急停。',
  })
  assert.equal(cn.strategy, 'beats')
  assert.ok(cn.beats.length >= 5)
  assert.ok(cn.beatCurve && cn.beatCurve.values.length > 100)
  assert.equal(cn.segments.length, 2)
  // 标题取的是爆点台词，不是段首句
  assert.match(cn.segments[1].title, /[一-鿿]/)
  assert.ok(cn.segments[1].reason.includes('爆点：'))

  const en = buildClipPlan({
    platform: 'douyin',
    cues: parseVtt('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nMake space for the work.\n'),
    durationSec: 15,
    sourceUrl: 'x',
    sourceName: 'y',
    premise: '一句话设定',
  })
  assert.equal(en.strategy, 'generic')
  assert.deepEqual(en.beats, [])
  assert.equal(en.beatCurve, null)
})
