#!/usr/bin/env bash
# 启动带云端 LLM 的渲染机（MiniMax OpenAI 兼容）。
#
# key 只从钥匙串读，不写文件、不进命令行（ps 可见）。
# 用法：scripts/start-render-agent-cloud.sh [日志路径]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG="${1:-/tmp/render-agent-cloud.log}"

export TREND_LLM_PROVIDER=openai
export TREND_LLM_CLOUD_URL="${TREND_LLM_CLOUD_URL:-https://api.minimax.chat/v1}"
export TREND_LLM_CLOUD_MODEL="${TREND_LLM_CLOUD_MODEL:-MiniMax-M4}"
export TREND_LLM_CLOUD_MAX_TOKENS="${TREND_LLM_CLOUD_MAX_TOKENS:-32768}"
# 推理强度：默认 low（实测 440s → 136s）；写 auto 走云端默认（=max）
export TREND_LLM_CLOUD_REASONING_EFFORT="${TREND_LLM_CLOUD_REASONING_EFFORT:-low}"
export TREND_ASR_PROVIDER="${TREND_ASR_PROVIDER:-local}"

if [ -z "${TREND_LLM_CLOUD_KEY:-}" ]; then
  TREND_LLM_CLOUD_KEY="$(security find-generic-password -a "$USER" -s minimax-api-key -w)"
  export TREND_LLM_CLOUD_KEY
fi
if [ -z "$TREND_LLM_CLOUD_KEY" ]; then
  echo "找不到钥匙串里的 minimax-api-key" >&2
  exit 1
fi

cd "$ROOT"
exec node scripts/render-agent.mjs > "$LOG" 2>&1
