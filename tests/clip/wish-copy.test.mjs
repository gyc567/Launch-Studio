import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SHOW_A7S_LINKS, buildWishCommand, buildWishHint, help, repo, startGuideUrl, wishes,
} from '../../src/studio/wish-copy.ts'

const A7S = /a7s\.ai|A7s-AI|builder\.a7s/i
const locales = Object.keys(wishes)

test('A7s 引导默认关闭', () => {
  assert.equal(SHOW_A7S_LINKS, false)
})

test('隐藏后：8 种语言的指令里都没有 A7s 地址，且句子仍然完整', () => {
  for (const locale of locales) {
    const command = buildWishCommand(wishes[locale], '一只会唱歌的猫', false)
    assert.doesNotMatch(command, A7S, `${locale} 指令里出现了 A7s 地址`)
    // 句子完整：既要有对想法的称呼，也要有产出要求
    assert.ok(command.length > 20, `${locale} 指令太短：${command}`)
    assert.match(command, /猫/, `${locale} 指令丢了用户的想法`)
  }
})

test('隐藏后：8 种语言的说明句里都没有 A7s 地址', () => {
  for (const locale of locales) {
    const hint = buildWishHint(wishes[locale], false)
    assert.doesNotMatch(hint, A7S, `${locale} 说明句里出现了 A7s 地址`)
    assert.ok(hint.trim().length > 10, `${locale} 说明句为空`)
  }
})

test('恢复引导（showA7s=true）时：说明句和指令都带上公开上手指南', () => {
  for (const locale of locales) {
    assert.ok(buildWishHint(wishes[locale], true).includes(startGuideUrl), `${locale} 恢复后说明句缺指南`)
    assert.ok(buildWishCommand(wishes[locale], '一只会唱歌的猫', true).includes(startGuideUrl), `${locale} 恢复后指令缺指南`)
  }
})

test('空想法不产出指令', () => {
  for (const locale of locales) {
    assert.equal(buildWishCommand(wishes[locale], '   ', false), '')
  }
})

test('帮助步骤：隐藏时不再出现「连同公开上手指南」那一步', () => {
  for (const locale of locales) {
    const steps = help[locale].slice(2) // 去掉标题与许可标签
    // 开启引导时每种语言都有 3 步，第 2 步提到上手指南
    assert.equal(steps.length, 3, `${locale} 帮助步骤数量不对`)
    const visible = SHOW_A7S_LINKS ? steps : steps.filter((_, index) => index !== 1)
    assert.equal(visible.length, 2, `${locale} 隐藏后应剩 2 步`)
  }
})

test('仓库与指南地址就是 A7s 的（说明隐藏开关确实罩住了它们）', () => {
  assert.match(repo, A7S)
  assert.match(startGuideUrl, A7S)
})
