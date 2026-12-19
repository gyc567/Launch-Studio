#!/usr/bin/env python3
"""TrendLab 本地媒体层：下载视频 → 提取音频 → Whisper 转录 → 均匀抽关键帧。

用法：
    .venv-trend/bin/python scripts/trend_media.py \
        --input "https://v.douyin.com/xxxx/ 或 /path/to/video.mp4" \
        --work-dir /tmp/trend-job-1 \
        [--source-text "分享文案原文（含 #话题标签）"]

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


MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)


def download_douyin_share(source: str, work_dir: Path) -> tuple[Path, str, str] | None:
    """免登录解析抖音分享链接 → 下载 720p 视频。失败返回 None 由 yt-dlp 兜底。"""
    import re
    import urllib.request

    def fetch(url: str, timeout: int = 25) -> tuple[bytes, str]:
        req = urllib.request.Request(url, headers={"User-Agent": MOBILE_UA, "Referer": "https://www.douyin.com/"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read(), resp.geturl()

    _, final_url = fetch(source, timeout=20)
    match = re.search(r"/(?:video|note)/(\d+)", final_url) or re.search(r"modal_id=(\d+)", final_url)
    if not match:
        log(f"→ 无法从链接提取视频 ID：{final_url}")
        return None
    aweme_id = match.group(1)
    html, _ = fetch(f"https://www.iesdouyin.com/share/video/{aweme_id}/", timeout=20)
    page = html.decode("utf-8", errors="ignore")

    play = re.search(r'"play_addr"\s*:\s*\{[^{}]*?"url_list"\s*:\s*\[\s*"(https:[^"]+)"', page)
    if not play:
        log("→ 分享页未找到 play_addr")
        return None
    video_url = play.group(1).replace("\\u002F", "/").replace("\\/", "/")
    title_match = re.search(r"<title>(.*?)</title>", page, re.S)
    title = title_match.group(1).strip() if title_match else f"douyin-{aweme_id}"

    out_path = work_dir / "video.mp4"
    log(f"→ 免登录解析成功：{aweme_id}，开始下载…")
    data, _ = fetch(video_url, timeout=120)
    if len(data) < 100_000 or b"<html" in data[:200].lower():
        log(f"→ 下载内容不是有效视频（{len(data)} 字节）")
        return None
    out_path.write_bytes(data)
    return out_path.resolve(), title, "douyin"


def _video_is_playable(path: Path) -> bool:
    """能否从文件里解出视频流和音频流。

    只看文件大小会漏掉抖音那种「加密转码流」：大小正常，ffprobe 报
    `non-existing PPS 2 referenced` / `Prediction is not allowed in AAC-LC`，
    下游 ffmpeg 抽音频会整条失败。
    """
    import subprocess

    try:
        proc = subprocess.run(
            [
                "ffprobe", "-v", "error",
                "-show_entries", "stream=codec_type",
                "-of", "csv=p=0", str(path),
            ],
            capture_output=True, text=True, timeout=60,
        )
    except Exception:
        return False
    if proc.returncode != 0:
        return False
    kinds = {line.strip() for line in proc.stdout.splitlines() if line.strip()}
    return "video" in kinds and "audio" in kinds


def download_douyin_catbus(source: str, work_dir: Path) -> tuple[Path, str, str] | None:
    """用本机 catbus-cli（已登录态）下载抖音视频。失败返回 None 继续兜底。

    2026-12-19 实测：有些视频的 iesdouyin 分享页里根本没有 play_addr
    （免登录解析拿不到），此时 yt-dlp 又必须要有 cookie 才会报错退出。
    catbus 走的是登录态的 web 接口，能把这类视频下载下来。
    """
    import json
    import re
    import shutil
    import subprocess

    binary = shutil.which("catbus") or str(Path.home() / ".hermes/node/bin/catbus")
    if not Path(binary).exists():
        return None

    match = re.search(r"/(?:video|note)/(\d+)", source) or re.search(r"modal_id=(\d+)", source)
    if not match:
        return None
    aweme_id = match.group(1)

    target_dir = work_dir / "catbus"
    target_dir.mkdir(parents=True, exist_ok=True)
    try:
        proc = subprocess.run(
            [binary, "douyin", "item", "download", aweme_id, "--dir", str(target_dir)],
            capture_output=True,
            text=True,
            timeout=300,
        )
    except Exception as exc:
        log(f"→ catbus 下载未成功：{exc}")
        return None
    if proc.returncode != 0:
        log(f"→ catbus 下载未成功（exit {proc.returncode}）")
        return None

    try:
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
    except Exception:
        payload = None
    files = (payload or {}).get("data") or []
    videos = [f for f in files if isinstance(f, dict) and f.get("path") and str(f.get("path")).endswith(".mp4")]
    if not videos:
        log("→ catbus 未返回可用视频文件")
        return None

    out_path = work_dir / "video.mp4"
    shutil.move(videos[0]["path"], out_path)
    if out_path.stat().st_size < 100_000:
        log("→ catbus 下载内容不是有效视频")
        out_path.unlink(missing_ok=True)
        return None
    # 完整性校验：抖音对部分视频只提供加密/损坏的转码流，下载下来能过大小检查，
    # 但 ffprobe 解不出流、ffmpeg 抽音频会报一堆 AAC 解码错误 —— 那种文件必须当场丢掉，
    # 不能推给下游去产生误导性的报错。
    if not _video_is_playable(out_path):
        log("→ catbus 下载的文件无法解码（源流加密或损坏），丢弃")
        out_path.unlink(missing_ok=True)
        return None
    log(f"→ catbus 登录态下载成功：{aweme_id}")
    return out_path.resolve(), f"douyin-{aweme_id}", "douyin"


def resolve_video(source: str, work_dir: Path) -> tuple[Path, str, str]:
    """返回 (视频路径, 标题, 平台)。"""
    local = Path(source).expanduser()
    if local.exists() and local.is_file():
        return local.resolve(), local.stem, "local"

    if not source.startswith(("http://", "https://")):
        raise RuntimeError(f"不是有效的视频路径或链接：{source}")

    platform = "douyin" if "douyin.com" in source else "web"
    # 抖音短链优先走免登录分享页解析（2026-12-17 实测：yt-dlp 无 cookie 必报 Fresh cookies，
    # 而 iesdouyin 分享页无需登录态/签名即可拿到 720p 播放地址）。
    if platform == "douyin":
        try:
            result = download_douyin_share(source, work_dir)
            if result:
                return result
        except Exception as exc:
            log(f"→ 分享页免登录解析未成功，尝试下一条通道：{exc}")
        # 免登录拿不到 play_addr 时，用本机 catbus 登录态下载。
        try:
            result = download_douyin_catbus(source, work_dir)
            if result:
                return result
        except Exception as exc:
            log(f"→ catbus 通道未成功，回退 yt-dlp：{exc}")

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
    # medium 比 small 明显更准（实测：中文同音字「漱口/竖口」「生物霉/生物煤」）
    # 而转录本身只要十几秒（模型下载一次即可），所以默认用 medium。
    parser.add_argument("--model", default=os.environ.get("TREND_WHISPER_MODEL", "medium"))
    parser.add_argument("--frames", type=int, default=8)
    # 分享文案原文（含 #话题标签）：品牌与品类的一手信息，没有就不写进 manifest
    parser.add_argument("--source-text", default="", help="分享文案原文（含 #话题标签）")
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
    source_text = args.source_text.strip()
    if source_text:
        manifest["sourceText"] = source_text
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
