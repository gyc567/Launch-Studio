#!/usr/bin/env node
/**
 * Self test for the local render agent — it really renders, it does not merely
 * check that files exist.
 *
 *   1. boot scripts/render-agent.mjs on an ephemeral port
 *   2. POST a RenderPlan built from public/sample/launch-film.mp4
 *   3. verify the artefacts on disk with ffprobe / raw byte parsing
 *   4. prove that the subtitles are really burnt in by comparing the edge
 *      pixel density of the caption area inside and outside a caption window
 *
 * Everything is written to /tmp/clip-selftest (the repo stays clean).
 *
 *   node scripts/render-selftest.mjs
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
const SAMPLE_VTT = path.join(SAMPLE_DIR, 'captions.vtt');
const AGENT_SCRIPT = path.join(HERE, 'render-agent.mjs');
const WORK_DIR = process.env.SELFTEST_DIR || '/tmp/clip-selftest';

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
  const { timeoutMs = 120000, cwd } = options;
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
/* vtt                                                                         */
/* -------------------------------------------------------------------------- */

function parseVtt(text) {
  const captions = [];
  const blocks = text.replace(/\r/g, '').split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim() !== '');
    if (!lines.length) continue;
    const timeLine = lines.find((line) => line.includes('-->'));
    if (!timeLine) continue;
    const [from, to] = timeLine.split('-->').map((part) => part.trim().split(' ')[0]);
    const body = lines.slice(lines.indexOf(timeLine) + 1).join(' ').trim();
    if (!body) continue;
    captions.push({ start: parseVttTime(from), end: parseVttTime(to), text: body });
  }
  return captions;
}

function parseVttTime(value) {
  const parts = value.split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(value) || 0;
}

/* -------------------------------------------------------------------------- */
/* tiny static server for the sample video                                     */
/* -------------------------------------------------------------------------- */

const MIME = {
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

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
      const address = server.address();
      resolve({ server, port: address.port });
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
/* artifact inspection                                                         */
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

/** Latest moment of [start, end] that is not covered by any caption window. */
function pickBackgroundTime(captions, start, end) {
  const windows = captions
    .map((c) => [Number(c.start), Number(c.end)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e))
    .sort((a, b) => a[0] - b[0]);
  for (let t = round(end - 0.1, 3); t > start + 0.05; t = round(t - 0.05, 3)) {
    const inside = windows.some(([s, e]) => t >= s && t <= e);
    if (!inside) return t;
  }
  return null;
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
/* main                                                                        */
/* -------------------------------------------------------------------------- */

async function main() {
  console.log('== clip render agent self test ==');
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
    console.log(`[info] source url: ${sourceUrl}`);
  } else {
    console.log(`[info] source url: ${sourceUrl}`);
  }

  // --- plan ------------------------------------------------------------
  const captions = parseVtt(await fsp.readFile(SAMPLE_VTT, 'utf8')).map((caption) => ({
    ...caption,
    fontSize: 82,
    strokeWidth: 5,
    strokeColor: '#000000',
    fillColor: '#FFFFFF',
    align: 'center',
    x: 56,
    y: 1400,
    maxWidth: 968,
  }));
  if (captions.length < 3) {
    console.log(`\nSELFTEST FAIL — expected 3 captions in ${SAMPLE_VTT}, got ${captions.length}`);
    process.exit(1);
  }

  const plan = {
    jobId: `selftest-${Date.now()}`,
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
    segments: [{ index: 1, start: 0.0, end: 15.0, title: '倒转五秒', score: 0.81 }],
    captions,
    cover: {
      atSec: 2.0,
      title: '倒转五秒',
      subtitle: '一句设定，15 秒成片',
      width: 1080,
      height: 1920,
      titleFontSize: 96,
      subtitleFontSize: 44,
    },
    copy: {
      title: '倒转五秒：送餐员丢了一秒记忆',
      description: '一句创意进去，分镜、首帧、配音、15 秒成片出来。',
      tags: ['短剧', '反转', '分镜工坊'],
    },
  };

  await fsp.writeFile(path.join(WORK_DIR, 'render-plan.json'), JSON.stringify(plan, null, 2), 'utf8');

  // --- boot the agent ---------------------------------------------------
  const outputRoot = path.join(WORK_DIR, 'renders');
  const agentPort = 18788 + Math.floor(Math.random() * 2000);
  let agent = null;

  try {
    agent = await startAgent(agentPort, outputRoot);
    const base = `http://127.0.0.1:${agentPort}`;

    const healthRes = await fetch(`${base}/health`);
    const health = await healthRes.json();
    check('GET /health', healthRes.status === 200 && health.ok === true, JSON.stringify(health));

    console.log('\n-- POST /render (this really renders, be patient) --');
    const started = Date.now();
    const { status, json } = await postJson(`${base}/render`, plan);
    const elapsed = Date.now() - started;
    console.log(`   render finished in ${(elapsed / 1000).toFixed(1)}s, http ${status}`);

    if (json.status !== 'succeeded') {
      console.log('\n--- agent log ---');
      for (const line of json.log || []) console.log(`   ${line}`);
      check('render status', false, `${json.status}: ${json.error}`);
      throw new Error('render failed');
    }
    check('render status', true, `${json.jobId} (${(elapsed / 1000).toFixed(1)}s)`);

    const output = json.outputs?.[0];
    check('outputs[0]', Boolean(output), JSON.stringify(output));

    // --- artefacts on disk ---------------------------------------------
    const jobDir = path.join(outputRoot, json.jobId);
    const videoPath = path.join(jobDir, output.video);
    const coverPath = path.join(jobDir, output.cover);
    const copyPath = path.join(jobDir, output.copy);
    const zipPath = path.join(jobDir, output.zip);

    check('video file exists', fs.existsSync(videoPath), videoPath);
    check('cover file exists', fs.existsSync(coverPath), coverPath);
    check('publish.json exists', fs.existsSync(copyPath), copyPath);
    check('publish-kit.zip exists', fs.existsSync(zipPath), zipPath);

    // --- video ----------------------------------------------------------
    const videoProbe = await probe(videoPath);
    const vStream = videoProbe.streams.find((s) => s.codec_type === 'video');
    const aStream = videoProbe.streams.find((s) => s.codec_type === 'audio');
    const width = Number(vStream.width);
    const height = Number(vStream.height);
    const fps = evalFraction(vStream.avg_frame_rate || vStream.r_frame_rate);
    const duration = Number(videoProbe.format.duration);
    measurements.video = { width, height, fps, duration };

    check('video width == 1080', width === 1080, `${width}`);
    check('video height == 1920', height === 1920, `${height}`);
    check('video fps == 30', Math.abs(fps - 30) < 0.05, `${round(fps, 3)}`);
    check('video has audio stream', Boolean(aStream), aStream ? aStream.codec_name : 'none');
    check(
      'video duration ≈ 15s (±0.2)',
      Math.abs(duration - 15) <= 0.2,
      `${round(duration, 3)}s`,
    );

    // --- cover ----------------------------------------------------------
    const coverBuffer = await fsp.readFile(coverPath);
    const isJpeg = coverBuffer[0] === 0xff && coverBuffer[1] === 0xd8;
    const coverSize = jpegSize(coverBuffer);
    measurements.cover = coverSize;
    check('cover is JPEG', isJpeg, `magic=${coverBuffer.subarray(0, 2).toString('hex')}`);
    check(
      'cover size == 1080x1920',
      coverSize?.width === 1080 && coverSize?.height === 1920,
      coverSize ? `${coverSize.width}x${coverSize.height}` : 'unreadable',
    );

    // --- publish.json ---------------------------------------------------
    const publishRaw = await fsp.readFile(copyPath, 'utf8');
    let publish = null;
    try {
      publish = JSON.parse(publishRaw);
    } catch {
      /* handled by the check */
    }
    check('publish.json is valid JSON', Boolean(publish), publishRaw.slice(0, 120));
    if (publish) {
      check(
        'publish.json has platform/title/description/tags',
        publish.platform === 'douyin' &&
          typeof publish.title === 'string' &&
          publish.title.length > 0 &&
          typeof publish.description === 'string' &&
          Array.isArray(publish.tags) &&
          publish.tags.length > 0,
        JSON.stringify(publish),
      );
      check(
        'publish.json keeps Chinese unescaped',
        publishRaw.includes('倒转五秒'),
        publishRaw.includes('倒转五秒') ? 'utf-8 ok' : 'escaped',
      );
    }

    // --- zip ------------------------------------------------------------
    const zipBuffer = await fsp.readFile(zipPath);
    const entries = zipEntries(zipBuffer);
    measurements.zip = entries;
    check('zip has exactly 3 entries', entries.length === 3, entries.join(', '));
    check(
      'zip contains mp4 + jpg + json',
      entries.some((name) => name.endsWith('.mp4')) &&
        entries.some((name) => name.endsWith('.jpg')) &&
        entries.some((name) => name.endsWith('.json')),
      entries.join(', '),
    );

    // --- subtitle burn proof -------------------------------------------
    console.log('\n-- subtitle burn verification (edge density in the caption band) --');
    const bandTop = 1280;
    const bandBottom = 1660;
    const caption = captions[0];
    const captionTime = round((caption.start + Math.min(caption.end, caption.start + 1.2)) / 2, 3);
    // Pick a moment that really is outside of every caption window instead of
    // a hard coded second: the sample grew, a fixed second can land on a
    // subtitle and the comparison would then compare text with text.
    const backgroundTime = pickBackgroundTime(captions, 0, 15) ?? 14.5;

    const captionFrame = await grayFrame(videoPath, captionTime, width, height);
    const backgroundFrame = await grayFrame(videoPath, backgroundTime, width, height);
    if (!captionFrame || !backgroundFrame) {
      check('subtitle frames extracted', false, 'ffmpeg produced no raw frames');
    } else {
      const captionDensity = edgeDensity(captionFrame, width, height, bandTop, bandBottom);
      const backgroundDensity = edgeDensity(backgroundFrame, width, height, bandTop, bandBottom);
      const ratio = backgroundDensity > 0 ? captionDensity / backgroundDensity : captionDensity;
      measurements.subtitle = { captionTime, backgroundTime, captionDensity, backgroundDensity, ratio };

      console.log(`   caption band     : y ∈ [${bandTop}, ${bandBottom}]`);
      console.log(`   caption frame    : t=${captionTime}s  edge density = ${round(captionDensity, 4)}`);
      console.log(`   background frame : t=${backgroundTime}s  edge density = ${round(backgroundDensity, 4)}`);
      console.log(`   ratio            : ${round(ratio, 2)}x (threshold > 1.5)`);
      check('subtitle frame density > background', ratio > 1.5, `${round(ratio, 2)}x`);
    }

    // --- job lookup + download ------------------------------------------
    const jobRes = await fetch(`${base}/jobs/${json.jobId}`);
    const job = await jobRes.json();
    check('GET /jobs/:jobId', jobRes.status === 200 && job.jobId === json.jobId, job.jobId);

    const download = await fetch(`${base}/outputs/${json.jobId}/${output.video}`);
    const downloadBuffer = Buffer.from(await download.arrayBuffer());
    check(
      'GET /outputs/:jobId/:path',
      download.status === 200 && downloadBuffer.length > 0,
      `${download.status}, ${downloadBuffer.length} bytes`,
    );

    const traversal = await fetch(`${base}/outputs/${json.jobId}/..%2f..%2fetc%2fpasswd`);
    check('path traversal is rejected', traversal.status >= 400, `status ${traversal.status}`);
  } finally {
    if (agent) agent.child.kill('SIGKILL');
    if (staticServer) staticServer.server.close();
  }

  // --- report -----------------------------------------------------------
  console.log('\n== measured values ==');
  console.log(`  video        : ${measurements.video?.width}x${measurements.video?.height}` +
    ` @${measurements.video?.fps} fps, ${measurements.video?.duration}s`);
  console.log(`  cover        : ${measurements.cover?.width}x${measurements.cover?.height} JPEG`);
  console.log(`  zip entries  : ${(measurements.zip || []).join(', ')}`);
  if (measurements.subtitle) {
    console.log(
      `  subtitle     : caption=${round(measurements.subtitle.captionDensity, 4)} ` +
        `background=${round(measurements.subtitle.backgroundDensity, 4)} ` +
        `ratio=${round(measurements.subtitle.ratio, 2)}x`,
    );
  }
  console.log(`  artefacts    : ${WORK_DIR}`);

  if (failures.length) {
    console.log(`\nSELFTEST FAIL — ${failures.length} check(s) failed:`);
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
  console.log('\nSELFTEST PASS');
  process.exit(0);
}

main().catch((error) => {
  console.error('\nSELFTEST FAIL —', error?.message || error);
  if (error?.stack) console.error(error.stack);
  process.exit(1);
});
