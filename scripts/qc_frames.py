#!/usr/bin/env python3
"""分镜静帧的机器 QC：尺寸、彩度异常（彩虹噪点）、糊面/纯色、画面信息量。

肉眼检查是最终判据，这个脚本负责把「肉眼容易漏掉的问题」量化出来：
  - 彩虹噪点：MPS 上 fp16 权重和 VAE 边界常见的彩色碎屑（局部高饱和 + 相邻像素色相跳变）
  - 糊面：Laplacian 方差过低说明没有高频细节（纯色/糊片）
  - 死板：唯一颜色数过少说明画面塌成色块
  - 文字风险：暗部亮边的直方图特征很难可靠判，交给肉眼

用法：
    python3 scripts/qc_frames.py                 # 检查 samples/ai-sample/frames/ 全部
    python3 scripts/qc_frames.py --frame S07     # 只查某张
"""
import argparse
import json
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
FRAMES_DIR = ROOT / "samples" / "ai-sample" / "frames"


def _rgb_to_hsv(arr):
    """PIL 风格 HSV（uint8 范围）。"""
    r, g, b = arr[..., 0].astype(np.float32) / 255.0, arr[..., 1].astype(np.float32) / 255.0, \
        arr[..., 2].astype(np.float32) / 255.0
    mx = np.max(arr, axis=-1).astype(np.float32) / 255.0
    mn = np.min(arr, axis=-1).astype(np.float32) / 255.0
    df = mx - mn
    h = np.zeros_like(mx)
    s = np.zeros_like(mx)
    nz = df > 1e-6
    idx = nz & (mx == r)
    h[idx] = (60 * ((g[idx] - b[idx]) / df[idx]) + 360) % 360
    idx = nz & (mx == g)
    h[idx] = (60 * ((b[idx] - r[idx]) / df[idx]) + 120) % 360
    idx = nz & (mx == b)
    h[idx] = (60 * ((r[idx] - g[idx]) / df[idx]) + 240) % 360
    s[nz] = df[nz] / mx[nz]
    return h, s, mx


def _local_hue_dispersion(hue):
    """3x3 邻域内色相的离散度：把色相转成单位向量求平均，长度越接近 0 说明颜色越杂（彩虹噪点）。"""
    rad = np.deg2rad(hue)
    cx, cy = np.cos(rad), np.sin(rad)
    # 用最大/最小滤波近似邻域均值（2D 滑动均值用 numpy 累积和更稳，这里用简单卷积近似）
    k = 3
    def blur(a):
        p = np.pad(a, k // 2, mode="edge")
        c = np.cumsum(np.cumsum(p, axis=0), axis=1)
        c = np.pad(c, ((1, 0), (1, 0)))
        H, W = a.shape
        return (c[k:k + H, k:k + W] - c[0:H, k:k + W] - c[k:k + H, 0:W] + c[0:H, 0:W]) / (k * k)
    mx, my = blur(cx), blur(cy)
    return np.sqrt(mx ** 2 + my ** 2)


def _hue_jump_rate(hue, sat, thr=50.0, sat_min=0.42):
    """相邻像素的色相跳变率。

    真彩虹噪点（MPS fp16 权重错变）是**相邻像素色相乱跳**（红↔绿↔蓝逐像素翻转）。
    真实霓虹反光/光斑是**渐变**——光斑内部同色，边缘才有跳变，占比小。
    这个指标把两者分开：碎屑的 jump_rate 远高于真实反光。
    """
    total = 0
    jumps = 0
    for a, b, sa, sb in (
        (hue[:, :-1], hue[:, 1:], sat[:, :-1], sat[:, 1:]),
        (hue[:-1, :], hue[1:, :], sat[:-1, :], sat[1:, :]),
    ):
        d = np.abs(a - b)
        d = np.minimum(d, 360.0 - d)      # 色相是环形
        mask = (d > thr) & (sa > sat_min) & (sb > sat_min)
        jumps += int(mask.sum())
        total += mask.size
    return float(jumps / total * 100.0) if total else 0.0


def analyse(path):
    im = Image.open(path).convert("RGB")
    w, h = im.size
    small = im.resize((640, 360), Image.LANCZOS)
    arr = np.asarray(small)
    hue, sat, val = _rgb_to_hsv(arr)

    # 彩虹噪点：高饱和 + 邻域色相离散（同一小块里出现红/绿/蓝多种色相）+ 不是死黑
    disp = _local_hue_dispersion(hue)
    rainbow = (sat > 0.42) & (disp < 0.62) & (val > 0.14)
    rainbow_pct = float(rainbow.mean() * 100)

    # 细节量：Laplacian 方差
    gray = arr.astype(np.float32).mean(axis=-1)
    lap = np.abs(4 * gray[1:-1, 1:-1] - gray[:-2, 1:-1] - gray[2:, 1:-1] - gray[1:-1, :-2]
                 - gray[1:-1, 2:])
    lap_var = float(lap.var())

    # 唯一颜色数（量化到 5bit/通道）判断是否塌成纯色
    q = (arr // 8).reshape(-1, 3)
    uniq = len(np.unique(q, axis=0))

    # 相邻像素色相跳变率：区分「真碎屑」与「真实霓虹反光」
    jump = _hue_jump_rate(hue, sat)

    # 整体亮度与对比
    return {
        "file": os.path.basename(path),
        "size": f"{w}x{h}",
        "mean_sat": round(float(sat.mean()), 3),
        "rainbow_pct": round(rainbow_pct, 3),
        "hue_jump": round(jump, 3),
        "lap_var": round(lap_var, 1),
        "unique_colors": uniq,
        "mean_val": round(float(val.mean()), 3),
        "std_val": round(float(val.std()), 3),
    }


def selftest(d: Path) -> int:
    """检测器自检 —— 校验器自己也是被测对象。

    正例 = 合成彩虹碎屑（用**最难分辨**的稀疏块状形态）。
    反例 = 真实霓虹反光图（像素层面同样高饱和 + 色相分散，但只是渐变）。

    阈值 1.0 的实测依据（2026-12-16）：
      真实图 hue_jump 全部 ≤ 0.731（S02 最高）
      块状稀疏碎屑 1.434 / 块状密集 2.985 / 小块高密度 5.773 / 逐像素 7.714
    """
    base = d / "S13.png"
    if not base.exists():
        print("自检需要 S13.png 作干净底", file=sys.stderr)
        return 1
    clean = np.asarray(Image.open(base).convert("RGB")
                       .resize((640, 360), Image.LANCZOS)).astype(np.int16)
    rng = np.random.default_rng(7)
    noisy = clean.copy()
    for _ in range(1200):
        y = rng.integers(0, 340); x = rng.integers(0, 620)
        w = rng.integers(4, 14); h = rng.integers(4, 14)
        noisy[y:y + h, x:x + w] = rng.integers(0, 255, size=3)
    tmp = Path("/tmp/_h3_synthetic_rainbow.png")
    Image.fromarray(noisy.astype(np.uint8)).save(tmp)

    r_noisy = analyse(tmp)
    r_clean = analyse(base)
    real = [analyse(p) for p in sorted(d.glob("S*.png"))]
    max_real = max((r["hue_jump"] for r in real), default=0.0)

    print("=== 检测器自检 ===")
    print(f"  合成彩虹碎屑   hue_jump={r_noisy['hue_jump']:.3f}  → 应 > 1.0")
    print(f"  干净底         hue_jump={r_clean['hue_jump']:.3f}  → 应 < 1.0")
    print(f"  真实图最大值   hue_jump={max_real:.3f}  → 应 < 1.0")
    ok = (r_noisy["hue_jump"] > 1.0 and r_clean["hue_jump"] < 1.0 and max_real < 1.0)
    print("SELFTEST:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--frame", default="", help="只查某个文件（不含扩展名）")
    ap.add_argument("--dir", default=str(FRAMES_DIR))
    ap.add_argument("--selftest", action="store_true", help="跑检测器自检（合成碎屑正例）")
    args = ap.parse_args()

    d = Path(args.dir)
    if args.selftest:
        return selftest(d)
    if args.frame:
        files = [d / f"{args.frame}.png"]
    else:
        files = sorted(d.glob("*.png"))
    if not files:
        print("没有帧可查")
        return

    rows = [analyse(f) for f in files if f.exists()]
    print(f"{'file':<10} {'size':<11} {'mean_sat':>8} {'rainbow%':>9} {'jump%':>7} {'lap_var':>8} "
          f"{'uniq':>6} {'val':>6} {'std':>6}")
    print("-" * 82)
    for r in rows:
        print(f"{r['file']:<10} {r['size']:<11} {r['mean_sat']:>8} {r['rainbow_pct']:>9} "
              f"{r['hue_jump']:>7} {r['lap_var']:>8} "
              f"{r['unique_colors']:>6} {r['mean_val']:>6} {r['std_val']:>6}")

    print("\n参考区间（2K 16:9 电影感夜景，实测良好样本）：")
    print("  hue_jump     < 1.0 正常   > 1.0 彩虹碎屑（实测：真实图最高 0.731，"
          "块状稀疏碎屑 1.434，逐像素 7.714）")
    print("  rainbow_pct  仅供参考 —— 真实霓虹反光会误报，判彩虹噪点看 hue_jump")
    print("  lap_var      > 120 有细节   < 60 疑似糊面")
    print("  unique_colors > 3000 画面有层次   < 800 疑似纯色/塌版")

    out = d / "_qc.json"
    out.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n→ {out}")


if __name__ == "__main__":
    sys.exit(main())
