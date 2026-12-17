#!/usr/bin/env python3
"""TrendLab 本地媒体层：下载视频 → 提取音频 → Whisper 转录 → 均匀抽关键帧。

用法：
    .venv-trend/bin/python scripts/trend_media.py \
        --input "https://v.douyin.com/xxxx/ 或 /path/to/video.mp4" \
        --work-dir /tmp/trend-job-1

产物（写入 work-dir）：
    video.*           下载的源视频（若输入为本地路径则直接使用原文件）
    audio.wav         16kHz 单声道音频
    frame_XX.jpg      均匀采样的关键帧（宽 640，JPEG）
    manifest.json     给 Node 管线的结构化清单

设计原则：
    - 全程本地运行（yt-dlp + ffmpeg + mlx-whisper），0 积分、不上传第三方。
    - 找不到视频、没有音轨、转录失败都明确报错退出，不静默降级。
    - 首次运行 mlx-whisper 会自动下载模型（默认 small，约 460MB）。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"}


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def run(cmd: list[str], timeout: int = 300) -> subprocess.CompletedProcess[str]:
    log("→ " + " ".join(str(c) for c in cmd[:4]) + (" …" if len(cmd) > 4 else ""))
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(f"命令失败 ({proc.returncode}): {' '.join(cmd[:3])}\n{proc.stderr[-600:]}")
    return proc


def resolve_video(source: str, work_dir: Path) -> tuple[Path, str, str]:
    """返回 (视频路径, 标题, 平台)。"""
    local = Path(source).expanduser()
    if local.exists() and local.is_file():
        return local.resolve(), local.stem, "local"

    if not source.startswith(("http://", "https://")):
        raise RuntimeError(f"不是有效的视频路径或链接：{source}")

    platform = "douyin" if "douyin.com" in source else "web"
    out_tpl = str(work_dir / "video.%(ext)s")
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--socket-timeout", "20",
        "--retries", "2",
        "-f", "b[ext=mp4]/b",
        "--merge-output-format", "mp4",
        "-o", out_tpl,
        "--print", "after_move:filepath",
        "--print", "title",
        source,
    ]
    # 抖音常需浏览器登录态；环境变量可选开启（默认不读浏览器 cookie）
    if os.environ.get("TREND_YTDLP_COOKIES_BROWSER"):
        cmd[1:1] = ["--cookies-from-browser", os.environ["TREND_YTDLP_COOKIES_BROWSER"]]
    proc = run(cmd, timeout=240)
    lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    if not lines:
        raise RuntimeError("yt-dlp 没有返回下载文件路径")
    video_path = Path(lines[0]).resolve()
    if not video_path.exists():
        raise RuntimeError(f"yt-dlp 报告的产物不存在：{video_path}")
    title = lines[1] if len(lines) > 1 else video_path.stem
    return video_path, title, platform


def probe_duration(video: Path) -> float:
    proc = run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", str(video),
    ], timeout=30)
    return float(proc.stdout.strip())


def extract_audio(video: Path, work_dir: Path) -> Path:
    audio = work_dir / "audio.wav"
    # 无音轨时 ffmpeg 会报错，如实抛出
    run([
        "ffmpeg", "-v", "error", "-y", "-i", str(video),
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(audio),
    ], timeout=120)
    return audio


def extract_frames(video: Path, work_dir: Path, duration: float, count: int = 8) -> list[dict]:
    frames: list[dict] = []
    n = max(1, min(count, int(duration * 2) or 1))
    for i in range(n):
        t = duration * (i + 0.5) / n
        out = work_dir / f"frame_{i:02d}.jpg"
        run([
            "ffmpeg", "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", str(video),
            "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", str(out),
        ], timeout=60)
        if out.exists() and out.stat().st_size > 0:
            frames.append({"time_sec": round(t, 2), "path": str(out.resolve())})
    if not frames:
        raise RuntimeError("关键帧抽取失败")
    return frames


def to_simplified(item: dict) -> dict:
    """Whisper 与本地模型都可能吐繁体，界面统一要简体。"""
    try:
        from zhconv import convert
    except ImportError:
        return item
    out = dict(item)
    out["text"] = convert(item.get("text", ""), "zh-cn")
    return out


def transcribe(audio: Path, model_size: str) -> list[dict]:
    import mlx_whisper

    repo = model_size if "/" in model_size else f"mlx-community/whisper-{model_size}-mlx"
    log(f"→ 加载 MLX Whisper 模型 {repo}（Apple Silicon 原生，首次会自动下载）…")
    raw = mlx_whisper.transcribe(str(audio), path_or_hf_repo=repo, language="zh")
    result: list[dict] = []
    for seg in raw.get("segments", []):
        text = str(seg.get("text", "")).strip()
        if text:
            result.append({
                "start": round(float(seg.get("start", 0)), 2),
                "end": round(float(seg.get("end", 0)), 2),
                "text": text,
            })
    log(f"→ 转录完成：{len(result)} 句")
    return [to_simplified(item) for item in result]


def main() -> int:
    parser = argparse.ArgumentParser(description="TrendLab 本地视频预处理")
    parser.add_argument("--input", required=True, help="视频 URL 或本地文件路径")
    parser.add_argument("--work-dir", required=True, help="输出目录")
    parser.add_argument("--model", default=os.environ.get("TREND_WHISPER_MODEL", "small"))
    parser.add_argument("--frames", type=int, default=8)
    args = parser.parse_args()

    work_dir = Path(args.work_dir).expanduser().resolve()
    work_dir.mkdir(parents=True, exist_ok=True)

    video, title, platform = resolve_video(args.input, work_dir)
    duration = probe_duration(video)
    log(f"→ 视频就绪：{title}（{duration:.2f}s，{platform}）")
    audio = extract_audio(video, work_dir)
    frames = extract_frames(video, work_dir, duration, args.frames)
    transcript = transcribe(audio, args.model)

    manifest = {
        "ok": True,
        "title": title,
        "platform": platform,
        "duration_sec": round(duration, 2),
        "video_path": str(video),
        "transcript": transcript,
        "frames": frames,
    }
    (work_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8",
    )
    print(json.dumps({"ok": True, "manifest": str(work_dir / "manifest.json")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        log(f"✗ 媒体处理失败：{exc}")
        sys.exit(1)
