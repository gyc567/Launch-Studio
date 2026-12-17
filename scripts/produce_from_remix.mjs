/**
 * 出片编排：二创剧本 → 分镜表 → 本机出图 → 装配竖屏成片。
 *
 * 复用 M7 已经跑通的两段管线：
 *   ① `scripts/run_comfy_batch.sh` → `gen_local_frames.py`（Z-Image Turbo 出图）
 *   ② `scripts/make_sample_from_frames.py`（配音 + 字幕 VTT + 混音 + 封面 + 发布包）
 *
 * 所以这一步只做三件事：把二创剧本变成 shotlist、串起这两段、把产物路径交回去。
 *
 * 出图要十几分钟（每镜 1.5–2 分钟），因此**必须异步调用**：
 *   `produceFromRemix({ ..., onProgress })` 用回调报告阶段，不要在 HTTP 请求里同步等。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { remixToShotlist } from './remix_to_shotlist.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');

function run(cmd, args, { cwd = PROJECT_ROOT, timeoutMs = 0, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: process.env });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      out.push(text);
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line.trim());
    });
    child.stderr.on('data', (chunk) => err.push(chunk.toString()));
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }, timeoutMs)
      : null;
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`命令失败 (${code}): ${cmd} ${args.join(' ')}\n${err.join('').slice(-800)}`));
        return;
      }
      resolve({ stdout: out.join(''), stderr: err.join(''), timedOut });
    });
  });
}

/**
 * Produce a finished vertical video from a remix script.
 *
 * @param {object} input
 * @param {object} input.remix       二创剧本 JSON
 * @param {object} [input.analysis]  原视频拆解（提供品牌与品类）
 * @param {object} [input.product]   商品卡
 * @param {string} [input.workDir]   工作目录（默认系统临时目录下的 trend-produce-*）
 * @param {(p: {stage: string, detail?: string}) => void} [input.onProgress]
 */
export async function produceFromRemix({ remix, analysis = {}, product = {}, workDir, onProgress } = {}) {
  if (!remix || typeof remix !== 'object') {
    throw new Error('remix_required: 缺少二创剧本');
  }
  const report = (stage, detail) => {
    if (typeof onProgress === 'function') onProgress({ stage, detail });
  };

  const root = workDir
    ? path.resolve(workDir)
    : await fsp.mkdtemp(path.join(os.tmpdir(), 'trend-produce-'));
  await fsp.mkdir(root, { recursive: true });
  const framesDir = path.join(root, 'frames');
  const outDir = path.join(root, 'out');
  const shotlistPath = path.join(root, 'shotlist.json');
  await fsp.mkdir(framesDir, { recursive: true });
  await fsp.mkdir(outDir, { recursive: true });

  // ① 拆镜 → shotlist
  report('拆解分镜', '把四拍拆成可出图的子镜');
  const shotlist = await remixToShotlist({ remix, analysis, product });
  await fsp.writeFile(shotlistPath, JSON.stringify(shotlist, null, 2), 'utf8');
  const shotIds = shotlist.shots.map((shot) => shot.id);
  report('拆解分镜', `共 ${shotIds.length} 镜`);

  // ② 出图（本机 ComfyUI，十几分钟）
  report('出图', `0/${shotIds.length}`);
  let produced = 0;
  await run('bash', ['scripts/run_comfy_batch.sh', '--shots', shotIds.join(','), '--shotlist', shotlistPath, '--frames', framesDir], {
    timeoutMs: 0,
    onLine: (line) => {
      const match = line.match(/✓\s+(S\d+)/);
      if (match) {
        produced += 1;
        report('出图', `${produced}/${shotIds.length}`);
      }
    },
  });

  const missing = shotIds.filter((id) => !fs.existsSync(path.join(framesDir, `${id}.png`)));
  if (missing.length) {
    throw new Error(`frames_missing: ${missing.length} 镜没有出图（${missing.slice(0, 5).join(',')}）`);
  }

  // ③ 装配（配音 + 字幕 + 混音 + 封面 + 发布包）
  report('装配成片', '配音、字幕、混音、封面');
  await run(
    'python3',
    [
      'scripts/make_sample_from_frames.py',
      '--frames', framesDir,
      '--shotlist', shotlistPath,
      '--out', outDir,
      '--work', path.join(root, 'make-work'),
    ],
    { timeoutMs: 30 * 60 * 1000 },
  );

  const filmPath = path.join(outDir, 'launch-film.mp4');
  const posterPath = path.join(outDir, 'poster.jpg');
  const zipPath = path.join(outDir, 'launch-kit.zip');
  if (!fs.existsSync(filmPath)) throw new Error('assemble_failed: 成片没有产出');

  report('完成', path.basename(filmPath));
  return {
    ok: true,
    workDir: root,
    shotlistPath,
    framesDir,
    outDir,
    filmPath,
    posterPath,
    zipPath,
    shots: shotIds.length,
    durationSec: shotlist.shots.length
      ? Number(shotlist.shots[shotlist.shots.length - 1].end)
      : 0,
    title: shotlist.title,
    logline: shotlist.logline,
    outputs: {
      film: { name: 'launch-film.mp4', path: filmPath },
      poster: { name: 'poster.jpg', path: posterPath },
      zip: { name: 'launch-kit.zip', path: zipPath },
    },
  };
}

// CLI：node scripts/produce_from_remix.mjs --remix remix.json [--product product.json] [--out workdir]
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const readArg = (flag) => {
    const index = args.indexOf(flag);
    return index === -1 ? '' : args[index + 1] || '';
  };
  const remixPath = readArg('--remix');
  if (!remixPath) {
    console.error('用法: node scripts/produce_from_remix.mjs --remix remix.json [--product product.json] [--work dir]');
    process.exit(64);
  }
  const remix = JSON.parse(await fsp.readFile(remixPath, 'utf8'));
  const productPath = readArg('--product');
  const product = productPath ? JSON.parse(await fsp.readFile(productPath, 'utf8')) : {};
  const analysisPath = readArg('--analysis');
  const analysis = analysisPath ? JSON.parse(await fsp.readFile(analysisPath, 'utf8')) : {};
  const workDir = readArg('--work');
  try {
    const result = await produceFromRemix({
      remix,
      analysis,
      product,
      workDir: workDir || undefined,
      onProgress: ({ stage, detail }) => console.error(`[${stage}] ${detail || ''}`),
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`出片失败: ${error.message}`);
    process.exit(1);
  }
}
