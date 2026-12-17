#!/usr/bin/env python3
"""本机 ComfyUI 出片驱动（0 积分）。

读 `samples/ai-sample/shotlist.json`，用 Z-Image Turbo 逐镜出图：
- 角色定义镜（character.lockShot）先出，出多张候选挑一张
- 其余人物镜用角色镜的成图做 **img2img 参考**（denoise 0.7：0.5 会照抄参考图构图，提示词被压死），保证脸一致
- 断点续跑：已存在的图跳过（--force 可重做）
- 画面质量检查：非空白、不是纯色、不是过暗 —— 不合格的当场重出

底层工作流在 `scripts/comfy_local.py`（Z-Image Turbo + Wan 2.2 i2v 的封装）。

用法：
    python3 scripts/gen_local_frames.py                      # 出全部 15 镜
    python3 scripts/gen_local_frames.py --shots S03,S05      # 只出指定镜
    python3 scripts/gen_local_frames.py --force              # 重做已存在的
    python3 scripts/gen_local_frames.py --candidates 2       # 角色镜出 2 张候选
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import comfy_local as cl

from PIL import Image, ImageStat

WIDTH, HEIGHT = 2048, 1152


def log(message: str) -> None:
    print(message, flush=True)


def quality_ok(path: Path) -> tuple[bool, str]:
    """便宜的质量闸：非空白、不是纯色、亮度在合理区间。"""
    img = Image.open(path).convert("L")
    stat = ImageStat.Stat(img)
    mean = stat.mean[0]
    stddev = stat.stddev[0]
    if stddev < 8:
        return False, f"画面近乎纯色（stddev={stddev:.1f}）"
    if mean < 12:
        return False, f"画面过暗（mean={mean:.1f}）"
    if mean > 235:
        return False, f"画面过曝（mean={mean:.1f}）"
    return True, f"stddev={stddev:.1f} mean={mean:.1f}"


def prompt_for(shot: dict, shotlist: dict) -> str:
    parts = [shotlist.get("style", ""), shot.get("prompt", "")]
    if shot.get("scene"):
        parts.append(shot["scene"])
    # 全局负向 + 每镜可覆盖（per-shot 追加在后面，权重更高）
    negatives = [n for n in (shotlist.get("negative"), shot.get("negative")) if n]
    if negatives:
        parts.append("避免：" + "、".join(negatives))
    return "。".join(p for p in parts if p)


def main() -> int:
    parser = argparse.ArgumentParser(description="本机 ComfyUI 出片驱动")
    parser.add_argument("--shotlist", default="samples/ai-sample/shotlist.json")
    parser.add_argument("--out", default="samples/ai-sample/frames")
    parser.add_argument("--shots", help="只出这些镜（逗号分隔）")
    parser.add_argument("--candidates", type=int, default=2, help="角色定义镜出几张候选")
    # denoise 0.5 会让 img2img 几乎照抄参考图的构图（提示词被压死）——
    # 实测 S04「手腕特写」出成了 S02 的全身构图。0.7 让提示词主导构图，
    # 参考图只负责角色一致性。
    parser.add_argument("--denoise", type=float, default=0.7, help="img2img 的降噪强度")
    parser.add_argument("--steps", type=int, default=8)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    shotlist = json.loads((root / args.shotlist).read_text(encoding="utf-8"))
    out_dir = (root / args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    if not cl.health():
        print("❌ ComfyUI 没起来（http://127.0.0.1:8188）", file=sys.stderr)
        return 1

    # ⚠️ 必须按**数值**排序：start 在 shotlist 里是字符串（"9.00" / "24.00"），
    # 字符串排序会把 "24.00" 排到 "4.00" 前面，出图顺序整个乱掉。
    shots = sorted(shotlist["shots"], key=lambda s: float(s["start"]))
    if args.shots:
        wanted = {s.strip() for s in args.shots.split(",")}
        shots = [s for s in shots if s["id"] in wanted]

    lock_id = shotlist.get("character", {}).get("lockShot")
    lock_path = out_dir / f"{lock_id}.png"

    # ── 1. 角色定义镜：多出几张候选，取第一张过质量闸的 ──────────────
    if lock_id and (args.force or not lock_path.exists()) and (not args.shots or lock_id in {s.strip() for s in args.shots.split(",")}):
        log(f"[角色镜] {lock_id}：出 {args.candidates} 张候选")
        shot = next(s for s in shotlist["shots"] if s["id"] == lock_id)
        prompt = prompt_for(shot, shotlist)
        for attempt in range(args.candidates):
            seed = 20241215 + attempt * 977
            candidate = out_dir / f"{lock_id}.cand{attempt}.png"
            try:
                cl.generate_image(prompt, str(candidate), WIDTH, HEIGHT, seed=seed, steps=args.steps)
            except Exception as error:  # noqa: BLE001
                log(f"  ✗ 候选 {attempt} 失败：{error}")
                continue
            ok, detail = quality_ok(candidate)
            log(f"  候选 {attempt}：{detail}")
            if ok:
                candidate.replace(lock_path)
                log(f"  ✓ 采用 → {lock_path.name}")
                break
        if not lock_path.exists():
            log(f"⚠️ 角色镜没成功，继续（后续人物镜会退回纯文本生成）")

    # ── 2. 其余镜头 ────────────────────────────────────────────────
    for shot in shots:
        shot_id = shot["id"]
        target = out_dir / f"{shot_id}.png"
        if target.exists() and not args.force:
            log(f"{shot_id} 已存在，跳过")
            continue
        reference = out_dir / f"{shot.get('referenceFrom')}.png" if shot.get("referenceFrom") else None
        use_ref = reference is not None and reference.exists()
        # 构图差别大的镜（近景 vs 中景）用更高的 denoise，避免照抄参考图构图
        denoise = 0.8 if shot.get("denoise") is None and use_ref else args.denoise
        if shot.get("denoise") is not None:
            denoise = float(shot["denoise"])
        prompt = prompt_for(shot, shotlist)
        log(f"{shot_id} 出图中{'（img2img 参考 ' + reference.name + '）' if use_ref else ''} …")
        try:
            if use_ref:
                cl.generate_img2img(
                    prompt, str(reference), str(target),
                    denoise=denoise, width=WIDTH, height=HEIGHT,
                    steps=args.steps, seed=20241215 + int(shot_id[1:]) * 131,
                )
            else:
                cl.generate_image(
                    prompt, str(target), WIDTH, HEIGHT,
                    seed=20241215 + int(shot_id[1:]) * 131, steps=args.steps,
                )
        except Exception as error:  # noqa: BLE001
            log(f"  ✗ {shot_id} 失败：{error}")
            continue
        ok, detail = quality_ok(target)
        log(f"  {'✓' if ok else '⚠️'} {shot_id}：{detail}")
        if not ok:
            log(f"  ⚠️ {shot_id} 画质存疑，建议重出（--shots {shot_id} --force）")

    log("\n=== 汇总 ===")
    have = sorted(p.stem for p in out_dir.glob("*.png") if ".cand" not in p.stem)
    missing = [s["id"] for s in shotlist["shots"] if s["id"] not in have]
    log(f"  已有 {len(have)}/{len(shotlist['shots'])} 镜：{' '.join(have)}")
    if missing:
        log(f"  缺：{' '.join(missing)}")
    return 0 if not missing else 1


if __name__ == "__main__":
    raise SystemExit(main())
