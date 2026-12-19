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

转录 provider（TREND_ASR_PROVIDER，默认 local —— 本机行为与从前完全一致）：
    local  本机 mlx-whisper（Apple Silicon 原生，代码路径一行未改）
    cloud  OpenAI 兼容的 /v1/audio/transcriptions（云端 ASR，Linux 服务器用）
           需要 TREND_ASR_CLOUD_URL / TREND_ASR_CLOUD_KEY；
           缺配置直接报错退出，**绝不静默回落到 local**。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"}

# ASR provider
ASR_PROVIDER_LOCAL = "local"
ASR_PROVIDER_CLOUD = "cloud"
DEFAULT_ASR_CLOUD_MODEL = "whisper-1"
CLOUD_ASR_TIMEOUT_SEC = 300
# 云 ASR 返回的整段文本没有时间戳，按句切分后再按时长比例摊到时间轴上；
# 单句超过这个字数（且没有内部标点）就再切一刀，避免一句顶半分钟。
MAX_CLOUD_SENTENCE_CHARS = 60
# 句末标点（中英文都收），省略号也算句末
SENTENCE_END_MARKS = "。！？!?；;…"
# 句末标点后面可能跟着收尾引号/括号，要并回本句
SENTENCE_CLOSERS = "”’」』）】》〉\"'"
# 中文约每秒 4.5 字；英文/数字按词折算 0.5（与 Node 侧 estimateBeatTimings 同口径）
CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff]")
ALNUM_WORD_RE = re.compile(r"[A-Za-z0-9]+")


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


def transcribe_local(audio: Path, model_size: str) -> list[dict]:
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


# --------------------------------------------------------------------------- #
# 云 ASR（OpenAI 兼容 /v1/audio/transcriptions）                                #
# --------------------------------------------------------------------------- #


def resolve_asr_provider() -> str:
    """读 TREND_ASR_PROVIDER；只认 local / cloud，非法值直接报错。"""
    raw = (os.environ.get("TREND_ASR_PROVIDER") or "").strip().lower()
    if not raw:
        return ASR_PROVIDER_LOCAL
    if raw not in (ASR_PROVIDER_LOCAL, ASR_PROVIDER_CLOUD):
        raise RuntimeError(
            f"asr_provider_invalid: TREND_ASR_PROVIDER 只能是 local 或 cloud（当前 {raw}）"
        )
    return raw


def normalize_asr_endpoint(url: str) -> str:
    """把 base URL 补成转录端点；已经指向端点的原样返回。"""
    base = url.rstrip("/")
    if base.endswith("/audio/transcriptions"):
        return base
    return f"{base}/audio/transcriptions"


def asr_cloud_config() -> dict:
    """读云 ASR 配置。缺 url/key 直接报错 —— 绝不静默回落到 local。"""
    url = (os.environ.get("TREND_ASR_CLOUD_URL") or "").strip()
    key = (os.environ.get("TREND_ASR_CLOUD_KEY") or "").strip()
    model = (os.environ.get("TREND_ASR_CLOUD_MODEL") or "").strip() or DEFAULT_ASR_CLOUD_MODEL
    provider_name = (os.environ.get("TREND_ASR_CLOUD_PROVIDER_NAME") or "").strip()
    if not url:
        raise RuntimeError(
            "cloud_asr_url_missing: TREND_ASR_PROVIDER=cloud 但未设置 TREND_ASR_CLOUD_URL"
        )
    if not key:
        raise RuntimeError(
            "cloud_asr_key_missing: TREND_ASR_PROVIDER=cloud 但未设置 TREND_ASR_CLOUD_KEY"
        )
    return {
        "url": normalize_asr_endpoint(url),
        "key": key,
        "model": model,
        "provider_name": provider_name,
    }


def probe_audio_duration(audio: Path, fallback: float = 0.0) -> float:
    """量音频自己的时长（云 ASR 的时间戳要摊在这条轴上）；失败用视频时长兜底。"""
    try:
        proc = run([
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(audio),
        ], timeout=30)
        value = float(proc.stdout.strip())
        return value if value > 0 else float(fallback or 0.0)
    except Exception:
        return float(fallback or 0.0)


def _multipart_body(audio: Path, model: str) -> tuple[bytes, str]:
    """拼 multipart/form-data：文件字段（audio.wav）+ model 字段。"""
    audio_path = Path(audio)
    boundary = f"----TrendLabAsr{int(time.time() * 1000)}{os.getpid()}"
    parts: list[bytes] = []
    parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="model"\r\n\r\n'
        f"{model}\r\n".encode("utf-8")
    )
    parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{audio_path.name}"\r\n'
        f"Content-Type: audio/wav\r\n\r\n".encode("utf-8")
    )
    parts.append(audio_path.read_bytes())
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(parts), boundary


def post_cloud_transcription(audio: Path, cfg: dict) -> dict:
    """POST 音频到云 ASR，返回解析后的 JSON。失败一律明确报错。"""
    import urllib.error
    import urllib.request

    body, boundary = _multipart_body(audio, cfg["model"])
    request = urllib.request.Request(
        cfg["url"],
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {cfg['key']}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=CLOUD_ASR_TIMEOUT_SEC) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", errors="replace")[:400]
        except Exception:
            detail = str(exc.reason)
        raise RuntimeError(f"cloud_asr_http_{exc.code}: {detail or exc.reason}") from exc
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, TimeoutError) or (
            isinstance(reason, OSError) and "timed out" in str(reason).lower()
        ):
            raise RuntimeError(
                f"cloud_asr_timeout: 请求云 ASR 超过 {CLOUD_ASR_TIMEOUT_SEC}s（{cfg['url']}）"
            ) from exc
        raise RuntimeError(f"cloud_asr_unreachable: {cfg['url']} {reason}") from exc
    except TimeoutError as exc:
        raise RuntimeError(
            f"cloud_asr_timeout: 请求云 ASR 超过 {CLOUD_ASR_TIMEOUT_SEC}s（{cfg['url']}）"
        ) from exc

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"cloud_asr_invalid_response: 返回不是合法 JSON（{exc}）") from exc
    if not isinstance(data, dict):
        raise RuntimeError("cloud_asr_invalid_response: 返回不是 JSON 对象")
    if data.get("error"):
        detail = data["error"]
        if isinstance(detail, dict):
            detail = detail.get("message") or json.dumps(detail, ensure_ascii=False)
        raise RuntimeError(f"cloud_asr_error: {detail}")
    return data


def _is_sentence_end(text: str, index: int) -> bool:
    """句末判定。

    。！？；… 恒算句末；英文句点只在后面是空白/结尾时才算 ——
    这样 "19.9 元" 不会被切成两半。
    """
    ch = text[index]
    if ch in SENTENCE_END_MARKS:
        return True
    if ch == ".":
        nxt = text[index + 1] if index + 1 < len(text) else ""
        return nxt == "" or nxt.isspace()
    return False


def split_sentences(text: str) -> list[str]:
    """把整段转录按中文标点切成句子。

    云 ASR 通常只回一整段文本（没有时间戳），所以先分句再摊时间。
    规则：句末标点（。！？；…）断句，紧跟其后的收尾引号/括号并回本句，
    换行也算断句；超过 MAX_CLOUD_SENTENCE_CHARS 的长句再按逗号/顿号二次切分。
    """
    if not text:
        return []
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    sentences: list[str] = []
    buf: list[str] = []
    index = 0
    length = len(normalized)
    while index < length:
        ch = normalized[index]
        buf.append(ch)
        if ch == "\n":
            piece = "".join(buf).strip()
            if piece:
                sentences.append(piece)
            buf = []
            index += 1
            continue
        if _is_sentence_end(normalized, index):
            # 连续标点（……、？！）算一句
            cursor = index + 1
            while cursor < length and (
                normalized[cursor] in SENTENCE_END_MARKS
                or _is_sentence_end(normalized, cursor)
            ):
                buf.append(normalized[cursor])
                cursor += 1
            # 收尾引号/括号并回本句
            while cursor < length and normalized[cursor] in SENTENCE_CLOSERS:
                buf.append(normalized[cursor])
                cursor += 1
            piece = "".join(buf).strip()
            if piece:
                sentences.append(piece)
            buf = []
            index = cursor
            continue
        index += 1
    tail = "".join(buf).strip()
    if tail:
        sentences.append(tail)

    result: list[str] = []
    for sentence in sentences:
        result.extend(_split_long_sentence(sentence))
    return result


def _split_long_sentence(sentence: str, max_chars: int = MAX_CLOUD_SENTENCE_CHARS) -> list[str]:
    """长句二次切分：优先在逗号/顿号处断开，切不动才硬切。"""
    if len(sentence) <= max_chars:
        return [sentence]
    pieces: list[str] = []
    remaining = sentence
    while len(remaining) > max_chars:
        window = remaining[: max_chars + 1]
        cut = max(window.rfind("，"), window.rfind("、"), window.rfind(","), window.rfind(" "))
        if cut <= 0:
            cut = max_chars
        piece = remaining[: cut + 1].strip()
        if piece:
            pieces.append(piece)
        remaining = remaining[cut + 1 :].strip()
    if remaining:
        pieces.append(remaining)
    return pieces


def speech_weight(text: str) -> float:
    """按「说这句话大概要多久」给句子加权（中文按字，英文/数字按词折算）。"""
    cjk = len(CJK_CHAR_RE.findall(text))
    words = len(ALNUM_WORD_RE.findall(text))
    return max(1.0, cjk + words * 0.5)


def assign_timestamps(sentences: list[str], duration_sec: float) -> list[dict]:
    """把整段文本按句摊到时间轴上，产出与 local 完全一样的 {start, end, text}。

    分配策略（云 ASR 没有时间戳，只能自己摊）：
      1. 每句按「预计口播时长」（字数权重）占全片的比例切分 [0, duration]；
      2. 累计权重比例 → 起止时间，保证 start/end 单调递增、末句 end == 总时长；
      3. 总时长未知时按 4.5 字/秒估算一个兜底值。
    下游 formatTranscriptSampled / selectClosingTail 拿到的结构与 mlx_whisper 一致。
    """
    items = [s for s in sentences if s and s.strip()]
    if not items:
        return []
    total = float(duration_sec or 0)
    if total <= 0:
        total = max(1.0, sum(speech_weight(s) for s in items) / 4.5)
    weights = [speech_weight(s) for s in items]
    weight_sum = sum(weights)
    result: list[dict] = []
    consumed = 0.0
    last_index = len(items) - 1
    for index, (text, weight) in enumerate(zip(items, weights)):
        start_ratio = consumed / weight_sum
        consumed += weight
        end_ratio = consumed / weight_sum
        start = round(total * start_ratio, 2)
        end = round(total, 2) if index == last_index else round(total * end_ratio, 2)
        if end <= start:
            # 极短音频 + 极多句子：仍然保证严格递增，下游按时间排序才不出错
            end = round(start + 0.01, 2)
        result.append({"start": start, "end": end, "text": text})
    return result


def transcribe_cloud(audio: Path, duration_sec: float = 0.0) -> list[dict]:
    """云 ASR：OpenAI 兼容转录端点 → 自己分句 + 按时长比例摊时间戳。"""
    cfg = asr_cloud_config()
    label = cfg["provider_name"] or "cloud"
    log(f"→ 云 ASR（{label}）转录：模型 {cfg['model']} → {cfg['url']}")
    payload = post_cloud_transcription(audio, cfg)

    # 有些端点会直接给带时间戳的分段（verbose_json）——有就用，没有才自己摊
    segments = payload.get("segments")
    if isinstance(segments, list) and segments:
        result: list[dict] = []
        for seg in segments:
            if not isinstance(seg, dict):
                continue
            text = str(seg.get("text", "")).strip()
            if not text:
                continue
            result.append({
                "start": round(float(seg.get("start", 0)), 2),
                "end": round(float(seg.get("end", 0)), 2),
                "text": text,
            })
        if result:
            log(f"→ 云 ASR 返回带时间戳的分段：{len(result)} 句")
            return [to_simplified(item) for item in result]

    text = payload.get("text")
    if not isinstance(text, str) or not text.strip():
        raise RuntimeError("cloud_asr_invalid_response: 返回缺少 text 字段")
    sentences = split_sentences(text)
    if not sentences:
        raise RuntimeError("cloud_asr_invalid_response: 转录文本为空")
    total = probe_audio_duration(audio, duration_sec)
    result = assign_timestamps(sentences, total)
    log(
        f"→ 云 ASR 转录完成：{len(sentences)} 句"
        f"（自行分句 + 按字数比例摊到 {total:.2f}s）"
    )
    return [to_simplified(item) for item in result]


def transcribe(audio: Path, model_size: str, duration_sec: float = 0.0) -> list[dict]:
    """按 TREND_ASR_PROVIDER 分派转录。

    local —— 现有 mlx_whisper 路径（一行未改，行为与从前完全一致）；
    cloud —— OpenAI 兼容端点，自己分句并按时长比例分配时间戳，
             产出结构与 local 一致（{start, end, text} 数组）。
    """
    provider = resolve_asr_provider()
    if provider == ASR_PROVIDER_CLOUD:
        return transcribe_cloud(audio, duration_sec)
    return transcribe_local(audio, model_size)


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
    # duration 只给云 ASR 用（它没有时间戳，得自己摊）；local 路径不受影响。
    transcript = transcribe(audio, args.model, duration)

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
