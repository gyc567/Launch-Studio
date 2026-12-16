import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseVtt, buildClipPlan } from '../../src/clip/plan.ts'
import { detectBeats, baseDictionary } from '../../src/clip/beats.ts'
import { BEAT_GENRES, getGenre, resolveDictionary } from '../../src/clip/beat-dictionary.ts'

const root = new URL('../../', import.meta.url)
const sampleVtt = readFileSync(fileURLToPath(new URL('public/sample/captions.vtt', root)), 'utf8')
const cues = parseVtt(sampleVtt)
const beatCues = cues.map((c, i) => ({ index: i, start: c.start, end: c.end, text: c.text }))

test('内置题材表齐全且 id 唯一', () => {
  assert.ok(BEAT_GENRES.length >= 6, '题材太少')
  const ids = BEAT_GENRES.map(g => g.id)
  assert.equal(new Set(ids).size, ids.length, '题材 id 重复了')
  for (const genre of BEAT_GENRES) {
    assert.ok(genre.label.length > 0, `${genre.id} 没有名字`)
    assert.ok(genre.hint.length > 0, `${genre.id} 没有说明`)
    for (const [type, words] of Object.entries(genre.phrases)) {
      assert.ok(Array.isArray(words) && words.length > 0, `${genre.id}.${type} 词表为空`)
      for (const word of words) assert.ok(word.trim().length > 0, `${genre.id}.${type} 有空词`)
    }
  }
})

test('未知题材 id 回退到通用，但要如实返回实际用的那套', () => {
  const genre = getGenre('not-a-real-genre')
  assert.equal(genre.id, 'general')
  const resolved = resolveDictionary({ genreId: 'not-a-real-genre' })
  assert.equal(resolved.genreId, 'general')
  assert.equal(resolved.genreLabel, '通用')
  assert.equal(resolved.customCount, 0)
})

test('词表合成 = 基础 ⊕ 题材 ⊕ 自定义，且去重', () => {
  const resolved = resolveDictionary({
    genreId: 'mystery',
    custom: { real_problem: ['线索断了', '真相'] },
  })
  // 基础词还在
  assert.ok(resolved.phrases.real_problem.includes('根本不在'))
  // 题材词加进来了
  assert.ok(resolved.phrases.real_problem.includes('线索断了'))
  // 自定义词加进来了
  assert.ok(resolved.phrases.real_problem.includes('真相'))
  // 没有重复
  assert.equal(new Set(resolved.phrases.real_problem).size, resolved.phrases.real_problem.length)
  assert.equal(resolved.customCount, 2)
  assert.match(resolved.label, /自定义/)
  // 题材可以覆盖权重（悬疑的落点权重更高）
  const mystery = resolveDictionary({ genreId: 'mystery' })
  assert.ok(mystery.weights.landing > baseDictionary().weights.landing)
})

test('题材词表能认出通用词表认不出的节拍', () => {
  const suspenseCues = [
    { index: 0, start: 0, end: 2, text: '监控被人动过了。' },
    { index: 1, start: 2.2, end: 4, text: '线索断了，他说不是他做的。' },
    { index: 2, start: 4.2, end: 6, text: '真相只有一个，原来是他。' },
  ]
  const base = detectBeats(suspenseCues)
  const mystery = detectBeats(suspenseCues, resolveDictionary({ genreId: 'mystery' }))
  // 通用词表至少也能认出「不是他」「原来」这些
  assert.ok(base.length > 0, '通用词表也该认出一些')
  // 悬疑题材认出的节拍类型更多（含 setup/real_problem/landing）
  assert.ok(mystery.length >= base.length, '题材词表不应比通用更少')
  const types = new Set(mystery.map(b => b.type))
  assert.ok(types.has('landing'), '悬疑题材没认出落点')
})

test('自定义词能单独认出节拍（通用与题材都认不出的词）', () => {
  const cues2 = [
    { index: 0, start: 0, end: 2, text: '他手里攥着那张船票。' },
  ]
  assert.equal(detectBeats(cues2).length, 0)
  const withCustom = detectBeats(cues2, resolveDictionary({ custom: { setup: ['攥着那张'] } }))
  assert.equal(withCustom.length, 1)
  assert.equal(withCustom[0].type, 'setup')
  assert.deepEqual(withCustom[0].matched, ['攥着那张'])
})

test('计划器带上题材与自定义词，并把实际用的词表如实返回', () => {
  const plan = buildClipPlan({
    platform: 'douyin',
    cues,
    durationSec: 27.2,
    sourceUrl: 'x',
    sourceName: 'y',
    premise: '一个送餐员在雨夜路口急停。',
    genreId: 'mystery',
    customBeats: { hook: ['敲门声'] },
  })
  assert.equal(plan.dictionary.genreId, 'mystery')
  assert.equal(plan.dictionary.genreLabel, '悬疑推理')
  assert.equal(plan.dictionary.customCount, 1)
  assert.match(plan.dictionary.label, /悬疑推理/)
  assert.ok(plan.dictionary.counts.real_problem > 0)
})
