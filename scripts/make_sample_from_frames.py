#!/usr/bin/env python3
"""《倒转五秒》样片装配（AI 画面版）。

与 `scripts/make_sample.py`（Pillow 程序绘制版）**共用同一份分镜**
`samples/ai-sample/shotlist.json`，但画面换成真实 AI 生成的帧。

复用 make_sample.py 的音频/字幕/封装函数，只替换「画帧」这一环：
- 旁白：macOS `say -v Tingting`，按镜头窗口自动提速以塞进镜内
- BGM / 混音 / 响度：复用（雨声 + drone + 心跳）
- 画面：AI 帧 + 轻微 Ken Burns（推/拉 + 微量平移），不加雨层（AI 帧自带雨）
- 字幕：**不烧进画面** —— 只出 VTT 侧车轨。
  原因：画面干净，烧字幕的活儿交给「一键剪辑」，
  否则竖屏成片会出现两层字幕。

用法：
    python3 scripts/make_sample_from_frames.py \
        --frames samples/ai-sample/frames --out public/sample
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import make_sample as ms  # 复用音频/字幕/封装实现

from PIL import Image, ImageDraw, ImageFilter

OUT_W, OUT_H = ms.OUT_W, ms.OUT_H
FPS = ms.FPS
DURATION = ms.DURATION
TOTAL_FRAMES = ms.TOTAL_FRAMES
TTS_VOICE = "Tingting"
TTS_MAX_RATE = 320
TTS_MIN_RATE = 210
TTS_GAP = 0.12


def log(message: str) -> None:
    print(message, flush=True)


def load_shotlist(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def load_frames(frames_dir: Path, shots: list[dict]) -> dict[str, Image.Image]:
    """读 AI 帧；缺的镜头用最接近的一张兜底，并如实报告。"""
    frames: dict[str, Image.Image] = {}
    missing: list[str] = []
    fallback: str | None = None
    for shot in shots:
        candidate = frames_dir / f"{shot['id']}.png"
        if not candidate.exists():
            alternative = list(frames_dir.glob(f"{shot['id']}.*"))
            if alternative:
                candidate = alternative[0]
        if candidate.exists():
            img = Image.open(candidate).convert("RGB")
            # 可选裁切：{x, y, w, h}（原图归一化 0–1）。
            # 用途 —— AI 生成的手部特写先验极强（模型爱自己加一双手），
            # 与其反复重抽，不如把多余的手裁掉，只留下想要的构图。
            crop = shot.get("crop")
            if crop:
                cw, ch = img.size
                box = (
                    int(crop["x"] * cw), int(crop["y"] * ch),
                    int((crop["x"] + crop["w"]) * cw), int((crop["y"] + crop["h"]) * ch),
                )
                img = img.crop(box)
            frames[shot["id"]] = img
            fallback = shot["id"]
        else:
            missing.append(shot["id"])
    if missing:
        if not frames:
            raise RuntimeError(f"一帧都没找到：{frames_dir}")
        log(f"⚠️ 缺 {len(missing)} 镜的图（{', '.join(missing)}），用 {fallback} 兜底")
    return frames


def fit_frame(img: Image.Image, zoom: float, pan_x: float, pan_y: float) -> Image.Image:
    """把任意尺寸的图裁成 1280×720（按 zoom 放大后按 pan 取景）。"""
    target_ratio = OUT_W / OUT_H
    w, h = img.size
    scale = max(OUT_W / w, OUT_H / h) * zoom
    resized = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
    rw, rh = resized.size
    max_x = max(0, rw - OUT_W)
    max_y = max(0, rh - OUT_H)
    left = int(max_x * (pan_x + 1) / 2)
    top = int(max_y * (pan_y + 1) / 2)
    left = min(max(0, left), max_x)
    top = min(max(0, top), max_y)
    return resized.crop((left, top, left + OUT_W, top + OUT_H))


def ken_burns(shot: dict, p: float) -> tuple[float, float, float]:
    """按镜头的 motion 描述给一个推/拉 + 微平移；p 是镜内进度 0–1。"""
    motion = shot.get("motion", "")
    zoom_in = any(word in motion for word in ("推近", "推近表盘", "推进", "推近"))
    zoom_out = any(word in motion for word in ("拉开", "后拉", "缩"))
    still = any(word in motion for word in ("静止", "几乎静止"))
    if still:
        return 1.04, 0.0, 0.0
    base = 1.04
    if zoom_out:
        return base + 0.06 * (1 - p), 0.0, 0.0
    if zoom_in:
        return base + 0.06 * p, 0.0, 0.0
    # 默认：缓慢推近 + 轻微横向平移（像手持）
    return base + 0.05 * p, 0.18 * (p - 0.5), 0.0


def render_video(shots: list[dict], frames: dict[str, Image.Image], work: Path) -> Path:
    out = work / "video_only.mp4"
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pixel_format", "rgb24",
        "-video_size", f"{OUT_W}x{OUT_H}", "-framerate", str(FPS), "-i", "pipe:0",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-r", str(FPS), "-frames:v", str(TOTAL_FRAMES), "-an", str(out),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    for f in range(TOTAL_FRAMES):
        t = f / FPS
        shot = shots[-1]
        for s in shots:
            if s["start"] <= t < s["end"]:
                shot = s
                break
        span = max(shot["end"] - shot["start"], 1e-6)
        p = min(max((t - shot["start"]) / span, 0.0), 1.0)
        zoom, pan_x, pan_y = ken_burns(shot, p)
        img = frames.get(shot["id"]) or next(iter(frames.values()))
        frame = fit_frame(img, zoom, pan_x, pan_y)
        proc.stdin.write(frame.tobytes())
    proc.stdin.close()
    err = proc.stderr.read().decode("utf-8", "ignore") if proc.stderr else ""
    if proc.wait() != 0:
        raise RuntimeError(f"视频渲染失败：{err[-500:]}")
    return out


def synthesize_line(work: Path, text: str, index: int, rate: int) -> Path:
    target = work / f"vo_{index:02d}.aiff"
    ms.run(["say", "-v", TTS_VOICE, "-r", str(rate), "-o", str(target), text])
    return target


def build_narration(work: Path, shots: list[dict]) -> tuple[list[tuple[float, float, str]], list[Path], list[str]]:
    """按镜头窗口合成旁白：塞不下就提速；仍塞不下就如实记警告。"""
    spoken = [s for s in shots if s.get("line")]
    rate = 230
    warnings: list[str] = []
    for attempt in range(3):
        clips: list[Path] = []
        cues: list[tuple[float, float, str]] = []
        ok = True
        for i, shot in enumerate(spoken):
            clip = synthesize_line(work, shot["line"], i, rate)
            clips.append(clip)
            dur = ms.probe_duration(clip)
            start = float(shot["start"])
            end = start + dur
            # 下一句有台词时，这句必须在自己的镜头窗口内结束
            nxt = spoken[i + 1] if i + 1 < len(spoken) else None
            limit = float(nxt["start"]) - TTS_GAP if nxt else float(shots[-1]["end"]) - 0.4
            if end > limit and rate < TTS_MAX_RATE:
                ok = False
                break
            cues.append((round(start, 3), round(end, 3), shot["line"]))
            if end > limit:
                warnings.append(
                    f"{shot['id']} 的台词超出镜头窗口（{end:.2f}s > {limit:.2f}s），已按实际时长记录字幕"
                )
        if ok:
            return cues, clips, warnings
        rate += 25
        for clip in clips:
            clip.unlink(missing_ok=True)
        log(f"      旁白语速提到 {rate}（塞不进镜头窗口）")
    return cues, clips, warnings


def build_voice_track(work: Path, cues: list[tuple[float, float, str]], clips: list[Path]) -> Path:
    """把逐句 aiff 按绝对起点拼成一条音轨。

    ⚠️ ffmpeg 的 `adelay` 单位是**毫秒**不是采样点 —— 传采样点会把人声推到 30 秒之外。
    """
    inputs: list[str] = []
    for clip in clips:
        inputs += ["-i", str(clip)]
    graph = ";".join(
        f"[{i}:a]aresample=48000,aformat=channel_layouts=stereo,"
        f"adelay={int(round(cues[i][0] * 1000))}:all=1[d{i}]"
        for i in range(len(clips))
    )
    graph += ";" + "".join(f"[d{i}]" for i in range(len(clips)))
    graph += f"amix=inputs={len(clips)}:duration=longest:normalize=0[out]"
    out = work / "voice_track.wav"
    ms.run([
        "ffmpeg", "-y", "-v", "error", *inputs,
        "-filter_complex", graph, "-map", "[out]",
        "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", str(out),
    ])
    rms = ms.audio_rms(out)
    if rms <= 0.001:
        raise RuntimeError(f"旁白音轨是静音的（RMS={rms:.6f}）")
    return out


def render_poster_from_frame(frame: Image.Image, path: Path, title: str = "", subtitle: str = "") -> None:
    """用 AI 帧做底，压暗后叠中文标题。"""
    img = fit_frame(frame, 1.02, 0.0, 0.0).convert("RGBA")
    scrim = Image.new("RGBA", img.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(scrim)
    for x in range(OUT_W):
        k = max(0.0, 1.0 - x / 900.0)
        sd.line([(x, 0), (x, OUT_H)], fill=(4, 6, 12, int(215 * (k**1.3))))
    img.alpha_composite(scrim)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([70, 74, 250, 112], radius=6, fill=ms.ORANGE + (240,))
    d.text((160, 93), "短剧·第 01 集", font=ms.font(23, True), fill=(12, 16, 28), anchor="mm")
    title = (str(title or "").strip() or "倒转五秒")
    # 标题太长就缩字号，别让字冲出画面
    title_font = ms.font(126 if len(title) <= 6 else (100 if len(title) <= 10 else 78), True)
    ms.glow_text(img, (70, 250), title, title_font, fill=ms.WHITE, glow=ms.ORANGE, radius=34, anchor="lm")
    d.rectangle([72, 330, 300, 338], fill=ms.ORANGE + (255,))
    subtitle = (str(subtitle or "").strip() or "丢的不是时间，是一个人的名字。")
    if len(subtitle) > 18:
        subtitle = subtitle[:17] + "…"
    d.text((70, 378), subtitle, font=ms.font(40, False), fill=ms.MUTED, anchor="lm")
    img.convert("RGB").save(path, quality=90)


MEDIA_LICENSE_AI = """《倒转五秒》样片素材 —— 授权说明
========================================

一、素材来源
本目录下的样片由本项目**自动生成**（本地程序 + AI 模型），不含任何第三方
素材、音乐、录音或图库图片：

  * 画面（launch-film.mp4 / launch-film-no-music.mp4 / poster.jpg）
    画面帧由 AI 图像模型生成（提示词见 samples/ai-sample/shotlist.json），
    再由本机 ffmpeg 做推拉摇移（Ken Burns）与混音合成。

  * 旁白（voiceover.mp3 及成片音轨中的人声）
    由 macOS 系统 TTS（Tingting 声音）离线合成。

  * 音乐（仅 launch-film.mp4）
    由 ffmpeg lavfi 合成（brown noise 雨声 + 58/87Hz drone + 心跳双拍），
    不含任何采样素材。

  * 字幕（captions.vtt）
    纯文本，与旁白逐句对齐。

二、字体
仅在渲染时引用系统已装字体（/System/Library/Fonts/Hiragino Sans GB.ttc），
**字体文件本身不随本包分发**。

三、授权
本样片为程序与模型生成的原创内容，可自由用于演示与商业用途。
生成过程使用了第三方 AI 模型服务，相应权利义务以所用服务的条款为准。

四、AI 生成声明
本样片包含 **AI 生成内容**（画面帧为扩散模型生成，人声为系统 TTS 合成）。
发布时请按平台要求标注「AI 生成」。
"""


def main() -> int:
    parser = argparse.ArgumentParser(description="用 AI 画面帧装配《倒转五秒》样片")
    parser.add_argument("--frames", default="samples/ai-sample/frames", help="AI 帧目录")
    parser.add_argument("--shotlist", default="samples/ai-sample/shotlist.json", help="分镜文件")
    parser.add_argument("--out", default="public/sample", help="输出目录")
    parser.add_argument("--work", default="/tmp/make-sample-ai", help="临时工作目录")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    frames_dir = (root / args.frames).resolve()
    shotlist_path = (root / args.shotlist).resolve()
    out = (root / args.out).resolve()
    work = Path(args.work)

    if not frames_dir.exists():
        print(f"❌ 找不到帧目录：{frames_dir}", file=sys.stderr)
        return 1
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True, exist_ok=True)
    out.mkdir(parents=True, exist_ok=True)

    for tool in ("ffmpeg", "ffprobe", "say", "python3"):
        if shutil.which(tool) is None:
            print(f"缺少工具: {tool}", file=sys.stderr)
            return 1

    shotlist = load_shotlist(shotlist_path)
    # ⚠️ 必须按**数值**排序：start 是字符串（"9.00" / "24.00"），
    # 字符串排序会把 "24.00" 排到 "4.00" 前面 —— 成片镜头顺序会整个错掉。
    shots = sorted(shotlist["shots"], key=lambda s: float(s["start"]))

    # --- 1. 旁白 ---------------------------------------------------------
    log("[1/5] 合成旁白 …")
    cues, clips, warnings = build_narration(work, shots)
    for warning in warnings:
        log(f"      ⚠️ {warning}")
    log(f"      旁白 {len(cues)} 句 / 结束于 {cues[-1][1]:.2f}s")

    # --- 2. 音轨 ---------------------------------------------------------
    log("[2/5] 拼接旁白 / 合成 BGM …")
    voice_track = build_voice_track(work, cues, clips)
    bgm = ms.build_bgm(work)
    music_mix = ms.mix_audio(voice_track, bgm, work, "mix_music")
    clean_mix = ms.mix_audio(voice_track, None, work, "mix_clean")
    rms_music = ms.audio_rms(music_mix)
    rms_clean = ms.audio_rms(clean_mix)
    if rms_clean <= 0.001:
        raise RuntimeError(f"无音乐版音轨是静音的（RMS={rms_clean:.6f}）")
    if abs(rms_music - rms_clean) < 0.0005:
        raise RuntimeError(f"两条音轨 RMS 几乎相同（{rms_music:.6f} / {rms_clean:.6f}）")
    log(f"      RMS 带音乐={rms_music:.6f} / 无音乐={rms_clean:.6f}")

    # --- 3. 画面 ---------------------------------------------------------
    log("[3/5] 读取 AI 帧 …")
    frames = load_frames(frames_dir, shots)
    log(f"      拿到 {len(frames)} 镜的帧")

    log(f"[4/5] 逐帧合成 {TOTAL_FRAMES} 帧 …")
    video = render_video(shots, frames, work)
    ms.mux(video, music_mix, out / "launch-film.mp4")
    ms.mux(video, clean_mix, out / "launch-film-no-music.mp4")

    # --- 4. 副产物 --------------------------------------------------------
    log("[5/5] 输出 mp3 / vtt / 文案 / 海报 / 授权 …")
    ms.run([
        "ffmpeg", "-y", "-v", "error", "-i", str(voice_track),
        "-c:a", "libmp3lame", "-b:a", "160k", "-ar", "48000", "-ac", "2",
        "-t", f"{cues[-1][1]:.3f}", str(out / "voiceover.mp3"),
    ])
    ms.write_captions(out / "captions.vtt", cues)
    # 发布文案按本片实际内容生成 —— 写死《倒转五秒》会让二创片带着别人的剧本。
    title = str(shotlist.get("title") or "倒转五秒").strip()
    logline = str(shotlist.get("logline") or "").strip()
    lines = [f"《{title}》", ""]
    if logline:
        lines += [logline, ""]
    for shot in shots:
        line = str(shot.get("line") or "").strip()
        if line:
            lines.append(line)
    lines += ["", f"—— 《{title}》· 每集一反转", "分镜工坊·分镜即成片", ""]
    (out / "launch-copy.txt").write_text("\n".join(lines), encoding="utf-8")
    (out / "MEDIA-LICENSE.txt").write_text(MEDIA_LICENSE_AI.replace("《倒转五秒》", f"《{title}》"), encoding="utf-8")
    poster_source = frames.get("S02") or frames.get("S10") or next(iter(frames.values()))
    render_poster_from_frame(poster_source, out / "poster.jpg", title, logline)

    # --- 5. 打包 ----------------------------------------------------------
    kit = out / "launch-kit.zip"
    if kit.exists():
        kit.unlink()
    import zipfile

    with zipfile.ZipFile(kit, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for name in ms.KIT_FILES:
            zf.write(out / name, arcname=name)

    print("\n完成：")
    for name in list(ms.KIT_FILES) + ["launch-kit.zip"]:
        p = out / name
        print(f"  {name:26s} {p.stat().st_size / 1024:9.1f} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
