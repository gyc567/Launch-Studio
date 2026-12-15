/**
 * 样片制作入口 —— 《倒转五秒》中文短剧样片。
 *
 * 全本机程序化合成：零积分、零联网、零 AI 生成 API。
 *   画面  Python + Pillow 渲染设计感关键帧（scripts/make_sample.py）
 *   旁白  macOS `say -v Tingting`（系统 TTS）
 *   配乐  ffmpeg lavfi 合成（雨声 + drone + 心跳）
 *
 * 用法：
 *   node scripts/make-sample.mjs                 # 输出到 public/sample/
 *   node scripts/make-sample.mjs --out /tmp/x    # 输出到别处
 *   node scripts/make-sample.mjs --check         # 只做环境自检
 *
 * 产物（文件名在 src/catalog.ts、src/clip/sample.ts 等处被硬编码引用，不要改名）：
 *   launch-film.mp4 / launch-film-no-music.mp4 / voiceover.mp3 / captions.vtt
 *   launch-copy.txt / poster.jpg / MEDIA-LICENSE.txt / launch-kit.zip
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const engine = path.join(here, 'make_sample.py')

const REQUIRED = ['ffmpeg', 'ffprobe', 'say', 'python3']
const FONT = '/System/Library/Fonts/Hiragino Sans GB.ttc'

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

function checkToolchain() {
  for (const tool of REQUIRED) {
    const probe = spawnSync('which', [tool], { encoding: 'utf8' })
    if (probe.status !== 0) fail(`缺少工具 ${tool} —— 本样片必须全本机合成`)
  }
  if (!existsSync(FONT)) fail(`缺少中文字体 ${FONT}`)
  const voices = spawnSync('say', ['-v', '?'], { encoding: 'utf8' })
  const zh = voices.stdout.split('\n').filter(line => line.includes('zh_CN'))
  if (zh.length === 0) fail('系统没有 zh_CN 语音，无法合成中文旁白')
  if (!zh.some(line => line.includes('Tingting'))) {
    console.warn('! 没有找到 Tingting，退回列表里的第一个 zh_CN 声音')
  }
}

const argv = process.argv.slice(2)
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('用法: node scripts/make-sample.mjs [--out <dir>] [--work <dir>] [--rate <n>] [--check]')
  process.exit(0)
}

checkToolchain()
if (argv.includes('--check')) {
  console.log('✓ 环境自检通过（ffmpeg / ffprobe / say / python3 / 中文字体 / zh_CN 语音）')
  process.exit(0)
}

const args = ['--out', 'public/sample', '--work', '/tmp/make-sample']
for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i]
  if (flag === '--out' || flag === '--work' || flag === '--rate') {
    const value = argv[i + 1]
    if (!value) fail(`${flag} 缺少参数`)
    args.push(flag, value)
    i += 1
  }
}

const result = spawnSync('python3', [engine, ...args], { cwd: root, stdio: 'inherit' })
if (result.error) fail(result.error.message)
if (result.status !== 0) process.exit(result.status ?? 1)

console.log('\n✓ 样片已生成到 public/sample/')
