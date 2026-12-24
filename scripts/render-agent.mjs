#!/usr/bin/env node
/**
 * Local render agent — the "渲染机" side of docs/clip-render-contract.md.
 *
 *   GET  /health              -> { ok, ffmpeg, ffmpegPath, version, trend }
 *   POST /render              -> RenderPlan in, job result out (synchronous)
 *   GET  /jobs/:jobId         -> the same job result (for polling)
 *   GET  /outputs/<rel path>  -> the rendered artefact (binary)
 *   POST /analyze             -> { url } -> { ok, analysis } (viral video teardown)
 *   POST /remix               -> { analysis, product } -> { ok, remix } (remix script)
 *   POST /collect-feed        -> { accounts?, dailyHotBase?, limit? } -> { ok, sources, items }
 *   POST /produce             -> { remix, analysis, product } -> { ok, jobId } (async, S3 一键出片)
 *   GET  /produce/:jobId      -> { jobId, status, progress, result?, error? }
 *
 * Node built-ins only, no npm dependencies.  The machine has no libass and no
 * drawtext, so every piece of text is rasterised by scripts/render_worker.py
 * (Pillow) and burnt into the picture with the `overlay` filter.
 *
 * Env knobs:
 *   PORT / HOST                 listen address (default 127.0.0.1:8788)
 *   RENDER_OUTPUT_ROOT          output root (default <project>/.clip-renders)
 *   RENDER_TIMEOUT_MS           hard timeout per render (default 600000)
 *   RENDER_MAX_CONCURRENCY      parallel renders (default 2)
 *   FFMPEG_PATH / FFPROBE_PATH  override the binaries
 *   RENDER_PYTHON               python interpreter (default python3)
 *   ALLOW_REMOTE_SOURCE=true    allow non-local source urls
 *   OLLAMA_BASE_URL             Ollama endpoint for /analyze & /remix (default http://127.0.0.1:11434)
 *   TREND_LLM_PROVIDER          ollama (default) | openai — cloud LLM uses TREND_LLM_CLOUD_URL/_KEY/_MODEL
 *   TREND_ASR_PROVIDER          local (default) | cloud — cloud ASR uses TREND_ASR_CLOUD_URL/_KEY/_MODEL
 *   TREND_WORK_ROOT             temp dir root for media extraction (default os tmpdir)
 *   TREND_DAILYHOT_BASE         DailyHotApi base url for /collect-feed (default https://dailyhot-api.vercel.app)
 *   TREND_CATBUS_BIN            catbus CLI binary for seed accounts (default catbus)
 *   RENDER_AGENT_TOKEN         bearer token required on every endpoint (optional; unset = open)
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import dns from 'node:dns/promises';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { analyzeVideo, normalizeSourceText, remixScript } from './trend-pipeline.mjs';
import { collectTrendFeed, DEFAULT_DAILYHOT_BASE, resolveDailyHotBase } from './trend-feed.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const WORKER_PY = path.join(HERE, 'render_worker.py');

const AGENT_VERSION = '1.0.0';
const PORT = Number(process.env.PORT ?? 8788);
const HOST = process.env.HOST || '127.0.0.1';
const OUTPUT_ROOT = path.resolve(
  process.env.RENDER_OUTPUT_ROOT || path.join(PROJECT_ROOT, '.clip-renders'),
);
const RENDER_TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS || 10 * 60 * 1000);
const MAX_CONCURRENCY = Math.max(1, Number(process.env.RENDER_MAX_CONCURRENCY || 2));
const PYTHON = process.env.RENDER_PYTHON || 'python3';
const ALLOW_REMOTE_SOURCE = process.env.ALLOW_REMOTE_SOURCE === 'true';
const OLLAMA_URL = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
const TREND_WORK_ROOT = process.env.TREND_WORK_ROOT || undefined;
const TREND_DAILYHOT_BASE = process.env.TREND_DAILYHOT_BASE || DEFAULT_DAILYHOT_BASE;
/**
 * 渲染机鉴权 token。
 *
 * 渲染机在云端时是公网可访问的：/analyze 会烧云 ASR/LLM 额度，/produce 会烧出图额度。
 * 不设 token = 任何人都能调（等于把你的额度送人）。
 * 设为空字符串或不设 = 本机开发的既有行为，不变。
 */
const AGENT_TOKEN = (process.env.RENDER_AGENT_TOKEN || '').trim();

/** 常量时间比较，避免按字符比出时序差异。 */
function tokenMatches(candidate) {
  if (!AGENT_TOKEN) return true;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(AGENT_TOKEN);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 从请求里取 bearer token（Authorization: Bearer xxx 或 X-Render-Agent-Token）。 */
function extractToken(req) {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const header = req.headers['x-render-agent-token'];
  if (typeof header === 'string') return header.trim();
  return '';
}

const TREND_HEALTH = {
  ollama: OLLAMA_URL,
  llmProvider: process.env.TREND_LLM_PROVIDER || 'ollama',
  asrProvider: process.env.TREND_ASR_PROVIDER || 'local',
  authRequired: Boolean(AGENT_TOKEN),
  mediaScript: 'scripts/trend_media.py',
  dailyHotBase: TREND_DAILYHOT_BASE,
};

const JOB_ID_RE = /^[A-Za-z0-9_-]+$/;
const PLATFORMS = new Set(['douyin', 'wechat_channels']);

/* -------------------------------------------------------------------------- */
/* binary discovery                                                            */
/* -------------------------------------------------------------------------- */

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

/* -------------------------------------------------------------------------- */
/* small helpers                                                               */
/* -------------------------------------------------------------------------- */

function tailLines(text, count = 30) {
  const lines = String(text || '')
    .split('\n')
    .filter((line) => line.trim() !== '');
  return lines.slice(-count);
}

function quoteArg(arg) {
  const value = String(arg);
  return /[\s"'$`\\]/.test(value) ? `'${value.replace(/'/g, `'\\''`)}'` : value;
}

function formatCommand(cmd, args) {
  return [cmd, ...args].map(quoteArg).join(' ');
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

function checkDeadline(deadline) {
  if (Date.now() >= deadline) throw new Error('render_timeout');
}

/** Milliseconds left before the hard render deadline (never below 50ms). */
function remainingMs(deadline) {
  return Math.max(50, deadline - Date.now());
}

/* -------------------------------------------------------------------------- */
/* process runner                                                              */
/* -------------------------------------------------------------------------- */

const liveChildren = new Set();

function runProcess(cmd, args, options = {}) {
  const { timeoutMs = 0, cwd, env, onStderr } = options;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: { ...process.env, ...env },
        detached: true, // own process group -> we can kill the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, error });
      return;
    }
    liveChildren.add(child);

    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => {
      err.push(chunk);
      if (onStderr) onStderr(chunk);
    });

    let timedOut = false;
    let timer = null;
    const killTree = () => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    };
    if (timeoutMs > 0) timer = setTimeout(killTree, timeoutMs);

    const done = (result) => {
      if (timer) clearTimeout(timer);
      liveChildren.delete(child);
      resolve(result);
    };

    child.on('error', (error) => {
      done({
        code: -1,
        signal: null,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        timedOut,
        error,
      });
    });
    child.on('close', (code, signal) => {
      done({
        code: code === null ? -1 : code,
        signal,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        timedOut,
      });
    });
  });
}

function killAllChildren() {
  for (const child of liveChildren) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
  liveChildren.clear();
}

/* -------------------------------------------------------------------------- */
/* ffprobe                                                                     */
/* -------------------------------------------------------------------------- */

async function ffprobeJson(file) {
  if (!FFPROBE) throw new Error('ffprobe_not_found');
  const res = await runProcess(FFPROBE, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    file,
  ]);
  if (res.code !== 0) {
    throw new Error(`ffprobe_failed: ${tailLines(res.stderr.toString(), 3).join(' | ')}`);
  }
  try {
    return JSON.parse(res.stdout.toString());
  } catch {
    throw new Error('ffprobe_invalid_json');
  }
}

function summarizeProbe(probe) {
  const video = (probe.streams || []).find((s) => s.codec_type === 'video');
  const audio = (probe.streams || []).find((s) => s.codec_type === 'audio');
  return {
    duration: Number(probe.format?.duration || 0),
    width: video ? Number(video.width) : 0,
    height: video ? Number(video.height) : 0,
    fps: video ? evalFraction(video.avg_frame_rate || video.r_frame_rate) : 0,
    hasAudio: Boolean(audio),
    audioCodec: audio ? audio.codec_name : null,
    videoCodec: video ? video.codec_name : null,
  };
}

/* -------------------------------------------------------------------------- */
/* zip writer (stored/deflated, no dependencies)                              */
/* -------------------------------------------------------------------------- */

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
  let c = 0 ^ -1;
  for (let i = 0; i < buffer.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buffer[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

function createZip(entries) {
  const { time, date } = dosDateTime();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    let method = 8;
    let payload = zlib.deflateRawSync(data, { level: 6 });
    if (payload.length >= data.length) {
      method = 0;
      payload = data;
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // utf-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by unix, zip 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0o100644 * 0x10000, 38); // external attrs (unix mode)
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

function listZipEntries(buffer) {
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

/* -------------------------------------------------------------------------- */
/* source download + url policy                                                 */
/* -------------------------------------------------------------------------- */

function isPrivateAddress(address) {
  const ip = address.replace(/^\[|\]$/g, '');
  if (ip === '::1' || ip === '::ffff:127.0.0.1') return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true; // fc00::/7
  if (ip.startsWith('127.')) return true;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  return false;
}

async function assertAllowedUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('source_url_invalid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`source_url_scheme_rejected:${url.protocol}`);
  }
  if (ALLOW_REMOTE_SOURCE) return url;

  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses = [];
  if (host === 'localhost') {
    addresses = [{ address: '127.0.0.1' }];
  } else {
    try {
      addresses = await dns.lookup(host, { all: true });
    } catch {
      throw new Error('source_host_unresolvable');
    }
  }
  if (!addresses.length) throw new Error('source_host_unresolvable');
  for (const entry of addresses) {
    if (!isPrivateAddress(entry.address)) throw new Error('source_host_not_allowed');
  }
  return url;
}

async function downloadSource(rawUrl, destPath, deadline) {
  let current = rawUrl;
  for (let hop = 0; hop < 5; hop += 1) {
    const url = await assertAllowedUrl(current);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('render_timeout');
    let res;
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(50, remaining)),
      });
    } catch (error) {
      if (Date.now() + 50 >= deadline) throw new Error('render_timeout');
      throw new Error(`source_download_failed: ${error?.message || error}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`source_download_failed_${res.status}`);
      current = new URL(location, url).toString();
      continue;
    }
    if (!res.ok) throw new Error(`source_download_failed_${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) throw new Error('source_download_empty');
    await fsp.writeFile(destPath, buffer);
    return buffer.length;
  }
  throw new Error('source_too_many_redirects');
}

/* -------------------------------------------------------------------------- */
/* captions -> png (python helper)                                            */
/* -------------------------------------------------------------------------- */

async function renderCaptionPngs(captions, workDir, deadline) {
  const subsDir = path.join(workDir, 'subs');
  await fsp.mkdir(subsDir, { recursive: true });
  const captionsFile = path.join(workDir, 'captions.json');
  await fsp.writeFile(captionsFile, JSON.stringify({ captions }), 'utf8');

  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('render_timeout');
  const res = await runProcess(
    PYTHON,
    [WORKER_PY, 'subs', '--out-dir', subsDir, '--captions', captionsFile],
    { timeoutMs: remaining },
  );
  if (res.code !== 0) {
    throw new Error(
      `caption_render_failed: ${tailLines(res.stderr.toString(), 3).join(' | ') || 'python error'}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout.toString());
  } catch {
    throw new Error('caption_render_invalid_json');
  }
  if (!parsed.ok) throw new Error(String(parsed.error || 'caption_render_failed'));
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* ffmpeg                                                                      */
/* -------------------------------------------------------------------------- */

function buildVideoGraph(plan, captionInputs) {
  const { width, height, layout } = plan.render;
  const parts = [];
  // setpts=PTS-STARTPTS pins the timeline to the first frame of the cut, so
  // the caption windows (segment relative) always match the filter time.
  if (layout === 'crop') {
    parts.push(
      `[0:v]setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}[base]`,
    );
  } else if (layout === 'pad') {
    parts.push(
      `[0:v]setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2[base]`,
    );
  } else {
    parts.push('[0:v]setpts=PTS-STARTPTS,split=2[bg][fg]');
    parts.push(
      `[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},gblur=sigma=30[bgb]`,
    );
    parts.push(`[fg]scale=${width}:-2[fgs]`);
    parts.push('[bgb][fgs]overlay=(W-w)/2:(H-h)/2[base]');
  }

  let previous = 'base';
  captionInputs.forEach((caption, index) => {
    const next = `cap${index}`;
    parts.push(
      `[${previous}][${caption.inputIndex}:v]overlay=x=${caption.x}:y=${caption.y}:` +
        `enable='between(t,${caption.start},${caption.end})':eof_action=pass[${next}]`,
    );
    previous = next;
  });

  return { graph: parts.join(';'), outLabel: previous };
}

async function measureLoudness(sourcePath, start, duration, loudness, deadline) {
  const filter = `loudnorm=I=${loudness.i}:TP=${loudness.tp}:LRA=${loudness.lra}:print_format=json`;
  const res = await runProcess(
    FFMPEG,
    [
      '-hide_banner',
      '-nostdin',
      '-ss',
      String(start),
      '-i',
      sourcePath,
      '-t',
      String(duration),
      '-af',
      filter,
      '-f',
      'null',
      '-',
    ],
    { timeoutMs: remainingMs(deadline) },
  );
  const stderr = res.stderr.toString();
  const blocks = stderr.match(/\{[^}]*\}/g) || [];
  let measured = null;
  for (const block of blocks.reverse()) {
    if (!block.includes('input_i')) continue;
    try {
      measured = JSON.parse(block);
      break;
    } catch {
      /* keep looking */
    }
  }
  if (!measured) return null;
  const num = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    input_i: num(measured.input_i),
    input_tp: num(measured.input_tp),
    input_lra: num(measured.input_lra),
    input_thresh: num(measured.input_thresh),
    target_offset: num(measured.target_offset),
  };
}

function buildLoudnormFilter(loudness, measured) {
  if (!measured) return `loudnorm=I=${loudness.i}:TP=${loudness.tp}:LRA=${loudness.lra}`;
  const parts = [`I=${loudness.i}`, `TP=${loudness.tp}`, `LRA=${loudness.lra}`];
  const pairs = [
    ['measured_I', measured.input_i],
    ['measured_TP', measured.input_tp],
    ['measured_LRA', measured.input_lra],
    ['measured_thresh', measured.input_thresh],
    ['offset', measured.target_offset],
  ];
  for (const [key, value] of pairs) {
    if (value === null || value === undefined) continue;
    parts.push(`${key}=${value}`);
  }
  parts.push('linear=true');
  return `loudnorm=${parts.join(':')}`;
}

/* -------------------------------------------------------------------------- */
/* frame inspection (subtitle proof)                                           */
/* -------------------------------------------------------------------------- */

async function extractGrayFrame(videoPath, timeSec, width, height, deadline) {
  const res = await runProcess(
    FFMPEG,
    [
      '-v',
      'error',
      '-i',
      videoPath,
      '-ss',
      String(timeSec),
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      '-',
    ],
    { timeoutMs: remainingMs(deadline) },
  );
  const expected = width * height;
  if (res.code !== 0 || res.stdout.length < expected) return null;
  return res.stdout.subarray(0, expected);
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

/** Pick a moment inside the clip that is not covered by any caption. */
function pickBackgroundTime(captions, start, end) {
  const windows = captions
    .map((c) => [Number(c.start), Number(c.end)])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e))
    .sort((a, b) => a[0] - b[0]);
  const step = 0.05;
  for (let t = end - 0.1; t > start + 0.05; t -= step) {
    const inside = windows.some(([s, e]) => t >= s && t <= e);
    if (!inside) return round(t, 3);
  }
  return null;
}

function pickCaptionTime(captions, start, end) {
  const usable = captions
    .filter((c) => Number.isFinite(Number(c.start)) && Number(c.end) > Number(c.start))
    .filter((c) => Number(c.start) >= start && Number(c.start) < end);
  if (!usable.length) return null;
  const caption = usable[0];
  const from = Math.max(Number(caption.start), start);
  const to = Math.min(Number(caption.end), end);
  if (to - from < 0.1) return null;
  return round((from + to) / 2, 3);
}

/* -------------------------------------------------------------------------- */
/* plan normalisation                                                          */
/* -------------------------------------------------------------------------- */

function normalizeCaption(caption, render) {
  const x = Number(caption.x ?? 56);
  return {
    ...caption,
    start: Number(caption.start ?? 0),
    end: Number(caption.end ?? 0),
    text: caption.text || '',
    fontSize: Number(caption.fontSize || 82),
    strokeWidth: Number(caption.strokeWidth || 0),
    strokeColor: caption.strokeColor || '#000000',
    fillColor: caption.fillColor || '#FFFFFF',
    align: caption.align || 'center',
    x,
    y: Number(caption.y ?? 1400),
    maxWidth: Number(caption.maxWidth || render.width - 2 * x),
  };
}

function normalizeCaptions(captions, render) {
  return (Array.isArray(captions) ? captions : [])
    .filter(Boolean)
    .map((caption) => normalizeCaption(caption, render));
}

function normalizeCover(cover, render) {
  const value = { ...(cover || {}) };
  value.atSec = Number(value.atSec ?? 0);
  value.title = value.title || '';
  value.subtitle = value.subtitle || '';
  value.width = Number(value.width || render.width);
  value.height = Number(value.height || render.height);
  value.titleFontSize = Number(value.titleFontSize || 96);
  value.subtitleFontSize = Number(value.subtitleFontSize || 44);
  return value;
}

function normalizeCopy(copy) {
  const value = { ...(copy || {}) };
  value.title = value.title || '';
  value.description = value.description || '';
  value.tags = Array.isArray(value.tags) ? value.tags : [];
  return value;
}

function normalizePlan(raw) {
  const plan = { ...raw };
  plan.platform = String(plan.platform || 'douyin');
  if (!PLATFORMS.has(plan.platform)) throw new Error(`unsupported_platform:${plan.platform}`);

  const render = { ...(plan.render || {}) };
  render.width = Number(render.width || 1080);
  render.height = Number(render.height || 1920);
  render.fps = Number(render.fps || 30);
  render.layout = render.layout || 'blur';
  render.videoBitrate = Number(render.videoBitrate || 8_000_000);
  render.maxrate = Number(render.maxrate || 12_000_000);
  render.bufsize = Number(render.bufsize || 16_000_000);
  render.crf = Number(render.crf ?? 20);
  render.preset = render.preset || 'veryfast';
  render.pixFmt = render.pixFmt || 'yuv420p';
  render.audio = {
    bitrate: '160k',
    sampleRate: 48000,
    channels: 2,
    ...(render.audio || {}),
  };
  render.loudness = { i: -14, tp: -1, lra: 11, ...(render.loudness || {}) };
  plan.render = render;

  const segments = Array.isArray(plan.segments) ? plan.segments.filter(Boolean) : [];
  if (!segments.length) throw new Error('segments_missing');
  // Every segment is rendered as its own short video, so it may carry its own
  // captions / cover / copy (contract §3.1).  They are normalised here, the
  // fallbacks to the top level assets are resolved per segment later on.
  plan.segments = segments.map((segment, index) => ({
    index: Number.isFinite(Number(segment.index)) ? Number(segment.index) : index + 1,
    start: Number(segment.start ?? 0),
    end: Number(segment.end ?? 0),
    title: segment.title || '',
    score: segment.score,
    captions: normalizeCaptions(segment.captions, render),
    cover: segment.cover ? normalizeCover(segment.cover, render) : null,
    copy: segment.copy ? normalizeCopy(segment.copy) : null,
  }));

  plan.captions = normalizeCaptions(plan.captions, render);
  plan.cover = normalizeCover(plan.cover, render);
  plan.copy = normalizeCopy(plan.copy);

  if (!plan.source?.url) throw new Error('source_url_missing');
  return plan;
}

/**
 * Assets of one segment with the documented fallbacks (contract §3.1).
 *
 * Captions always live on the segment timeline (t = 0 at `segment.start`):
 *   - a segment's own captions are relative to the segment start already and
 *     are used as they are;
 *   - the top level captions are relative to the *first* segment, the contract
 *     asks for them to be shifted by the segment start, which re-bases them
 *     into the window of the segment being rendered
 *     (absolute = c.start + segment.start, local = absolute - segment.start).
 *     Both end up at the very same local time, so the overlay filter always
 *     sees segment relative timestamps.
 */
function resolveSegmentAssets(plan, segment) {
  const ownCaptions = Array.isArray(segment.captions) ? segment.captions : [];
  const topLevel = Array.isArray(plan.captions) ? plan.captions : [];
  // The top level captions are expressed on **each segment's own local
  // timeline** (the plan builder concatenates the per segment tracks), so the
  // fallback is used verbatim — shifting them would burn the subtitles at the
  // wrong moment. For a segment that is not the first one that fallback is
  // only a best effort, so it is reported as a warning.
  const firstStart = plan.segments[0]?.start ?? 0;
  const fallbackOnOtherSegment = !ownCaptions.length && Math.abs(segment.start - firstStart) > 0.001;
  return {
    captions: ownCaptions.length ? ownCaptions : topLevel,
    captionsFromTopLevel: !ownCaptions.length,
    captionsFallbackOnOtherSegment: fallbackOnOtherSegment,
    cover: segment.cover || plan.cover,
    coverFromTopLevel: !segment.cover,
    copy: segment.copy || plan.copy,
    copyFromTopLevel: !segment.copy,
  };
}

/* -------------------------------------------------------------------------- */
/* the render pipeline                                                         */
/* -------------------------------------------------------------------------- */

async function renderPlan(rawPlan, jobId) {
  const log = [];
  const warnings = [];
  const startedAt = Date.now();
  const deadline = startedAt + RENDER_TIMEOUT_MS;
  let plan = null;
  let workDir = null;
  if (!JOB_ID_RE.test(jobId)) throw new Error('invalid_job_id');
  try {
    plan = normalizePlan(rawPlan);

    const jobDir = path.join(OUTPUT_ROOT, jobId);
    const platformDir = path.join(jobDir, plan.platform);
    // a re-render of the same jobId must not mix with the previous run
    await fsp.rm(jobDir, { recursive: true, force: true });
    await fsp.mkdir(platformDir, { recursive: true });

    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), `clip-render-${jobId}-`));

    /* -- 4.1 source ---------------------------------------------------- */
    checkDeadline(deadline);
    const segmentStart = Math.min(...plan.segments.map((s) => s.start));
    const segmentEnd = Math.max(...plan.segments.map((s) => s.end));
    const plannedTotal = round(
      plan.segments.reduce((sum, segment) => sum + (segment.end - segment.start), 0),
      3,
    );
    if (!(plannedTotal > 0)) throw new Error('segment_duration_invalid');
    log.push(
      `[plan] platform=${plan.platform} layout=${plan.render.layout} ` +
        `segments=${plan.segments.length} span=${segmentStart.toFixed(3)}-${segmentEnd.toFixed(3)} ` +
        `planned_total=${plannedTotal}s top_level_captions=${plan.captions.length}`,
    );

    const sourceExt = path.extname(new URL(plan.source.url).pathname) || '.mp4';
    const sourcePath = path.join(workDir, `source${sourceExt}`);
    const bytes = await downloadSource(plan.source.url, sourcePath, deadline);
    log.push(`[source] GET ${plan.source.url} -> ${bytes} bytes`);

    const sourceProbe = summarizeProbe(await ffprobeJson(sourcePath));
    log.push(
      `[probe] source duration=${sourceProbe.duration.toFixed(3)} ` +
        `${sourceProbe.width}x${sourceProbe.height} fps=${round(sourceProbe.fps, 3)} ` +
        `audio=${sourceProbe.hasAudio ? 'yes' : 'no'}`,
    );
    // The source only has to be long enough to cover the last segment.  A
    // source that is *longer* than the plan is normal (a 30s master cut into
    // two 15s clips), so it is reported but never an error.
    if (sourceProbe.duration + 0.5 < segmentEnd) {
      throw new Error(
        `source_duration_mismatch: source=${sourceProbe.duration.toFixed(3)} plan=${segmentEnd.toFixed(3)}`,
      );
    }
    if (sourceProbe.duration - segmentEnd > 0.5) {
      log.push(
        `[probe] source is ${round(sourceProbe.duration - segmentEnd, 3)}s longer than the plan, ` +
          `only the planned range is rendered`,
      );
    }
    if (!sourceProbe.hasAudio) {
      warnings.push('source_has_no_audio_silent_track_added');
    }

    /* -- 4.2 - 5: one short video per segment -------------------------- */
    const outputs = [];
    for (const [position, segment] of plan.segments.entries()) {
      outputs.push(
        await renderSegment({
          plan,
          segment,
          position: position + 1,
          sourcePath,
          sourceProbe,
          workDir,
          platformDir,
          deadline,
          log,
          warnings,
        }),
      );
    }

    /* -- union check: the clips cover the planned timeline -------------- */
    const measuredTotal = round(
      outputs.reduce((sum, output) => sum + output.durationSec, 0),
      3,
    );
    log.push(
      `[union] rendered_total=${measuredTotal}s planned_total=${plannedTotal}s ` +
        `clips=${outputs.length}`,
    );
    if (Math.abs(measuredTotal - plannedTotal) > 0.5) {
      throw new Error(
        `segment_union_duration_mismatch: rendered=${measuredTotal} planned=${plannedTotal}`,
      );
    }
    log.push('[union] every planned second is covered by the rendered clips');

    const result = {
      jobId,
      status: 'succeeded',
      outputs,
      log,
      warnings,
      elapsedMs: Date.now() - startedAt,
    };
    return result;
  } catch (error) {
    const message = error?.message ? error.message : String(error);
    log.push(`[error] ${message}`);
    const failed = {
      jobId,
      status: 'failed',
      error: message,
      log,
      warnings,
      elapsedMs: Date.now() - startedAt,
    };
    if (process.env.RENDER_KEEP_FAILED !== '1') {
      // keep the artefacts, they are useful for debugging, but drop the half
      // written videos so nobody mistakes them for a valid deliverable
      try {
        const dir = path.join(OUTPUT_ROOT, jobId, plan?.platform || 'douyin');
        const files = await fsp.readdir(dir);
        await Promise.all(
          files
            .filter((file) => /^clip-\d+\.mp4$/.test(file))
            .map((file) => fsp.rm(path.join(dir, file), { force: true })),
        );
      } catch {
        /* ignore */
      }
    }
    return failed;
  } finally {
    if (workDir) await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Render one segment into its own short video + cover + publish kit.
 *
 * The segment is cut out of the source (`segment.start` -> `segment.end`), the
 * captions are burnt in on the segment timeline (t = 0 at `segment.start`) and
 * the artefacts are named after the position of the segment.
 */
async function renderSegment({
  plan,
  segment,
  position,
  sourcePath,
  sourceProbe,
  workDir,
  platformDir,
  deadline,
  log,
  warnings,
}) {
  const multi = plan.segments.length > 1;
  const stem = `clip-${String(position).padStart(2, '0')}`;
  // A single segment keeps the historical artefact names, several segments
  // get their own namespaced ones (contract §3.1).
  const names = multi
    ? {
        video: `${stem}.mp4`,
        cover: `${stem}-cover.jpg`,
        copy: `${stem}-publish.json`,
        zip: `${stem}-kit.zip`,
      }
    : {
        video: `${stem}.mp4`,
        cover: 'cover.jpg',
        copy: 'publish.json',
        zip: 'publish-kit.zip',
      };

  const segmentStart = segment.start;
  const duration = round(segment.end - segment.start, 3);
  if (!(duration > 0)) throw new Error(`segment_duration_invalid:${position}`);

  const {
    captions,
    captionsFromTopLevel,
    captionsFallbackOnOtherSegment,
    cover,
    coverFromTopLevel,
    copy,
    copyFromTopLevel,
  } = resolveSegmentAssets(plan, segment);

  if (captionsFallbackOnOtherSegment) {
    warnings.push(`segment_${position}_used_top_level_captions`);
  }
  log.push(
    `[segment ${position}] ${segmentStart.toFixed(3)}-${segment.end.toFixed(3)} (${duration}s) ` +
      `captions=${captions.length}${captionsFromTopLevel ? ' (top level fallback)' : ''} ` +
      `cover=${coverFromTopLevel ? 'top level fallback' : 'own'} ` +
      `copy=${copyFromTopLevel ? 'top level fallback' : 'own'} -> ${names.video}`,
  );

  const segmentDir = path.join(workDir, `segment-${String(position).padStart(2, '0')}`);
  await fsp.mkdir(segmentDir, { recursive: true });

  /* -- 4.3 caption PNGs ---------------------------------------------- */
  checkDeadline(deadline);
  const captionResult = await renderCaptionPngs(captions, segmentDir, deadline);
  const captionInputs = captionResult.items.map((item, index) => {
    const caption = captions[index];
    const maxWidth = caption.maxWidth;
    const x =
      caption.align === 'center'
        ? caption.x + Math.round((maxWidth - item.width) / 2)
        : caption.x;
    const y = caption.y;
    log.push(
      `[subs ${position}] ${item.file} ${item.width}x${item.height} lines=${item.lines} ` +
        `font=${item.fontSize} -> overlay x=${x} y=${y} ` +
        `t=${caption.start.toFixed(3)}-${caption.end.toFixed(3)}`,
    );
    return {
      inputIndex: 0, // fixed up below
      path: item.path,
      width: item.width,
      height: item.height,
      x,
      y,
      start: caption.start,
      end: caption.end,
    };
  });

  /* -- 4.4 loudness (pass 1, per segment) ---------------------------- */
  let loudnormFilter = null;
  checkDeadline(deadline);
  if (sourceProbe.hasAudio) {
    const measured = await measureLoudness(
      sourcePath,
      segmentStart,
      duration,
      plan.render.loudness,
      deadline,
    );
    if (measured) {
      loudnormFilter = buildLoudnormFilter(plan.render.loudness, measured);
      log.push(
        `[loudnorm ${position}] pass1 input_i=${measured.input_i} input_tp=${measured.input_tp} ` +
          `input_lra=${measured.input_lra} thresh=${measured.input_thresh}`,
      );
      log.push(`[loudnorm ${position}] pass2 ${loudnormFilter}`);
    } else {
      warnings.push(`[segment ${position}] loudnorm_measurement_failed_single_pass_used`);
      loudnormFilter = `loudnorm=I=${plan.render.loudness.i}:TP=${plan.render.loudness.tp}:LRA=${plan.render.loudness.lra}`;
    }
  }

  /* -- 4.2 + 4.3 + 4.4 main encode ----------------------------------- */
  const videoPath = path.join(platformDir, names.video);
  const args = ['-y', '-hide_banner', '-nostdin', '-loglevel', 'warning'];
  args.push('-ss', String(segmentStart), '-i', sourcePath);

  let audioInputIndex = null;
  if (!sourceProbe.hasAudio) {
    audioInputIndex = 1;
    args.push(
      '-f',
      'lavfi',
      '-t',
      String(duration),
      '-i',
      `anullsrc=channel_layout=stereo:sample_rate=${plan.render.audio.sampleRate}`,
    );
  }

  // input 0 = source, optional anullsrc, then one input per caption PNG
  let inputIndex = audioInputIndex === null ? 1 : 2;
  for (const caption of captionInputs) {
    caption.inputIndex = inputIndex;
    args.push('-loop', '1', '-framerate', String(plan.render.fps), '-i', caption.path);
    inputIndex += 1;
  }

  const { graph, outLabel } = buildVideoGraph(plan, captionInputs);
  args.push('-filter_complex', graph, '-map', `[${outLabel}]`);
  args.push('-map', sourceProbe.hasAudio ? '0:a:0' : `${audioInputIndex}:a:0`);

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    String(plan.render.preset),
    '-crf',
    String(plan.render.crf),
    '-pix_fmt',
    String(plan.render.pixFmt),
    '-b:v',
    String(plan.render.videoBitrate),
    '-maxrate',
    String(plan.render.maxrate),
    '-bufsize',
    String(plan.render.bufsize),
    '-r',
    String(plan.render.fps),
  );
  if (sourceProbe.hasAudio && loudnormFilter) args.push('-af', loudnormFilter);
  args.push(
    '-c:a',
    'aac',
    '-b:a',
    String(plan.render.audio.bitrate),
    '-ar',
    String(plan.render.audio.sampleRate),
    '-ac',
    String(plan.render.audio.channels),
  );
  args.push('-t', String(duration), '-movflags', '+faststart');
  args.push(videoPath);

  log.push(`[ffmpeg] ${formatCommand(FFMPEG, args)}`);
  checkDeadline(deadline);
  const render = await runProcess(FFMPEG, args, {
    timeoutMs: remainingMs(deadline),
  });
  const renderStderr = render.stderr.toString();
  if (render.timedOut) {
    for (const line of tailLines(renderStderr, 30)) log.push(`[ffmpeg] ${line}`);
    throw new Error('render_timeout');
  }
  if (render.code !== 0) {
    for (const line of tailLines(renderStderr, 30)) log.push(`[ffmpeg] ${line}`);
    throw new Error(
      `ffmpeg exited ${render.code}: ${tailLines(renderStderr, 8).join(' | ') || 'no stderr'}`,
    );
  }
  if (render.stderr.length) {
    for (const line of tailLines(renderStderr, 12)) log.push(`[ffmpeg] ${line}`);
  }

  /* -- 4.5 cover ------------------------------------------------------ */
  checkDeadline(deadline);
  const coverPath = path.join(platformDir, names.cover);
  const framePath = path.join(segmentDir, 'cover-frame.png');
  // The cover time is relative to the segment start, the top level cover is
  // shifted by the segment start as well so every clip gets a frame of its
  // own timeline.
  const atSec = Math.min(
    Math.max(0, cover.atSec + segmentStart),
    Math.max(0, sourceProbe.duration - 0.1),
  );
  const frameArgs = [
    '-y',
    '-hide_banner',
    '-v',
    'error',
    '-ss',
    String(atSec),
    '-i',
    sourcePath,
    '-frames:v',
    '1',
    '-f',
    'image2',
    '-c:v',
    'png',
    framePath,
  ];
  log.push(`[ffmpeg] ${formatCommand(FFMPEG, frameArgs)}`);
  const frame = await runProcess(FFMPEG, frameArgs, {
    timeoutMs: remainingMs(deadline),
  });
  if (frame.code !== 0) {
    throw new Error(`cover_frame_failed: ${tailLines(frame.stderr.toString(), 5).join(' | ')}`);
  }

  const coverArgs = [
    WORKER_PY,
    'cover',
    '--frame',
    framePath,
    '--out',
    coverPath,
    '--width',
    String(cover.width),
    '--height',
    String(cover.height),
    '--title',
    cover.title,
    '--subtitle',
    cover.subtitle,
    '--title-font-size',
    String(cover.titleFontSize),
    '--subtitle-font-size',
    String(cover.subtitleFontSize),
  ];
  log.push(`[python] ${formatCommand(PYTHON, coverArgs)}`);
  const coverRun = await runProcess(PYTHON, coverArgs, {
    timeoutMs: remainingMs(deadline),
  });
  if (coverRun.code !== 0) {
    throw new Error(
      `cover_render_failed: ${tailLines(coverRun.stderr.toString(), 5).join(' | ') || coverRun.stdout.toString()}`,
    );
  }
  let coverResult;
  try {
    coverResult = JSON.parse(coverRun.stdout.toString());
  } catch {
    throw new Error('cover_render_invalid_json');
  }
  if (!coverResult.ok) throw new Error(String(coverResult.error || 'cover_render_failed'));
  log.push(`[cover ${position}] ${cover.width}x${cover.height} at ${atSec.toFixed(3)}s`);

  /* -- 4.6 publish kit ------------------------------------------------ */
  const publishPath = path.join(platformDir, names.copy);
  const publish = {
    platform: plan.platform,
    title: copy.title,
    description: copy.description,
    tags: copy.tags,
  };
  await fsp.writeFile(publishPath, `${JSON.stringify(publish, null, 2)}\n`, 'utf8');

  const zipPath = path.join(platformDir, names.zip);
  const zip = createZip([
    { name: names.video, data: await fsp.readFile(videoPath) },
    { name: names.cover, data: await fsp.readFile(coverPath) },
    { name: names.copy, data: await fsp.readFile(publishPath) },
  ]);
  await fsp.writeFile(zipPath, zip);
  log.push(`[zip ${position}] ${names.zip} entries=${listZipEntries(zip).length} bytes=${zip.length}`);

  /* -- 5 self check --------------------------------------------------- */
  const selfCheck = await runSelfCheck({
    plan,
    captions,
    cover,
    videoPath,
    coverPath,
    zipPath,
    duration,
    deadline,
    log,
  });

  const stat = await fsp.stat(videoPath);
  log.push(
    `[selfcheck ${position}] ${names.video} duration=${round(selfCheck.duration, 3)}s ` +
      `bytes=${stat.size} subtitle_ratio=${selfCheck.ratio === null ? 'n/a' : round(selfCheck.ratio, 2)}`,
  );
  return {
    platform: plan.platform,
    index: position,
    video: `${plan.platform}/${names.video}`,
    cover: `${plan.platform}/${names.cover}`,
    copy: `${plan.platform}/${names.copy}`,
    zip: `${plan.platform}/${names.zip}`,
    durationSec: round(selfCheck.duration, 3),
    width: selfCheck.width,
    height: selfCheck.height,
    bytes: stat.size,
  };
}

async function runSelfCheck({
  plan,
  captions,
  cover,
  videoPath,
  coverPath,
  zipPath,
  duration,
  deadline,
  log,
}) {
  const probe = summarizeProbe(await ffprobeJson(videoPath));
  const checks = [];

  const widthOk = probe.width === plan.render.width;
  checks.push(['width', widthOk, `${probe.width}`]);
  const heightOk = probe.height === plan.render.height;
  checks.push(['height', heightOk, `${probe.height}`]);
  const fpsOk = Math.abs(probe.fps - plan.render.fps) < 0.05;
  checks.push(['fps', fpsOk, `${round(probe.fps, 3)}`]);
  const audioOk = probe.hasAudio;
  checks.push(['audio_stream', audioOk, probe.audioCodec || 'none']);
  const durationOk = Math.abs(probe.duration - duration) <= 0.2;
  checks.push(['duration', durationOk, `${round(probe.duration, 3)} vs ${duration}`]);

  log.push(
    `[selfcheck] ffprobe width=${probe.width} height=${probe.height} fps=${round(probe.fps, 3)} ` +
      `audio=${probe.hasAudio ? 'yes' : 'no'} duration=${round(probe.duration, 3)}`,
  );

  // cover size
  const coverProbe = summarizeProbe(await ffprobeJson(coverPath));
  const coverOk = coverProbe.width === cover.width && coverProbe.height === cover.height;
  checks.push(['cover_size', coverOk, `${coverProbe.width}x${coverProbe.height}`]);
  log.push(
    `[selfcheck] cover ${coverProbe.width}x${coverProbe.height} ` +
      `(expected ${cover.width}x${cover.height})`,
  );

  // zip entries
  const zipEntries = listZipEntries(await fsp.readFile(zipPath));
  const zipOk = zipEntries.length === 3;
  checks.push(['zip_entries', zipOk, zipEntries.join(',')]);
  log.push(`[selfcheck] zip entries=${zipEntries.length} [${zipEntries.join(', ')}]`);

  // subtitle burn proof
  const captionTime = pickCaptionTime(captions, 0, duration);
  const backgroundTime = pickBackgroundTime(captions, 0, duration);
  let ratio = null;
  if (captionTime !== null) {
    const captionFrame = await extractGrayFrame(
      videoPath,
      captionTime,
      probe.width,
      probe.height,
      deadline,
    );
    if (captionFrame) {
      const regionTop = Math.max(0, captions[0].y - 120);
      const regionBottom = Math.min(probe.height, captions[0].y + 260);
      const captionDensity = edgeDensity(
        captionFrame,
        probe.width,
        probe.height,
        regionTop,
        regionBottom,
      );
      let reference = null;
      if (backgroundTime !== null) {
        const backgroundFrame = await extractGrayFrame(
          videoPath,
          backgroundTime,
          probe.width,
          probe.height,
          deadline,
        );
        if (backgroundFrame) {
          reference = edgeDensity(
            backgroundFrame,
            probe.width,
            probe.height,
            regionTop,
            regionBottom,
          );
        }
      }
      if (reference === null) {
        // fall back to a caption free band of the very same frame
        reference = edgeDensity(
          captionFrame,
          probe.width,
          probe.height,
          regionBottom + 40,
          regionBottom + 380,
        );
      }
      ratio = reference > 0 ? captionDensity / reference : captionDensity > 0 ? Infinity : 0;
      const ratioText = Number.isFinite(ratio) ? round(ratio, 2) : 'inf';
      log.push(
        `[selfcheck] subtitle_edge_density caption_t=${captionTime}s background_t=` +
          `${backgroundTime === null ? 'same-frame band' : `${backgroundTime}s`} ` +
          `caption=${round(captionDensity, 4)} background=${round(reference, 4)} ratio=${ratioText}`,
      );
      checks.push(['subtitle_burned', ratio > 1.5, `ratio=${ratioText}`]);
    } else {
      log.push('[selfcheck] subtitle frame extraction failed');
      checks.push(['subtitle_burned', false, 'frame extraction failed']);
    }
  } else {
    log.push('[selfcheck] no captions in plan -> burn check skipped');
  }

  const failed = checks.filter(([, ok]) => !ok);
  if (failed.length) {
    const summary = failed.map(([name, , value]) => `${name}=${value}`).join(', ');
    throw new Error(`selfcheck_failed: ${summary}`);
  }
  log.push('[selfcheck] all checks passed');

  return {
    duration: probe.duration,
    width: probe.width,
    height: probe.height,
    fps: probe.fps,
    ratio,
  };
}

/* -------------------------------------------------------------------------- */
/* job registry + queue                                                        */
/* -------------------------------------------------------------------------- */

const jobs = new Map();
const jobOrder = [];

function rememberJob(jobId, result) {
  jobs.set(jobId, result);
  jobOrder.push(jobId);
  if (jobOrder.length > 200) {
    const dropped = jobOrder.shift();
    jobs.delete(dropped);
  }
}

let active = 0;
const waiting = [];

function acquireSlot() {
  if (active < MAX_CONCURRENCY) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  active -= 1;
  const next = waiting.shift();
  if (next) {
    active += 1;
    next();
  }
}

function makeJobId() {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  const rand = Math.floor(Math.random() * 10000)
    .toString()
    .padStart(4, '0');
  return `clip-${stamp}-${rand}`;
}

/* -------------------------------------------------------------------------- */
/* http helpers                                                                */
/* -------------------------------------------------------------------------- */

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
};

function serveFile(req, res, file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    sendJson(res, 404, { error: 'output_not_found' });
    return;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: 'output_not_found' });
    return;
  }
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : stat.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
      });
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
  });
  fs.createReadStream(file).pipe(res);
}

function safeJoin(root, relative) {
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const parts = decoded.split('/').filter((part, index, all) => !(part === '' && index === all.length - 1));
  if (!parts.length) return null;
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..' || part.includes('\\')) return null;
  }
  const full = path.resolve(root, ...parts);
  const prefix = path.resolve(root) + path.sep;
  if (!full.startsWith(prefix)) return null;
  return full;
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('payload_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/* -------------------------------------------------------------------------- */
/* produce (TrendLab 一键出片)                                                */
/* -------------------------------------------------------------------------- */

/**
 * 出片任务：出图 + 装配要十几分钟，**绝不能同步阻塞**。
 * POST /produce 立刻返回 jobId，任务在后台跑，GET /produce/:jobId 查实时状态。
 */
const PRODUCE_MODULE = './produce_from_remix.mjs';
const PRODUCE_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const produceJobs = new Map();
const produceJobOrder = [];

function rememberProduceJob(jobId, job) {
  produceJobs.set(jobId, job);
  produceJobOrder.push(jobId);
  while (produceJobOrder.length > 100) {
    const dropped = produceJobOrder.shift();
    if (dropped !== jobId) produceJobs.delete(dropped);
  }
}

function setProduceProgress(job, progress) {
  if (typeof progress !== 'string') return;
  const text = progress.trim().slice(0, 200);
  if (!text) return;
  job.progress = text;
  job.updatedAt = Date.now();
}

/** produceFromRemix 的 onProgress 可能给字符串，也可能给 { stage, done, total } */
function normalizeProduceProgress(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const label = (typeof value.progress === 'string' && value.progress.trim())
    || (typeof value.stage === 'string' && value.stage.trim());
  const done = Number(value.done ?? value.current ?? value.index);
  const total = Number(value.total ?? value.count);
  if (label && Number.isFinite(done) && Number.isFinite(total) && total > 0) {
    return `${label} ${Math.min(total, Math.max(0, Math.round(done)))}/${Math.round(total)}`;
  }
  return label;
}

function countProduceFrames(dir) {
  try {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        total += countProduceFrames(path.join(dir, entry.name));
        continue;
      }
      if (PRODUCE_IMAGE_RE.test(entry.name)) total += 1;
    }
    return total;
  } catch {
    return 0;
  }
}

/** 分镜表里的总镜数（如果流水线把 shotlist 写进了工作目录） */
function readProduceShotTotal(dir) {
  for (const name of ['shotlist.json', 'shotlist_expanded.json', 'shots.json']) {
    try {
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      const parsed = JSON.parse(raw);
      const shots = Array.isArray(parsed) ? parsed : parsed?.shots;
      if (Array.isArray(shots) && shots.length) return shots.length;
    } catch {
      // 没有就算了，进度只报已出的帧数
    }
  }
  return 0;
}

/** 没有 onProgress 回调时的兜底：数工作目录里的图片，报告「出图 N/M」 */
function watchProduceFrames(job, workDir) {
  const timer = setInterval(() => {
    if (job.status !== 'running') return;
    const frames = countProduceFrames(workDir);
    if (!frames || frames === job.frames) return;
    job.frames = frames;
    const total = readProduceShotTotal(workDir);
    setProduceProgress(job, total ? `出图 ${frames}/${total}` : `出图 ${frames} 帧`);
  }, 2000);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

/** 产物在输出根目录内才给 URL（绝不把目录外的路径暴露出去） */
function produceOutputUrl(file) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const full = path.resolve(file);
  const root = path.resolve(OUTPUT_ROOT);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  const relative = path.relative(root, full).split(path.sep).join('/');
  return relative ? `/outputs/${relative}` : null;
}

function buildProduceResult(job, raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const filmPath = typeof source.filmPath === 'string' ? source.filmPath : null;
  const posterPath = typeof source.posterPath === 'string' ? source.posterPath : null;
  const zipPath = typeof source.zipPath === 'string' ? source.zipPath : null;
  const outputs = {};
  for (const [key, file] of [['film', filmPath], ['poster', posterPath], ['zip', zipPath]]) {
    const url = produceOutputUrl(file);
    if (url) outputs[key] = { name: path.basename(file), url };
  }
  return {
    ok: true,
    workDir: typeof source.workDir === 'string' ? source.workDir : job.workDir,
    filmPath,
    posterPath,
    zipPath,
    shots: source.shots ?? null,
    durationSec: source.durationSec ?? null,
    outputs,
  };
}

/**
 * 失败必须带明确原因 —— ComfyUI 没起、帧缺失、装配失败，各说各的。
 * 绝不吞掉原始报错。
 */
function describeProduceError(error) {
  const raw = String(error?.message || error || 'produce_failed').trim() || 'produce_failed';
  if (/ERR_MODULE_NOT_FOUND|Cannot find module|ERR_MODULE_NOT_IMPORTED/i.test(raw)) {
    return `produce_module_missing: 出片模块尚未落盘（${raw}）。`;
  }
  if (/comfy/i.test(raw) && /(ECONNREFUSED|fetch failed|未启动|not running|unavailable|timeout|down)/i.test(raw)) {
    return `comfyui_not_running: 本机 ComfyUI 未启动（${raw}）。请先启动 ComfyUI 再出一键出片。`;
  }
  if (/missing_frames|frames?_missing/i.test(raw) || /(frame|帧).{0,12}(missing|缺少|缺失|找不到|not found)/i.test(raw)) {
    return `frames_missing: 出图帧缺失（${raw}）。`;
  }
  if (/(assemble|装配|ffmpeg|mux|make_sample|render_video)/i.test(raw)) {
    return `assemble_failed: 装配成片失败（${raw}）。`;
  }
  return raw;
}

async function loadProduceModule() {
  const module = await import(PRODUCE_MODULE);
  if (typeof module?.produceFromRemix !== 'function') {
    throw new Error('produce_module_missing: scripts/produce_from_remix.mjs 未导出 produceFromRemix');
  }
  return module;
}

async function runProduceJob(job, payload, produceModule) {
  const watcher = watchProduceFrames(job, payload.workDir);
  try {
    const raw = await produceModule.produceFromRemix({
      remix: payload.remix,
      analysis: payload.analysis,
      product: payload.product,
      workDir: payload.workDir,
      onProgress: (value) => setProduceProgress(job, normalizeProduceProgress(value)),
    });
    if (!raw || typeof raw !== 'object' || raw.ok === false) {
      throw new Error(String(raw?.error || 'produce_failed: 出片流程返回失败'));
    }
    job.result = buildProduceResult(job, raw);
    job.status = 'completed';
    job.progress = '出片完成';
    job.updatedAt = Date.now();
  } catch (error) {
    job.status = 'failed';
    job.error = describeProduceError(error);
    job.progress = '出片失败';
    job.updatedAt = Date.now();
  } finally {
    clearInterval(watcher);
  }
}

/* -------------------------------------------------------------------------- */
/* routes                                                                      */
/* -------------------------------------------------------------------------- */

async function handleHealth(res) {
  if (!FFMPEG) {
    sendJson(res, 200, {
      ok: false,
      error: 'ffmpeg_not_found',
      version: AGENT_VERSION,
      trend: TREND_HEALTH,
    });
    return;
  }
  const probe = await runProcess(FFMPEG, ['-version'], { timeoutMs: 10000 });
  const firstLine = probe.stdout.toString().split('\n')[0] || '';
  const match = /ffmpeg version n?(\d+(?:\.\d+)*)/.exec(firstLine);
  let version = match ? match[1] : '';
  if (version && version.split('.').length === 2) version = `${version}.0`;
  sendJson(res, 200, {
    ok: probe.code === 0,
    ffmpeg: version || 'unknown',
    ffmpegPath: FFMPEG,
    version: AGENT_VERSION,
    trend: TREND_HEALTH,
  });
}

async function handleRender(req, res) {
  let raw;
  try {
    raw = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { status: 'failed', error: `invalid_json: ${error.message}` });
    return;
  }
  // Accept both a bare RenderPlan and { plan: RenderPlan }.
  const plan = raw?.plan?.segments ? raw.plan : raw;
  const jobId = String(plan.jobId || makeJobId());
  if (!JOB_ID_RE.test(jobId)) {
    sendJson(res, 400, { status: 'failed', error: 'invalid_job_id' });
    return;
  }

  await acquireSlot();
  let result;
  try {
    result = await renderPlan(plan, jobId);
  } catch (error) {
    result = {
      jobId,
      status: 'failed',
      error: error?.message || 'render_failed',
      log: [],
      warnings: [],
    };
  } finally {
    releaseSlot();
  }
  rememberJob(jobId, result);
  sendJson(res, result.status === 'succeeded' ? 200 : 500, result);
}

async function handleAnalyze(req, res) {
  let raw;
  try {
    raw = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `invalid_json: ${error.message}` });
    return;
  }
  const input = typeof raw?.url === 'string' ? raw.url.trim() : '';
  if (!input) {
    sendJson(res, 400, { ok: false, error: 'url_required: 请提供非空视频 URL 或本地路径' });
    return;
  }
  // 分享文案原文（#话题标签 + 标题文案）：可选，用来纠正转录里的同音错字
  const sourceText = normalizeSourceText(raw?.sourceText);
  try {
    const analysis = await analyzeVideo(
      { input, workRoot: TREND_WORK_ROOT, sourceText },
      { logger: (message) => process.stderr.write(`[trend] ${message}\n`) },
    );
    sendJson(res, 200, { ok: true, analysis });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error?.message || 'analyze_failed' });
  }
}

async function handleRemix(req, res) {
  let raw;
  try {
    raw = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `invalid_json: ${error.message}` });
    return;
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    !raw.analysis ||
    typeof raw.analysis !== 'object' ||
    Array.isArray(raw.analysis) ||
    !raw.product ||
    typeof raw.product !== 'object' ||
    Array.isArray(raw.product)
  ) {
    sendJson(res, 400, { ok: false, error: 'analysis_and_product_required: 请提供 analysis 与 product 对象' });
    return;
  }
  try {
    const remix = await remixScript(
      { analysis: raw.analysis, product: raw.product },
      { logger: (message) => process.stderr.write(`[trend] ${message}\n`) },
    );
    sendJson(res, 200, { ok: true, remix });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error?.message || 'remix_failed' });
  }
}

async function handleCollectFeed(req, res) {
  const text = await readBody(req);
  let raw = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `invalid_json: ${error.message}` });
      return;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    sendJson(res, 400, { ok: false, error: 'invalid_body: 请求体必须是 JSON 对象' });
    return;
  }
  if (raw.accounts !== undefined && !Array.isArray(raw.accounts)) {
    sendJson(res, 400, { ok: false, error: 'invalid_accounts: accounts 必须是数组' });
    return;
  }
  if (
    raw.limit !== undefined &&
    (!Number.isFinite(Number(raw.limit)) || Number(raw.limit) <= 0 || Number(raw.limit) > 200)
  ) {
    sendJson(res, 400, { ok: false, error: 'invalid_limit: limit 必须是 1-200 的正整数' });
    return;
  }
  let dailyHotBase;
  try {
    dailyHotBase = resolveDailyHotBase(raw.dailyHotBase || TREND_DAILYHOT_BASE);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error?.message || 'invalid_daily_hot_base' });
    return;
  }
  try {
    const result = await collectTrendFeed(
      {
        accounts: raw.accounts || [],
        dailyHotBase,
        limit: raw.limit !== undefined ? Number(raw.limit) : undefined,
      },
      { logger: (message) => process.stderr.write(`[trend-feed] ${message}\n`) },
    );
    sendJson(res, 200, result);
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error?.message || 'collect_feed_failed' });
  }
}

function handleJob(res, jobId) {
  const result = jobs.get(jobId);
  if (!result) {
    sendJson(res, 404, { jobId, status: 'unknown', error: 'job_not_found' });
    return;
  }
  sendJson(res, 200, result);
}

async function handleProduce(req, res) {
  const text = await readBody(req);
  let raw = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `invalid_json: ${error.message}` });
      return;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    sendJson(res, 400, { ok: false, error: 'invalid_body: 请求体必须是 JSON 对象' });
    return;
  }
  for (const key of ['remix', 'analysis', 'product']) {
    const value = raw[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      sendJson(res, 400, { ok: false, error: `${key}_object_required: ${key} 必须是对象` });
      return;
    }
  }

  // 出片模块可能还没落盘 —— 先探一次，缺了就明确报错，不假装受理
  let produceModule;
  try {
    produceModule = await loadProduceModule();
  } catch (error) {
    const message = describeProduceError(error);
    sendJson(res, 503, { ok: false, error: 'produce_module_missing', message });
    return;
  }

  const jobId = `produce-${makeJobId()}`;
  // 工作目录默认放在渲染机输出根目录下（客户端只能指定根目录内的子目录）
  let workDir = path.join(OUTPUT_ROOT, jobId);
  if (typeof raw.workDir === 'string' && raw.workDir.trim()) {
    const requested = path.resolve(raw.workDir.trim());
    const root = path.resolve(OUTPUT_ROOT);
    if (requested !== root && requested.startsWith(root + path.sep)) workDir = requested;
  }

  const job = {
    jobId,
    status: 'running',
    progress: '拆解分镜',
    result: null,
    error: null,
    workDir,
    frames: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  rememberProduceJob(jobId, job);
  // 让 /outputs/<jobId>/<file> 能定位到这批产物
  jobOrder.push(jobId);

  // 先回执，再干活 —— 出图十几分钟，不能占着连接
  sendJson(res, 200, { ok: true, jobId, status: job.status, progress: job.progress });
  void runProduceJob(
    job,
    { remix: raw.remix, analysis: raw.analysis, product: raw.product, workDir },
    produceModule,
  );
}

function handleProduceJob(res, jobId) {
  const job = produceJobs.get(jobId);
  if (!job) {
    sendJson(res, 404, { jobId, status: 'unknown', error: 'produce_job_not_found' });
    return;
  }
  sendJson(res, 200, {
    jobId: job.jobId,
    status: job.status,
    progress: job.progress,
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  });
}

function handleOutputs(req, res, relative) {
  const parts = relative.split('/');
  let root = null;
  let rest = relative;

  // /outputs/<jobId>/<platform>/<file> — explicit job directory
  if (parts.length >= 3) {
    const candidate = safeJoin(OUTPUT_ROOT, parts[0]);
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      root = candidate;
      rest = parts.slice(1).join('/');
    }
  }

  // /outputs/<platform>/<file> — newest job that owns that path
  if (!root) {
    for (let i = jobOrder.length - 1; i >= 0; i -= 1) {
      const candidate = path.join(OUTPUT_ROOT, jobOrder[i]);
      const file = safeJoin(candidate, relative);
      if (file && fs.existsSync(file)) {
        root = candidate;
        rest = relative;
        break;
      }
    }
  }

  if (!root) {
    sendJson(res, 404, { error: 'output_not_found' });
    return;
  }
  const file = safeJoin(root, rest);
  if (!file) {
    sendJson(res, 400, { error: 'invalid_path' });
    return;
  }
  serveFile(req, res, file);
}

/* -------------------------------------------------------------------------- */
/* server                                                                      */
/* -------------------------------------------------------------------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // 鉴权：/health 放行（只暴露健康状态），其余端点一律要 bearer token。
  if (AGENT_TOKEN && pathname !== '/health' && !tokenMatches(extractToken(req))) {
    sendJson(res, 401, { error: 'unauthorized', message: '渲染机需要有效的 RENDER_AGENT_TOKEN。' });
    return;
  }

  try {
    if (req.method === 'GET' && pathname === '/health') {
      await handleHealth(res);
      return;
    }
    if (req.method === 'POST' && pathname === '/render') {
      await handleRender(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/analyze') {
      await handleAnalyze(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/remix') {
      await handleRemix(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/collect-feed') {
      await handleCollectFeed(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/produce') {
      await handleProduce(req, res);
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/produce/')) {
      handleProduceJob(res, decodeURIComponent(pathname.slice('/produce/'.length)));
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/jobs/')) {
      handleJob(res, decodeURIComponent(pathname.slice('/jobs/'.length)));
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/outputs/')) {
      handleOutputs(req, res, pathname.slice('/outputs/'.length));
      return;
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.json')) {
      sendJson(res, 200, {
        ok: true,
        agent: 'clip-render-agent',
        version: AGENT_VERSION,
        endpoints: [
          'GET /health',
          'POST /render',
          'GET /jobs/:jobId',
          'GET /outputs/:path',
          'POST /analyze',
          'POST /remix',
          'POST /collect-feed',
          'POST /produce',
          'GET /produce/:jobId',
        ],
        outputRoot: OUTPUT_ROOT,
      });
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  } catch (error) {
    sendJson(res, 500, { status: 'failed', error: error?.message || 'internal_error' });
  }
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : PORT;
  process.stdout.write(`render-agent listening on http://${HOST}:${actualPort}\n`);
  process.stdout.write(
    `render-agent output root: ${OUTPUT_ROOT} (ffmpeg: ${FFMPEG || 'not found'})\n`,
  );
});

function shutdown() {
  killAllChildren();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (error) => {
  process.stderr.write(`render-agent uncaught: ${error?.stack || error}\n`);
});

export { renderPlan, createZip, listZipEntries, edgeDensity };
