#!/usr/bin/env node
/**
 * Self test for the viral-video teardown + remix pipeline.
 *
 * Default mode (deterministic, no external services required):
 *   node scripts/trend-selftest.mjs
 *   1. unit-test extractJson() (fences, prose, <think>, braces in strings, errors)
 *   2. unit-test sampleFrames() even sampling
 *   3. test analyzeVideo() against a mock media runner + mock Ollama server
 *      (4-image vision batches, JSON retry, text->vision model fallback, double failure)
 *   4. test remixScript() against the mock Ollama server
 *   5. boot scripts/render-agent.mjs and exercise /health, /analyze, /remix over HTTP
 *
 * Optional live mode (uses real .venv-trend + scripts/trend_media.py + Ollama):
 *   node scripts/trend-selftest.mjs --live <video-url-or-local-path>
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
  analyzeVideo,
  remixScript,
  extractJson,
  sampleFrames,
  formatTranscriptSampled,
  selectClosingTail,
  formatClosingTail,
  selectTailVisualNotes,
  parseClosingJson,
  normalizeClosingCopy,
  filterClosingBySignal,
  mergeClosingCopy,
  DEFAULT_TEXT_MODEL,
  DEFAULT_VISION_MODEL,
} from './trend-pipeline.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_SCRIPT = path.join(HERE, 'render-agent.mjs');
const WORK_DIR = process.env.TREND_SELFTEST_DIR || path.join(os.tmpdir(), 'trend-selftest');
const LIVE = process.argv.includes('--live');
const LIVE_INPUT = process.argv[process.argv.indexOf('--live') + 1];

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

function sampleAnalysisJson() {
  return {
    video_meta: {
      platform: 'douyin',
      url: 'https://example.com/viral.mp4',
      title: '厨房油污别再用钢丝球',
      duration_sec: 30,
      category: '家清',
      transcript: [
        { start: 0, end: 3, text: '别再用钢丝球刷锅了！' },
        { start: 3.2, end: 6, text: '涂层全刷花了' },
      ],
    },
    hook_3s: {
      time_range: '0.0-3.0s',
      visual_hook: '特写烧焦锅底，钢丝球一刷掉漆',
      copy_hook: '别再用钢丝球刷锅了！',
      hook_type: '痛点',
      strength_score: 9,
    },
    plot_beats: [
      { role: '立靶子', time_range: '0.0-5.0s', emotion: '焦虑', intensity: 8, copy: '钢丝球毁锅', visual: '刷锅特写' },
      { role: '假解决', time_range: '5.0-12.0s', emotion: '期待', intensity: 5, copy: '换成普通海绵', visual: '海绵擦不动' },
      { role: '真问题', time_range: '12.0-22.0s', emotion: '心疼', intensity: 9, copy: '涂层全花了', visual: '锅底划痕' },
      { role: '落点', time_range: '22.0-30.0s', emotion: '释然', intensity: 6, copy: '一喷一擦就干净', visual: '洁净如新' },
    ],
    product_pitch: {
      first_appear_sec: 14,
      fabe: { F: '植物酶配方', A: '不伤涂层', B: '省力护锅', E: '现场擦拭对比' },
      is_cause_of_twist: true,
    },
    closing_copy: {
      price_anchor: '一杯奶茶钱',
      urgency: '今天拍一发三',
      cta: '点下方小黄车',
      compliance_risks: [],
    },
    remix_brief: '痛点钩子 + 四拍反转 + 演示证据 + 拍一发三逼单',
  };
}

function sampleRemixJson() {
  return {
    title: '白衬衫领口发黄别扔',
    logline: '宝妈用对方法轻松救回发黄白衬衫',
    total_duration_sec: 30,
    beats: [
      { role: '立靶子', time_range: '0.0-5.0s', visual: '发黄领口特写', voiceover: '领口发黄别再用漂白水！', product_integration: '无' },
      { role: '假解决', time_range: '5.0-12.0s', visual: '用力搓洗', voiceover: '搓了半天还是黄', product_integration: '无' },
      { role: '真问题', time_range: '12.0-22.0s', visual: '喷上衣物去黄剂', voiceover: '试试这个活性氧去黄剂', product_integration: '真问题中登场并演示' },
      { role: '落点', time_range: '22.0-30.0s', visual: '晾晒后洁白如新', voiceover: '一杯奶茶钱，拍一发三，点下方链接', product_integration: '价格锚点 + 证据展示' },
    ],
    closing: { price_anchor: '一杯奶茶钱', urgency: '今天拍一发三', cta: '点下方链接' },
    compliance_notes: ['避免使用“最白”“百分百去黄”等绝对化用语'],
  };
}

function testExtractJson() {
  console.log('\n[1] extractJson()');
  check('pure JSON object', () => {
    assert.deepEqual(extractJson('{"a": 1, "b": [true, null]}'), { a: 1, b: [true, null] });
  });
  check('pure JSON array', () => {
    assert.deepEqual(extractJson('[1, 2, 3]'), [1, 2, 3]);
  });
  check('```json fenced block', () => {
    const raw = '```json\n{\n  "title": "测试",\n  "ok": true\n}\n```';
    assert.deepEqual(extractJson(raw), { title: '测试', ok: true });
  });
  check('plain ``` fenced block without language tag', () => {
    assert.deepEqual(extractJson('```\n{"x": "y"}\n```'), { x: 'y' });
  });
  check('prose before and after fenced block', () => {
    const raw = '好的，以下是拆解结果：\n```json\n{"score": 9}\n```\n希望对你有帮助！';
    assert.deepEqual(extractJson(raw), { score: 9 });
  });
  check('raw JSON surrounded by prose and malformed braces', () => {
    const raw = '分析思路：原片用了 {冲突} 开场，不是合法JSON。\n最终输出：{"title": "有效", "beats": [{"role": "落点"}]} 完毕。';
    assert.deepEqual(extractJson(raw), { title: '有效', beats: [{ role: '落点' }] });
  });
  check('<think> reasoning block stripped', () => {
    const raw = '<think>让我想想 { "fake": 1 } 该怎么写...</think>\n{"real": 2}';
    assert.deepEqual(extractJson(raw), { real: 2 });
  });
  check('stray closing </think> tag handled', () => {
    assert.deepEqual(extractJson('reasoning without open tag</think>\n{"ok": true}'), { ok: true });
  });
  check('braces and escaped quotes inside JSON strings', () => {
    const raw = '前缀 {"copy": "用 {变量} 和 \\"引号\\" 测试", "nested": {"a": [1, {"b": "}"}]}} 后缀';
    assert.deepEqual(extractJson(raw), { copy: '用 {变量} 和 "引号" 测试', nested: { a: [1, { b: '}' }] } });
  });
  check('BOM + whitespace tolerated', () => {
    assert.deepEqual(extractJson('\uFEFF  \n{"bom": true}\n '), { bom: true });
  });
  check('invalid JSON throws descriptive error', () => {
    assert.throws(() => extractJson('抱歉，我无法分析这个视频。'), /extractJson: no valid JSON/);
    assert.throws(() => extractJson('{"broken": }'), /extractJson: no valid JSON/);
    assert.throws(() => extractJson(''), /empty or non-string/);
    assert.throws(() => extractJson(null), /empty or non-string/);
  });
}

function testSampleFrames() {
  console.log('\n[2] sampleFrames()');
  check('keeps all frames when <= 8 and sorts by time_sec', () => {
    const frames = [
      { time_sec: 4, path: '/tmp/4.jpg' },
      { time_sec: 0, path: '/tmp/0.jpg' },
      { time_sec: 2, path: '/tmp/2.jpg' },
    ];
    assert.deepEqual(sampleFrames(frames).map((f) => f.time_sec), [0, 2, 4]);
  });
  check('evenly samples 8 frames out of 20 including first and last', () => {
    const frames = Array.from({ length: 20 }, (_, i) => ({ time_sec: i, path: `/tmp/${i}.jpg` }));
    const sampled = sampleFrames(frames, 8);
    assert.equal(sampled.length, 8);
    assert.deepEqual(sampled.map((f) => f.time_sec), [0, 3, 5, 8, 11, 14, 16, 19]);
  });
  check('handles empty / invalid input', () => {
    assert.deepEqual(sampleFrames([]), []);
    assert.deepEqual(sampleFrames(null), []);
  });
}

/** 造一条「3 分钟口播 + 片尾逼单」的转录，模拟真实爆款的长尾结构。 */
function makeLongTranscript({ segments = 96, duration = 190 } = {}) {
  const rows = [];
  for (let i = 0; i < segments; i += 1) {
    const start = (duration / segments) * i;
    const end = (duration / segments) * (i + 1);
    rows.push({
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      text: i === segments - 1 ? '买三支试试' : `第${i}句口播`,
    });
  }
  return rows;
}

function testClosingCopy() {
  console.log('\n[3] closing_copy 末段专项抽取');
  const transcript = makeLongTranscript();

  check('selectClosingTail keeps the last 25% of a long video', () => {
    const tail = selectClosingTail(transcript, 190);
    assert.ok(tail.length > 0, 'expected a non-empty tail');
    assert.ok(tail.length < transcript.length, 'tail must be shorter than the whole transcript');
    const last = tail[tail.length - 1];
    assert.equal(last.text, '买三支试试');
    assert.ok(last.end >= 190 * 0.75, 'tail must reach back to the 75% mark');
  });

  check('selectClosingTail covers at least the last 20s of a short video', () => {
    const short = makeLongTranscript({ segments: 12, duration: 30 });
    const tail = selectClosingTail(short, 30);
    const first = tail[0];
    assert.ok(first.start <= 30 - 20 + 0.01, `expected the tail to start by 10s, got ${first.start}`);
    assert.equal(tail[tail.length - 1].text, '买三支试试');
  });

  check('selectClosingTail falls back to the last lines when the window is too thin', () => {
    const sparse = [
      { start: 0, end: 2, text: '开头' },
      { start: 180, end: 182, text: '很后面' },
    ];
    const tail = selectClosingTail(sparse, 190);
    assert.ok(tail.length >= 1);
    assert.equal(tail[tail.length - 1].text, '很后面');
  });

  check('selectClosingTail caps the window at maxLines', () => {
    const tail = selectClosingTail(transcript, 190, { maxLines: 5 });
    assert.equal(tail.length, 5);
    assert.equal(tail[4].text, '买三支试试');
  });

  check('formatClosingTail reports the window bounds and the tail lines', () => {
    const tail = formatClosingTail(transcript, 190);
    assert.ok(tail.lines > 0);
    assert.ok(tail.endSec > tail.startSec);
    assert.match(tail.text, /买三支试试/);
    assert.match(tail.text, /\[\d+\.\d+-\d+\.\d+s\]/);
  });

  check('formatClosingTail degrades honestly on an empty transcript', () => {
    const tail = formatClosingTail([], 190);
    assert.equal(tail.lines, 0);
    assert.match(tail.text, /片尾没有口播转录/);
  });

  check('the main prompt sampling drops the closing line the tail call keeps', () => {
    // 这就是线上抽不出来的根因：均匀抽样后片尾被漏掉。
    const sampled = formatTranscriptSampled(transcript);
    assert.equal(sampled.split('\n').length, 30);
    assert.ok(!sampled.includes('买三支试试'), 'sampling should drop the closing line');
    assert.ok(formatClosingTail(transcript, 190).text.includes('买三支试试'));
  });

  check('selectTailVisualNotes keeps a vision batch that covers the window', () => {
    const notes = [
      '[11.90s、35.71s、59.52s、83.33s] 构图: 特写 | 字幕: 无',
      '[107.14s、130.95s、154.76s、178.57s] 构图: 手持牙膏 | 字幕: 买三支试试',
    ];
    const kept = selectTailVisualNotes(notes.join('\n'), 142);
    assert.ok(!kept.includes('83.33s'), 'early batch must be dropped');
    assert.ok(kept.includes('买三支试试'), 'the batch covering the tail must be kept');
    // 数组输入同样可用
    assert.equal(selectTailVisualNotes(notes, 142), kept);
  });

  check('parseClosingJson repairs a truncated reply instead of losing it', () => {
    const repaired = parseClosingJson('{"price_anchor": "一杯奶茶钱", "urgency": "今天拍一发三", "cta": "买三支试');
    assert.ok(repaired, 'expected a repaired object');
    assert.equal(repaired.price_anchor, '一杯奶茶钱');
    assert.equal(repaired.urgency, '今天拍一发三');
  });

  check('parseClosingJson salvages fields out of a reply it cannot parse', () => {
    // 模型把对象包成数组：extractJson 会返回数组，repair 也救不回来。
    const wrapped = parseClosingJson('[{"price_anchor": "买三支试试", "urgency": "", "cta": ""}]');
    assert.ok(wrapped, 'expected the wrapped object to be recovered');
    assert.equal(wrapped.price_anchor, '买三支试试');

    // 完全坏掉的 JSON：字段值还在文本里，按 key 抢救出来。
    const broken = parseClosingJson('{price_anchor: "买三支试试", cta: "点下方小黄车"');
    assert.ok(broken, 'expected salvaged fields');
    assert.equal(broken.price_anchor, '买三支试试');
    assert.equal(broken.cta, '点下方小黄车');
    assert.equal(broken.urgency, '');
  });

  check('parseClosingJson gives up honestly on output with no closing fields', () => {
    assert.equal(parseClosingJson('抱歉，我无法分析这个视频。'), undefined);
    assert.equal(parseClosingJson(''), undefined);
  });

  check('normalizeClosingCopy caps field length and risk count', () => {
    const normalized = normalizeClosingCopy({
      price_anchor: '价'.repeat(80),
      urgency: '今天拍一发三',
      cta: '点下方小黄车',
      compliance_risks: ['a', 'b', 'c', 'd', 'e', 'f'],
    });
    assert.equal(normalized.price_anchor.length, 41, 'expected a 40-char cap plus the ellipsis');
    assert.equal(normalized.compliance_risks.length, 4);
    assert.deepEqual(Object.keys(normalized).sort(), ['compliance_risks', 'cta', 'price_anchor', 'urgency']);
  });

  // 2026-12-19 真实批量回归：模型会把片尾的普通台词当逼单话术
  // （真实样本：「对要带电脑过来。然后第四」被当成 price_anchor）。
  check('filterClosingBySignal drops closing fields without pitch signals', () => {
    const normalized = filterClosingBySignal({
      price_anchor: '对要带电脑过来。然后第四',
      urgency: '他特别的认真',
      cta: '我们下期再见',
      compliance_risks: [],
    });
    assert.equal(normalized.price_anchor, '', 'plain dialogue must not survive as a price anchor');
    assert.equal(normalized.urgency, '', 'plain dialogue must not survive as urgency');
    assert.equal(normalized.cta, '', 'plain dialogue must not survive as a CTA');
  });

  check('filterClosingBySignal keeps real pitch lines that carry signals', () => {
    const normalized = filterClosingBySignal({
      price_anchor: '买三支试试',
      urgency: '最后一百单',
      cta: '点下方小黄车',
      compliance_risks: ['功效夸大'],
    });
    assert.equal(normalized.price_anchor, '买三支试试');
    assert.equal(normalized.urgency, '最后一百单');
    assert.equal(normalized.cta, '点下方小黄车');
    assert.deepEqual(normalized.compliance_risks, ['功效夸大']);
  });

  check('mergeClosingCopy lets the tail call win but keeps main-only fields', () => {
    const merged = mergeClosingCopy(
      { price_anchor: '主调用价格锚', urgency: '', cta: '主调用CTA', compliance_risks: ['主风险'] },
      { price_anchor: '片尾买三支试试', urgency: '最后一百单', cta: '', compliance_risks: ['片尾风险'] },
    );
    assert.equal(merged.price_anchor, '片尾买三支试试');
    assert.equal(merged.urgency, '最后一百单');
    assert.equal(merged.cta, '主调用CTA', 'an empty tail field must fall back to the main call');
    assert.ok(merged.compliance_risks.includes('片尾风险'));
    assert.ok(merged.compliance_risks.includes('主风险'));
  });

  check('mergeClosingCopy falls back to the main call when the tail call produced nothing', () => {
    const main = { price_anchor: '一杯奶茶钱', urgency: '', cta: '点下方小黄车', compliance_risks: [] };
    assert.deepEqual(mergeClosingCopy(main, null), {
      price_anchor: '一杯奶茶钱',
      urgency: '',
      cta: '点下方小黄车',
      compliance_risks: [],
    });
    assert.deepEqual(mergeClosingCopy(main, { price_anchor: '', urgency: '', cta: '', compliance_risks: [] }), {
      price_anchor: '一杯奶茶钱',
      urgency: '',
      cta: '点下方小黄车',
      compliance_risks: [],
    });
  });

  check('mergeClosingCopy never invents content that neither call found', () => {
    const merged = mergeClosingCopy(
      { price_anchor: '', urgency: '', cta: '', compliance_risks: [] },
      { price_anchor: '', urgency: '', cta: '', compliance_risks: [] },
    );
    assert.deepEqual(merged, { price_anchor: '', urgency: '', cta: '', compliance_risks: [] });
  });
}

async function createFrameFixtures(dir, count = 10) {
  await fsp.mkdir(dir, { recursive: true });
  const frames = [];
  // Minimal valid JPEG header bytes (content is irrelevant for mocked Ollama).
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00, 0xff, 0xd9]);
  for (let i = 0; i < count; i += 1) {
    const file = path.join(dir, `frame_${String(i).padStart(2, '0')}.jpg`);
    await fsp.writeFile(file, jpegBytes);
    frames.push({ time_sec: i * 3, path: file });
  }
  return frames;
}

function sampleManifest(frames) {
  return {
    ok: true,
    title: '厨房油污别再用钢丝球',
    platform: 'douyin',
    duration_sec: 30,
    video_path: '/tmp/mock-video.mp4',
    transcript: [
      { start: 0, end: 3, text: '别再用钢丝球刷锅了！' },
      { start: 3.2, end: 6, text: '涂层全刷花了' },
    ],
    frames,
  };
}

async function startMockOllama(handler) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/generate') {
      res.writeHead(404).end('not found');
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    try {
      const result = await handler(body);
      if (result && typeof result === 'object' && 'status' in result) {
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, response: String(result), done: true }));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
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

async function testAnalyzeAndRemixMock() {
  console.log('\n[4] analyzeVideo() + remixScript() with mock media & mock Ollama');
  const fixtureDir = path.join(WORK_DIR, 'unit-frames');
  const frames = await createFrameFixtures(fixtureDir, 10);
  const workRoot = path.join(WORK_DIR, 'unit-work');
  const calls = [];
  const TEXT_MODEL = 'mock-text-model';
  let failAllText = false;

  const mock = await startMockOllama((body) => {
    calls.push(body);
    if (body.images?.length) {
      return body.images
        .map((_, i) => `[${i * 3}.00s] 构图: 特写 | 动作: 刷锅 | 字幕: 别用钢丝球 | 商品: 无商品`)
        .join('\n');
    }
    if (failAllText) return '抱歉，没有 JSON。';
    if (body.prompt.includes('二创带货短视频剧本')) {
      return `以下是二创剧本：\n${JSON.stringify(sampleRemixJson())}`;
    }
    if (body.model === TEXT_MODEL) {
      // analyzeHook3s 会先用文本模型跑一次；这里只对主拆解 prompt 模拟首次失败并重试
      if (body.prompt.includes('爆款拆解专家。请结合')) {
        const mainCalls = calls.filter((c) => c.model === TEXT_MODEL && c.prompt.includes('爆款拆解专家。请结合'));
        if (mainCalls.length === 1) return '这不是合法 JSON，第一次故意失败';
      }
      return `\`\`\`json\n${JSON.stringify(sampleAnalysisJson())}\n\`\`\``;
    }
    return JSON.stringify(sampleAnalysisJson());
  });

  try {
    await checkAsync('analyzeVideo batches 10 frames into 2x4 vision calls and retries invalid JSON once', async () => {
      calls.length = 0;
      const analysis = await analyzeVideo(
        { input: 'https://example.com/viral.mp4', workRoot },
        {
          ollamaUrl: mock.url,
          textModel: TEXT_MODEL,
          runMedia: async ({ workDir }) => {
            await fsp.writeFile(path.join(workDir, 'manifest.json'), JSON.stringify(sampleManifest(frames)));
          },
        },
      );

      const visionCalls = calls.filter((c) => c.images?.length);
      const mainCalls = calls.filter((c) => c.model === TEXT_MODEL && c.prompt.includes('爆款拆解专家。请结合'));
      assert.equal(visionCalls.length, 2, 'expected 2 vision batches');
      assert.equal(visionCalls[0].images.length, 4);
      assert.equal(visionCalls[1].images.length, 4);
      assert.equal(visionCalls[0].model, DEFAULT_VISION_MODEL);
      assert.equal(visionCalls[0].stream, false);
      assert.match(visionCalls[0].prompt, /0\.00s、3\.00s、9\.00s、12\.00s/);
      assert.match(visionCalls[1].prompt, /15\.00s、18\.00s、24\.00s、27\.00s/);
      assert.equal(mainCalls.length, 2, 'expected one retry on invalid JSON');
      assert.match(mainCalls[0].prompt, /\[0\.00-3\.00s\] 别再用钢丝球刷锅了！/);
      assert.match(mainCalls[1].prompt, /上次输出不是合法 JSON/);

      assert.equal(analysis.video_meta.title, '厨房油污别再用钢丝球');
      assert.equal(analysis.video_meta.platform, 'douyin');
      assert.equal(analysis.video_meta.url, 'https://example.com/viral.mp4');
      assert.equal(analysis.video_meta.duration_sec, 30);
      assert.equal(analysis.video_meta.transcript.length, 2);
      assert.equal(analysis.hook_3s.hook_type, '痛点');
      assert.deepEqual(analysis.plot_beats.map((b) => b.role), ['立靶子', '假解决', '真问题', '落点']);
      assert.deepEqual(Object.keys(analysis.product_pitch.fabe), ['F', 'A', 'B', 'E']);
      assert.equal(analysis.product_pitch.is_cause_of_twist, true);
      assert.deepEqual(analysis.closing_copy.compliance_risks, []);

      const leftover = await fsp.readdir(workRoot);
      assert.deepEqual(leftover, [], 'temporary workDir should be cleaned up');
    });

    await checkAsync('analyzeVideo threads share-text sourceText into the analysis prompt', async () => {
      calls.length = 0;
      const shared = '刷完牙千万别漱口！#源文案测试标签TESTONLY #牙齿美白';
      await analyzeVideo(
        { input: 'https://example.com/viral.mp4', workRoot, sourceText: shared },
        {
          ollamaUrl: mock.url,
          textModel: TEXT_MODEL,
          runMedia: async ({ workDir, sourceText }) => {
            await fsp.writeFile(
              path.join(workDir, 'manifest.json'),
              JSON.stringify({ ...sampleManifest(frames), sourceText }),
            );
          },
        },
      );
      let mainCalls = calls.filter((c) => c.model === TEXT_MODEL && c.prompt.includes('爆款拆解专家。请结合'));
      assert.ok(mainCalls.length >= 1, 'expected the main analysis prompt');
      assert.match(mainCalls[0].prompt, /【原始文案/);
      assert.match(mainCalls[0].prompt, /#源文案测试标签TESTONLY/);

      // 不传 sourceText：字段缺席，prompt 里是「（无）」，缺省行为不变
      calls.length = 0;
      await analyzeVideo(
        { input: 'https://example.com/viral.mp4', workRoot },
        {
          ollamaUrl: mock.url,
          textModel: TEXT_MODEL,
          runMedia: async ({ workDir }) => {
            await fsp.writeFile(path.join(workDir, 'manifest.json'), JSON.stringify(sampleManifest(frames)));
          },
        },
      );
      mainCalls = calls.filter((c) => c.model === TEXT_MODEL && c.prompt.includes('爆款拆解专家。请结合'));
      assert.ok(mainCalls.length >= 1);
      assert.match(mainCalls[0].prompt, /（无）/);
      assert.doesNotMatch(mainCalls[0].prompt, /#源文案测试标签TESTONLY/);
    });

    await checkAsync('analyzeVideo falls back to vision model when text model HTTP fails', async () => {
      calls.length = 0;
      const fallbackMock = await startMockOllama((body) => {
        calls.push(body);
        if (body.images?.length) return '[0.00s] 画面描述';
        if (body.model === TEXT_MODEL) {
          return { status: 410, body: { error: 'model retired' } };
        }
        return JSON.stringify(sampleAnalysisJson());
      });
      try {
        const analysis = await analyzeVideo(
          { input: 'https://example.com/viral.mp4', workRoot },
          {
            ollamaUrl: fallbackMock.url,
            textModel: TEXT_MODEL,
            runMedia: async ({ workDir }) => {
              await fsp.writeFile(path.join(workDir, 'manifest.json'), JSON.stringify(sampleManifest(frames)));
            },
          },
        );
        assert.equal(analysis.hook_3s.strength_score, 9);
        assert.ok(calls.some((c) => c.model === DEFAULT_VISION_MODEL && c.prompt.includes('爆款拆解')));
      } finally {
        await fallbackMock.close();
      }
    });

    await checkAsync('analyzeVideo throws after exhausting JSON retries on all models', async () => {
      failAllText = true;
      await assert.rejects(
        analyzeVideo(
          { input: 'https://example.com/viral.mp4', workRoot },
          {
            ollamaUrl: mock.url,
            textModel: TEXT_MODEL,
            runMedia: async ({ workDir }) => {
              await fsp.writeFile(path.join(workDir, 'manifest.json'), JSON.stringify(sampleManifest(frames)));
            },
          },
        ),
        /llm_json_failed/,
      );
      failAllText = false;
    });

    await checkAsync('analyzeVideo validates input and surfaces media errors clearly', async () => {
      await assert.rejects(analyzeVideo({ input: '  ' }), /input_required/);
      await assert.rejects(
        analyzeVideo(
          { input: 'https://example.com/bad.mp4', workRoot },
          { runMedia: async () => { throw new Error('trend_media_failed (exit 1): download failed'); } },
        ),
        /download failed/,
      );
    });

    await checkAsync('remixScript generates four-beat remix for new product card', async () => {
      calls.length = 0;
      const analysis = sampleAnalysisJson();
      const product = {
        name: '活性氧衣物去黄剂',
        audience: '有娃家庭与白衣爱好者',
        feature: '活性氧微粒配方',
        advantage: '免搓洗、不伤衣料纤维',
        benefit: '发黄领口浸泡即净，省时省力',
        evidence: '现场浸泡前后对比',
        price_anchor: '一杯奶茶钱 19.9 元拍一发三',
      };
      const remix = await remixScript({ analysis, product }, { ollamaUrl: mock.url });
      const remixCall = calls.find((c) => c.prompt.includes('二创带货短视频剧本'));
      assert.ok(remixCall, 'expected remix LLM call');
      assert.match(remixCall.prompt, /活性氧衣物去黄剂/);
      assert.match(remixCall.prompt, /一杯奶茶钱 19\.9 元拍一发三/);
      assert.match(remixCall.prompt, /立靶子 → 假解决 → 真问题 → 落点/);
      assert.equal(remix.title, '白衬衫领口发黄别扔');
      // 总时长按**新台词字数**估（不是照抄原片时长）—— 25 秒的新脚本不该被拖成 3 分钟
      assert.ok(remix.total_duration_sec > 0 && remix.total_duration_sec < 30, `总时长不合理: ${remix.total_duration_sec}`);
      // 四拍时间轴必须首尾相接覆盖全片
      const ranges = remix.beats.map((b) => b.time_range.match(/([\d.]+)-([\d.]+)/)).filter(Boolean);
      assert.equal(ranges.length, 4, '每拍都要有时间轴');
      assert.ok(Math.abs(Number(ranges[0][1])) < 0.01, '第一拍必须从 0 开始');
      for (let i = 1; i < ranges.length; i += 1) {
        assert.ok(Math.abs(Number(ranges[i][1]) - Number(ranges[i - 1][2])) < 0.01, `第 ${i + 1} 拍没有接上上一拍`);
      }
      assert.deepEqual(remix.beats.map((b) => b.role), ['立靶子', '假解决', '真问题', '落点']);
      assert.equal(remix.closing.price_anchor, '一杯奶茶钱');
      assert.equal(remix.compliance_notes.length, 1);
    });

    await checkAsync('remixScript validates analysis and product inputs', async () => {
      await assert.rejects(remixScript({ analysis: null, product: { name: 'x' } }), /analysis_required/);
      await assert.rejects(remixScript({ analysis: sampleAnalysisJson(), product: {} }), /product_required/);
    });
  } finally {
    await mock.close();
  }
}

/**
 * 末段专项调用在 analyzeVideo() 里的接线行为：
 * 成功则覆盖主调用的 closing_copy，失败则回落主调用，且主结果照常返回。
 */
async function testClosingCopyIntegration() {
  console.log('\n[5] analyzeVideo() 的 closing_copy 末段专项调用');
  const fixtureDir = path.join(WORK_DIR, 'closing-frames');
  const frames = await createFrameFixtures(fixtureDir, 8);
  const workRoot = path.join(WORK_DIR, 'closing-work');
  const TEXT_MODEL = 'mock-text-model';
  const longManifest = () => ({
    ...sampleManifest(frames),
    duration_sec: 190,
    transcript: makeLongTranscript(),
  });
  const runMedia = async ({ workDir }) => {
    await fsp.writeFile(path.join(workDir, 'manifest.json'), JSON.stringify(longManifest()));
  };

  await checkAsync('the tail call gets the closing transcript and overrides the main closing_copy', async () => {
    const calls = [];
    const mock = await startMockOllama((body) => {
      calls.push(body);
      if (body.images?.length) return '[0.00s] 构图: 手持牙膏 | 字幕: 买三支试试 | 商品: 有商品';
      if (body.prompt.includes('片尾逼单段')) {
        return JSON.stringify({
          price_anchor: '买三支试试',
          urgency: '今天拍一发三',
          cta: '点下方小黄车',
          compliance_risks: ['七天美白十倍属夸大功效'],
        });
      }
      if (body.model === TEXT_MODEL) return `\`\`\`json\n${JSON.stringify(sampleAnalysisJson())}\n\`\`\``;
      return JSON.stringify(sampleAnalysisJson());
    });
    try {
      const analysis = await analyzeVideo(
        { input: 'https://example.com/viral.mp4', workRoot },
        { ollamaUrl: mock.url, textModel: TEXT_MODEL, runMedia },
      );

      const closingCalls = calls.filter((c) => c.prompt.includes('片尾逼单段'));
      assert.equal(closingCalls.length, 1, 'expected exactly one dedicated closing call');
      assert.match(closingCalls[0].prompt, /买三支试试/, 'the closing prompt must carry the tail transcript');
      assert.ok(!closingCalls[0].prompt.includes('第0句口播'), 'the closing prompt must not carry the whole transcript');
      assert.equal(closingCalls[0].options.num_predict, 2048, 'the small call must use a tighter output cap');
      assert.equal(closingCalls[0].options.num_ctx, 16384);

      // 主调用的 closing_copy 是 sampleAnalysisJson() 里的「一杯奶茶钱」，
      // 末段小调用成功后必须以小调用为准。
      assert.equal(analysis.closing_copy.price_anchor, '买三支试试');
      assert.equal(analysis.closing_copy.urgency, '今天拍一发三');
      assert.equal(analysis.closing_copy.cta, '点下方小黄车');
      assert.deepEqual(analysis.closing_copy.compliance_risks, ['七天美白十倍属夸大功效']);
      assert.deepEqual(Object.keys(analysis.closing_copy).sort(), [
        'compliance_risks',
        'cta',
        'price_anchor',
        'urgency',
      ]);
    } finally {
      await mock.close();
    }
  });

  await checkAsync('a failing tail call falls back to the main closing_copy without sinking the analysis', async () => {
    const calls = [];
    const mock = await startMockOllama((body) => {
      calls.push(body);
      if (body.images?.length) return '[0.00s] 构图: 特写 | 字幕: 无 | 商品: 有商品';
      if (body.prompt.includes('片尾逼单段')) return '抱歉，这一段没有可用的 JSON。';
      if (body.model === TEXT_MODEL) return `\`\`\`json\n${JSON.stringify(sampleAnalysisJson())}\n\`\`\``;
      return JSON.stringify(sampleAnalysisJson());
    });
    try {
      const analysis = await analyzeVideo(
        { input: 'https://example.com/viral.mp4', workRoot },
        { ollamaUrl: mock.url, textModel: TEXT_MODEL, runMedia },
      );
      assert.ok(calls.some((c) => c.prompt.includes('片尾逼单段')), 'expected the dedicated closing call to run');
      // 主结果照常返回，closing_copy 回落到主调用的值
      assert.equal(analysis.closing_copy.price_anchor, '一杯奶茶钱');
      assert.equal(analysis.closing_copy.urgency, '今天拍一发三');
      assert.equal(analysis.closing_copy.cta, '点下方小黄车');
      assert.equal(analysis.hook_3s.hook_type, '痛点');
    } finally {
      await mock.close();
    }
  });

  await checkAsync('an all-empty tail reply does not fabricate a closing copy', async () => {
    const mock = await startMockOllama((body) => {
      if (body.images?.length) return '[0.00s] 构图: 特写 | 字幕: 无 | 商品: 无商品';
      if (body.prompt.includes('片尾逼单段')) {
        return JSON.stringify({ price_anchor: '', urgency: '', cta: '', compliance_risks: [] });
      }
      if (body.model === TEXT_MODEL) return `\`\`\`json\n${JSON.stringify(sampleAnalysisJson())}\n\`\`\``;
      return JSON.stringify(sampleAnalysisJson());
    });
    try {
      const analysis = await analyzeVideo(
        { input: 'https://example.com/viral.mp4', workRoot },
        { ollamaUrl: mock.url, textModel: TEXT_MODEL, runMedia },
      );
      // 小调用没有内容 -> 回落主调用，而不是凭空造一个
      assert.equal(analysis.closing_copy.price_anchor, '一杯奶茶钱');
    } finally {
      await mock.close();
    }
  });
}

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

async function writeMockMediaTools(dir, frames) {
  await fsp.mkdir(dir, { recursive: true });
  const fixture = sampleManifest(frames);
  await fsp.writeFile(path.join(dir, 'manifest-template.json'), JSON.stringify(fixture));

  // Used when .venv-trend/bin/python exists: real Python + mock media script.
  const pyScript = path.join(dir, 'mock_trend_media.py');
  await fsp.writeFile(
    pyScript,
    [
      'import json, os, shutil, sys',
      'args = sys.argv[1:]',
      'work_dir = args[args.index("--work-dir") + 1]',
      'fixture_dir = os.environ["MOCK_MEDIA_FIXTURE_DIR"]',
      'with open(os.path.join(fixture_dir, "manifest-template.json"), "r", encoding="utf-8") as f:',
      '    manifest = json.load(f)',
      'source_text = args[args.index("--source-text") + 1] if "--source-text" in args else ""',
      'os.makedirs(work_dir, exist_ok=True)',
      'for frame in manifest["frames"]:',
      '    dst = os.path.join(work_dir, os.path.basename(frame["path"]))',
      '    shutil.copyfile(frame["path"], dst)',
      '    frame["path"] = dst',
      'if source_text:',
      '    manifest["sourceText"] = source_text',
      'with open(os.path.join(work_dir, "manifest.json"), "w", encoding="utf-8") as f:',
      '    json.dump(manifest, f, ensure_ascii=False)',
      '',
    ].join('\n'),
  );

  // Used when .venv-trend is absent: fake python3 on PATH that passes the
  // `import faster_whisper` probe and writes manifest.json on media runs.
  const binDir = path.join(dir, 'bin');
  await fsp.mkdir(binDir, { recursive: true });
  const py3Shim = path.join(binDir, 'python3');
  await fsp.writeFile(
    py3Shim,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "-c") process.exit(0);',
      'const workDir = args[args.indexOf("--work-dir") + 1];',
      'const fixtureDir = process.env.MOCK_MEDIA_FIXTURE_DIR;',
      'const manifest = JSON.parse(fs.readFileSync(path.join(fixtureDir, "manifest-template.json"), "utf8"));',
      'const sourceText = args.includes("--source-text") ? args[args.indexOf("--source-text") + 1] : "";',
      'fs.mkdirSync(workDir, { recursive: true });',
      'for (const frame of manifest.frames) {',
      '  const dst = path.join(workDir, path.basename(frame.path));',
      '  fs.copyFileSync(frame.path, dst);',
      '  frame.path = dst;',
      '}',
      'if (sourceText) manifest.sourceText = sourceText;',
      'fs.writeFileSync(path.join(workDir, "manifest.json"), JSON.stringify(manifest));',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await fsp.chmod(py3Shim, 0o755);
  return { pyScript, binDir };
}

async function testRenderAgentHttp() {
  console.log('\n[6] render-agent.mjs HTTP integration (/health, /analyze, /remix)');
  const fixtureDir = path.join(WORK_DIR, 'http-frames');
  const frames = await createFrameFixtures(fixtureDir, 10);
  const { pyScript, binDir } = await writeMockMediaTools(path.join(WORK_DIR, 'http-tools'), frames);

  let failNext = false;
  const prompts = [];
  const mock = await startMockOllama((body) => {
    prompts.push(body.prompt);
    if (failNext) return { status: 500, body: { error: 'mock_ollama_down' } };
    if (body.images?.length) return '[0.00s] 构图: 特写 | 动作: 演示 | 字幕: 无 | 商品: 无商品';
    if (body.prompt.includes('二创带货短视频剧本')) {
      return `\`\`\`json\n${JSON.stringify(sampleRemixJson())}\n\`\`\``;
    }
    return JSON.stringify(sampleAnalysisJson());
  });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [AGENT_SCRIPT], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      RENDER_OUTPUT_ROOT: path.join(WORK_DIR, 'http-renders'),
      OLLAMA_BASE_URL: mock.url,
      TREND_WORK_ROOT: path.join(WORK_DIR, 'http-work'),
      TREND_MEDIA_SCRIPT: pyScript,
      MOCK_MEDIA_FIXTURE_DIR: path.join(WORK_DIR, 'http-frames'),
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await fsp.writeFile(
    path.join(WORK_DIR, 'http-frames', 'manifest-template.json'),
    JSON.stringify(sampleManifest(frames)),
  );

  let agentLog = '';
  child.stdout.on('data', (chunk) => { agentLog += chunk.toString(); });
  child.stderr.on('data', (chunk) => { agentLog += chunk.toString(); });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`agent start timeout:\n${agentLog}`)), 15000);
      child.stdout.on('data', (chunk) => {
        if (chunk.toString().includes('listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`agent exited early (${code}):\n${agentLog}`));
      });
    });

    await checkAsync('GET /health exposes trend config', async () => {
      const res = await requestJson(baseUrl, 'GET', '/health');
      assert.equal(res.status, 200);
      assert.equal(res.body.trend?.ollama, mock.url);
      assert.equal(res.body.trend?.mediaScript, 'scripts/trend_media.py');
    });

    await checkAsync('GET / lists /analyze and /remix endpoints', async () => {
      const res = await requestJson(baseUrl, 'GET', '/');
      assert.ok(res.body.endpoints.includes('POST /analyze'));
      assert.ok(res.body.endpoints.includes('POST /remix'));
    });

    await checkAsync('POST /analyze rejects empty url with 400', async () => {
      const res = await requestJson(baseUrl, 'POST', '/analyze', { url: '   ' });
      assert.equal(res.status, 400);
      assert.equal(res.body.ok, false);
      assert.match(res.body.error, /url_required/);
    });

    let analysis;
    await checkAsync('POST /analyze runs full media -> vision -> LLM pipeline', async () => {
      const res = await requestJson(baseUrl, 'POST', '/analyze', { url: 'https://example.com/viral.mp4' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
      analysis = res.body.analysis;
      assert.equal(analysis.video_meta.platform, 'douyin');
      assert.equal(analysis.plot_beats.length, 4);
      assert.equal(analysis.hook_3s.hook_type, '痛点');
    });

    await checkAsync('POST /analyze forwards share-text sourceText into the LLM prompt', async () => {
      prompts.length = 0;
      const res = await requestJson(baseUrl, 'POST', '/analyze', {
        url: 'https://example.com/viral.mp4',
        sourceText: '刷完牙千万别漱口！#源文案测试标签TESTONLY',
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
      const main = prompts.find((p) => p.includes('爆款拆解专家。请结合'));
      assert.ok(main, 'expected the main analysis prompt to be sent');
      assert.match(main, /#源文案测试标签TESTONLY/);
    });

    await checkAsync('POST /remix validates missing product with 400', async () => {
      const res = await requestJson(baseUrl, 'POST', '/remix', { analysis });
      assert.equal(res.status, 400);
      assert.equal(res.body.ok, false);
      assert.match(res.body.error, /analysis_and_product_required/);
    });

    await checkAsync('POST /remix returns remix script for product card', async () => {
      const res = await requestJson(baseUrl, 'POST', '/remix', {
        analysis,
        product: { name: '活性氧衣物去黄剂', audience: '宝妈', feature: '活性氧', benefit: '去黄不伤衣' },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.remix.beats.length, 4);
      assert.equal(res.body.remix.closing.cta, '点下方链接');
    });

    await checkAsync('POST /analyze returns 500 + { ok: false, error } on pipeline failure', async () => {
      failNext = true;
      const res = await requestJson(baseUrl, 'POST', '/analyze', { url: 'https://example.com/viral.mp4' });
      assert.equal(res.status, 500);
      assert.equal(res.body.ok, false);
      assert.match(res.body.error, /mock_ollama_down/);
      failNext = false;
    });
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.on('exit', resolve);
      setTimeout(resolve, 3000);
    });
    await mock.close();
  }
}

async function runLive() {
  if (!LIVE_INPUT || LIVE_INPUT.startsWith('--')) {
    console.error('Usage: node scripts/trend-selftest.mjs --live <video-url-or-local-path>');
    process.exit(2);
  }
  console.log(`\n[live] analyzeVideo(${LIVE_INPUT})`);
  const analysis = await analyzeVideo(
    { input: LIVE_INPUT, workRoot: path.join(WORK_DIR, 'live-work') },
    { logger: (msg) => console.log(`  [log] ${msg}`) },
  );
  console.log(JSON.stringify(analysis, null, 2));

  console.log('\n[live] remixScript()');
  const remix = await remixScript(
    {
      analysis,
      product: {
        name: '活性氧衣物去黄剂',
        audience: '有娃家庭',
        feature: '活性氧微粒配方',
        advantage: '免搓洗、不伤衣料',
        benefit: '发黄衣物浸泡即净',
        evidence: '现场浸泡对比',
        price_anchor: '19.9 元拍一发三',
      },
    },
    { logger: (msg) => console.log(`  [log] ${msg}`) },
  );
  console.log(JSON.stringify(remix, null, 2));
}

async function main() {
  console.log('trend pipeline selftest');
  await fsp.rm(WORK_DIR, { recursive: true, force: true });
  await fsp.mkdir(WORK_DIR, { recursive: true });

  if (LIVE) {
    await runLive();
    return;
  }

  try {
    testExtractJson();
    testSampleFrames();
    testClosingCopy();
    await testAnalyzeAndRemixMock();
    await testClosingCopyIntegration();
    await testRenderAgentHttp();
  } finally {
    await fsp.rm(WORK_DIR, { recursive: true, force: true }).catch(() => {});
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('\nAll trend pipeline selftests passed.');
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
