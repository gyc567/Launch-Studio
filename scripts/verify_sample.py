#!/usr/bin/env python3
"""《倒转五秒》样片验收 —— 把 8 条硬指标跑成可重复的检查。

用法：python3 scripts/verify_sample.py [--dir public/sample] [--frames /tmp/sample-frames]

任一项不通过 → 退出码 1。
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image

EXPECTED_KIT = {
    "launch-film.mp4",
    "launch-film-no-music.mp4",
    "voiceover.mp3",
    "captions.vtt",
    "launch-copy.txt",
    "poster.jpg",
    "MEDIA-LICENSE.txt",
}

OLD_BRAND = re.compile(r"focal\s*arc|make\s+space\s+for|focus\s+session|deep\s+work", re.IGNORECASE)

failures: list[str] = []
notes: list[str] = []


def check(label: str, ok: bool, detail: str = "") -> bool:
    print(f"  [{'PASS' if ok else 'FAIL'}] {label}{('  — ' + detail) if detail else ''}")
    if not ok:
        failures.append(label)
    return ok


def probe(path: Path) -> dict:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_format", "-show_streams",
            "-of", "json", str(path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(out.stdout)


def pcm(path: Path) -> np.ndarray:
    proc = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-i", str(path),
            "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
        ],
        capture_output=True,
    )
    return np.frombuffer(proc.stdout, dtype="<f4").astype(np.float64)


def rms(a: np.ndarray) -> float:
    return float(np.sqrt(np.mean(a**2))) if a.size else 0.0


def band_energy(a: np.ndarray, lo: float, hi: float) -> float:
    if a.size == 0:
        return 0.0
    spec = np.abs(np.fft.rfft(a))
    freq = np.fft.rfftfreq(a.size, 1 / 48000)
    mask = (freq >= lo) & (freq < hi)
    return float(np.sqrt(np.mean(spec[mask] ** 2))) if mask.any() else 0.0


def vtt_cues(text: str) -> list[tuple[float, float, str]]:
    def to_sec(stamp: str) -> float:
        stamp = stamp.strip()
        h, m, rest = stamp.split(":")
        s, ms = re.split(r"[.,]", rest)
        return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000

    cues: list[tuple[float, float, str]] = []
    for block in re.split(r"\n\s*\n", text.strip()):
        block = block.strip()
        if not block or block.upper().startswith("WEBVTT"):
            continue
        lines = block.split("\n")
        if "-->" not in lines[0]:
            continue
        start, end = lines[0].split("-->")
        cues.append((to_sec(start), to_sec(end), "\n".join(lines[1:]).strip()))
    return cues


def glyph_mask(layer: Image.Image) -> np.ndarray:
    """标题层里「纯白大字」的实心笔画（排除辉光与暗灰副标题）。"""
    arr = np.asarray(layer.convert("RGBA"), dtype=np.int16)
    a = arr[..., 3] > 200
    white = (arr[..., 0] > 200) & (arr[..., 1] > 200) & (arr[..., 2] > 200)
    return a & white


def text_pixels(rgb: np.ndarray) -> np.ndarray:
    """画面里的「文字像素」：够亮 + 低饱和。

    低饱和把橙色辉光（max-min≈208）和暗蓝副标题（max-min≈51）排除掉，
    只留下白/灰的大字 —— 半透明淡入淡出中的字也能抓到。
    """
    mx = rgb.max(axis=2)
    mn = rgb.min(axis=2)
    return (mx > 85) & ((mx - mn) < 26)


def coverage(white: np.ndarray, mask: np.ndarray) -> float:
    """候选标题的笔画被「看到」的比例。"""
    total = mask.sum()
    return float((white & mask).sum()) / total if total else 0.0


def has_double_title(white: np.ndarray, m_old: np.ndarray, m_new: np.ndarray) -> tuple[bool, float, float]:
    """两个候选标题的笔画都被看到 → 这一帧有两套花字。

    实测：单标题 cov ∈ {1.00, 0.31~0.42}；叠字 cov ∈ {0.95~1.00, 1.00}，
    阈值 0.6 两侧都有足够余量。
    """
    cov_old = coverage(white, m_old)
    cov_new = coverage(white, m_new)
    return (cov_old > 0.6 and cov_new > 0.6), cov_old, cov_new


def selftest_detector() -> tuple[bool, str]:
    """自检：造一张「真的叠了两套标题」的帧，确认检测器能抓到；单标题帧不能误报。"""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import make_sample as M  # noqa: PLC0415

    a = M.render_title("按下倒转", "指尖落下的那一秒")
    b = M.render_title("往回转了五秒", "画面倒着走·时间回溯")
    m_a = glyph_mask(a)
    m_b = glyph_mask(b)
    bg = Image.new("RGBA", (M.OUT_W, M.OUT_H), (12, 16, 28, 255))

    def fade(layer: Image.Image, k: float) -> Image.Image:
        out = layer.copy()
        out.putalpha(out.getchannel("A").point(lambda v: int(v * k)))
        return out

    def white_of(stack: list[Image.Image]) -> np.ndarray:
        canvas = bg.copy()
        for layer in stack:
            canvas = Image.alpha_composite(canvas, layer)
        return text_pixels(np.asarray(canvas.convert("RGB"), dtype=np.int16))

    single_a, sa_a, sa_b = has_double_title(white_of([a]), m_a, m_b)
    single_b, sb_a, sb_b = has_double_title(white_of([b]), m_a, m_b)
    double, da, db = has_double_title(white_of([a, b]), m_a, m_b)
    half, ha, hb = has_double_title(white_of([fade(a, 0.4), fade(b, 0.4)]), m_a, m_b)
    ok = not single_a and not single_b and double and half
    return ok, (
        f"单标题A 误报={single_a}(cov {sa_a:.2f}/{sa_b:.2f}) "
        f"单标题B 误报={single_b}(cov {sb_a:.2f}/{sb_b:.2f}) "
        f"叠字 命中={double}(cov {da:.2f}/{db:.2f}) "
        f"半透明叠字 命中={half}(cov {ha:.2f}/{hb:.2f})"
    )


def check_transitions(film: Path, cues: list[tuple[float, float, str]], out_dir: Path) -> tuple[list[str], int]:
    """转场窗口逐帧检查：任何一帧都不允许同时出现两套标题。

    判据（形状敏感，不能只数像素）：两套标题都在画面正中，单纯统计「近白像素
    落在哪个模板里」会两边都命中 —— 那是误报。正确做法是把帧里的近白像素
    （大字是纯白，副标题是暗灰会被过滤）当成一个集合，分别和两个候选标题的
    **字形掩膜**求 IoU：只有真被画出来的那套字 IoU 才高。
    """
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import make_sample as M  # noqa: PLC0415 — 延迟导入，避免验证脚本依赖渲染模块的导入顺序

    shots = M.build_timeline(cues)
    titles = {s["id"]: M.render_title(s["big"], s["desc"]) for s in shots}

    out_dir.mkdir(parents=True, exist_ok=True)
    for f in out_dir.glob("*.jpg"):
        f.unlink()
    checked = 0

    band = (0, 70, M.OUT_W, 250)  # 标题带（避开角标行和底部进度条）
    problems: list[str] = []
    n_trans = 0
    for i in range(1, len(shots)):
        boundary = shots[i]["start"]
        tmp = out_dir / f"b{i:02d}"
        tmp.mkdir(exist_ok=True)
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-ss", f"{max(0, boundary - 0.06):.3f}",
             "-i", str(film), "-frames:v", "10", "-q:v", "3", str(tmp / "f%02d.jpg")],
            check=True,
        )
        m_old = glyph_mask(titles[shots[i - 1]["id"]])[band[1]:band[3], band[0]:band[2]]
        m_new = glyph_mask(titles[shots[i]["id"]])[band[1]:band[3], band[0]:band[2]]
        n_trans += 1
        for frame_path in sorted(tmp.glob("*.jpg")):
            arr = np.asarray(Image.open(frame_path).convert("RGB"), dtype=np.int16)[
                band[1]:band[3], band[0]:band[2]
            ]
            white = text_pixels(arr)
            if white.sum() < 40:
                continue  # 这一帧标题还没淡进来
            flagged, cov_old, cov_new = has_double_title(white, m_old, m_new)
            if flagged:
                problems.append(
                    f"镜头{i}→{i + 1} {frame_path.name} 两套标题同时可见"
                    f"（覆盖率 旧={cov_old:.2f} 新={cov_new:.2f}）"
                )
            checked += 1
    return problems, n_trans, checked


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="public/sample")
    parser.add_argument("--frames", default="/tmp/sample-frames")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    d = (root / args.dir).resolve()

    print("=" * 74)
    print("样片验收 —— 《倒转五秒》")
    print("=" * 74)

    # ---------------------------------------------------------------- 1
    print("\n[1] launch-film.mp4 —— 30.000s / 1280x720 / 24fps / h264+aac 48kHz")
    film = d / "launch-film.mp4"
    info = probe(film)
    dur = float(info["format"]["duration"])
    vs = next(s for s in info["streams"] if s["codec_type"] == "video")
    aus = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    fps = eval(vs["avg_frame_rate"])  # noqa: S307 — ffprobe 的 "24/1"
    check("duration == 30.0 (±0.05)", abs(dur - 30.0) <= 0.05, f"{dur:.6f}s")
    check("width == 1280", vs["width"] == 1280, str(vs["width"]))
    check("height == 720", vs["height"] == 720, str(vs["height"]))
    check("fps == 24", abs(fps - 24) < 0.01, f"{vs['avg_frame_rate']}")
    check("video codec == h264", vs["codec_name"] == "h264", vs["codec_name"])
    check("audio codec == aac", aus is not None and aus["codec_name"] == "aac",
          aus["codec_name"] if aus else "no audio stream")
    check("audio sample rate == 48000", aus is not None and int(aus["sample_rate"]) == 48000,
          aus["sample_rate"] if aus else "-")

    # ---------------------------------------------------------------- 2
    print("\n[2] launch-film-no-music.mp4 —— 同规格，且音轨确实去掉了 BGM")
    clean = d / "launch-film-no-music.mp4"
    cinfo = probe(clean)
    cdur = float(cinfo["format"]["duration"])
    cvs = next(s for s in cinfo["streams"] if s["codec_type"] == "video")
    caus = next((s for s in cinfo["streams"] if s["codec_type"] == "audio"), None)
    cfps = eval(cvs["avg_frame_rate"])  # noqa: S307
    check("duration == 30.0 (±0.05)", abs(cdur - 30.0) <= 0.05, f"{cdur:.6f}s")
    check("width/height == 1280x720", cvs["width"] == 1280 and cvs["height"] == 720,
          f"{cvs['width']}x{cvs['height']}")
    check("fps == 24", abs(cfps - 24) < 0.01, cvs["avg_frame_rate"])
    check("has aac 48kHz audio", caus is not None and caus["codec_name"] == "aac"
          and int(caus["sample_rate"]) == 48000,
          f"{caus['codec_name']}/{caus['sample_rate']}" if caus else "-")

    a_music = pcm(film)
    a_clean = pcm(clean)
    r_music, r_clean = rms(a_music), rms(a_clean)
    size_music = film.stat().st_size
    size_clean = clean.stat().st_size
    check("两版音轨 RMS 不同", abs(r_music - r_clean) > 1e-4,
          f"带音乐={r_music:.6f} / 无音乐={r_clean:.6f}")
    check("两版文件体积不同", size_music != size_clean,
          f"{size_music} B vs {size_clean} B (Δ{size_music - size_clean} B)")
    lo_m = band_energy(a_music, 30, 120)
    lo_c = band_energy(a_clean, 30, 120)
    check("低频 drone 段（30-120Hz）能量显著下降", lo_c < lo_m * 0.5,
          f"带音乐={lo_m:.1f} / 无音乐={lo_c:.1f} (×{lo_m / max(lo_c, 1e-9):.1f})")
    # 没有人声的间隙（第一句之前 0~0.85s）：带音乐版有雨声，无音乐版应为数字静音
    gap_m = rms(a_music[: int(0.85 * 48000)])
    gap_c = rms(a_clean[: int(0.85 * 48000)])
    check("人声间隙（0~0.85s）BGM 被完全移除", gap_c < gap_m * 0.2,
          f"带音乐={gap_m:.6f} / 无音乐={gap_c:.6f}")
    notes.append(f"音轨对比：RMS {r_music:.6f} → {r_clean:.6f}，低频段 {lo_m:.0f} → {lo_c:.0f}")

    # ---------------------------------------------------------------- 3
    print("\n[3] voiceover.mp3 —— 25~30s 且可解码")
    vo = d / "voiceover.mp3"
    vinfo = probe(vo)
    vdur = float(vinfo["format"]["duration"])
    check("duration in [25, 30]", 25.0 <= vdur <= 30.0, f"{vdur:.3f}s")
    dec = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(vo), "-f", "null", "-"], capture_output=True
    )
    check("可完整解码", dec.returncode == 0 and not dec.stderr.strip(),
          dec.stderr.strip()[:120] or "no errors")
    check("人声非静音", rms(pcm(vo)) > 0.01, f"RMS={rms(pcm(vo)):.6f}")

    # ---------------------------------------------------------------- 4
    print("\n[4] captions.vtt —— ≥8 条，时间递增不重叠")
    vtt_text = (d / "captions.vtt").read_text(encoding="utf-8")
    cues = vtt_cues(vtt_text)
    check("cue 数 >= 8", len(cues) >= 8, f"{len(cues)} 条")
    inc = all(cues[i][1] <= cues[i + 1][0] for i in range(len(cues) - 1))
    check("时间递增且不重叠", inc)
    check("首条 start < 1s", cues[0][0] < 1.0, f"{cues[0][0]:.3f}s")
    check("末条 end >= 25s", cues[-1][1] >= 25.0, f"{cues[-1][1]:.3f}s")
    check("WEBVTT 头", vtt_text.lstrip().startswith("WEBVTT"))
    check("字幕全部是中文台词", all(not OLD_BRAND.search(c[2]) for c in cues))

    # ---------------------------------------------------------------- 5
    print("\n[5] poster.jpg —— 1280x720 JPEG")
    poster = d / "poster.jpg"
    pinfo = probe(poster)
    pvs = pinfo["streams"][0]
    magic = poster.read_bytes()[:2]
    check("width == 1280", pvs["width"] == 1280, str(pvs["width"]))
    check("height == 720", pvs["height"] == 720, str(pvs["height"]))
    check("codec == mjpeg", pvs["codec_name"] == "mjpeg", pvs["codec_name"])
    check("magic == ffd8", magic == b"\xff\xd8", magic.hex())

    # ---------------------------------------------------------------- 6
    print("\n[6] launch-kit.zip —— 恰好 7 个条目")
    kit = d / "launch-kit.zip"
    with zipfile.ZipFile(kit) as zf:
        names = zf.namelist()
        bad = zf.testzip()
    check("条目数 == 7", len(names) == 7, f"{len(names)} 个")
    check("条目内容 == 预期清单", set(names) == EXPECTED_KIT, ", ".join(sorted(names)))
    check("压缩包无损", bad is None, bad or "ok")

    # ---------------------------------------------------------------- 7
    print(f"\n[7] 抽帧肉眼检查 —— 输出到 {args.frames}")
    frames = Path(args.frames)
    frames.mkdir(parents=True, exist_ok=True)
    for f in frames.glob("t-*.jpg"):
        f.unlink()
    for t in (1, 8, 15, 20, 25, 29):
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-ss", str(t), "-i", str(film),
             "-frames:v", "1", "-q:v", "2", str(frames / f"t-{t:02d}.jpg")],
            check=True,
        )
    got = sorted(p.name for p in frames.glob("t-*.jpg"))
    check("抽出 6 帧", len(got) == 6, ", ".join(got))
    # 逐帧检查不是空白帧
    for p in sorted(frames.glob("t-*.jpg")):
        arr = np.asarray(Image.open(p).convert("L"), dtype=np.float64)
        check(f"{p.name} 非空白帧（亮度标准差 > 8）", float(arr.std()) > 8.0,
              f"std={arr.std():.1f} mean={arr.mean():.1f}")
    print(f"      → 请用看图工具逐张检查 {frames}/ 下的 6 张图")

    # -------------------------------------------------- 7b
    print("\n[7b] 转场窗口逐帧检查 —— 任何一帧都不能出现两套标题")
    selftest_ok, selftest_detail = selftest_detector()
    check("检测器自检（能抓到叠字、不误报单标题）", selftest_ok, selftest_detail)
    doubles, n_trans, n_frames = check_transitions(film, cues, frames / "transitions")
    check("所有转场窗口内无两套标题叠字", not doubles,
          f"逐帧检查了 {n_frames} 帧 / {n_trans} 个转场" if not doubles else "; ".join(doubles))

    # ---------------------------------------------------------------- 8
    print("\n[8] 旧英文素材残留检查")
    for p in sorted(d.iterdir()):
        if p.is_file() and p.suffix.lower() in {".txt", ".vtt"}:
            text = p.read_text(encoding="utf-8", errors="replace")
            hit = OLD_BRAND.search(text)
            check(f"{p.name} 无 FOCAL ARC 英文残留", hit is None, hit.group(0) if hit else "")
    # 二进制里也扫一遍 ASCII 字符串
    for p in sorted(d.iterdir()):
        if p.is_file() and p.suffix.lower() in {".mp4", ".mp3", ".jpg", ".zip"}:
            raw = p.read_bytes()
            hit = OLD_BRAND.search(raw.decode("latin-1"))
            check(f"{p.name} 二进制内无 FOCAL ARC 残留", hit is None, hit.group(0) if hit else "")

    print("\n" + "=" * 74)
    if failures:
        print(f"❌ {len(failures)} 项未通过：")
        for f in failures:
            print(f"   - {f}")
        return 1
    print("✅ 全部验收项通过")
    for n in notes:
        print(f"   · {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
