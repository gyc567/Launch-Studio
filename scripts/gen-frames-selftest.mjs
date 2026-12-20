#!/usr/bin/env node
/**
 * 出图 provider（comfy 本机 / jimeng 即梦）自测。
 *
 *   node scripts/gen-frames-selftest.mjs
 *
 * ⚠️ 全程用**假 CLI**（scripts/jimeng_mock_cli.py，靠 PATH 覆盖）跑，
 *    **不连真即梦、不花任何积分**；comfy 侧也用假 gen_local_frames.py 顶上，
 *    不去打扰本机 ComfyUI。
 *
 * 覆盖：
 *   1. provider 解析：默认 comfy、TREND_IMAGE_PROVIDER 能切 jimeng、非法值直接报错
 *   2. comfy provider：委托 scripts/gen_local_frames.py，参数原样透传（本机行为不变）
 *   3. 即梦 provider：**没有 --approved → 退出码非 0，且一个 generate 都没提交**
 *   4. 即梦 provider：报价按镜汇总、总价正确出现在输出里
 *   5. 即梦 provider：--approved <hash> → mock 收到 create/run(/result) 序列，帧落成 <id>.png
 *   6. 即梦 provider：hash 对不上（清单变了）→ 拒绝出图，一分钱不花
 *   7. 即梦 provider：某一镜失败 → 明确报错退出，**不产出残缺的 frames 目录**
 *   8. 批准 hash 用户自己可复算（plan.json → sha256 前 16 位）
 *   9. 产出的帧能被 scripts/make_sample_from_frames.py 的 load_frames 认出来
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const GEN_FRAMES = path.join(HERE, 'gen_frames.py');
const MOCK_CLI = path.join(HERE, 'jimeng_mock_cli.py');
const WORK_DIR = process.env.TREND_FRAMES_SELFTEST_DIR || path.join(os.tmpdir(), 'gen-frames-selftest');
const MOCK_BIN_DIR = path.join(WORK_DIR, 'bin');
const MOCK_LOG = path.join(WORK_DIR, 'mock.log');
const FIXTURE_SHOTLIST = path.join(WORK_DIR, 'shotlist.json');
const COMFY_FIXTURE = path.join(WORK_DIR, 'comfy-fixture');

// 1×1 像素 PNG（假 comfy 驱动和假即梦 CLI 都用它）——现算，不塞二进制字面量
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function makePng1x1() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // 宽
  ihdr.writeUInt32BE(1, 4); // 高
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type = RGB
  const idat = deflateSync(Buffer.from([0, 255, 255, 255]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_1PX = makePng1x1();

const failures = [];

async function checkAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.log(`  ✗ ${name} — ${error.message}`);
    failures.push(`${name}: ${error.message}`);
  }
}

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd || REPO,
      env: { ...process.env, ...(options.env || {}) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** 跑 scripts/gen_frames.py（provider 层入口）。 */
function runGenFrames(args, env = {}) {
  return run('python3', [GEN_FRAMES, ...args], { env });
}

/** 读假即梦 CLI 的调用日志，返回每次调用的 argv 数组。 */
function readMockCalls() {
  if (!fs.existsSync(MOCK_LOG)) return [];
  return fs
    .readFileSync(MOCK_LOG, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line).argv);
}

/** 假即梦 CLI 的调用（去掉 -j/--full 这些噪音）。 */
function mockCalls(kind) {
  return readMockCalls()
    .map((argv) => argv.filter((item) => item !== '-j' && item !== '--full'))
    .filter((argv) => argv[0] === kind);
}

function mockNodeCalls() {
  return readMockCalls()
    .map((argv) => argv.filter((item) => item !== '-j' && item !== '--full'))
    .filter((argv) => argv[0] === 'node');
}

/** Python 侧的规范化 JSON（对齐 json.dumps(sort_keys=True, separators=(',',':'))）。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 批准 hash 的复算口径（用户自己也能算）。 */
function planHash(manifest) {
  return createHash('sha256').update(canonicalJson(manifest), 'utf8').digest('hex').slice(0, 16);
}

function pickHash(stdout) {
  const match = stdout.match(/APPROVAL-HASH\s+([0-9a-f]{16})/);
  assert.ok(match, `输出里没有 APPROVAL-HASH：\n${stdout}`);
  return match[1];
}

async function setupFixtures() {
  await fsp.mkdir(MOCK_BIN_DIR, { recursive: true });
  const wrapper = path.join(MOCK_BIN_DIR, 'jimeng-novel');
  await fsp.writeFile(wrapper, `#!/bin/sh\nexec python3 "${MOCK_CLI}" "$@"\n`, 'utf8');
  await fsp.chmod(wrapper, 0o755);

  await fsp.writeFile(
    FIXTURE_SHOTLIST,
    JSON.stringify(
      {
        title: '自测片',
        style: '电影感实拍短剧：夜雨都市',
        negative: '文字、字幕、水印',
        shots: [
          { id: 'S01', start: '0.00', end: '2.00', prompt: '雨夜大远景', scene: '建立镜头' },
          { id: 'S02', start: '2.00', end: '4.00', prompt: '送餐员急刹', negative: '多只手' },
          { id: 'S03', start: '4.00', end: '6.00', prompt: '手表特写' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // 假 comfy 布局：真 gen_frames.py + 假 gen_local_frames.py（只记参数、造假帧）
  const scriptsDir = path.join(COMFY_FIXTURE, 'scripts');
  await fsp.mkdir(scriptsDir, { recursive: true });
  await fsp.copyFile(GEN_FRAMES, path.join(scriptsDir, 'gen_frames.py'));
  await fsp.writeFile(
    path.join(scriptsDir, 'gen_local_frames.py'),
    [
      '#!/usr/bin/env python3',
      '"""假的 gen_local_frames.py：只记录参数并造假帧（自测用，不碰 ComfyUI）。"""',
      'import json, os, sys',
      'from pathlib import Path',
      '',
      'argv = sys.argv[1:]',
      'Path(os.environ["FAKE_COMFY_ARGV"]).write_text(json.dumps(argv), encoding="utf-8")',
      'out = Path(argv[argv.index("--out") + 1])',
      'out.mkdir(parents=True, exist_ok=True)',
      'png = bytes.fromhex(',
      `    "${PNG_1PX.toString('hex')}"`,
      ')',
      'for shot_id in ("S01", "S02"):',
      '    (out / f"{shot_id}.png").write_bytes(png)',
      'print("fake comfy done")',
      '',
    ].join('\n'),
    'utf8',
  );
}

function jimengEnv(extra = {}) {
  return {
    PATH: `${MOCK_BIN_DIR}${path.delimiter}${process.env.PATH}`,
    JIMENG_MOCK_LOG: MOCK_LOG,
    ...extra,
  };
}

async function resetMockLog() {
  await fsp.rm(MOCK_LOG, { force: true });
}

// --------------------------------------------------------------------------- //

async function testProviderResolution() {
  console.log('\n[1] provider 解析');
  const framesDir = path.join(WORK_DIR, 'frames-provider');

  await checkAsync('TREND_IMAGE_PROVIDER=jimeng 能切到即梦 provider', async () => {
    await resetMockLog();
    const result = await runGenFrames(
      ['--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', path.join(WORK_DIR, 'canvas-provider'), '--plan'],
      jimengEnv({ TREND_IMAGE_PROVIDER: 'jimeng' }),
    );
    assert.equal(result.code, 0, `退出码 ${result.code}\n${result.stderr}`);
    assert.equal(mockCalls('credit').length >= 1, true, '应该走了即梦报价');
    assert.match(result.stdout, /APPROVAL-HASH\s+[0-9a-f]{16}/);
  });

  await checkAsync('--provider jimeng 覆盖环境变量', async () => {
    await resetMockLog();
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', path.join(WORK_DIR, 'canvas-provider'), '--plan'],
      jimengEnv({ TREND_IMAGE_PROVIDER: 'comfy' }),
    );
    assert.equal(result.code, 0, `退出码 ${result.code}\n${result.stderr}`);
    assert.equal(mockCalls('credit').length >= 1, true, '命令行 --provider 应该覆盖环境变量');
  });
}

async function testComfyProvider() {
  console.log('\n[2] comfy provider（默认路径，行为不变）');
  const framesDir = path.join(COMFY_FIXTURE, 'frames');
  const argvLog = path.join(COMFY_FIXTURE, 'argv.json');

  await checkAsync('默认 provider=comfy：委托 scripts/gen_local_frames.py', async () => {
    await fsp.rm(framesDir, { recursive: true, force: true });
    await fsp.rm(argvLog, { force: true });
    const result = await run('python3', [path.join(COMFY_FIXTURE, 'scripts', 'gen_frames.py'), '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--shots', 'S01,S02'], {
      env: { FAKE_COMFY_ARGV: argvLog, TREND_IMAGE_PROVIDER: '' },
    });
    assert.equal(result.code, 0, `退出码 ${result.code}\n${result.stdout}${result.stderr}`);
    assert.ok(fs.existsSync(argvLog), 'gen_local_frames.py 没有被调用');
    const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
    assert.deepEqual(argv, ['--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--shots', 'S01,S02']);
    assert.ok(fs.existsSync(path.join(framesDir, 'S01.png')), '帧没有落到 out 目录');
    assert.ok(result.stdout.includes('provider=comfy'), '没有说明走的是 comfy');
  });

  await checkAsync('显式 --provider comfy 与默认行为一致', async () => {
    await fsp.rm(argvLog, { force: true });
    const result = await run('python3', [path.join(COMFY_FIXTURE, 'scripts', 'gen_frames.py'), '--provider', 'comfy', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir], {
      env: { FAKE_COMFY_ARGV: argvLog },
    });
    assert.equal(result.code, 0, `退出码 ${result.code}`);
    const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
    assert.deepEqual(argv, ['--shotlist', FIXTURE_SHOTLIST, '--out', framesDir]);
  });

  await checkAsync('TREND_IMAGE_PROVIDER=comfy 时不会碰即梦 CLI', async () => {
    await resetMockLog();
    const result = await run('python3', [path.join(COMFY_FIXTURE, 'scripts', 'gen_frames.py'), '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir], {
      env: { FAKE_COMFY_ARGV: argvLog, PATH: `${MOCK_BIN_DIR}${path.delimiter}${process.env.PATH}`, JIMENG_MOCK_LOG: MOCK_LOG, TREND_IMAGE_PROVIDER: 'comfy' },
    });
    assert.equal(result.code, 0);
    assert.equal(mockCalls('credit').length, 0, 'comfy 路径不该调即梦报价');
  });

  await checkAsync('provider 非法值 → 明确报错退出', async () => {
    const result = await runGenFrames(['--provider', 'bogus', '--shotlist', FIXTURE_SHOTLIST, '--out', path.join(WORK_DIR, 'frames-bogus')]);
    assert.notEqual(result.code, 0, '非法 provider 必须非 0 退出');
    assert.match(result.stderr + result.stdout, /image_provider_invalid/);
  });
}

async function testJimengNoApproval() {
  console.log('\n[3] 即梦 provider：花钱闸');
  const framesDir = path.join(WORK_DIR, 'frames-no-approval');
  const canvasDir = path.join(WORK_DIR, 'canvas-no-approval');

  let hash = '';
  await checkAsync('没有 --approved → 退出码非 0，且一个 generate 都没提交', async () => {
    await resetMockLog();
    await fsp.rm(framesDir, { recursive: true, force: true });
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir],
      jimengEnv(),
    );
    assert.notEqual(result.code, 0, `退出码应当非 0，实际 ${result.code}`);
    assert.equal(result.code, 2, `退出码应当是 2（需要批准），实际 ${result.code}`);
    assert.equal(mockNodeCalls().length, 0, `没有批准就不该有任何 node 调用：${JSON.stringify(mockNodeCalls())}`);
    assert.equal(mockCalls('credit').length >= 1, true, '应该跑过 credit estimate 报价');
    assert.ok(!fs.existsSync(framesDir), '没有批准就不该产出 frames 目录');
    hash = pickHash(result.stdout);
  });

  await checkAsync('报价按镜汇总，总价出现在输出里', async () => {
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir],
      jimengEnv(),
    );
    assert.match(result.stdout, /S01\s+3 积分/);
    assert.match(result.stdout, /S02\s+3 积分/);
    assert.match(result.stdout, /S03\s+3 积分/);
    assert.match(result.stdout, /合计\s+9 积分/);
  });

  await checkAsync('--plan 只报价不出图（退出码 0，且不提交生成）', async () => {
    await resetMockLog();
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir, '--plan'],
      jimengEnv(),
    );
    assert.equal(result.code, 0, `退出码 ${result.code}\n${result.stderr}`);
    assert.equal(mockNodeCalls().length, 0);
    assert.equal(mockCalls('init').length, 0, '没批准就不该建画布');
  });

  await checkAsync('hash 对不上（清单变了）→ 拒绝出图', async () => {
    await resetMockLog();
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir, '--approved', 'deadbeefdeadbeef'],
      jimengEnv(),
    );
    assert.notEqual(result.code, 0);
    assert.equal(result.code, 3, `退出码应当是 3（批准失效），实际 ${result.code}`);
    assert.equal(mockNodeCalls().length, 0, '批准失效就不该有任何 node 调用');
  });

  return hash;
}

async function testJimengApproved(hash) {
  console.log('\n[4] 即梦 provider：批准后出图');
  const framesDir = path.join(WORK_DIR, 'frames-approved');
  const canvasDir = path.join(WORK_DIR, 'canvas-approved');

  await checkAsync('--approved <hash> → mock 收到正确的 create/run 序列', async () => {
    await resetMockLog();
    await fsp.rm(framesDir, { recursive: true, force: true });
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir, '--approved', hash],
      jimengEnv(),
    );
    assert.equal(result.code, 0, `退出码 ${result.code}\n${result.stdout}${result.stderr}`);
    const nodes = mockNodeCalls();
    assert.deepEqual(
      nodes.map((argv) => argv[1]),
      ['create', 'run', 'create', 'run', 'create', 'run'],
      `node 调用序列不对：${JSON.stringify(nodes)}`,
    );
    const created = nodes.filter((argv) => argv[1] === 'create');
    assert.deepEqual(created.map((argv) => argv[argv.indexOf('--key') + 1]), ['S01', 'S02', 'S03']);
    for (const argv of created) {
      assert.equal(argv[argv.indexOf('--type') + 1], 'image');
      assert.equal(argv[argv.indexOf('--model') + 1], 'seedream_5.0');
      assert.ok(argv[argv.indexOf('--prompt') + 1].includes('电影感实拍短剧'), '提示词没有带上 style');
      assert.ok(argv[argv.indexOf('--prompt') + 1].includes('避免：文字、字幕、水印'), '提示词没有带上 negatives');
    }
    const runs = nodes.filter((argv) => argv[1] === 'run');
    for (const argv of runs) {
      assert.ok(argv.includes('--wait'), 'node run 缺 --wait');
      assert.ok(argv.includes('--out'), 'node run 缺 --out');
    }
    assert.equal(mockCalls('init').length, 1, '应该建一次画布');
  });

  await checkAsync('产物落成 <shot_id>.png（frames 契约）', async () => {
    for (const shotId of ['S01', 'S02', 'S03']) {
      const file = path.join(framesDir, `${shotId}.png`);
      assert.ok(fs.existsSync(file), `缺 ${shotId}.png`);
      assert.ok(fs.statSync(file).size > 0, `${shotId}.png 是空文件`);
    }
  });

  await checkAsync('画布绑在 --canvas-dir（不污染 frames 目录）', async () => {
    assert.ok(fs.existsSync(path.join(canvasDir, '.jimeng', 'config.json')), '画布配置没落在 canvas-dir');
    assert.ok(!fs.existsSync(path.join(framesDir, '.jimeng')), 'frames 目录里不该出现 .jimeng');
    assert.ok(!fs.existsSync(path.join(REPO, '.jimeng')), '仓库根不该出现 .jimeng');
  });

  await checkAsync('批准的 hash 用户自己可复算（plan.json → sha256 前 16 位）', async () => {
    const planPath = path.join(canvasDir, 'plan.json');
    assert.ok(fs.existsSync(planPath), '没有写 plan.json');
    const manifest = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    assert.equal(planHash(manifest), hash, '复算出来的 hash 和批准用的不一致');
    assert.equal(manifest.total_credits, 9);
    assert.equal(manifest.shots.length, 3);
    assert.ok(manifest.shots.every((shot) => /^[0-9a-f]{64}$/.test(shot.prompt_sha256)), '缺少提示词指纹');
  });

  await checkAsync('产出的帧能被 make_sample_from_frames.load_frames 认出来', async () => {
    const snippet = [
      'import sys, json',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO, 'scripts'))})`,
      'from pathlib import Path',
      'from make_sample_from_frames import load_frames',
      'shots = [{"id": "S01"}, {"id": "S02"}, {"id": "S03"}]',
      `frames = load_frames(Path(${JSON.stringify(framesDir)}), shots)`,
      'print(json.dumps(sorted(frames)))',
    ].join('\n');
    const result = await run('python3', ['-c', snippet], {});
    assert.equal(result.code, 0, `load_frames 失败：${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout.trim()), ['S01', 'S02', 'S03']);
  });
}

async function testJimengFailure() {
  console.log('\n[5] 即梦 provider：失败处理');
  const framesDir = path.join(WORK_DIR, 'frames-failed');
  const canvasDir = path.join(WORK_DIR, 'canvas-failed');

  await checkAsync('某一镜失败 → 明确报错退出，不产出残缺的 frames 目录', async () => {
    await resetMockLog();
    await fsp.rm(framesDir, { recursive: true, force: true });
    await fsp.rm(canvasDir, { recursive: true, force: true });
    const probe = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir],
      jimengEnv(),
    );
    const hash = pickHash(probe.stdout);
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', framesDir, '--canvas-dir', canvasDir, '--approved', hash],
      jimengEnv({ JIMENG_MOCK_FAIL_KEYS: 'S02' }),
    );
    assert.notEqual(result.code, 0, '有镜头失败必须非 0 退出');
    assert.match(result.stderr + result.stdout, /S02/, '报错里要带上失败的镜号');
    const produced = fs.existsSync(framesDir) ? fs.readdirSync(framesDir) : [];
    assert.deepEqual(produced, [], `frames 目录不该有残缺产物：${produced.join(',')}`);
  });

  await checkAsync('run 返回 running 时会补一次 node result', async () => {
    await resetMockLog();
    const dir = path.join(WORK_DIR, 'frames-running');
    const canvas = path.join(WORK_DIR, 'canvas-running');
    await fsp.rm(dir, { recursive: true, force: true });
    const probe = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', dir, '--canvas-dir', canvas],
      jimengEnv(),
    );
    const hash = pickHash(probe.stdout);
    const result = await runGenFrames(
      ['--provider', 'jimeng', '--shotlist', FIXTURE_SHOTLIST, '--out', dir, '--canvas-dir', canvas, '--approved', hash],
      jimengEnv({ JIMENG_MOCK_RUNNING_KEYS: 'S02' }),
    );
    assert.equal(result.code, 0, `退出码 ${result.code}\n${result.stdout}${result.stderr}`);
    const results = mockNodeCalls().filter((argv) => argv[1] === 'result');
    assert.equal(results.length, 1, `应当补一次 node result：${JSON.stringify(mockNodeCalls())}`);
    assert.equal(results[0][results[0].indexOf('--key') + 1], 'S02');
    assert.ok(fs.existsSync(path.join(dir, 'S02.png')), 'S02.png 没有落盘');
  });
}

async function main() {
  console.log('出图 provider（comfy / 即梦）selftest');
  await fsp.rm(WORK_DIR, { recursive: true, force: true });
  await fsp.mkdir(WORK_DIR, { recursive: true });
  try {
    await setupFixtures();
    await testProviderResolution();
    await testComfyProvider();
    const hash = await testJimengNoApproval();
    await testJimengApproved(hash);
    await testJimengFailure();
  } finally {
    await fsp.rm(WORK_DIR, { recursive: true, force: true }).catch(() => {});
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('\nAll gen-frames selftests passed.');
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
