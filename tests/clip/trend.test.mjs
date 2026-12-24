import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parseTrendAnalysis } from '../../src/trend/schema.ts'
import {
  TREND_PLANS,
  TREND_RENDER_UPGRADE_MESSAGE,
  trendEntitlement,
  trendPlanIdFromSku,
  trendRenderGate,
} from '../../src/trend/plans.ts'
import { normalizeSourceText, splitTrendSourceText } from '../../src/trend/source-text.ts'
import {
  addAccount,
  consumeAnalysisQuota,
  consumeProduceQuota,
  createJob,
  createProduct,
  currentMonth,
  deleteAccount,
  deleteProduct,
  getAccount,
  getAnalysis,
  getJob,
  getMonthlyProduceUsage,
  getMonthlyUsage,
  refundProduceQuota,
  getProduct,
  listAccounts,
  listAnalyses,
  listFeed,
  listJobs,
  listProducts,
  replaceAccounts,
  saveAnalysis,
  trendStoreAvailable,
  updateAccount,
  updateAccountSync,
  updateJob,
  updateProduct,
  upsertFeedItems,
} from '../../src/trend/store.ts'

/** 内存 SQLite 版 D1：与 tests/media/runtime-hardening.mjs 同一套接法，跑真实 SQL */
function localD1(database) {
  return {
    prepare(sql) {
      const stmt = database.prepare(sql)
      function bound(params) {
        return {
          bind: (...values) => bound(values),
          async first() { return stmt.get(...params) ?? null },
          async all() { return { results: stmt.all(...params) } },
          async run() { return { meta: { changes: Number(stmt.run(...params).changes) } } },
        }
      }
      return bound([])
    },
  }
}

function memoryEnv(t) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  return { sqlite, env: { RATE_LIMIT_DB: localD1(sqlite) } }
}

const sampleAnalysis = {
  video_meta: {
    platform: 'douyin',
    url: 'https://v.douyin.com/example/',
    title: '厨房油污一喷即净？实测给你看',
    duration_sec: 38,
    category: '家清',
    transcript: [
      { start: 0, end: 2.5, text: '别再拿钢丝球刷锅了！' },
      { start: 2.5, end: 6, text: '你看这锅底的黑垢' },
    ],
  },
  hook_3s: {
    time_range: '0.0-3.0s',
    visual_hook: '特写烧焦的锅底，钢丝球一刷掉漆',
    copy_hook: '别再拿钢丝球刷锅了！',
    hook_type: '痛点',
    strength_score: 9,
  },
  plot_beats: [
    { role: '立靶子', time_range: '0-6s', emotion: '焦虑', intensity: 7, copy: '锅底黑垢越刷越花', visual: '特写锅底' },
    { role: '真问题', time_range: '6-15s', emotion: '紧张', intensity: 9, copy: '涂层掉了全吃进肚子里' },
    { role: '落点', time_range: '28-35s', emotion: '惊喜', intensity: 6, copy: '喷上静置三分钟，一擦就亮' },
  ],
  product_pitch: {
    first_appear_sec: 14,
    fabe: {
      F: '含生物酶分解配方',
      A: '不用费力擦洗就能软化油垢',
      B: '三分钟搞定陈年黑锅，不伤手也不伤锅',
      E: '视频同屏计时擦拭对比',
    },
    is_cause_of_twist: true,
  },
  closing_copy: {
    price_anchor: '超市一瓶的钱今天到手三瓶',
    urgency: '库存只有两百单',
    cta: '点左下角小黄车直接拍',
    compliance_risks: ['「最」字绝对化用语需替换'],
  },
  remix_brief: '保留「立靶子→真问题→落点」结构，把产品换成用户的油污净',
}

/* -------------------------------------------------------------------------- */
/* 1. parseTrendAnalysis                                                      */
/* -------------------------------------------------------------------------- */

test('parseTrendAnalysis 正例：完整拆解结果原样保留', () => {
  const parsed = parseTrendAnalysis(sampleAnalysis)
  assert.deepEqual(parsed, sampleAnalysis)
})

test('parseTrendAnalysis 可选字段缺失时补合理默认值', () => {
  const parsed = parseTrendAnalysis({
    hook_3s: { copy_hook: '你敢信？' },
    plot_beats: [{ role: '悬念', copy: '结局反转了' }],
  })
  assert.equal(parsed.video_meta.platform, '')
  assert.equal(parsed.video_meta.duration_sec, 0)
  assert.equal(parsed.video_meta.title, undefined)
  assert.equal(parsed.hook_3s.time_range, '0.0-3.0s')
  assert.equal(parsed.hook_3s.copy_hook, '你敢信？')
  assert.equal(parsed.hook_3s.strength_score, 0)
  assert.equal(parsed.plot_beats.length, 1)
  assert.equal(parsed.plot_beats[0].intensity, 0)
  assert.deepEqual(parsed.product_pitch, {
    first_appear_sec: 0,
    fabe: { F: '', A: '', B: '', E: '' },
    is_cause_of_twist: false,
  })
  assert.deepEqual(parsed.closing_copy, {
    price_anchor: '',
    urgency: '',
    cta: '',
    compliance_risks: [],
  })
  assert.equal(parsed.remix_brief, '')
})

test('parseTrendAnalysis 脏 JSON 容错：代码围栏、前后解释、尾逗号、字符串数字', () => {
  const dirty = `好的，以下是这条视频的拆解结果：
\`\`\`json
{
  "video_meta": { "platform": "douyin", "url": "https://v.douyin.com/abc/", "duration_sec": "38.0s", },
  "hook_3s": {
    "time_range": "0-3s",
    "visual_hook": "特写",
    "copy_hook": "别再买了",
    "hook_type": "反常识",
    "strength_score": "8.5",
  },
  "plot_beats": [
    { "role": "立靶子", "time_range": "0-5s", "emotion": "好奇", "intensity": "7", "copy": "第一句", },
  ],
  "product_pitch": {
    "first_appear_sec": "14秒",
    "fabe": { "F": "配方", "A": "快", "B": "省事", "E": "实测" },
    "is_cause_of_twist": "true",
  },
  "closing_copy": { "price_anchor": "99 三瓶", "urgency": "最后一天", "cta": "点购物车", "compliance_risks": "绝对化用语，夸大宣传" },
  "remix_brief": "换成自家产品"
}
\`\`\`
希望对你有帮助！`
  const parsed = parseTrendAnalysis(dirty)
  assert.equal(parsed.video_meta.duration_sec, 38)
  assert.equal(parsed.hook_3s.strength_score, 8.5)
  assert.equal(parsed.plot_beats.length, 1)
  assert.equal(parsed.plot_beats[0].intensity, 7)
  assert.equal(parsed.product_pitch.first_appear_sec, 14)
  assert.equal(parsed.product_pitch.is_cause_of_twist, true)
  assert.deepEqual(parsed.closing_copy.compliance_risks, ['绝对化用语', '夸大宣传'])

  // 二次序列化的 JSON 字符串也能解开
  const doubleEncoded = parseTrendAnalysis(JSON.stringify(JSON.stringify(sampleAnalysis)))
  assert.equal(doubleEncoded.hook_3s.hook_type, '痛点')
})

test('parseTrendAnalysis 反例：缺 hook_3s、plot_beats 为空或脏文本必须报错', () => {
  assert.throws(() => parseTrendAnalysis({ plot_beats: [{ role: 'x' }] }), /hook_3s/)
  assert.throws(() => parseTrendAnalysis({ hook_3s: null, plot_beats: [{ role: 'x' }] }), /hook_3s/)
  assert.throws(() => parseTrendAnalysis({ hook_3s: {} }), /plot_beats/)
  assert.throws(() => parseTrendAnalysis({ hook_3s: {}, plot_beats: [] }), /plot_beats/)
  assert.throws(() => parseTrendAnalysis({ hook_3s: {}, plot_beats: ['不是对象'] }), /plot_beats\[0\]/)
  assert.throws(() => parseTrendAnalysis('完全不是 JSON 的一段回答'), /JSON/)
  assert.throws(() => parseTrendAnalysis('{broken json'), /JSON/)
  assert.throws(() => parseTrendAnalysis(null), /JSON/)
  assert.throws(() => parseTrendAnalysis(undefined), /JSON/)
})

/* -------------------------------------------------------------------------- */
/* 2. trendEntitlement                                                        */
/* -------------------------------------------------------------------------- */

test('trendEntitlement：三档套餐价格、额度与功能开关', () => {
  assert.equal(TREND_PLANS.lite.price, 99)
  assert.equal(TREND_PLANS.lite.monthlyAnalyses, 30)
  assert.equal(TREND_PLANS.lite.canRemix, false)
  assert.equal(TREND_PLANS.lite.canRender, false)

  assert.equal(TREND_PLANS.pro.price, 199)
  assert.equal(TREND_PLANS.pro.monthlyAnalyses, 150)
  assert.equal(TREND_PLANS.pro.canRemix, true)
  assert.equal(TREND_PLANS.pro.canRender, true)

  assert.equal(TREND_PLANS.studio.price, 299)
  assert.equal(TREND_PLANS.studio.monthlyAnalyses, 500)
  assert.equal(TREND_PLANS.lite.monthlyProduces, 0)
  assert.equal(TREND_PLANS.pro.monthlyProduces, 150)
  assert.equal(TREND_PLANS.studio.monthlyProduces, 300)
  assert.equal(TREND_PLANS.studio.canRemix, true)
  assert.equal(TREND_PLANS.studio.canRender, true)

  for (const planId of ['lite', 'pro', 'studio']) {
    const access = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId })
    assert.equal(access.allowed, true)
    assert.equal(access.reason, 'subscribed')
    assert.equal(access.planId, planId)
    assert.equal(access.monthlyAnalyses, TREND_PLANS[planId].monthlyAnalyses)
    assert.equal(access.monthlyProduces, TREND_PLANS[planId].monthlyProduces)
    assert.equal(access.canRemix, TREND_PLANS[planId].canRemix)
    assert.equal(access.canRender, TREND_PLANS[planId].canRender)
  }
})

test('trendEntitlement：commerce 未启用时 demo 放行并默认 pro 权益', () => {
  const demo = trendEntitlement({ commerceEnabled: false })
  assert.equal(demo.allowed, true)
  assert.equal(demo.reason, 'demo')
  assert.equal(demo.planId, 'pro')
  assert.equal(demo.monthlyAnalyses, 150)
  assert.equal(demo.monthlyProduces, 150)
  assert.equal(demo.canRemix, true)
  assert.equal(demo.canRender, true)
  assert.equal(demo.plans.length, 3)
})

test('trendEntitlement：未订阅与已过期一律锁住，不误放行', () => {
  const required = trendEntitlement({ commerceEnabled: true, subscriptionStatus: null, planId: 'studio' })
  assert.equal(required.allowed, false)
  assert.equal(required.reason, 'subscription_required')
  assert.equal(required.monthlyAnalyses, 0)
  assert.equal(required.monthlyProduces, 0)
  assert.equal(required.canRemix, false)
  assert.equal(required.canRender, false)

  const expired = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'ended', planId: 'pro' })
  assert.equal(expired.allowed, false)
  assert.equal(expired.reason, 'subscription_expired')
  assert.equal(expired.canRemix, false)

  assert.equal(trendPlanIdFromSku('trend_studio_monthly'), 'studio')
  assert.equal(trendPlanIdFromSku('clip_pro'), 'pro')
  assert.equal(trendPlanIdFromSku('unknown'), null)
})

/* -------------------------------------------------------------------------- */
/* 3. store.ts（内存 D1）                                                     */
/* -------------------------------------------------------------------------- */

test('store：无 D1 绑定时如实降级，不假装存上', async () => {
  assert.equal(trendStoreAvailable({}), false)
  assert.deepEqual(await listAnalyses({}, 'owner-1'), [])
  assert.deepEqual(await listProducts({}, 'owner-1'), [])
  assert.equal(await getMonthlyUsage({}, 'owner-1'), 0)
  await assert.rejects(
    () => saveAnalysis({}, 'owner-1', { url: 'https://x', status: 'failed', error: 'x' }),
    /d1_not_configured/,
  )
  await assert.rejects(() => consumeAnalysisQuota({}, 'owner-1', 30), /d1_not_configured/)
})

test('store：幂等建表（自动建表与 0003 迁移文件可重复执行）', async t => {
  const { sqlite, env } = memoryEnv(t)
  // 未跑迁移时直接读写，自动建表
  assert.deepEqual(await listAnalyses(env, 'owner-1'), [])
  // 再跑正规迁移文件，IF NOT EXISTS 不应报错或清数据
  const migration = readFileSync(new URL('../../migrations/0003_trend_lab.sql', import.meta.url), 'utf8')
  sqlite.exec(migration)
  await saveAnalysis(env, 'owner-1', { url: 'https://v.douyin.com/a/', status: 'completed', analysis: sampleAnalysis })
  // 再次触发 ensureSchema + 重复执行迁移，数据仍在
  sqlite.exec(migration)
  const list = await listAnalyses(env, 'owner-1')
  assert.equal(list.length, 1)
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'starter_trend_%' ORDER BY name").all()
  assert.deepEqual(tables.map(row => row.name), [
    'starter_trend_accounts',
    'starter_trend_analyses',
    'starter_trend_feed',
    'starter_trend_jobs',
    'starter_trend_products',
    'starter_trend_usage',
  ])
})

test('store：旧库跑 0007 后能记出片用量', async t => {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  sqlite.exec(readFileSync(new URL('../../migrations/0003_trend_lab.sql', import.meta.url), 'utf8'))
  const before = sqlite.prepare("SELECT name FROM pragma_table_info('starter_trend_usage')").all().map(row => row.name)
  assert.equal(before.includes('produce_count'), false)
  sqlite.exec(readFileSync(new URL('../../migrations/0007_trend_produce_usage.sql', import.meta.url), 'utf8'))
  const env = { RATE_LIMIT_DB: localD1(sqlite) }
  assert.equal((await consumeProduceQuota(env, 'owner-1', 1, '2026-12')).allowed, true)
  assert.equal(await getMonthlyProduceUsage(env, 'owner-1', '2026-12'), 1)
})

test('store：拆解保存、摘要列表（不带大 JSON）、单条详情与身份隔离', async t => {
  const { env } = memoryEnv(t)
  const completed = await saveAnalysis(env, 'owner-1', {
    url: 'https://v.douyin.com/a/',
    status: 'completed',
    analysis: sampleAnalysis,
    createdAt: 1000,
  })
  const failed = await saveAnalysis(env, 'owner-1', {
    url: 'https://v.douyin.com/b/',
    status: 'failed',
    error: '视频下载失败',
    createdAt: 2000,
  })
  await saveAnalysis(env, 'owner-2', {
    url: 'https://v.douyin.com/c/',
    status: 'completed',
    analysis: sampleAnalysis,
    createdAt: 3000,
  })

  const list = await listAnalyses(env, 'owner-1')
  assert.equal(list.length, 2)
  assert.equal(list[0].id, failed.id)
  assert.equal(list[0].status, 'failed')
  assert.equal(list[0].error, '视频下载失败')
  assert.equal(list[1].id, completed.id)
  assert.equal(list[1].title, sampleAnalysis.video_meta.title)
  // 摘要里绝不能带大 JSON 字段
  for (const item of list) {
    assert.equal('analysis' in item, false)
    assert.equal('analysisJson' in item, false)
    assert.equal('analysis_json' in item, false)
  }

  const detail = await getAnalysis(env, 'owner-1', completed.id)
  assert.equal(detail.status, 'completed')
  assert.deepEqual(detail.analysis, sampleAnalysis)
  // 别人的 id 读不到
  assert.equal(await getAnalysis(env, 'owner-2', completed.id), null)
  assert.equal(await getAnalysis(env, 'owner-1', 'not-exist'), null)
})

test('store：商品卡 CRUD 与身份隔离', async t => {
  const { env } = memoryEnv(t)
  const product = await createProduct(env, 'owner-1', {
    name: ' 重油污清洁剂 ',
    audience: '经常做饭的家庭主妇',
    feature: '生物酶配方',
    advantage: '免刷洗',
    benefit: '三分钟去黑垢',
    evidence: '同屏计时实测',
    priceAnchor: '99 元三瓶',
  })
  assert.equal(product.name, '重油污清洁剂')
  assert.equal((await listProducts(env, 'owner-1')).length, 1)
  assert.equal((await listProducts(env, 'owner-2')).length, 0)
  assert.equal(await getProduct(env, 'owner-2', product.id), null)

  const updated = await updateProduct(env, 'owner-1', product.id, { benefit: '不伤手也不伤锅' })
  assert.equal(updated.name, '重油污清洁剂')
  assert.equal(updated.benefit, '不伤手也不伤锅')
  assert.equal(updated.feature, '生物酶配方')

  // 别人删不掉，自己也改不了空名字
  assert.equal(await deleteProduct(env, 'owner-2', product.id), false)
  await assert.rejects(() => updateProduct(env, 'owner-1', product.id, { name: '   ' }), /product_name_required/)
  assert.equal(await deleteProduct(env, 'owner-1', product.id), true)
  assert.equal(await getProduct(env, 'owner-1', product.id), null)
  await assert.rejects(() => createProduct(env, 'owner-1', { name: '' }), /product_name_required/)
})

test('store：本月用量查询、原子额度递增与并发上限', async t => {
  const { env } = memoryEnv(t)
  assert.match(currentMonth(), /^\d{4}-\d{2}$/)
  assert.equal(await getMonthlyUsage(env, 'owner-1', '2026-12'), 0)

  const first = await consumeAnalysisQuota(env, 'owner-1', 2, '2026-12')
  assert.deepEqual(first, { allowed: true, used: 1, limit: 2, remaining: 1, month: '2026-12' })
  const second = await consumeAnalysisQuota(env, 'owner-1', 2, '2026-12')
  assert.equal(second.allowed, true)
  assert.equal(second.used, 2)
  assert.equal(second.remaining, 0)

  const blocked = await consumeAnalysisQuota(env, 'owner-1', 2, '2026-12')
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.used, 2)
  assert.equal(await getMonthlyUsage(env, 'owner-1', '2026-12'), 2)

  // 跨月与跨身份互不影响
  assert.equal((await consumeAnalysisQuota(env, 'owner-1', 2, '2027-01')).used, 1)
  assert.equal((await consumeAnalysisQuota(env, 'owner-2', 2, '2026-12')).used, 1)
  // 0 额度直接拒绝
  assert.equal((await consumeAnalysisQuota(env, 'owner-1', 0, '2027-02')).allowed, false)

  // 并发突发不能超过上限
  const burst = await Promise.all(
    Array.from({ length: 10 }, () => consumeAnalysisQuota(env, 'owner-3', 3, '2026-12')),
  )
  assert.equal(burst.filter(item => item.allowed).length, 3)
  assert.equal(burst.filter(item => !item.allowed).length, 7)
  assert.equal(await getMonthlyUsage(env, 'owner-3', '2026-12'), 3)
})

test('store：出片额度与拆解额度分开计数，互不占用', async t => {
  const { env } = memoryEnv(t)
  assert.equal(await getMonthlyProduceUsage(env, 'owner-1', '2026-12'), 0)
  const first = await consumeProduceQuota(env, 'owner-1', 2, '2026-12')
  assert.deepEqual(first, { allowed: true, used: 1, limit: 2, remaining: 1, month: '2026-12' })
  assert.equal((await consumeAnalysisQuota(env, 'owner-1', 2, '2026-12')).used, 1)
  assert.equal(await getMonthlyProduceUsage(env, 'owner-1', '2026-12'), 1)
  assert.equal((await consumeProduceQuota(env, 'owner-1', 2, '2026-12')).allowed, true)
  const blocked = await consumeProduceQuota(env, 'owner-1', 2, '2026-12')
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.used, 2)
  assert.equal((await consumeProduceQuota(env, 'owner-1', 0, '2026-12')).allowed, false)
  assert.equal(await refundProduceQuota(env, 'owner-1', '2026-12'), 1)
  assert.equal((await consumeProduceQuota(env, 'owner-1', 2, '2026-12')).allowed, true)
})

/* -------------------------------------------------------------------------- */
/* 4. S2 store：每日爆款流与种子账号                                          */
/* -------------------------------------------------------------------------- */

const hotAiItem = {
  id: 'hotlist-douyin-2812001',
  sourceType: 'hotlist',
  platform: 'douyin',
  title: 'AI 数字人短剧爆火',
  url: 'https://www.douyin.com/hot/2812001',
  pic: 'https://p26-sign.douyinpic.com/ai.jpeg',
  hotValue: 12000000,
  category: 'AI剧情',
  isAiDrama: true,
  isCommerce: false,
  isShortDrama: true,
  reason: 'AI生成短剧',
  collectedAt: 3000,
}

const hotCommerceItem = {
  id: 'hotlist-douyin-2812002',
  sourceType: 'hotlist',
  platform: 'douyin',
  title: '年货节好物开箱测评',
  url: 'https://www.douyin.com/hot/2812002',
  hotValue: 9800000,
  category: '带货',
  isAiDrama: false,
  isCommerce: true,
  isShortDrama: false,
  reason: '商品开箱测评',
  collectedAt: 2000,
}

const seedDramaItem = {
  id: 'seed-douyin-7300001',
  accountId: 'acc-1',
  sourceType: 'seed',
  platform: 'douyin',
  title: '重生后我成了霸总的心尖宠 第3集',
  url: 'https://www.douyin.com/video/7300001',
  hotValue: 45600,
  author: '短剧工场',
  publishedAt: '2026-12-17T06:00:00.000Z',
  category: '短剧',
  isAiDrama: false,
  isCommerce: false,
  isShortDrama: true,
  reason: '连续短剧剧情',
  collectedAt: 2500,
}

test('store(S2)：无 D1 绑定时读返回空、写抛 d1_not_configured', async () => {
  assert.deepEqual(await listFeed({}, 'owner-1'), [])
  assert.deepEqual(await listAccounts({}, 'owner-1'), [])
  await assert.rejects(() => upsertFeedItems({}, 'owner-1', [hotAiItem]), /d1_not_configured/)
  await assert.rejects(
    () => addAccount({}, 'owner-1', { homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA' }),
    /d1_not_configured/,
  )
})

test('store(S2)：自动建表与 0004 迁移文件幂等，重复执行不清数据', async t => {
  const { sqlite, env } = memoryEnv(t)
  assert.deepEqual(await listFeed(env, 'owner-1'), [])
  const migration = readFileSync(new URL('../../migrations/0004_trend_feed.sql', import.meta.url), 'utf8')
  sqlite.exec(migration)
  await upsertFeedItems(env, 'owner-1', [hotAiItem])
  const account = await addAccount(env, 'owner-1', { homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA' })
  // 再次执行迁移与 ensureSchema，数据仍在
  sqlite.exec(migration)
  assert.equal((await listFeed(env, 'owner-1')).length, 1)
  assert.equal((await listAccounts(env, 'owner-1')).length, 1)
  assert.equal((await getAccount(env, 'owner-1', account.id)).homepageUrl, account.homepageUrl)
})

test('store(S2)：upsertFeedItems 按 url 去重更新并保留原 id', async t => {
  const { env } = memoryEnv(t)
  const first = await upsertFeedItems(env, 'owner-1', [
    hotAiItem,
    hotAiItem, // 同批次重复 url 只入一次
    hotCommerceItem,
    { ...hotAiItem, url: 'not-a-url' }, // 非法 url 跳过
  ])
  assert.deepEqual(first, { added: 2, updated: 0, total: 2 })

  const second = await upsertFeedItems(env, 'owner-1', [
    { ...hotAiItem, hotValue: 15500000, reason: 'AI短剧热度攀升', collectedAt: 5000 },
  ])
  assert.deepEqual(second, { added: 0, updated: 1, total: 1 })

  const list = await listFeed(env, 'owner-1')
  assert.equal(list.length, 2)
  assert.equal(list[0].id, hotAiItem.id)
  assert.equal(list[0].hotValue, 15500000)
  assert.equal(list[0].reason, 'AI短剧热度攀升')
  assert.equal(list[0].isAiDrama, true)
  assert.equal(list[0].isCommerce, false)
  assert.equal(list[0].pic, 'https://p26-sign.douyinpic.com/ai.jpeg')
})

test('store(S2)：listFeed 按 all / ai_drama / commerce / short_drama 过滤并支持 limit', async t => {
  const { env } = memoryEnv(t)
  await upsertFeedItems(env, 'owner-1', [hotAiItem, hotCommerceItem, seedDramaItem])

  assert.equal((await listFeed(env, 'owner-1', { filter: 'all' })).length, 3)
  assert.deepEqual(
    (await listFeed(env, 'owner-1', { filter: 'ai_drama' })).map(item => item.id),
    ['hotlist-douyin-2812001'],
  )
  assert.deepEqual(
    (await listFeed(env, 'owner-1', { filter: 'commerce' })).map(item => item.id),
    ['hotlist-douyin-2812002'],
  )
  assert.deepEqual(
    (await listFeed(env, 'owner-1', { filter: 'short_drama' })).map(item => item.id),
    ['hotlist-douyin-2812001', 'seed-douyin-7300001'],
  )
  assert.equal((await listFeed(env, 'owner-1', { filter: 'all', limit: 1 })).length, 1)
})

test('store(S2)：公共热榜全站共享读，种子账号条目按 profile_id 严格隔离', async t => {
  const { env } = memoryEnv(t)
  await upsertFeedItems(env, 'owner-1', [hotAiItem, seedDramaItem])
  const owner2Seed = {
    ...seedDramaItem,
    id: 'seed-douyin-7300002',
    url: 'https://www.douyin.com/video/7300002',
    title: ' owner-2 的专属带货短剧 ',
    isCommerce: true,
  }
  await upsertFeedItems(env, 'owner-2', [owner2Seed])

  const owner1Feed = await listFeed(env, 'owner-1')
  assert.deepEqual(
    owner1Feed.map(item => item.id).sort(),
    ['hotlist-douyin-2812001', 'seed-douyin-7300001'],
  )
  const owner2Feed = await listFeed(env, 'owner-2')
  assert.deepEqual(
    owner2Feed.map(item => item.id).sort(),
    ['hotlist-douyin-2812001', 'seed-douyin-7300002'],
  )
  assert.equal(owner2Feed.some(item => item.id === 'seed-douyin-7300001'), false)
  assert.equal(owner1Feed.some(item => item.id === 'seed-douyin-7300002'), false)
})

test('store(S2)：种子账号 CRUD、同身份去重、跨身份隔离与同步状态回写', async t => {
  const { env } = memoryEnv(t)
  const url = 'https://www.douyin.com/user/MS4wLjABAAAA_seed'
  const created = await addAccount(env, 'owner-1', { homepageUrl: ` ${url} `, nickname: '短剧工场', category: '短剧' })
  assert.equal(created.homepageUrl, url)
  assert.equal(created.enabled, true)
  assert.equal(created.lastSyncedAt, null)
  assert.equal(created.lastError, null)

  // 同身份重复添加报错；不同身份可添加同一抖音号
  await assert.rejects(() => addAccount(env, 'owner-1', { homepageUrl: url }), /account_exists/)
  const other = await addAccount(env, 'owner-2', { homepageUrl: url })
  assert.equal(other.profileId, 'owner-2')
  assert.equal((await listAccounts(env, 'owner-1')).length, 1)
  assert.equal((await listAccounts(env, 'owner-2')).length, 1)
  assert.equal(await getAccount(env, 'owner-2', created.id), null)

  // 停用与同步失败 / 成功回写
  const disabled = await updateAccount(env, 'owner-1', created.id, { enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal(await updateAccount(env, 'owner-2', created.id, { enabled: false }), null)

  await updateAccountSync(env, 'owner-1', created.id, {
    ok: false,
    lastError: 'catbus_not_installed_or_not_logged_in: 请安装 catbus-cli 并扫码登录',
  })
  let synced = await getAccount(env, 'owner-1', created.id)
  assert.match(synced.lastError, /^catbus_not_installed_or_not_logged_in:/)
  assert.equal(synced.lastSyncedAt, null)

  await updateAccountSync(env, 'owner-1', created.id, { ok: true, lastSyncedAt: 1700000000000 })
  synced = await getAccount(env, 'owner-1', created.id)
  assert.equal(synced.lastSyncedAt, 1700000000000)
  assert.equal(synced.lastError, null)

  // 再失败后保留上次成功同步时间
  await updateAccountSync(env, 'owner-1', created.id, { ok: false, lastError: 'catbus_auth_required' })
  synced = await getAccount(env, 'owner-1', created.id)
  assert.equal(synced.lastError, 'catbus_auth_required')
  assert.equal(synced.lastSyncedAt, 1700000000000)

  // replaceAccounts 先校验后替换；脏输入不会清空已有账号
  await assert.rejects(() => replaceAccounts(env, 'owner-1', [{ homepageUrl: 'not-a-url' }]), /account_homepage_invalid/)
  assert.equal((await listAccounts(env, 'owner-1')).length, 1)
  const replaced = await replaceAccounts(env, 'owner-1', [
    { homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA_a', nickname: 'A' },
    { homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA_a', nickname: 'A2' },
    { homepageUrl: 'https://v.douyin.com/abc123/', enabled: false },
  ])
  assert.equal(replaced.length, 2)
  assert.equal((await listAccounts(env, 'owner-2')).length, 1)

  // replaceAccounts 后旧 id 已不存在；跨身份删不掉新账号，本人可删
  assert.equal(await deleteAccount(env, 'owner-1', created.id), false)
  assert.equal(await deleteAccount(env, 'owner-2', replaced[0].id), false)
  assert.equal(await deleteAccount(env, 'owner-1', replaced[0].id), true)
  assert.equal(await getAccount(env, 'owner-1', replaced[0].id), null)
})

/* -------------------------------------------------------------------------- */
/* 分享文案原文（sourceText）                                                 */
/* -------------------------------------------------------------------------- */

/** 用户粘进投喂框的真实抖音分享文案 */
const DOUYIN_SHARE_TEXT = '7.48 :4pm b@n dN eBt:/ 04/09 刷完牙千万别漱口！原来你一直都刷错牙了# usmile色修牙膏# 笑容加色修牙膏 # 牙齿美白 # 科普  https://v.douyin.com/AOKiDBd4KTM/ 复制此链接，打开Dou音搜索，直接观看视频！'

test('splitTrendSourceText：整段分享文案拆出链接，#话题标签留在原文里', () => {
  const { url, sourceText } = splitTrendSourceText(DOUYIN_SHARE_TEXT)
  assert.equal(url, 'https://v.douyin.com/AOKiDBd4KTM/')
  // 品牌与品类的一手信息必须留住
  assert.match(sourceText, /#\s*usmile色修牙膏/)
  assert.match(sourceText, /#\s*牙齿美白/)
  // 标题文案留住
  assert.match(sourceText, /刷完牙千万别漱口/)
  // 链接与尾部引导语不算原文
  assert.doesNotMatch(sourceText, /v\.douyin\.com/)
  assert.doesNotMatch(sourceText, /复制此链接/)
  assert.doesNotMatch(sourceText, /Dou音搜索/)
  // 抖音口令前缀（作者名被打散 + 日期）不是标题文案
  assert.doesNotMatch(sourceText, /eBt/)
})

test('splitTrendSourceText：只有纯链接时原文为空字符串', () => {
  const { url, sourceText } = splitTrendSourceText('https://v.douyin.com/AOKiDBd4KTM/')
  assert.equal(url, 'https://v.douyin.com/AOKiDBd4KTM/')
  assert.equal(sourceText, '')
})

test('splitTrendSourceText：空输入与非 http 链接都不放行', () => {
  assert.deepEqual(splitTrendSourceText(''), { url: null, sourceText: '' })
  assert.deepEqual(splitTrendSourceText('   '), { url: null, sourceText: '' })
  assert.equal(splitTrendSourceText('ftp://example.com/a.mp4').url, null)
})

test('normalizeSourceText：sourceText 是可选字段，缺省 / 非字符串一律当空', () => {
  assert.equal(normalizeSourceText(undefined), '')
  assert.equal(normalizeSourceText(null), '')
  assert.equal(normalizeSourceText(123), '')
  assert.equal(normalizeSourceText({}), '')
  assert.equal(normalizeSourceText(''), '')
})

test('normalizeSourceText：压空白、去首尾，超长截断且不拦腰砍断话题标签', () => {
  assert.equal(normalizeSourceText('  刷完牙   千万别漱口 \n'), '刷完牙 千万别漱口')
  const long = `#usmile色修牙膏${'x'.repeat(2000)}`
  const clipped = normalizeSourceText(long)
  assert.ok(clipped.length <= 1000, 'sourceText 必须被截断到 1000 字以内')
  assert.ok(clipped.startsWith('#usmile色修牙膏'))
  // 截断点落在标签中间时，退回到标签开头
  const tagCut = normalizeSourceText(`${'x'.repeat(600)} #usmile色修牙膏${'y'.repeat(600)}`)
  assert.ok(tagCut.length <= 1000)
  assert.doesNotMatch(tagCut, /#usmile色修牙膏/)
})

/* -------------------------------------------------------------------------- */
/* S3 store：一键出片任务                                                     */
/* -------------------------------------------------------------------------- */

test('store(S3)：出片任务写入、读取、状态回写与身份隔离', async t => {
  const { env } = memoryEnv(t)
  const created = await createJob(env, 'owner-1', {
    analysisId: 'ana-1',
    productId: 'prod-1',
    jobId: 'produce-clip-20261217-0001',
    status: 'running',
    progress: '拆解分镜',
  })
  assert.equal(created.profileId, 'owner-1')
  assert.equal(created.analysisId, 'ana-1')
  assert.equal(created.productId, 'prod-1')
  assert.equal(created.jobId, 'produce-clip-20261217-0001')
  assert.equal(created.status, 'running')
  assert.equal(created.progress, '拆解分镜')
  assert.equal(created.result, null)
  assert.equal(created.error, null)

  const list = await listJobs(env, 'owner-1')
  assert.equal(list.length, 1)
  assert.equal(list[0].id, created.id)
  assert.equal(list[0].progress, '拆解分镜')

  // 跨身份读不到、列不到
  assert.equal(await getJob(env, 'owner-2', created.id), null)
  assert.deepEqual(await listJobs(env, 'owner-2'), [])

  // 回写渲染机实时状态：status / progress / result 都要落库
  const updated = await updateJob(env, 'owner-1', created.id, {
    status: 'completed',
    progress: '出片完成',
    result: { ok: true, outputs: { film: { url: '/outputs/produce-x/film.mp4' } } },
  })
  assert.equal(updated.status, 'completed')
  assert.equal(updated.progress, '出片完成')
  assert.equal(updated.result.outputs.film.url, '/outputs/produce-x/film.mp4')

  const reread = await getJob(env, 'owner-1', created.id)
  assert.equal(reread.status, 'completed')
  assert.equal(reread.progress, '出片完成')
  assert.equal(reread.result.outputs.film.url, '/outputs/produce-x/film.mp4')

  // 别人的任务改不动
  assert.equal(await updateJob(env, 'owner-2', created.id, { status: 'failed' }), null)
  assert.equal((await getJob(env, 'owner-1', created.id)).status, 'completed')

  // 失败原因如实存下来
  const failed = await updateJob(env, 'owner-1', created.id, {
    status: 'failed',
    error: 'comfyui_not_running: 本机 ComfyUI 未启动',
  })
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /ComfyUI/)
  assert.equal((await getJob(env, 'owner-1', created.id)).error, failed.error)
})

test('store(S3)：无 D1 绑定时读返回空、写抛 d1_not_configured', async () => {
  assert.deepEqual(await listJobs({}, 'owner-1'), [])
  assert.equal(await getJob({}, 'owner-1', 'job-1'), null)
  await assert.rejects(
    () => createJob({}, 'owner-1', { analysisId: 'a', productId: 'p', jobId: 'j' }),
    /d1_not_configured/,
  )
})

test('store(S3)：0005 迁移文件与自动建表幂等，重复执行不清数据', async t => {
  const { sqlite, env } = memoryEnv(t)
  const migration = readFileSync(new URL('../../migrations/0005_trend_jobs.sql', import.meta.url), 'utf8')
  sqlite.exec(migration)
  await createJob(env, 'owner-1', { analysisId: 'ana-1', productId: 'prod-1', jobId: 'produce-1' })
  sqlite.exec(migration)
  assert.equal((await listJobs(env, 'owner-1')).length, 1)
})

/* -------------------------------------------------------------------------- */
/* S3 门禁：99 元档被 403 拦住，199 元档放行                                 */
/* -------------------------------------------------------------------------- */

test('出片门禁：99 元档（lite）403 plan_upgrade_required，199 元档（pro）放行', () => {
  const lite = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'lite' })
  assert.equal(lite.canRender, false)
  const liteGate = trendRenderGate(lite)
  assert.equal(liteGate.allowed, false)
  assert.equal(liteGate.status, 403)
  assert.equal(liteGate.error, 'plan_upgrade_required')
  assert.equal(liteGate.feature, 'produce')
  assert.equal(liteGate.message, TREND_RENDER_UPGRADE_MESSAGE)
  assert.match(liteGate.message, /99 元档只含爆款拆解/)

  const pro = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'pro' })
  assert.equal(pro.canRender, true)
  const proGate = trendRenderGate(pro)
  assert.equal(proGate.allowed, true)
  assert.equal(proGate.status, 200)
  assert.equal(proGate.error, null)

  const studio = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'active', planId: 'studio' })
  assert.equal(trendRenderGate(studio).allowed, true)

  // 未订阅：402 而不是 403 —— 错因要说对
  const none = trendEntitlement({ commerceEnabled: true, subscriptionStatus: null, planId: 'pro' })
  const noneGate = trendRenderGate(none)
  assert.equal(noneGate.allowed, false)
  assert.equal(noneGate.status, 402)
  assert.equal(noneGate.error, 'subscription_required')

  // 过期订阅同样锁住
  const expired = trendEntitlement({ commerceEnabled: true, subscriptionStatus: 'ended', planId: 'pro' })
  assert.equal(trendRenderGate(expired).allowed, false)
})
