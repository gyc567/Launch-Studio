#!/bin/bash
# 分镜工坊 · 本地预览一键启动
#
# 用法：./start-local.sh
# 打开：http://localhost:5173/   访问码：demo-local-preview-2026x

set -euo pipefail
cd "$(dirname "$0")"

# 系统 node 是 v22，这个项目要求 >=24 —— 必须用 nvm 切
export NVM_DIR="$HOME/.nvm"
# shellcheck disable=SC1091
. "$NVM_DIR/nvm.sh"
nvm use 24 >/dev/null

# 本地 D1（限流计数 + 一键剪辑词表）：
# cloudflare.config.ts 是在**构建期**读 process.env 的，
# 而 .dev.vars 是运行时变量 —— 所以这里必须把 id 导出成进程环境变量，绑定才生效。
if [ -f .dev.vars ]; then
  DB_ID=$(grep '^STARTER_RATE_LIMIT_DB_ID=' .dev.vars | cut -d= -f2- | tr -d '\r')
  if [ -n "$DB_ID" ]; then
    export STARTER_RATE_LIMIT_DB_ID="$DB_ID"
    echo "  本地 D1: $DB_ID"
  fi
fi

if [ ! -f .dev.vars ]; then
  echo "❌ 缺 .dev.vars（本地预览用的虚构 secret）"
  echo "   需要两个值：DEMO_ACCESS_CODE（≥24 字符）、SESSION_SECRET（≥32 字符）"
  exit 1
fi

# Homebrew 默认 ffmpeg 不含字幕滤镜；优先用 ffmpeg-full。
for prefix in /opt/homebrew/opt/ffmpeg-full/bin /usr/local/opt/ffmpeg-full/bin; do
  if [ -x "$prefix/ffmpeg" ]; then
    export PATH="$prefix:$PATH"
    export FFMPEG_PATH="$prefix/ffmpeg"
    export FFPROBE_PATH="$prefix/ffprobe"
    break
  fi
done

if ! curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8788/health; then
  echo "▶ 启动本地渲染机 http://127.0.0.1:8788/"
  node scripts/render-agent.mjs >/tmp/launch-studio-render-agent.log 2>&1 &
  echo $! >/tmp/launch-studio-render-agent.pid
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8788/health && break
    sleep 0.3
  done
  if ! curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8788/health; then
    echo "❌ 本地渲染机没有起来，请看 /tmp/launch-studio-render-agent.log"
    exit 1
  fi
fi

echo "▶ 分镜工坊 · http://localhost:5173/"
echo "  访问码：$(grep '^DEMO_ACCESS_CODE=' .dev.vars | cut -d= -f2-)"
echo

# --host 让它监听所有网卡（IPv4 + 局域网）。不加只听 IPv6 回环。
exec pnpm dev -- --host
