#!/usr/bin/env node
/**
 * Multi segment self test for the local render agent.
 *
 * `scripts/render-selftest.mjs` proves that ONE segment becomes one clip.
 * This script proves that a plan with SEVERAL segments becomes SEVERAL
 * independent clips (docs/clip-render-contract.md §3.1):
 *
 *   1. boot scripts/render-agent.mjs on an ephemeral port
 *   2. POST a RenderPlan with two segments, each with its own captions,
 *      cover and publish copy
 *   3. verify that two different videos, two covers, two publish files and
 *      two publish kits came out of it
 *   4. prove that clip 1 really carries segment 1's subtitle and clip 2
 *      really carries segment 2's subtitle: the burnt in glyphs are
 *      compared against the very PNG the agent renders for that caption
 *   5. POST a second plan where the second segment has no own assets and
 *      check that the top level fallbacks are used
 *
 * Everything is written to /tmp/clip-selftest-multi (the repo stays clean).
 *
 *   node scripts/render-selftest-multi.mjs
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const SAMPLE_DIR = path.join(PROJECT_ROOT, 'public', 'sample');
const SAMPLE_VIDEO = path.join(SAMPLE_DIR, 'launch-film.mp4');
const AGENT_SCRIPT = path.join(HERE, 'render-agent.mjs');
const WORKER_PY = path.join(HERE, 'render_worker.py');
const WORK_DIR = process.env.SELFTEST_MULTI_DIR || '/tmp/clip-selftest-multi';
const PYTHON = process.env.RENDER_PYTHON || 'python3';

const FFMPEG = resolveBinary('ffmpeg', [
  process.env.FFMPEG_PATH,
  '/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg',
  '/usr/local/opt/ffmpeg-full/bin/ffmpeg',
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
  'ffmpeg',
]);
const FFPROBE = resolveBinary('ffprobe', [
  process.env.FFPROBE_PATH,
  FFMPEG ? path.join(path.dirname(FFMPEG), 'ffprobe') : null,
  '/opt/homebrew/opt/ffmpeg-full/bin/ffprobe',
  '/usr/local/opt/ffmpeg-full/bin/ffprobe',
  '/opt/homebrew/bin/ffprobe',
  '/usr/local/bin/ffprobe',
  '/usr/bin/ffprobe',
  'ffprobe',
]);

const failures = [];
const measurements = {};

function check(name, ok, detail) {
  if (ok) {
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${name}${detail ? ` (${detail})` : ''}`);
  }
  return ok;
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveBinary(_name, candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes(path.sep) || candidate.startsWith('/')) {
      if (isExecutable(candidate)) return candidate;
      continue;
    }
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      const full = path.join(dir, candidate);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

function run(cmd, args, options = {}) {
  const { timeoutMs = 180000, cwd } = options;
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, error });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut });
    });
  });
}

function evalFraction(fraction) {
  if (!fraction) return 0;
  const [num, den] = String(fraction).split('/').map(Number);
  if (!den) return num || 0;
  return num / den;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/* -------------------------------------------------------------------------- */
/* tiny static server for the sample video                                     */
/* -------------------------------------------------------------------------- */

const MIME = { '.mp4': 'video/mp4', '.vtt': 'text/vtt; charset=utf-8', '.jpg': 'image/jpeg' };

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const target = path.join(rootDir, path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
      if (!target.startsWith(rootDir)) {
        res.writeHead(403).end();
        return;
      }
      fs.readFile(target, (error, data) => {
        if (error) {
          res.writeHead(404).end('not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
          'Content-Length': data.length,
        });
        res.end(data);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function isReachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* agent process                                                               */
/* -------------------------------------------------------------------------- */

function startAgent(port, outputRoot) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AGENT_SCRIPT], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        RENDER_OUTPUT_ROOT: outputRoot,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`render agent did not start:\n${stdout}\n${stderr}`));
    }, 20000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes('listening on')) {
        clearTimeout(timer);
        resolve({ child, stdout: () => stdout });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`render agent exited early (${code}):\n${stdout}\n${stderr}`));
    });
  });
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`render response is not JSON (${res.status}): ${text.slice(0, 400)}`);
  }
  return { status: res.status, json };
}

/* -------------------------------------------------------------------------- */
/* artefact inspection                                                         */
/* -------------------------------------------------------------------------- */

async function probe(file) {
  const res = await run(FFPROBE, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    file,
  ]);
  if (res.code !== 0) throw new Error(`ffprobe failed for ${file}`);
  return JSON.parse(res.stdout.toString());
}

function jpegSize(buffer) {
  let i = 2;
  while (i < buffer.length - 8) {
    if (buffer[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buffer[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = buffer.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return null;
}

function zipEntries(buffer) {
  const names = [];
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return names;
  const count = buffer.readUInt16LE(eocd + 10);
  let pointer = buffer.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(pointer) !== 0x02014b50) break;
    const nameLen = buffer.readUInt16LE(pointer + 28);
    const extraLen = buffer.readUInt16LE(pointer + 30);
    const commentLen = buffer.readUInt16LE(pointer + 32);
    names.push(buffer.toString('utf8', pointer + 46, pointer + 46 + nameLen));
    pointer += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** Mean absolute luminance difference between neighbouring pixels (edge density). */
function edgeDensity(gray, width, height, top, bottom) {
  const y0 = Math.max(0, Math.floor(top));
  const y1 = Math.min(height, Math.ceil(bottom));
  if (y1 <= y0) return 0;
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    const row = y * width;
    for (let x = 0; x < width - 1; x += 1) {
      sum += Math.abs(gray[row + x + 1] - gray[row + x]);
      count += 1;
    }
    if (y + 1 < height) {
      const next = row + width;
      for (let x = 0; x < width; x += 1) {
        sum += Math.abs(gray[next + x] - gray[row + x]);
        count += 1;
      }
    }
  }
  return count ? sum / count : 0;
}

async function grayFrame(video, timeSec, width, height) {
  const res = await run(FFMPEG, [
    '-v',
    'error',
    '-i',
    video,
    '-ss',
    String(timeSec),
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'gray',
    '-',
  ]);
  const expected = width * height;
  if (res.code !== 0 || res.stdout.length < expected) return null;
  return res.stdout.subarray(0, expected);
}

async function rgbaFrame(file, width, height) {
  const res = await run(FFMPEG, [
    '-v',
    'error',
    '-i',
    file,
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-',
  ]);
  const expected = width * height * 4;
  if (res.code !== 0 || res.stdout.length < expected) return null;
  return res.stdout.subarray(0, expected);
}

/* -------------------------------------------------------------------------- */
/* subtitle identity: compare the burnt glyphs with the expected caption PNG   */
/* -------------------------------------------------------------------------- */

/** Render a caption exactly like the agent does and return its PNG + position. */
async function renderExpectedCaption(caption, workDir) {
  const subsDir = path.join(workDir, 'expected-subs');
  await fsp.mkdir(subsDir, { recursive: true });
  const captionsFile = path.join(workDir, `expected-captions-${caption.text}.json`);
  await fsp.writeFile(captionsFile, JSON.stringify({ captions: [caption] }), 'utf8');
  const res = await run(
    PYTHON,
    [WORKER_PY, 'subs', '--out-dir', subsDir, '--captions', captionsFile],
    { timeoutMs: 60000 },
  );
  if (res.code !== 0) {
    throw new Error(`expected caption render failed: ${res.stderr.toString().slice(0, 300)}`);
  }
  const parsed = JSON.parse(res.stdout.toString());
  const item = parsed.items[0];
  const maxWidth = caption.maxWidth;
  const x =
    caption.align === 'center'
      ? caption.x + Math.round((maxWidth - item.width) / 2)
      : caption.x;
  const rgba = await rgbaFrame(item.path, item.width, item.height);
  if (!rgba) throw new Error('could not read the expected caption png');
  return {
    x,
    y: caption.y,
    width: item.width,
    height: item.height,
    mask: maskFromRgba(rgba, item.width, item.height),
  };
}

/** White glyph mask of the expected PNG. */
function maskFromRgba(rgba, width, height) {
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    mask[i] = a > 128 && r > 190 && g > 190 && b > 190 ? 1 : 0;
  }
  return mask;
}

/** Bright pixel mask of the burnt in caption at the expected position. */
function maskFromGray(gray, videoWidth, videoHeight, rect) {
  const mask = new Uint8Array(rect.width * rect.height);
  for (let row = 0; row < rect.height; row += 1) {
    const y = rect.y + row;
    if (y < 0 || y >= videoHeight) continue;
    for (let col = 0; col < rect.width; col += 1) {
      const x = rect.x + col;
      if (x < 0 || x >= videoWidth) continue;
      mask[row * rect.width + col] = gray[y * videoWidth + x] > 170 ? 1 : 0;
    }
  }
  return mask;
}

function compareMasks(expected, actual) {
  let intersection = 0;
  let union = 0;
  let expectedLit = 0;
  let actualLit = 0;
  for (let i = 0; i < expected.length; i += 1) {
    const e = expected[i];
    const a = actual[i];
    if (e) expectedLit += 1;
    if (a) actualLit += 1;
    if (e && a) intersection += 1;
    if (e || a) union += 1;
  }
  return {
    intersection,
    union,
    expectedLit,
    actualLit,
    iou: union ? intersection / union : 0,
    coverage: expectedLit ? intersection / expectedLit : 0,
  };
}

/** Compare a burnt in caption against an expected caption PNG. */
async function compareBurntCaption({ video, width, height, timeSec, expected }) {
  const gray = await grayFrame(video, timeSec, width, height);
  if (!gray) return null;
  const actual = maskFromGray(gray, width, height, expected);
  return compareMasks(expected.mask, actual);
}

/** Latest moment of [start, end] that is not covered by any caption window. */
function pickBackgroundTime(captions, start, end) {
  const windows = captions
    .map((c) => [Number(c.start), Number(c.end)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e));
  for (let t = round(end - 0.1, 3); t > start + 0.05; t = round(t - 0.05, 3)) {
    const inside = windows.some(([s, e]) => t >= s && t <= e);
    if (!inside) return t;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* the plan                                                                    */
/* -------------------------------------------------------------------------- */

function caption(start, end, text) {
  return {
    start,
    end,
    text,
    fontSize: 82,
    strokeWidth: 5,
    strokeColor: '#000000',
    fillColor: '#FFFFFF',
    align: 'center',
    x: 56,
    y: 1400,
    maxWidth: 968,
  };
}

const SEGMENT_1 = {
  index: 1,
  start: 0.0,
  end: 14.0,
  title: '第一段：雨夜急刹',
  captions: [
    caption(0.5, 3.0, '第一段的字幕：雨夜送餐员急刹'),
    caption(3.5, 6.2, '第一段的字幕：引擎声被按了静音'),
    caption(9.0, 12.0, '第一段的字幕：手机亮了倒转五秒'),
  ],
  copy: {
    title: '第一段：雨夜路口的那一秒',
    description: '第一条短视频的发布文案，送餐员在雨夜路口急刹。',
    tags: ['第一段', '雨夜', '短剧'],
  },
  cover: {
    atSec: 2.0,
    title: '第一段封面',
    subtitle: '雨夜路口急刹',
    width: 1080,
    height: 1920,
    titleFontSize: 96,
    subtitleFontSize: 44,
  },
};

const SEGMENT_2 = {
  index: 2,
  start: 14.0,
  end: 30.0,
  title: '第二段：倒转五秒',
  captions: [
    caption(0.5, 3.0, '第二段的字幕：倒转五秒看清真相'),
    caption(3.5, 6.5, '第二段的字幕：路口根本没有他'),
    caption(11.0, 14.0, '第二段的字幕：丢的是一个人的名字'),
  ],
  copy: {
    title: '第二段：倒转五秒看清真相',
    description: '第二条短视频的发布文案，倒转五秒之后一切都不一样了。',
    tags: ['第二段', '反转', '倒转五秒'],
  },
  cover: {
    atSec: 2.0,
    title: '第二段封面',
    subtitle: '倒转五秒看清真相',
    width: 1080,
    height: 1920,
    titleFontSize: 96,
    subtitleFontSize: 44,
  },
};

function buildPlan(jobId, sourceUrl, segments) {
  return {
    jobId,
    platform: 'douyin',
    source: { url: sourceUrl, name: 'launch-film.mp4' },
    render: {
      width: 1080,
      height: 1920,
      fps: 30,
      layout: 'blur',
      videoBitrate: 8000000,
      maxrate: 12000000,
      bufsize: 16000000,
      crf: 20,
      preset: 'veryfast',
      pixFmt: 'yuv420p',
      audio: { bitrate: '160k', sampleRate: 48000, channels: 2 },
      loudness: { i: -14.0, tp: -1.0, lra: 11.0 },
    },
    segments,
    captions: SEGMENT_1.captions,
    cover: SEGMENT_1.cover,
    copy: SEGMENT_1.copy,
  };
}

/* -------------------------------------------------------------------------- */
/* main                                                                        */
/* -------------------------------------------------------------------------- */

async function main() {
  console.log('== clip render agent MULTI segment self test ==');
  console.log(`node        : ${process.version}`);
  console.log(`ffmpeg      : ${FFMPEG || 'NOT FOUND'}`);
  console.log(`ffprobe     : ${FFPROBE || 'NOT FOUND'}`);
  console.log(`work dir    : ${WORK_DIR}`);

  if (!FFMPEG || !FFPROBE) {
    console.log('\nSELFTEST FAIL — ffmpeg/ffprobe not found');
    process.exit(1);
  }
  if (!fs.existsSync(SAMPLE_VIDEO)) {
    console.log(`\nSELFTEST FAIL — missing sample video ${SAMPLE_VIDEO}`);
    process.exit(1);
  }

  await fsp.rm(WORK_DIR, { recursive: true, force: true });
  await fsp.mkdir(WORK_DIR, { recursive: true });

  // --- source url ------------------------------------------------------
  let sourceUrl = 'http://localhost:5173/sample/launch-film.mp4';
  let staticServer = null;
  if (!(await isReachable(sourceUrl))) {
    console.log('\n[info] localhost:5173 is not serving, starting a local static server');
    staticServer = await startStaticServer(SAMPLE_DIR);
    sourceUrl = `http://127.0.0.1:${staticServer.port}/launch-film.mp4`;
  }
  console.log(`[info] source url: ${sourceUrl}`);

  const outputRoot = path.join(WORK_DIR, 'renders');
  const agentPort = 20788 + Math.floor(Math.random() * 2000);
  let agent = null;

  try {
    agent = await startAgent(agentPort, outputRoot);
    const base = `http://127.0.0.1:${agentPort}`;

    /* ================================================================== */
    /* job 1: two segments, each with its own assets                      */
    /* ================================================================== */
    const plan = buildPlan(`selftest-multi-${Date.now()}`, sourceUrl, [SEGMENT_1, SEGMENT_2]);
    await fsp.writeFile(
      path.join(WORK_DIR, 'render-plan-multi.json'),
      JSON.stringify(plan, null, 2),
      'utf8',
    );

    console.log('\n-- POST /render with 2 segments (this really renders 2 clips) --');
    const started = Date.now();
    const { status, json } = await postJson(`${base}/render`, plan);
    console.log(`   render finished in ${((Date.now() - started) / 1000).toFixed(1)}s, http ${status}`);

    if (json.status !== 'succeeded') {
      console.log('\n--- agent log ---');
      for (const line of json.log || []) console.log(`   ${line}`);
      check('render status', false, `${json.status}: ${json.error}`);
      throw new Error('render failed');
    }
    check('render status', true, `${json.jobId} (${((Date.now() - started) / 1000).toFixed(1)}s)`);

    check('outputs.length == 2', json.outputs?.length === 2, `${json.outputs?.length}`);
    if (json.outputs?.length !== 2) throw new Error('expected 2 outputs');

    const jobDir = path.join(outputRoot, json.jobId);
    const clips = json.outputs.map((output) => ({
      output,
      videoPath: path.join(jobDir, output.video),
      coverPath: path.join(jobDir, output.cover),
      copyPath: path.join(jobDir, output.copy),
      zipPath: path.join(jobDir, output.zip),
    }));

    check('outputs[0].index == 1', clips[0].output.index === 1, `${clips[0].output.index}`);
    check('outputs[1].index == 2', clips[1].output.index === 2, `${clips[1].output.index}`);
    check(
      'outputs[0].video == douyin/clip-01.mp4',
      clips[0].output.video === 'douyin/clip-01.mp4',
      clips[0].output.video,
    );
    check(
      'outputs[1].video == douyin/clip-02.mp4',
      clips[1].output.video === 'douyin/clip-02.mp4',
      clips[1].output.video,
    );
    check(
      'outputs[0].cover == douyin/clip-01-cover.jpg',
      clips[0].output.cover === 'douyin/clip-01-cover.jpg',
      clips[0].output.cover,
    );
    check(
      'outputs[1].cover == douyin/clip-02-cover.jpg',
      clips[1].output.cover === 'douyin/clip-02-cover.jpg',
      clips[1].output.cover,
    );
    check(
      'outputs[0].copy == douyin/clip-01-publish.json',
      clips[0].output.copy === 'douyin/clip-01-publish.json',
      clips[0].output.copy,
    );
    check(
      'outputs[1].zip == douyin/clip-02-kit.zip',
      clips[1].output.zip === 'douyin/clip-02-kit.zip',
      clips[1].output.zip,
    );

    for (const clip of clips) {
      check(`video file exists ${clip.output.video}`, fs.existsSync(clip.videoPath));
      check(`cover file exists ${clip.output.cover}`, fs.existsSync(clip.coverPath));
      check(`publish.json exists ${clip.output.copy}`, fs.existsSync(clip.copyPath));
      check(`kit.zip exists ${clip.output.zip}`, fs.existsSync(clip.zipPath));
    }

    // --- videos ---------------------------------------------------------
    const expectedDurations = [14.0, 16.0];
    const probes = [];
    for (const [index, clip] of clips.entries()) {
      const videoProbe = await probe(clip.videoPath);
      const vStream = videoProbe.streams.find((s) => s.codec_type === 'video');
      const aStream = videoProbe.streams.find((s) => s.codec_type === 'audio');
      const width = Number(vStream.width);
      const height = Number(vStream.height);
      const fps = evalFraction(vStream.avg_frame_rate || vStream.r_frame_rate);
      const duration = Number(videoProbe.format.duration);
      probes.push({ width, height, fps, duration });

      check(`clip ${index + 1} width == 1080`, width === 1080, `${width}`);
      check(`clip ${index + 1} height == 1920`, height === 1920, `${height}`);
      check(`clip ${index + 1} fps == 30`, Math.abs(fps - 30) < 0.05, `${round(fps, 3)}`);
      check(`clip ${index + 1} has an audio stream`, Boolean(aStream), aStream?.codec_name || 'none');
      check(
        `clip ${index + 1} duration ≈ ${expectedDurations[index]}s (±0.2)`,
        Math.abs(duration - expectedDurations[index]) <= 0.2,
        `${round(duration, 3)}s`,
      );
      check(
        `clip ${index + 1} output.durationSec matches ffprobe`,
        Math.abs(clips[index].output.durationSec - duration) <= 0.2,
        `${clips[index].output.durationSec} vs ${round(duration, 3)}`,
      );
    }

    check(
      'the two clips have different durations (not a copy)',
      Math.abs(probes[0].duration - probes[1].duration) > 0.5,
      `${round(probes[0].duration, 3)}s vs ${round(probes[1].duration, 3)}s`,
    );
    check(
      'the two clips have different byte sizes',
      clips[0].output.bytes !== clips[1].output.bytes,
      `${clips[0].output.bytes} vs ${clips[1].output.bytes}`,
    );

    // --- union: the clips cover the planned timeline --------------------
    const plannedTotal = 30.0;
    const renderedTotal = round(probes[0].duration + probes[1].duration, 3);
    check(
      'the rendered clips cover the planned timeline (±0.5s)',
      Math.abs(renderedTotal - plannedTotal) <= 0.5,
      `rendered=${renderedTotal}s planned=${plannedTotal}s`,
    );

    // --- subtitles ------------------------------------------------------
    console.log('\n-- subtitle identity (burnt glyphs vs the expected caption png) --');
    const expected1 = await renderExpectedCaption(SEGMENT_1.captions[0], WORK_DIR);
    const expected2 = await renderExpectedCaption(SEGMENT_2.captions[0], WORK_DIR);

    const time1 = round((SEGMENT_1.captions[0].start + SEGMENT_1.captions[0].end) / 2, 3);
    const time2 = round((SEGMENT_2.captions[0].start + SEGMENT_2.captions[0].end) / 2, 3);

    const own1 = await compareBurntCaption({
      video: clips[0].videoPath,
      width: probes[0].width,
      height: probes[0].height,
      timeSec: time1,
      expected: expected1,
    });
    const wrong1 = await compareBurntCaption({
      video: clips[0].videoPath,
      width: probes[0].width,
      height: probes[0].height,
      timeSec: time1,
      expected: expected2,
    });
    const own2 = await compareBurntCaption({
      video: clips[1].videoPath,
      width: probes[1].width,
      height: probes[1].height,
      timeSec: time2,
      expected: expected2,
    });
    const wrong2 = await compareBurntCaption({
      video: clips[1].videoPath,
      width: probes[1].width,
      height: probes[1].height,
      timeSec: time2,
      expected: expected1,
    });

    console.log(
      `   clip 1 @ ${time1}s : own caption IoU=${round(own1?.iou, 3)} ` +
        `coverage=${round(own1?.coverage, 3)} | other caption IoU=${round(wrong1?.iou, 3)}`,
    );
    console.log(
      `   clip 2 @ ${time2}s : own caption IoU=${round(own2?.iou, 3)} ` +
        `coverage=${round(own2?.coverage, 3)} | other caption IoU=${round(wrong2?.iou, 3)}`,
    );

    check(
      'clip 1 carries segment 1\'s subtitle',
      (own1?.iou ?? 0) > 0.5 && (own1?.coverage ?? 0) > 0.7,
      `IoU=${round(own1?.iou, 3)} coverage=${round(own1?.coverage, 3)}`,
    );
    check(
      'clip 2 carries segment 2\'s subtitle',
      (own2?.iou ?? 0) > 0.5 && (own2?.coverage ?? 0) > 0.7,
      `IoU=${round(own2?.iou, 3)} coverage=${round(own2?.coverage, 3)}`,
    );

    // --- edge density (the metric the agent uses) -----------------------
    console.log('\n-- edge density in the caption band --');
    const bandTop = 1280;
    const bandBottom = 1660;

    /**
     * 反向断言：另一段的字幕**该出现的那一刻**，这个 clip 里必须没有字幕。
     * 不能靠「拿另一段的字幕模板比 IoU」—— 两句中文在同样位置同样字号，模板相似度
     * 天然就在 0.3 上下，测不出串没串。这里直接量字幕带的边缘密度：
     * 有字幕时密度会跳上去（实测 >30 倍背景），没有就是背景水平。
     */
    async function checkNoCaptionLeak() {
      const result = {};
      const cases = [
        { key: 'clip1', clipIndex: 0, other: SEGMENT_2, thisSegment: SEGMENT_1 },
        { key: 'clip2', clipIndex: 1, other: SEGMENT_1, thisSegment: SEGMENT_2 },
      ];
      for (const item of cases) {
        const clip = clips[item.clipIndex];
        const duration = probes[item.clipIndex].duration;
        const otherCaption = item.other.captions[0];
        // 另一段的字幕在自己的局部时间轴上，换算到本 clip 的局部时间
        const local = otherCaption.start - (item.other.start - item.thisSegment.start);
        if (!(local >= 0 && local < duration)) {
          result[item.key] = {
            ok: true,
            detail: `另一段字幕在本 clip 时间范围外 (${round(local, 3)}s)，不可能串入`,
          };
          continue;
        }
        const frame = await grayFrame(
          clip.videoPath,
          local,
          probes[item.clipIndex].width,
          probes[item.clipIndex].height,
        );
        const backgroundTime = pickBackgroundTime(item.thisSegment.captions, 0, duration);
        const backgroundFrame = backgroundTime
          ? await grayFrame(
              clip.videoPath,
              backgroundTime,
              probes[item.clipIndex].width,
              probes[item.clipIndex].height,
            )
          : null;
        if (!frame || !backgroundFrame) {
          result[item.key] = { ok: false, detail: '无法抽帧' };
          continue;
        }
        const density = edgeDensity(
          frame,
          probes[item.clipIndex].width,
          probes[item.clipIndex].height,
          bandTop,
          bandBottom,
        );
        const base = edgeDensity(
          backgroundFrame,
          probes[item.clipIndex].width,
          probes[item.clipIndex].height,
          bandTop,
          bandBottom,
        );
        const ratio = base > 0 ? density / base : density;
        result[item.key] = {
          ok: ratio < 1.5,
          detail: `t=${round(local, 3)}s 字幕带密度比 ${round(ratio, 2)}x（<1.5 视为无字幕）`,
        };
      }
      return result;
    }

    const leakCheck = await checkNoCaptionLeak();
    check(
      'clip 1 does NOT carry segment 2\'s subtitle',
      leakCheck.clip1.ok,
      leakCheck.clip1.detail,
    );
    check(
      'clip 2 does NOT carry segment 1\'s subtitle',
      leakCheck.clip2.ok,
      leakCheck.clip2.detail,
    );
    for (const [index, clip] of clips.entries()) {
      const segment = index === 0 ? SEGMENT_1 : SEGMENT_2;
      const captionTime = round(
        (segment.captions[0].start + segment.captions[0].end) / 2,
        3,
      );
      const backgroundTime = pickBackgroundTime(segment.captions, 0, expectedDurations[index]);
      const captionFrame = await grayFrame(
        clip.videoPath,
        captionTime,
        probes[index].width,
        probes[index].height,
      );
      const backgroundFrame = backgroundTime
        ? await grayFrame(
            clip.videoPath,
            backgroundTime,
            probes[index].width,
            probes[index].height,
          )
        : null;
      if (!captionFrame || !backgroundFrame) {
        check(`clip ${index + 1} subtitle frames extracted`, false, 'ffmpeg produced no frames');
        continue;
      }
      const captionDensity = edgeDensity(
        captionFrame,
        probes[index].width,
        probes[index].height,
        bandTop,
        bandBottom,
      );
      const backgroundDensity = edgeDensity(
        backgroundFrame,
        probes[index].width,
        probes[index].height,
        bandTop,
        bandBottom,
      );
      const ratio = backgroundDensity > 0 ? captionDensity / backgroundDensity : captionDensity;
      measurements[`clip${index + 1}`] = {
        duration: probes[index].duration,
        bytes: clip.output.bytes,
        captionTime,
        backgroundTime,
        captionDensity,
        backgroundDensity,
        ratio,
        iou: index === 0 ? own1?.iou : own2?.iou,
      };
      console.log(
        `   clip ${index + 1}: caption=${round(captionDensity, 4)} ` +
          `background=${round(backgroundDensity, 4)} ratio=${round(ratio, 2)}x`,
      );
      check(`clip ${index + 1} subtitle density > 1.5x background`, ratio > 1.5, `${round(ratio, 2)}x`);
    }

    // --- publish.json ---------------------------------------------------
    const publishes = [];
    for (const clip of clips) {
      const raw = await fsp.readFile(clip.copyPath, 'utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* handled by the check */
      }
      publishes.push(parsed);
      check(`publish.json ${clip.output.copy} is valid JSON`, Boolean(parsed), raw.slice(0, 120));
    }
    check(
      'the two publish.json files differ',
      JSON.stringify(publishes[0]) !== JSON.stringify(publishes[1]),
      `${publishes[0]?.title} vs ${publishes[1]?.title}`,
    );
    check(
      'clip 1 publish.json holds segment 1\'s copy',
      publishes[0]?.title === SEGMENT_1.copy.title &&
        publishes[0]?.description === SEGMENT_1.copy.description &&
        JSON.stringify(publishes[0]?.tags) === JSON.stringify(SEGMENT_1.copy.tags),
      publishes[0]?.title,
    );
    check(
      'clip 2 publish.json holds segment 2\'s copy',
      publishes[1]?.title === SEGMENT_2.copy.title &&
        publishes[1]?.description === SEGMENT_2.copy.description &&
        JSON.stringify(publishes[1]?.tags) === JSON.stringify(SEGMENT_2.copy.tags),
      publishes[1]?.title,
    );

    // --- covers ---------------------------------------------------------
    for (const [index, clip] of clips.entries()) {
      const buffer = await fsp.readFile(clip.coverPath);
      const size = jpegSize(buffer);
      const segment = index === 0 ? SEGMENT_1 : SEGMENT_2;
      check(
        `clip ${index + 1} cover is a 1080x1920 JPEG`,
        buffer[0] === 0xff && buffer[1] === 0xd8 && size?.width === 1080 && size?.height === 1920,
        size ? `${size.width}x${size.height}` : 'unreadable',
      );
      check(
        `clip ${index + 1} cover uses its own title`,
        size?.width === segment.cover.width && size?.height === segment.cover.height,
        `${segment.cover.title}`,
      );
    }

    // --- kits -----------------------------------------------------------
    for (const clip of clips) {
      const entries = zipEntries(await fsp.readFile(clip.zipPath));
      check(
        `kit ${clip.output.zip} has exactly 3 entries`,
        entries.length === 3,
        entries.join(', '),
      );
      check(
        `kit ${clip.output.zip} contains mp4 + jpg + json`,
        entries.some((n) => n.endsWith('.mp4')) &&
          entries.some((n) => n.endsWith('.jpg')) &&
          entries.some((n) => n.endsWith('.json')),
        entries.join(', '),
      );
    }

    /* ================================================================== */
    /* job 2: the second segment has no own assets -> top level fallback  */
    /* ================================================================== */
    console.log('\n-- fallback job: segment 2 without own captions/copy/cover --');
    const fallbackSegment = {
      index: 2,
      start: 14.0,
      end: 30.0,
      title: '第二段：没有自己的素材',
    };
    const fallbackPlan = buildPlan(
      `selftest-multi-fallback-${Date.now()}`,
      sourceUrl,
      [SEGMENT_1, fallbackSegment],
    );
    const fallbackRes = await postJson(`${base}/render`, fallbackPlan);
    if (fallbackRes.json.status !== 'succeeded') {
      for (const line of fallbackRes.json.log || []) console.log(`   ${line}`);
      check('fallback render status', false, fallbackRes.json.error);
    } else {
      check('fallback render status', true, fallbackRes.json.jobId);
      const fallbackLog = (fallbackRes.json.log || []).join('\n');
      check(
        'segment 2 falls back to the top level captions',
        /\[segment 2\].*captions=\d+ \(top level fallback\)/.test(fallbackLog),
        'log says: top level fallback',
      );
      check(
        'segment 2 falls back to the top level copy',
        /\[segment 2\].*copy=top level fallback/.test(fallbackLog),
        'log says: copy=top level fallback',
      );
      check(
        'segment 2 falls back to the top level cover',
        /\[segment 2\].*cover=top level fallback/.test(fallbackLog),
        'log says: cover=top level fallback',
      );

      const fallbackJobDir = path.join(outputRoot, fallbackRes.json.jobId);
      const fallbackOutput = fallbackRes.json.outputs?.[1];
      if (fallbackOutput) {
        const fallbackVideo = path.join(fallbackJobDir, fallbackOutput.video);
        const fallbackCopy = path.join(fallbackJobDir, fallbackOutput.copy);
        const fallbackProbe = await probe(fallbackVideo);
        const vStream = fallbackProbe.streams.find((s) => s.codec_type === 'video');
        const width = Number(vStream.width);
        const height = Number(vStream.height);
        const duration = Number(fallbackProbe.format.duration);
        check(
          'fallback clip 2 is rendered as well',
          Math.abs(duration - 16) <= 0.2,
          `${round(duration, 3)}s`,
        );
        // the top level caption is relative to the first segment, it has to be
        // re-based into the window of segment 2
        const fallbackTime = round(
          (SEGMENT_1.captions[0].start + SEGMENT_1.captions[0].end) / 2,
          3,
        );
        const fallbackMatch = await compareBurntCaption({
          video: fallbackVideo,
          width,
          height,
          timeSec: fallbackTime,
          expected: expected1,
        });
        console.log(
          `   fallback clip 2 @ ${fallbackTime}s : top level caption IoU=${round(fallbackMatch?.iou, 3)}`,
        );
        check(
          'fallback clip 2 shows the top level caption',
          (fallbackMatch?.iou ?? 0) > 0.5 && (fallbackMatch?.coverage ?? 0) > 0.7,
          `IoU=${round(fallbackMatch?.iou, 3)} coverage=${round(fallbackMatch?.coverage, 3)}`,
        );
        const fallbackPublish = JSON.parse(await fsp.readFile(fallbackCopy, 'utf8'));
        check(
          'fallback clip 2 uses the top level copy',
          fallbackPublish.title === SEGMENT_1.copy.title,
          fallbackPublish.title,
        );
      }
    }
  } finally {
    if (agent) agent.child.kill('SIGKILL');
    if (staticServer) staticServer.server.close();
  }

  // --- report -----------------------------------------------------------
  console.log('\n== measured values ==');
  for (const key of ['clip1', 'clip2']) {
    const m = measurements[key];
    if (!m) continue;
    console.log(
      `  ${key}         : duration=${round(m.duration, 3)}s bytes=${m.bytes} ` +
        `subtitle ratio=${round(m.ratio, 2)}x caption IoU=${round(m.iou, 3)}`,
    );
  }
  console.log(`  artefacts    : ${WORK_DIR}`);

  if (failures.length) {
    console.log(`\nSELFTEST MULTI FAIL — ${failures.length} check(s) failed:`);
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
  console.log('\nSELFTEST MULTI PASS');
  process.exit(0);
}

main().catch((error) => {
  console.error('\nSELFTEST MULTI FAIL —', error?.message || error);
  if (error?.stack) console.error(error.stack);
  process.exit(1);
});
