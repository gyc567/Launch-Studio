#!/usr/bin/env bash
# 在一个 shell 生命周期内跑完「起 ComfyUI → 本机出图 → 关 ComfyUI」。
#
# 为什么要这样写：
#   ComfyUI 是本项目的**辅助进程**，不是常驻服务。之前把它单独放后台跑，
#   结果跑图的 shell 到时被 SIGTERM 时，连带把 ComfyUI 一起带走，
#   下一个批次直接 "Connection refused"。起停绑在同一个 shell 里就没有这个耦合。
#
# 用法：
#   scripts/run_comfy_batch.sh S04 S07 S08
#   scripts/run_comfy_batch.sh --shots S04,S07,S08
#   TREND_IMAGE_PROVIDER=jimeng scripts/run_comfy_batch.sh --shots S04 --approved <hash>
#   TREND_IMAGE_PROVIDER=pippit scripts/run_comfy_batch.sh --shots S04 --approved <hash>
#
# provider（TREND_IMAGE_PROVIDER，默认 comfy）：
#   comfy    起本机 ComfyUI → 出图（0 积分，本机行为一字未改）
#   jimeng   走即梦云端出图（**花积分**）→ 跳过本机 ComfyUI，云服务器上也能跑
#   pippit   走小云雀云端出图（**花积分**）→ 跳过本机 ComfyUI，云服务器上也能跑
#
# 退出码：出图脚本的退出码（0 = 全部镜头成功）。

set -uo pipefail

COMFY_ROOT="/Users/jie/ComfyUI-Installs/ComfyUI/ComfyUI"
COMFY_LOG="${COMFY_LOG:-/tmp/comfy-batch.log}"
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXTRA_PATHS="/Users/jie/Library/Application Support/Comfy Desktop/instance-model-paths/inst-1795999681265.yaml"

SHOTS=""
SHOTLIST="${SHOTLIST:-samples/ai-sample/shotlist.json}"
FRAMES_DIR="${FRAMES_DIR:-samples/ai-sample/frames}"
PROVIDER="${TREND_IMAGE_PROVIDER:-comfy}"
APPROVED=""
if [[ "${1:-}" == "--shots" ]]; then
  SHOTS="${2:-}"
  shift 2 || true
else
  SHOTS="$(IFS=,; echo "$*")"
  shift || true
fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --shotlist) SHOTLIST="$2"; shift 2 ;;
    --frames) FRAMES_DIR="$2"; shift 2 ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --approved) APPROVED="$2"; shift 2 ;;
    *) shift ;;
  esac
done

if [[ -z "$SHOTS" ]]; then
  echo "用法: $0 --shots S04,S07" >&2
  exit 64
fi

# ── 云端 provider（即梦 / 小云雀）：不需要本机 ComfyUI（云服务器上没有扩散模型）──
if [[ "$PROVIDER" == "jimeng" || "$PROVIDER" == "pippit" ]]; then
  echo "→ provider=$PROVIDER（云端出图），跳过本机 ComfyUI"
  cd "$PROJECT_ROOT"
  CLOUD_ARGS=(--provider "$PROVIDER" --shots "$SHOTS" --shotlist "$SHOTLIST" --out "$FRAMES_DIR")
  if [[ -n "$APPROVED" ]]; then
    CLOUD_ARGS+=(--approved "$APPROVED")
  fi
  python3 scripts/gen_frames.py "${CLOUD_ARGS[@]}"
  EXIT=$?
  echo "→ 出图脚本退出码 $EXIT"
  exit "$EXIT"
fi

cleanup() {
  if [[ -n "${COMFY_PID:-}" ]] && kill -0 "$COMFY_PID" 2>/dev/null; then
    echo "→ 关闭 ComfyUI (pid $COMFY_PID)"
    kill "$COMFY_PID" 2>/dev/null || true
    wait "$COMFY_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

cd "$COMFY_ROOT"
./.venv/bin/python3 -s main.py \
  --enable-assets \
  --enable-manager \
  --extra-model-paths-config "$EXTRA_PATHS" \
  --input-directory /Users/jie/ComfyUI-Shared/input \
  --output-directory /Users/jie/ComfyUI-Shared/output \
  > "$COMFY_LOG" 2>&1 &
COMFY_PID=$!
echo "→ ComfyUI 已拉起 (pid $COMFY_PID)，日志 $COMFY_LOG"

READY=0
for _ in $(seq 1 90); do
  if curl -s -o /dev/null --max-time 3 http://127.0.0.1:8188/ 2>/dev/null; then
    READY=1
    break
  fi
  if ! kill -0 "$COMFY_PID" 2>/dev/null; then
    echo "✗ ComfyUI 进程已退出，见 $COMFY_LOG" >&2
    tail -20 "$COMFY_LOG" >&2
    exit 1
  fi
  sleep 2
done

if [[ "$READY" != "1" ]]; then
  echo "✗ ComfyUI 90 秒内没就绪，见 $COMFY_LOG" >&2
  exit 1
fi
echo "→ ComfyUI 就绪，开始出图：$SHOTS"

cd "$PROJECT_ROOT"
# 统一入口：provider 默认 comfy（本机行为一字未改），provider=jimeng 时走即梦云端
python3 scripts/gen_frames.py --provider "$PROVIDER" --shots "$SHOTS" --shotlist "$SHOTLIST" --out "$FRAMES_DIR"
EXIT=$?
echo "→ 出图脚本退出码 $EXIT"
exit "$EXIT"