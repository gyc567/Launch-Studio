import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  dictionaryAvailable,
  normalizeCustomBeats,
  normalizeGenre,
  readDictionary,
  writeDictionary,
} from '../../src/clip/store.ts'

/** 假 D1：只实现用到的方法，够跑通存储逻辑 */
function fakeD1() {
  const rows = new Map()
  const calls = []
  return {
    rows,
    calls,
    prepare(sql) {
      const state = { sql, params: [] }
      const stmt = {
        bind(...params) {
          state.params = params
          return stmt
        },
        async first() {
          calls.push({ sql: state.sql, params: state.params })
          const row = rows.get(state.params[0])
          return row ?? null
        },
        async run() {
          calls.push({ sql: state.sql, params: state.params })
          if (state.sql.includes('INSERT')) {
            const [ownerKey, genreId, customBeats, updatedAt] = state.params
            rows.set(ownerKey, { genreId, customBeats, updatedAt })
          }
          return { success: true }
        },
      }
      return stmt
    },
  }
}

test('没有 D1 绑定时如实报告不可用', () => {
  assert.equal(dictionaryAvailable({}), false)
  assert.equal(dictionaryAvailable({ RATE_LIMIT_DB: fakeD1() }), true)
})

test('写入后能读回（同一身份）', async () => {
  const db = fakeD1()
  const env = { RATE_LIMIT_DB: db }
  await writeDictionary(env, 'owner-1', {
    genreId: 'mystery',
    customBeats: { real_problem: ['线索断了'] },
  })
  const record = await readDictionary(env, 'owner-1')
  assert.equal(record.genreId, 'mystery')
  assert.deepEqual(record.customBeats.real_problem, ['线索断了'])
  assert.ok(record.updatedAt > 0)
})

test('不同身份读不到别人的词表', async () => {
  const db = fakeD1()
  const env = { RATE_LIMIT_DB: db }
  await writeDictionary(env, 'owner-1', { genreId: 'revenge' })
  assert.equal(await readDictionary(env, 'owner-2'), null)
})

test('同一身份重复保存是覆盖而不是追加', async () => {
  const db = fakeD1()
  const env = { RATE_LIMIT_DB: db }
  await writeDictionary(env, 'owner-1', { genreId: 'romance', customBeats: { hook: ['脸红'] } })
  await writeDictionary(env, 'owner-1', { genreId: 'horror', customBeats: { hook: ['敲门声'] } })
  const record = await readDictionary(env, 'owner-1')
  assert.equal(record.genreId, 'horror')
  assert.deepEqual(record.customBeats.hook, ['敲门声'])
  assert.equal(db.rows.size, 1)
})

test('题材 id 规范化：未知 id 回退通用', () => {
  assert.equal(normalizeGenre('mystery'), 'mystery')
  assert.equal(normalizeGenre('not-real'), 'general')
  assert.equal(normalizeGenre(undefined), 'general')
  assert.equal(normalizeGenre(123), 'general')
})

test('自定义词清洗：分隔符拆分、去重、截断', () => {
  const cleaned = normalizeCustomBeats({
    real_problem: ['监控被人动过、他在撒谎', '监控被人动过', '  '],
    landing: ['a'.repeat(30)],
  })
  assert.deepEqual(cleaned.real_problem, ['监控被人动过', '他在撒谎'])
  assert.equal(cleaned.landing[0].length, 16)
  // 单词上限 20
  const many = normalizeCustomBeats({ hook: Array.from({ length: 30 }, (_, i) => `词${i}`) })
  assert.equal(many.hook.length, 20)
  // 非数组的输入直接忽略
  assert.deepEqual(normalizeCustomBeats({ hook: '不是数组' }), {})
  assert.deepEqual(normalizeCustomBeats(null), {})
})

test('读到的坏 JSON 不炸，返回空词表', async () => {
  const db = fakeD1()
  db.rows.set('owner-1', { genreId: 'general', customBeats: '{不是合法 JSON', updatedAt: 1 })
  const record = await readDictionary({ RATE_LIMIT_DB: db }, 'owner-1')
  assert.deepEqual(record.customBeats, {})
})
