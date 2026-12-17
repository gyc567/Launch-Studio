#!/usr/bin/env node
/**
 * 样片云端生成管线 —— 用**小云雀出首帧 + 即梦出视频段**。
 *
 * 与 `scripts/gen_local_frames.py`（本机 ComfyUI，0 积分）**共用同一份分镜**
 * `samples/ai-sample/shotlist.json`，所以两条路径产出的片子结构一致、可互换。
 *
 * 设计原则（沿用本项目的一贯做法）：
 *   · **花钱前先报价**：--dry-run 打印每个模型、每个参数组合的价格与合计，不花一分
 *   · **余额不足就明确报错**：不静默跳过、不拿便宜模型糊弄
 *   · **断点续跑**：已存在的产物跳过（--force 可重做）
 *   · **失败记账**：失败的镜头写进 manifest，下次重跑只补失败的
 *
 * 用法：
 *   node scripts/gen_cloud_sample.mjs --dry-run          # 只报价，不花钱
 *   node scripts/gen_cloud_sample.mjs --images           # 只出首帧（小云雀）
 *   node scripts/gen_cloud_sample.mjs --clips --frames S02,S08   # 只出指定镜的视频段（即梦）
 *   node scripts/gen_cloud_sample.mjs --all              # 首帧 + 视频段
 *   node scripts/gen_cloud_sample.mjs --images --force   # 重做已存在的
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const shotlistPath = path.join(root, 'samples/ai-sample/shotlist.json')
const outDir = path.join(root, 'samples/ai-sample/cloud')
const manifestPath = path.join(outDir, 'manifest.json')

const PIPPIT = process.env.PIPPIT_CLI ?? '/Users/jie/.hermes/node/bin/pippit-tool-cli'
const JIMENG = process.env.JIMENG_CLI ?? 'jimeng-novel'

/** 小云雀图片模型（显示名，见 `pippit-tool-cli model list --type image`） */
const IMAGE_MODEL = process.env.CLIP_IMAGE_MODEL ?? 'Seedream 5.0 Lite'
/** 即梦视频模型 key（见 `jimeng-novel model list --type video`） */
const VIDEO_MODEL = process.env.CLIP_VIDEO_MODEL ?? 'seedance2.0_fast_vision'
/** 小云雀单张图片的积分（实测：Seedream 5.0 Lite 2K = 6 分/张） */
const IMAGE_COST = Number(process.env.CLIP_IMAGE_COST ?? 6)
/** 即梦视频每秒积分（实测：seedance2.0_fast_vision 4 秒 = 24 分 → 6 分/秒） */
const VIDEO_COST_PER_SEC = Number(process.env.CLIP_VIDEO_COST_PER_SEC ?? 6)

/** 要做成视频段的镜头（爆点镜优先，其余用静帧 + Ken Burns） */
const CLIP_SHOTS = (process.env.CLIP_VIDEO_SHOTS ?? 'S02,S06,S08,S10,S13').split(',').map(s => s.trim())

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function loadManifest() {
  if (!existsSync(manifestPath)) return { shots: {} }
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { shots: {} }
  }
}

function saveManifest(manifest) {
  mkdirSync(outDir, { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** 从 CLI 的 JSON 输出里挖数字（两个 CLI 都会夹带中文提示行） */
function parseJsonLoose(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/** 余额：小云雀与即梦的余额查询输出格式不同，各写一个 */
function balances() {
  const pippit = run(PIPPIT, ['get-credit-balance'])
  const pippitJson = parseJsonLoose(pippit.stdout)
  const jimeng = run(JIMENG, ['credit', 'get'])
  const jimengMatch = jimeng.stdout.match(/个人可用积分:\s*(\d+)/)
  return {
    pippit: pippitJson ? Number(pippitJson.total_remain_amount) : null,
    jimeng: jimengMatch ? Number(jimengMatch[1]) : null,
  }
}

function quote(shotlist, { images, clips }) {
  const lines = []
  let total = 0
  if (images) {
    const cost = shotlist.shots.length * IMAGE_COST
    total += cost
    lines.push(`小云雀首帧 ${shotlist.shots.length} 张 × ${IMAGE_COST} 分 = ${cost} 分（模型：${IMAGE_MODEL}）`)
  }
  if (clips.length) {
    const seconds = clips.length * 4
    const cost = seconds * VIDEO_COST_PER_SEC
    total += cost
    lines.push(`即梦视频段 ${clips.length} 镜 × 4 秒 × ${VIDEO_COST_PER_SEC} 分/秒 = ${cost} 分（模型：${VIDEO_MODEL}）`)
  }
  return { lines, total }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = name => args.includes(name)
  const option = name => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }

  if (!existsSync(shotlistPath)) {
    console.error(`❌ 找不到分镜文件：${shotlistPath}`)
    process.exit(1)
  }
  const shotlist = JSON.parse(readFileSync(shotlistPath, 'utf8'))
  const manifest = loadManifest()

  const dryRun = flag('--dry-run')
  // --dry-run 单独给时，默认把两种产物都算进报价
  const wantImages = flag('--images') || flag('--all') || (dryRun && !flag('--clips'))
  const wantClips = flag('--clips') || flag('--all') || (dryRun && !flag('--images'))
  const clipShotIds = option('--frames')
    ? option('--frames').split(',').map(s => s.trim())
    : CLIP_SHOTS
  const clipShots = shotlist.shots.filter(s => clipShotIds.includes(s.id))
  const force = flag('--force')

  if (!wantImages && !wantClips) {
    console.error('用法：--images | --clips [--frames S02,S08] | --all | --dry-run')
    process.exit(1)
  }

  const quoteInfo = quote(shotlist, { images: wantImages, clips: wantClips ? clipShots : [] })
  console.log('=== 报价（不花钱）===')
  for (const line of quoteInfo.lines) console.log(`  ${line}`)
  console.log(`  合计：${quoteInfo.total} 分`)

  if (dryRun) {
    const current = balances()
    console.log('\n=== 当前余额 ===')
    console.log(`  小云雀：${current.pippit ?? '查询失败'} 分`)
    console.log(`  即梦  ：${current.jimeng ?? '查询失败'} 分`)
    const enough = (current.pippit ?? 0) >= (wantImages ? shotlist.shots.length * IMAGE_COST : 0)
      && (current.jimeng ?? 0) >= (wantClips ? clipShots.length * 4 * VIDEO_COST_PER_SEC : 0)
    console.log(`\n${enough ? '✅ 余额够，可以跑' : '⚠️ 余额不够：先补额度再跑（脚本会明确报错，不会偷偷降级）'}`)
    return
  }

  // 真跑之前先查余额 —— 不够就明确报错，绝不静默跳过
  const current = balances()
  console.log('\n=== 余额 ===')
  console.log(`  小云雀：${current.pippit ?? '查询失败'} 分   即梦：${current.jimeng ?? '查询失败'} 分`)

  if (wantImages) {
    const need = shotlist.shots.length * IMAGE_COST
    if ((current.pippit ?? 0) < need) {
      console.error(`\n❌ 小云雀余额不足：需要 ${need} 分，现有 ${current.pippit ?? '未知'} 分。`)
      console.error('   小云雀每日刷新额度；也可以先跑 `node scripts/gen_local_frames.py`（0 积分）。')
      process.exit(2)
    }
  }
  if (wantClips && clipShots.length) {
    const need = clipShots.length * 4 * VIDEO_COST_PER_SEC
    if ((current.jimeng ?? 0) < need) {
      console.error(`\n❌ 即梦余额不足：需要 ${need} 分，现有 ${current.jimeng ?? '未知'} 分。`)
      console.error('   即梦积分不刷新，需要充值；或先用静态帧 + Ken Burns 出片。')
      process.exit(2)
    }
  }

  const framesDir = path.join(outDir, 'frames')
  const clipsDir = path.join(outDir, 'clips')
  mkdirSync(framesDir, { recursive: true })
  mkdirSync(clipsDir, { recursive: true })

  // ── 小云雀出首帧 ────────────────────────────────────────────────
  if (wantImages) {
    console.log('\n=== 小云雀出首帧 ===')
    const characterShot = shotlist.shots.find(s => s.id === shotlist.character?.lockShot)
    for (const shot of shotlist.shots) {
      const target = path.join(framesDir, `${shot.id}.png`)
      if (existsSync(target) && !force) {
        console.log(`  ${shot.id} 已存在，跳过`)
        continue
      }
      const reference = shot.referenceFrom
        ? path.join(framesDir, `${shot.referenceFrom}.png`)
        : null
      if (reference && !existsSync(reference)) {
        console.log(`  ⚠️ ${shot.id} 缺参考图 ${shot.referenceFrom}，先用纯文本生成`)
      }
      const prompt = `${shotlist.style}。${shot.prompt}。${shot.negative}`
      const imageArgs = [
        'generate-image',
        '--model', IMAGE_MODEL,
        '--prompt', prompt,
        '--ratio', '2',
        '--resolution', '2K',
      ]
      if (reference && existsSync(reference)) imageArgs.push('--image', reference)
      console.log(`  ${shot.id} 出图中…`)
      const created = run(PIPPIT, imageArgs)
      const createdJson = parseJsonLoose(created.stdout)
      if (created.code !== 0 || !createdJson?.run_id) {
        console.error(`  ❌ ${shot.id} 提交失败：${created.stderr || created.stdout}`)
        manifest.shots[shot.id] = { ...(manifest.shots[shot.id] ?? {}), image: 'failed', error: created.stderr || created.stdout }
        saveManifest(manifest)
        continue
      }
      const downloaded = run(PIPPIT, [
        'query-result',
        '--thread-id', String(createdJson.thread_id),
        '--run-id', String(createdJson.run_id),
        '--download-dir', framesDir,
      ])
      if (downloaded.code !== 0) {
        console.error(`  ❌ ${shot.id} 下载失败：${downloaded.stderr}`)
        manifest.shots[shot.id] = { ...(manifest.shots[shot.id] ?? {}), image: 'failed', error: downloaded.stderr }
        saveManifest(manifest)
        continue
      }
      // 下载后的文件名可能是 <run_id>.png，统一改名成 <SHOT_ID>.png
      const produced = readdirSync(framesDir).filter(name => name.endsWith('.png'))
      const renamed = produced.find(name => name.startsWith(String(createdJson.run_id)))
      if (renamed) renameSync(path.join(framesDir, renamed), target)
      console.log(`  ✓ ${shot.id} 完成`)
      manifest.shots[shot.id] = { ...(manifest.shots[shot.id] ?? {}), image: 'ok', runId: createdJson.run_id }
      saveManifest(manifest)
    }
    if (characterShot) console.log(`  角色定义镜：${characterShot.id}`)
  }

  // ── 即梦出视频段 ────────────────────────────────────────────────
  if (wantClips && clipShots.length) {
    console.log('\n=== 即梦出视频段 ===')
    // 即梦要一个画布（.jimeng/config.json）；没有就 init 一个
    const jimengDir = path.join(root, 'samples/ai-sample')
    if (!existsSync(path.join(jimengDir, '.jimeng/config.json'))) {
      const init = run(JIMENG, ['init'], { cwd: jimengDir })
      if (init.code !== 0) {
        console.error(`❌ 即梦画布初始化失败：${init.stderr || init.stdout}`)
        process.exit(3)
      }
      console.log('  已初始化即梦画布')
    }
    for (const shot of clipShots) {
      const target = path.join(clipsDir, `${shot.id}.mp4`)
      if (existsSync(target) && !force) {
        console.log(`  ${shot.id} 已存在，跳过`)
        continue
      }
      const frame = path.join(framesDir, `${shot.id}.png`)
      if (!existsSync(frame)) {
        console.error(`  ❌ ${shot.id} 缺首帧 ${frame}，先生成首帧`)
        continue
      }
      const nodeKey = `sample/${shot.id}`
      const createArgs = [
        'node', 'create',
        '--key', nodeKey,
        '--type', 'video',
        '--model', VIDEO_MODEL,
        '--prompt', `${shot.motion}。${shotlist.style}。${shot.negative}`,
        '--first-frame', `file:${frame}`,
        '--param', 'duration=4',
        '--param', 'ratio=2',
      ]
      const created = run(JIMENG, createArgs)
      if (created.code !== 0) {
        console.error(`  ❌ ${shot.id} 建节点失败：${created.stderr || created.stdout}`)
        manifest.shots[shot.id] = { ...(manifest.shots[shot.id] ?? {}), clip: 'failed', error: created.stderr || created.stdout }
        saveManifest(manifest)
        continue
      }
      console.log(`  ${shot.id} 渲染中…`)
      const executed = run(JIMENG, ['node', 'run', '--key', nodeKey, '--wait', '600', '--out', clipsDir])
      if (executed.code !== 0) {
        console.error(`  ❌ ${shot.id} 渲染失败：${executed.stderr || executed.stdout}`)
        manifest.shots[shot.id] = { ...(manifest.shots[shot.id] ?? {}), clip: 'failed', error: executed.stderr || executed.stdout }
        saveManifest(manifest)
        continue
      }
      const result = run(JIMENG, ['node', 'result', '--key', nodeKey])
      console.log(`  ✓ ${shot.id} 完成`)
      manifest.shots[shot.id] = { ...(manifest.shots[shot.id] ?? {}), clip: 'ok', result: result.stdout.slice(0, 400) }
      saveManifest(manifest)
    }
  }

  console.log('\n=== 汇总 ===')
  for (const [id, info] of Object.entries(manifest.shots)) {
    console.log(`  ${id}: 图=${info.image ?? '-'} 视频=${info.clip ?? '-'}`)
  }
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
