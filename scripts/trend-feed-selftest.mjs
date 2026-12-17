#!/usr/bin/env node
/**
 * TrendLab S2 每日爆款流自测（确定性，无需真实外网 / 登录态）。
 *
 *   node scripts/trend-feed-selftest.mjs
 *
 * 覆盖：
 *   1. LLM 批量打标的容错解析（围栏 / 解释文字 / <think> / 尾逗号 / 包装对象 / 字符串布尔 / 截断数组修复 / 标题对齐）
 *   2. DailyHotApi /douyin 响应解析与 limit 截取
 *   3. collectTrendFeed 公共热榜「一次调用批量打标」、只保留 AI剧情/短剧/带货、全过滤时如实返回空 + 说明
 *   4. catbus 未安装 / 未登录（AUTH_REQUIRED）时如实写入账号错误，不伪造数据
 *   5. catbus 可用时先探测 --help 选择参数（--json vs --output json）、解析作品列表并批量打标
 *   6. 启动 scripts/render-agent.mjs 通过 HTTP 验证 POST /collect-feed
 */

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CATBUS_NOT_READY_MESSAGE,
  collectTrendFeed,
  extractJsonArray,
  matchTagsToItems,
  parseCatbusItems,
  parseDailyHotResponse,
  parseTaggingResponse,
} from './trend-feed.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SCRIPT = path.join(HERE, 'render-agent.mjs');
const WORK_DIR = process.env.TREND_FEED_SELFTEST_DIR || path.join(os.tmpdir(), 'trend-feed-selftest');
const TEXT_MODEL = 'mock-feed-text-model';
const VISION_MODEL = 'mock-feed-vision-model';

const failures = [];

function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.log(`  ✗ ${name} — ${error.message}`);
    failures.push(`${name}: ${error.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.log(`  ✗ ${name} — ${error.message}`);
    failures.push(`${name}: ${error.message}`);
  }
}

function sampleHotlistPayload(count = 4) {
  const titles = [
    'AI 数字人短剧《重生未来》爆火',
    '年货节好物开箱测评，拍一发三',
    '羊年春晚主题主标识发布',
    '某明星红毯造型引热议',
    '都市霸总微短剧大结局反转',
  ];
  return {
    code: 200,
    message: '获取成功',
    name: 'douyin',
    title: '抖音',
    total: count,
    updateTime: '2026-12-17T07:32:14.415Z',
    data: titles.slice(0, count).map((title, index) => ({
      title,
      pic: `https://p26-sign.douyinpic.com/pic-${index}.jpeg`,
      hot: 12000000 - index * 500000,
      url: `https://www.douyin.com/hot/${2812500 + index}`,
      mobileUrl: `https://www.douyin.com/hot/${2812500 + index}`,
    })),
  };
}

function sampleTagsForTitles(titles) {
  return titles.map((title) => {
    if (title.includes('AI')) {
      return { title, category: 'AI剧情', isAiDrama: true, isCommerce: false, isShortDrama: true, reason: 'AI生成短剧' };
    }
    if (title.includes('好物') || title.includes('带货') || title.includes('神器')) {
      return { title, category: '带货', isAiDrama: false, isCommerce: true, isShortDrama: false, reason: '商品开箱测评' };
    }
    if (title.includes('短剧') || title.includes('霸总')) {
      return { title, category: '短剧', isAiDrama: false, isCommerce: false, isShortDrama: true, reason: '连续剧情演绎' };
    }
    return { title, category: '其他', isAiDrama: false, isCommerce: false, isShortDrama: false, reason: '娱乐新闻无关' };
  });
}

async function startJsonServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    try {
      const result = await handler(req, body);
      res.writeHead(result?.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result?.body ?? result));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function startMockOllama(handler) {
  return startJsonServer(async (req, body) => {
    if (req.method !== 'POST' || req.url !== '/api/generate') {
      return { status: 404, body: { error: 'not_found' } };
    }
    const result = await handler(body);
    if (result && typeof result === 'object' && 'status' in result) return result;
    return { model: body.model, response: String(result), done: true };
  });
}

function extractTitlesFromPrompt(prompt) {
  const section = prompt.split('【标题列表')[1] || '';
  return section
    .split('\n')
    .map((line) => /^\d+\.\s+(.+)$/.exec(line.trim())?.[1])
    .filter(Boolean);
}

/* -------------------------------------------------------------------------- */
/* 1. LLM 批量打标容错解析                                                     */
/* -------------------------------------------------------------------------- */

function testTaggingParsing() {
  console.log('\n[1] LLM 批量打标容错解析');
  check('纯 JSON 数组与尾逗号 / 代码围栏 / 前后解释文字', () => {
    const raw = `好的，以下是打标结果：
\`\`\`json
[
  {"title": "AI短剧", "category": "AI剧情", "isAiDrama": true, "isCommerce": false, "isShortDrama": true, "reason": "AI生成短剧",},
  {"title": "春晚", "category": "其他", "isAiDrama": false, "isCommerce": false, "isShortDrama": false, "reason": "晚会新闻",},
]
\`\`\`
希望有帮助！`;
    const tags = parseTaggingResponse(raw);
    assert.equal(tags.length, 2);
    assert.deepEqual(tags[0], {
      title: 'AI短剧',
      category: 'AI剧情',
      isAiDrama: true,
      isCommerce: false,
      isShortDrama: true,
      reason: 'AI生成短剧',
    });
    assert.equal(tags[1].category, '其他');
  });

  check('<think> 推理块与 { items: [...] } 包装对象', () => {
    const raw = '<think>先分析 { "fake": [] } 再输出</think>\n{"items": [{"title": "好物推荐", "isCommerce": "true"}]}';
    const tags = parseTaggingResponse(raw);
    assert.equal(tags.length, 1);
    assert.equal(tags[0].isCommerce, true);
    assert.equal(tags[0].category, '带货');
  });

  check('字符串布尔、snake_case 字段与矛盾 category 自动对齐', () => {
    const tags = parseTaggingResponse([
      { title: 'A', category: 'ai剧情', is_ai_drama: 'false', is_commerce: 0, is_short_drama: '否' },
      { title: 'B', category: '未知分类', isCommerce: '是' },
      { title: 'C', category: '短剧', isShortDrama: 1 },
    ]);
    assert.equal(tags[0].category, 'AI剧情');
    assert.equal(tags[0].isAiDrama, true);
    assert.equal(tags[1].category, '带货');
    assert.equal(tags[1].isCommerce, true);
    assert.equal(tags[2].category, '短剧');
    assert.equal(tags[2].isShortDrama, true);
  });

  check('长数组中途被截断时保留完整的前序条目', () => {
    const truncated =
      '[{"title":"第一条","category":"带货","isCommerce":true,"reason":"好物"},' +
      '{"title":"第二条","isAiDrama":true,"reason":"AI剧情正在生成中';
    const tags = parseTaggingResponse(truncated);
    assert.equal(tags.length, 1);
    assert.equal(tags[0].title, '第一条');
    assert.equal(tags[0].isCommerce, true);
  });

  check('完全非 JSON 输出抛出明确错误', () => {
    assert.throws(() => extractJsonArray('抱歉，我无法完成分类。'), /extractJsonArray/);
    assert.throws(() => extractJsonArray(''), /extractJsonArray/);
  });

  check('matchTagsToItems 按标题对齐乱序结果，数量一致时兼容改写标题，漏项不串位', () => {
    const items = [{ title: '甲' }, { title: '乙' }, { title: '丙' }];
    const shuffled = [
      { title: '丙', category: '其他' },
      { title: '甲', category: 'AI剧情', isAiDrama: true },
      { title: '乙', category: '带货', isCommerce: true },
    ];
    assert.deepEqual(
      matchTagsToItems(items, shuffled).map(({ item, tag }) => [item.title, tag.category]),
      [['甲', 'AI剧情'], ['乙', '带货'], ['丙', '其他']],
    );

    // 模型漏掉「乙」只返回 2 条：不能把「丙」错贴到「乙」上
    const dropped = [shuffled[1], shuffled[0]];
    assert.deepEqual(
      matchTagsToItems(items, dropped).map(({ item }) => item.title),
      ['甲', '丙'],
    );

    // 数量一致但标题被改写时按位置回退
    const paraphrased = [
      { title: '甲（AI短剧）', category: 'AI剧情', isAiDrama: true },
      { title: '乙（好物）', category: '带货', isCommerce: true },
      { title: '丙（新闻）', category: '其他' },
    ];
    assert.equal(matchTagsToItems(items, paraphrased).length, 3);
  });
}

/* -------------------------------------------------------------------------- */
/* 2. DailyHotApi 解析                                                         */
/* -------------------------------------------------------------------------- */

function testDailyHotParsing() {
  console.log('\n[2] DailyHotApi 响应解析');
  check('解析真实结构并按 limit 截取、跳过无效条目', () => {
    const payload = sampleHotlistPayload(5);
    payload.data.push({ title: '', url: 'https://www.douyin.com/hot/1' });
    payload.data.push({ title: '无链接话题', url: '' });
    const parsed = parseDailyHotResponse(payload, 3);
    assert.equal(parsed.updateTime, '2026-12-17T07:32:14.415Z');
    assert.equal(parsed.items.length, 3);
    assert.equal(parsed.items[0].hotValue, 12000000);
    assert.equal(parsed.items[0].url, 'https://www.douyin.com/hot/2812500');
  });

  check('code 非 200 或缺 data 时如实报错', () => {
    assert.throws(() => parseDailyHotResponse({ code: 500, message: '上游失败' }), /dailyhot_error/);
    assert.throws(() => parseDailyHotResponse({ code: 200 }), /dailyhot_invalid_response/);
  });
}

/* -------------------------------------------------------------------------- */
/* 3. collectTrendFeed 热榜批量打标与过滤                                      */
/* -------------------------------------------------------------------------- */

async function testHotlistCollection() {
  console.log('\n[3] collectTrendFeed 公共热榜（单次批量打标 + 过滤）');
  const dailyHot = await startJsonServer((req) => {
    if (req.url === '/douyin') return sampleHotlistPayload(4);
    if (req.url === '/empty/douyin') return { code: 200, updateTime: '2026-12-17T08:00:00.000Z', total: 0, data: [] };
    if (req.url === '/bad/douyin') return { status: 502, body: { message: 'upstream down' } };
    return { status: 404, body: {} };
  });

  try {
    await checkAsync('一次 LLM 调用打标全部 4 条话题，只保留 AI剧情 / 带货', async () => {
      const calls = [];
      const ollama = await startMockOllama((body) => {
        calls.push(body);
        const titles = extractTitlesFromPrompt(body.prompt);
        return `\`\`\`json\n${JSON.stringify(sampleTagsForTitles(titles))}\n\`\`\``;
      });
      try {
        const result = await collectTrendFeed(
          { dailyHotBase: dailyHot.url, limit: 50 },
          { ollamaUrl: ollama.url, textModel: TEXT_MODEL, visionModel: VISION_MODEL },
        );
        assert.equal(result.ok, true);
        assert.equal(calls.length, 1, '必须只调用一次 LLM 批量打标，不能逐条调用');
        assert.equal(calls[0].model, TEXT_MODEL);
        assert.equal(calls[0].images, undefined);
        assert.equal(extractTitlesFromPrompt(calls[0].prompt).length, 4);
        assert.equal(result.sources.hotlist.ok, true);
        assert.equal(result.sources.hotlist.updateTime, '2026-12-17T07:32:14.415Z');
        assert.equal(result.sources.hotlist.scanned, 4);
        assert.equal(result.sources.hotlist.count, 2);
        assert.deepEqual(
          result.items.map((item) => item.title),
          ['AI 数字人短剧《重生未来》爆火', '年货节好物开箱测评，拍一发三'],
        );
        const [ai, commerce] = result.items;
        assert.equal(ai.sourceType, 'hotlist');
        assert.equal(ai.platform, 'douyin');
        assert.equal(ai.id, 'hotlist-douyin-2812500');
        assert.equal(ai.category, 'AI剧情');
        assert.equal(ai.isAiDrama, true);
        assert.equal(ai.hotValue, 12000000);
        assert.ok(ai.collectedAt > 0);
        assert.equal(commerce.category, '带货');
        assert.equal(commerce.isCommerce, true);
        assert.equal(result.sources.seed.ok, true);
        assert.equal(result.sources.seed.count, 0);
      } finally {
        await ollama.close();
      }
    });

    await checkAsync('limit 在送 LLM 打标前生效', async () => {
      const calls = [];
      const ollama = await startMockOllama((body) => {
        calls.push(body);
        return JSON.stringify(sampleTagsForTitles(extractTitlesFromPrompt(body.prompt)));
      });
      try {
        const result = await collectTrendFeed(
          { dailyHotBase: dailyHot.url, limit: 2 },
          { ollamaUrl: ollama.url, textModel: TEXT_MODEL },
        );
        assert.equal(extractTitlesFromPrompt(calls[0].prompt).length, 2);
        assert.equal(result.sources.hotlist.scanned, 2);
        assert.equal(result.items.length, 2);
      } finally {
        await ollama.close();
      }
    });

    await checkAsync('全部被判为「其他」时如实返回空数组 + 说明，不硬塞娱乐新闻', async () => {
      const ollama = await startMockOllama((body) =>
        JSON.stringify(
          extractTitlesFromPrompt(body.prompt).map((title) => ({
            title,
            category: '其他',
            isAiDrama: false,
            isCommerce: false,
            isShortDrama: false,
            reason: '娱乐新闻无关',
          })),
        ),
      );
      try {
        const result = await collectTrendFeed(
          { dailyHotBase: dailyHot.url },
          { ollamaUrl: ollama.url, textModel: TEXT_MODEL },
        );
        assert.equal(result.ok, true);
        assert.deepEqual(result.items, []);
        assert.equal(result.sources.hotlist.ok, true);
        assert.equal(result.sources.hotlist.count, 0);
        assert.match(result.sources.hotlist.message, /已如实过滤/);
        assert.match(result.message, /无 AI 剧情 \/ 短剧 \/ 带货/);
      } finally {
        await ollama.close();
      }
    });

    await checkAsync('LLM 首次输出非 JSON 时带反馈重试一次成功；持续失败则如实报错', async () => {
      let attempts = 0;
      const flaky = await startMockOllama((body) => {
        attempts += 1;
        if (attempts === 1) return '抱歉，我不会输出 JSON';
        assert.match(body.prompt, /上次输出不是合法 JSON 数组/);
        return JSON.stringify(sampleTagsForTitles(extractTitlesFromPrompt(body.prompt)));
      });
      try {
        const okResult = await collectTrendFeed(
          { dailyHotBase: dailyHot.url, limit: 2 },
          { ollamaUrl: flaky.url, textModel: TEXT_MODEL },
        );
        assert.equal(attempts, 2);
        assert.equal(okResult.sources.hotlist.ok, true);
        assert.equal(okResult.items.length, 2);
      } finally {
        await flaky.close();
      }

      const down = await startMockOllama(() => ({ status: 500, body: { error: 'model_crashed' } }));
      try {
        const failResult = await collectTrendFeed(
          { dailyHotBase: dailyHot.url, limit: 2 },
          { ollamaUrl: down.url, textModel: TEXT_MODEL, visionModel: '' },
        );
        assert.equal(failResult.ok, true);
        assert.equal(failResult.sources.hotlist.ok, false);
        assert.match(failResult.sources.hotlist.error, /llm_tagging_failed/);
        assert.match(failResult.sources.hotlist.error, /model_crashed/);
        assert.deepEqual(failResult.items, []);
      } finally {
        await down.close();
      }
    });

    await checkAsync('DailyHotApi HTTP 502 / 空列表均如实呈现', async () => {
      const ollama = await startMockOllama(() => '[]');
      try {
        const bad = await collectTrendFeed(
          { dailyHotBase: `${dailyHot.url}/bad` },
          { ollamaUrl: ollama.url, textModel: TEXT_MODEL },
        );
        assert.equal(bad.sources.hotlist.ok, false);
        assert.match(bad.sources.hotlist.error, /dailyhot_http_502/);
        assert.deepEqual(bad.items, []);

        const empty = await collectTrendFeed(
          { dailyHotBase: `${dailyHot.url}/empty` },
          { ollamaUrl: ollama.url, textModel: TEXT_MODEL },
        );
        assert.equal(empty.sources.hotlist.ok, true);
        assert.equal(empty.sources.hotlist.count, 0);
        assert.match(empty.sources.hotlist.message, /为空/);
      } finally {
        await ollama.close();
      }
    });
  } finally {
    await dailyHot.close();
  }
}

/* -------------------------------------------------------------------------- */
/* 4 & 5. 种子账号：catbus 探测、报错与解析                                    */
/* -------------------------------------------------------------------------- */

const SAMPLE_ACCOUNTS = [
  { id: 'acc-1', homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA_1', nickname: '短剧工场', enabled: true },
  { id: 'acc-2', homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA_2', nickname: '好物情报局', enabled: 1 },
  { id: 'acc-disabled', homepageUrl: 'https://www.douyin.com/user/MS4wLjABAAAA_3', enabled: false },
];

const EMPTY_HOTLIST = async (req) => {
  if (req.url === '/douyin') return { code: 200, updateTime: '2026-12-17T08:00:00.000Z', total: 0, data: [] };
  return { status: 404, body: {} };
};

async function testSeedAccounts() {
  console.log('\n[4] catbus 不可用 / 未登录时如实报错');
  const dailyHot = await startJsonServer(EMPTY_HOTLIST);
  const ollama = await startMockOllama((body) => JSON.stringify(sampleTagsForTitles(extractTitlesFromPrompt(body.prompt))));

  try {
    await checkAsync('catbus ENOENT：启用账号写入明确错误，停用账号跳过，不伪造作品', async () => {
      const commands = [];
      const result = await collectTrendFeed(
        { accounts: SAMPLE_ACCOUNTS, dailyHotBase: dailyHot.url },
        {
          ollamaUrl: ollama.url,
          textModel: TEXT_MODEL,
          runCommand: async (cmd, args) => {
            commands.push([cmd, ...args]);
            return { code: -1, stdout: '', stderr: '', error: Object.assign(new Error('spawn catbus ENOENT'), { code: 'ENOENT' }) };
          },
        },
      );
      assert.equal(result.sources.seed.ok, false);
      assert.equal(result.sources.seed.count, 0);
      assert.match(result.sources.seed.error, /^catbus_not_installed_or_not_logged_in: 请安装 catbus-cli 并扫码登录/);
      assert.equal(result.sources.seed.accounts.length, 2);
      assert.ok(result.sources.seed.accounts.every((acc) => !acc.ok && /请安装 catbus-cli 并扫码登录/.test(acc.error)));
      assert.deepEqual(result.items, []);
      assert.equal(commands.length, 1, '仅探测一次 --help，失败后不应继续执行任何账号采集');
      assert.ok(commands[0].includes('--help'));
    });

    await checkAsync('真实 PATH 中找不到指定 catbusBin 时同样如实报错', async () => {
      const result = await collectTrendFeed(
        { accounts: [SAMPLE_ACCOUNTS[0]], dailyHotBase: dailyHot.url },
        { ollamaUrl: ollama.url, textModel: TEXT_MODEL, catbusBin: 'catbus-binary-that-does-not-exist-9f8e7d' },
      );
      assert.equal(result.sources.seed.ok, false);
      assert.match(result.sources.seed.accounts[0].error, /^catbus_not_installed_or_not_logged_in:/);
      assert.deepEqual(result.items, []);
    });

    await checkAsync('catbus 返回 AUTH_REQUIRED 时如实提示扫码登录', async () => {
      const result = await collectTrendFeed(
        { accounts: [SAMPLE_ACCOUNTS[0]], dailyHotBase: dailyHot.url },
        {
          ollamaUrl: ollama.url,
          textModel: TEXT_MODEL,
          runCommand: async (_cmd, args) => {
            if (args.includes('--help')) return { code: 0, stdout: 'Usage: catbus douyin user items [options]\n  --limit N\n  -o, --output json|jsonl\n', stderr: '' };
            return { code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', hint: '请先 catbus douyin auth login' } }) };
          },
        },
      );
      assert.equal(result.sources.seed.ok, false);
      assert.match(result.sources.seed.accounts[0].error, /catbus_not_installed_or_not_logged_in/);
      assert.match(result.sources.seed.accounts[0].error, /AUTH_REQUIRED/);
      assert.deepEqual(result.items, []);
    });

    console.log('\n[5] catbus 可用：--help 参数探测、作品解析与批量打标');
    await checkAsync('help 仅支持 -o/--output 时使用 --output json，解析 text/likes/created_at 并单次批量打标', async () => {
      const calls = [];
      const runCommand = async (_cmd, args) => {
        calls.push(args);
        if (args.includes('--help')) {
          return { code: 0, stdout: 'Usage: catbus douyin user items <user> [options]\n  --limit N\n  -o, --output json|jsonl\n', stderr: '' };
        }
        const isFirst = args[3].endsWith('_1');
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            items: [
              {
                id: isFirst ? '7300000000000000001' : '7300000000000000002',
                kind: 'video',
                url: `https://www.douyin.com/video/730000000000000000${isFirst ? '1' : '2'}`,
                title: null,
                text: isFirst ? '重生后我成了霸总的心尖宠 第3集' : '这个厨房神器真的太好用了，拍一发三',
                author: { id: 'u1', name: isFirst ? '短剧工场' : '好物情报局' },
                created_at: 1765900000,
                cover: 'https://p26-sign.douyinpic.com/cover.jpeg',
                stats: { views: null, likes: isFirst ? 88000 : 12000 },
              },
              {
                id: '7300000000000000009',
                url: 'https://www.douyin.com/video/7300000000000000009',
                title: '日常风景随拍',
                stats: { likes: 10 },
              },
            ],
          }),
        };
      };
      const llmCalls = [];
      const seedOllama = await startMockOllama((body) => {
        llmCalls.push(body);
        return JSON.stringify(sampleTagsForTitles(extractTitlesFromPrompt(body.prompt)));
      });
      try {
        const result = await collectTrendFeed(
          { accounts: SAMPLE_ACCOUNTS, dailyHotBase: dailyHot.url },
          { ollamaUrl: seedOllama.url, textModel: TEXT_MODEL, runCommand },
        );
        assert.equal(result.sources.seed.ok, true);
        assert.equal(result.sources.seed.scanned, 4);
        assert.equal(result.sources.seed.count, 2);
        assert.equal(llmCalls.length, 1, '两个账号的作品应合并为一次批量打标');
        const itemCalls = calls.filter((args) => !args.includes('--help'));
        assert.equal(itemCalls.length, 2);
        for (const args of itemCalls) {
          assert.deepEqual(args.slice(0, 3), ['douyin', 'user', 'items']);
          assert.ok(args.includes('--limit') && args.includes('20'));
          assert.ok(args.includes('--output') && args.includes('json'));
          assert.equal(args.includes('--json'), false);
        }
        const [drama, goods] = result.items;
        assert.equal(drama.sourceType, 'seed');
        assert.equal(drama.accountId, 'acc-1');
        assert.equal(drama.title, '重生后我成了霸总的心尖宠 第3集');
        assert.equal(drama.hotValue, 88000);
        assert.equal(drama.author, '短剧工场');
        assert.equal(drama.publishedAt, new Date(1765900000 * 1000).toISOString());
        assert.equal(drama.category, '短剧');
        assert.equal(goods.accountId, 'acc-2');
        assert.equal(goods.category, '带货');
        assert.ok(result.sources.seed.accounts.every((acc) => acc.ok && acc.lastSyncedAt > 0));
      } finally {
        await seedOllama.close();
      }
    });

    await checkAsync('help 支持 --json 时优先使用 --json', async () => {
      const calls = [];
      const runCommand = async (_cmd, args) => {
        calls.push(args);
        if (args.includes('--help')) return { code: 0, stdout: '  --limit N\n  --json\n', stderr: '' };
        return { code: 0, stdout: '[]', stderr: '' };
      };
      const result = await collectTrendFeed(
        { accounts: [SAMPLE_ACCOUNTS[0]], dailyHotBase: dailyHot.url },
        { ollamaUrl: ollama.url, textModel: TEXT_MODEL, runCommand },
      );
      assert.equal(result.sources.seed.ok, true);
      assert.equal(result.sources.seed.count, 0);
      assert.ok(calls[1].includes('--json'));
    });

    check('parseCatbusItems 支持数组 / 包装对象 / JSONL / 错误对象', () => {
      assert.equal(parseCatbusItems('[{"id":"1"}]').length, 1);
      assert.equal(parseCatbusItems('{"data":{"items":[{"id":"2"}]}}')[0].id, '2');
      assert.equal(parseCatbusItems('{"id":"3"}\n{"id":"4"}\n').length, 2);
      assert.throws(() => parseCatbusItems('{"ok":false,"error":{"code":"RISK_CONTROL","hint":"触发风控"}}'), /RISK_CONTROL/);
    });
  } finally {
    await dailyHot.close();
    await ollama.close();
  }
}

/* -------------------------------------------------------------------------- */
/* 6. render-agent.mjs HTTP /collect-feed                                     */
/* -------------------------------------------------------------------------- */

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function requestJson(baseUrl, method, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function testRenderAgentCollectFeedHttp() {
  console.log('\n[6] render-agent.mjs POST /collect-feed HTTP 集成');
  const dailyHot = await startJsonServer((req) => {
    if (req.url === '/douyin') return sampleHotlistPayload(3);
    return { status: 404, body: {} };
  });
  const ollama = await startMockOllama((body) => JSON.stringify(sampleTagsForTitles(extractTitlesFromPrompt(body.prompt))));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const binDir = path.join(WORK_DIR, 'http-bin');
  await fsp.mkdir(binDir, { recursive: true });

  const startAgent = async (extraEnv) => {
    const child = spawn(process.execPath, [AGENT_SCRIPT], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        RENDER_OUTPUT_ROOT: path.join(WORK_DIR, 'http-renders'),
        OLLAMA_BASE_URL: ollama.url,
        TREND_DAILYHOT_BASE: dailyHot.url,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (chunk) => { log += chunk.toString(); });
    child.stderr.on('data', (chunk) => { log += chunk.toString(); });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`agent start timeout:\n${log}`)), 15000);
      child.stdout.on('data', (chunk) => {
        if (chunk.toString().includes('listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`agent exited early (${code}):\n${log}`));
      });
    });
    return child;
  };

  const stopAgent = async (child) => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.on('exit', resolve);
      setTimeout(resolve, 3000);
    });
  };

  try {
    // 第一轮：PATH 中没有 catbus，种子账号必须如实报未安装/未登录
    const cleanPath = (process.env.PATH || '')
      .split(path.delimiter)
      .filter((dir) => !dir.includes('catbus'))
      .join(path.delimiter);
    let child = await startAgent({ PATH: cleanPath, TREND_CATBUS_BIN: 'catbus-missing-for-selftest' });
    try {
      await checkAsync('GET / 列出 POST /collect-feed', async () => {
        const res = await requestJson(baseUrl, 'GET', '/');
        assert.equal(res.status, 200);
        assert.ok(res.body.endpoints.includes('POST /collect-feed'));
      });

      await checkAsync('POST /collect-feed 校验非法 accounts / dailyHotBase', async () => {
        const badAccounts = await requestJson(baseUrl, 'POST', '/collect-feed', { accounts: 'not-array' });
        assert.equal(badAccounts.status, 400);
        assert.equal(badAccounts.body.ok, false);
        const badBase = await requestJson(baseUrl, 'POST', '/collect-feed', { dailyHotBase: 'ftp://bad' });
        assert.equal(badBase.status, 400);
        assert.equal(badBase.body.ok, false);
      });

      await checkAsync('无 catbus 时热榜正常返回，种子账号如实写入未安装/未登录原因', async () => {
        const res = await requestJson(baseUrl, 'POST', '/collect-feed', {
          accounts: [SAMPLE_ACCOUNTS[0]],
          dailyHotBase: dailyHot.url,
          limit: 3,
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.ok, true);
        assert.equal(res.body.sources.hotlist.ok, true);
        assert.equal(res.body.sources.hotlist.count, 2);
        assert.equal(res.body.sources.seed.ok, false);
        assert.equal(res.body.sources.seed.accounts[0].id, 'acc-1');
        assert.match(res.body.sources.seed.accounts[0].error, new RegExp(`^${CATBUS_NOT_READY_MESSAGE}`));
        assert.ok(res.body.items.every((item) => item.sourceType === 'hotlist'));
      });
    } finally {
      await stopAgent(child);
    }

    // 第二轮：PATH 注入假 catbus，验证种子作品端到端采集
    const catbusShim = path.join(binDir, 'catbus');
    await fsp.writeFile(
      catbusShim,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args.includes("--help")) {',
        '  console.log("Usage: catbus douyin user items <user> [options]\\n  --limit N\\n  --json\\n");',
        '  process.exit(0);',
        '}',
        'console.log(JSON.stringify([{ id: "7399000000000000001", url: "https://www.douyin.com/video/7399000000000000001", title: null, text: "AI 数字人演的短剧太真实了", author: { name: "短剧工场" }, stats: { likes: 99000 }, created_at: 1765900000 }]));',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    await fsp.chmod(catbusShim, 0o755);

    child = await startAgent({ PATH: `${binDir}${path.delimiter}${cleanPath}` });
    try {
      await checkAsync('有 catbus 时返回热榜 + 种子账号打标作品', async () => {
        const res = await requestJson(baseUrl, 'POST', '/collect-feed', {
          accounts: [SAMPLE_ACCOUNTS[0]],
          dailyHotBase: dailyHot.url,
          limit: 3,
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.sources.seed.ok, true);
        assert.equal(res.body.sources.seed.count, 1);
        const seedItem = res.body.items.find((item) => item.sourceType === 'seed');
        assert.ok(seedItem);
        assert.equal(seedItem.title, 'AI 数字人演的短剧太真实了');
        assert.equal(seedItem.hotValue, 99000);
        assert.equal(seedItem.category, 'AI剧情');
      });
    } finally {
      await stopAgent(child);
    }
  } finally {
    await dailyHot.close();
    await ollama.close();
  }
}

async function main() {
  console.log('trend feed (S2) selftest');
  await fsp.rm(WORK_DIR, { recursive: true, force: true });
  await fsp.mkdir(WORK_DIR, { recursive: true });
  try {
    testTaggingParsing();
    testDailyHotParsing();
    await testHotlistCollection();
    await testSeedAccounts();
    await testRenderAgentCollectFeedHttp();
  } finally {
    await fsp.rm(WORK_DIR, { recursive: true, force: true }).catch(() => {});
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('\nAll trend feed selftests passed.');
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
