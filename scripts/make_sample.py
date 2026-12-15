#!/usr/bin/env python3
"""《倒转五秒》中文短剧样片 —— 全本机程序化合成。

零积分、零联网、零 AI 生成 API：画面是 Pillow 渲染的设计感图形，旁白是 macOS
系统 TTS（`say -v Tingting`），背景音乐是 ffmpeg lavfi 合成的雨声 / drone / 心跳。

产出（写入 public/sample/）：
    launch-film.mp4           30.000s / 1280x720 / 24fps / h264 + aac 48kHz（旁白 + BGM）
    launch-film-no-music.mp4  同规格，无 BGM（只有旁白）
    voiceover.mp3             中文旁白音轨
    captions.vtt              中文字幕，逐句对齐旁白
    launch-copy.txt           中文短剧文案
    poster.jpg                中文海报 1280x720
    MEDIA-LICENSE.txt         授权与 AIGC 声明
    launch-kit.zip            以上 7 个文件打包（7 个条目）

用法：python3 scripts/make_sample.py [--out public/sample] [--work /tmp/...]
"""

from __future__ import annotations

import argparse
import math
import os
import random
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

# --------------------------------------------------------------------------- #
# 配置                                                                       #
# --------------------------------------------------------------------------- #

OUT_W, OUT_H = 1280, 720
STILL_W, STILL_H = 1600, 900  # 关键帧按 1.25x 渲染，留出 Ken Burns 的推拉空间
FPS = 24
DURATION = 30.0
TOTAL_FRAMES = int(round(DURATION * FPS))  # 720 帧 = 精确 30.000s

CROSSFADE = 0.34  # 镜头之间的叠化时长（秒）

FONT_PATH = "/System/Library/Fonts/Hiragino Sans GB.ttc"
FONT_INDEX_REGULAR = 0  # Hiragino Sans GB W3
FONT_INDEX_BOLD = 2  # Hiragino Sans GB W6

TTS_VOICE = "Tingting"
TTS_RATE = 230  # 中文语速（words/minute），默认 175 偏慢，塞不进 28s
TTS_START = 0.90  # 第一句旁白的起点
TTS_GAP = 0.15  # 句与句之间的停顿
NARRATION_MAX_END = 27.60  # 旁白必须在品牌卡之前结束

# 配色 —— 雨夜都市：深蓝黑底 + 霓虹暖橙/品红
INK = (5, 7, 14)
NIGHT_TOP = (8, 11, 22)
NIGHT_MID = (19, 27, 48)
NIGHT_LOW = (6, 9, 18)
ORANGE = (255, 122, 47)
ORANGE_HOT = (255, 186, 112)
MAGENTA = (255, 46, 136)
MAGENTA_DEEP = (188, 38, 168)
CYAN = (64, 226, 255)
WHITE = (246, 248, 255)
MUTED = (154, 170, 205)
DIM = (96, 110, 142)

BRAND = "分镜工坊"

_FONT_CACHE: dict[tuple[int, bool], ImageFont.FreeTypeFont] = {}


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    key = (size, bold)
    if key not in _FONT_CACHE:
        _FONT_CACHE[key] = ImageFont.truetype(
            FONT_PATH, size, index=FONT_INDEX_BOLD if bold else FONT_INDEX_REGULAR
        )
    return _FONT_CACHE[key]


# --------------------------------------------------------------------------- #
# 旁白稿（12 句，逐句合成、逐句对齐字幕）                                     #
# --------------------------------------------------------------------------- #

NARRATION = [
    "雨夜，送餐员在路口急刹。",
    "身后的引擎声，被谁按了静音。",
    "他低头看表。",
    "停在十二点四十八分。",
    "手机亮了：倒转五秒，可用一次。",
    "他笑了，倒转五秒就能看清。",
    "他按下倒转，画面往回转了五秒。",
    "刚才他根本不在路口。",
    "那个路口，根本没有他。",
    "他在天台，路口那个不是他。",
    "丢的不是时间，是一个人的名字。",
    "第二天，那个人来敲他的门。",
]

# 每个镜头：大字（情绪核心）+ 小字（语境）+ 场景绘制函数
ESTABLISH = dict(
    id="establish",
    scene="establish",
    big="倒转五秒",
    desc="雨夜·城市·一支短剧",
    ken=(1.02, 1.08, 0.0, 0.0),
)

CUE_SHOTS = [
    dict(scene="street", big="急刹", desc="雨夜十一点，送餐员在路口急刹", ken=(1.04, 1.10, -0.6, 0.2)),
    dict(scene="silence", big="静音", desc="身后的引擎声，被谁按了静音", ken=(1.06, 1.02, 0.4, -0.3)),
    dict(scene="watch", big="他低头看表", desc="手腕·雨滴·他愣住了", ken=(1.05, 1.12, 0.5, 0.3)),
    dict(scene="watch1248", big="表停了", desc="停在十二点四十八分·一动不动", ken=(1.12, 1.05, 0.0, 0.0)),
    dict(scene="phone", big="可用一次", desc="手机弹出提示·能力解锁", ken=(1.05, 1.11, -0.5, -0.2)),
    dict(scene="smile", big="他笑了", desc="倒转五秒，就能看清刚才", ken=(1.10, 1.03, 0.3, -0.4)),
    dict(scene="press", big="按下倒转", desc="指尖落下的那一秒", ken=(1.03, 1.11, 0.6, 0.2)),
    dict(scene="rewind", big="往回转了五秒", desc="画面倒着走·时间回溯", ken=(1.09, 1.04, -0.4, 0.1)),
    dict(scene="nowhere", big="那个路口没有他", desc="回放里，路口空无一人", ken=(1.04, 1.09, 0.5, 0.3)),
    dict(scene="rooftop", big="他在天台", desc="路口那个送餐员，不是他", ken=(1.06, 1.02, -0.3, -0.5)),
    dict(
        scene="name",
        split=0.55,
        a=dict(scene="name", big="丢的不是时间", desc="他开始想不起那张脸", ken=(1.03, 1.09, -0.5, 0.2)),
        b=dict(scene="name2", big="是一个人的名字", desc="五秒·一个人·一张脸", ken=(1.09, 1.03, 0.4, -0.3)),
    ),
    dict(scene="door", big="第二天", desc="那个人来敲他的门", ken=(1.02, 1.10, 0.2, 0.4)),
]

BRAND_SHOT = dict(
    id="brand",
    scene="brand",
    big="倒转五秒",
    desc="每集一反转·记得追",
    ken=(1.0, 1.05, 0.0, 0.0),
)

BRAND_END_SHOT = dict(
    id="brand-end",
    scene="brand_end",
    big=BRAND,
    desc="分镜·一键成片",
    ken=(1.05, 1.0, 0.0, 0.0),
)


# --------------------------------------------------------------------------- #
# 绘图基元                                                                   #
# --------------------------------------------------------------------------- #


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def vgradient(w: int, h: int, stops: list[tuple[float, tuple[int, int, int]]]) -> Image.Image:
    """竖直渐变。stops = [(0.0, color), (0.5, color), (1.0, color)]"""
    ys = np.linspace(0.0, 1.0, h)
    arr = np.zeros((h, 3), dtype=np.float64)
    for i in range(len(stops) - 1):
        p0, c0 = stops[i]
        p1, c1 = stops[i + 1]
        mask = (ys >= p0) & (ys <= p1)
        if not mask.any():
            continue
        t = ((ys[mask] - p0) / max(p1 - p0, 1e-9))[:, None]
        arr[mask] = np.asarray(c0, dtype=np.float64)[None, :] * (1 - t) + np.asarray(
            c1, dtype=np.float64
        )[None, :] * t
    full = np.repeat(arr[:, None, :], w, axis=1)
    return Image.fromarray(np.clip(full, 0, 255).astype(np.uint8)).convert("RGBA")


def radial_glow(
    w: int, h: int, cx: float, cy: float, radius: float, color: tuple[int, int, int], strength: float = 1.0
) -> Image.Image:
    yy, xx = np.mgrid[0:h, 0:w]
    d = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2) / max(radius, 1.0)
    a = np.clip(1.0 - d, 0.0, 1.0) ** 2.2 * strength
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[..., 0], rgba[..., 1], rgba[..., 2] = color
    rgba[..., 3] = (a * 255).astype(np.uint8)
    return Image.fromarray(rgba)


def glow_text(
    img: Image.Image,
    xy: tuple[float, float],
    text: str,
    fnt: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int] = WHITE,
    glow: tuple[int, int, int] = ORANGE,
    radius: int = 20,
    anchor: str = "mm",
    glow_alpha: float = 0.85,
) -> None:
    """带霓虹辉光的文字（直接在 img 上合成）。"""
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(layer).text(xy, text, font=fnt, fill=glow + (int(255 * glow_alpha),), anchor=anchor)
    img.alpha_composite(layer.filter(ImageFilter.GaussianBlur(radius)))
    ImageDraw.Draw(img).text(xy, text, font=fnt, fill=fill, anchor=anchor)


NO_LEAD = "，。、？！：；）」》…—·"


def wrap_cjk(text: str, max_chars: int) -> list[str]:
    """中文按字数折行，尽量不让标点落在行首。"""
    lines: list[str] = []
    cur = ""
    for ch in text:
        if len(cur) >= max_chars and ch not in NO_LEAD:
            lines.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return lines


def fit_size(text: str, max_width: int, max_size: int, min_size: int, bold: bool = True) -> tuple[int, list[str]]:
    """找一个能把 text 折成 <=2 行、且每行不超宽的字号。"""
    size = max_size
    while size >= min_size:
        lines = wrap_cjk(text, max(4, int(max_width / size)))
        fnt = font(size, bold)
        if len(lines) <= 2 and all(fnt.getlength(line) <= max_width for line in lines):
            return size, lines
        size -= 2
    fnt = font(min_size, bold)
    return min_size, wrap_cjk(text, max(4, int(max_width / min_size)))


def missing_glyphs(texts: list[str]) -> list[str]:
    """找出字体里没有字形的字符（渲染出来会是豆腐块 □）。

    Hiragino Sans GB 不含 U+2212（真减号）这类符号，用私用区码位当 .notdef 探针。
    """
    probe = font(64, True)
    notdef = bytes(probe.getmask("\ue123"))
    missing: list[str] = []
    for text in texts:
        for ch in text:
            if ch in "\n\r\t" or ch in missing:
                continue
            if bytes(probe.getmask(ch)) == notdef:
                missing.append(ch)
    return missing


def check_glyphs() -> None:
    """渲染前自检：画面上要出现的每一个字都必须有字形。"""
    texts = list(NARRATION)
    for spec in [ESTABLISH, BRAND_SHOT, BRAND_END_SHOT] + CUE_SHOTS:
        for key in ("big", "desc"):
            if key in spec:
                texts.append(spec[key])
        if "split" in spec:
            for part in (spec["a"], spec["b"]):
                texts.append(part["big"])
                texts.append(part["desc"])
    texts += ["倒转五秒", "可用一次", "-5s", "5 秒", "PM", "系统提示", BRAND]
    missing = missing_glyphs(texts)
    if missing:
        raise RuntimeError(
            "字体缺字形（会渲染成豆腐块）: "
            + ", ".join(f"U+{ord(c):04X} {c!r}" for c in missing)
        )


def skyline(
    draw: ImageDraw.ImageDraw,
    w: int,
    base_y: int,
    color: tuple[int, int, int, int],
    rnd: random.Random,
    min_h: int,
    max_h: int,
    windows: bool = False,
    window_color: tuple[int, int, int, int] = (255, 190, 120, 90),
) -> None:
    x = -60
    while x < w + 60:
        bw = rnd.randint(70, 170)
        bh = rnd.randint(min_h, max_h)
        draw.rectangle([x, base_y - bh, x + bw, base_y], fill=color)
        if windows:
            for wy in range(base_y - bh + 14, base_y - 10, 26):
                for wx in range(x + 10, x + bw - 8, 22):
                    if rnd.random() < 0.22:
                        draw.rectangle([wx, wy, wx + 7, wy + 11], fill=window_color)
        x += bw + rnd.randint(3, 20)


def wet_ground(img: Image.Image, horizon: int, strength: float = 0.42, blur: int = 11) -> None:
    """湿地面：把地平线以上的内容竖直翻转、模糊后叠到地面上，随深度衰减。

    地面区域本身保留（斑马线之类的前景不会被冲掉），只做「倒影叠加」。
    """
    w, h = img.size
    ground_h = h - horizon
    if ground_h <= 0:
        return
    sky = img.crop((0, 0, w, horizon)).transpose(Image.FLIP_TOP_BOTTOM)
    sky = sky.filter(ImageFilter.GaussianBlur(blur))
    refl = sky.resize((w, ground_h), Image.LANCZOS)
    fade = (np.linspace(1.0, 0.0, ground_h, dtype=np.float32) ** 1.35)[..., None]
    a = (strength * fade)[..., None]
    region = img.crop((0, horizon, w, h))
    base = np.asarray(region, dtype=np.float32) * 0.86  # 地面整体压暗
    out = base * (1 - a) + np.asarray(refl, dtype=np.float32) * a
    img.paste(Image.fromarray(np.clip(out, 0, 255).astype(np.uint8)), (0, horizon))


def rain_sheet(w: int, h: int, count: int, seed: int, alpha: int = 90) -> Image.Image:
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    rnd = random.Random(seed)
    for _ in range(count):
        x = rnd.uniform(-120, w + 120)
        y = rnd.uniform(-40, h)
        length = rnd.uniform(20, 78)
        a = int(alpha * rnd.uniform(0.35, 1.0))
        width = 1 if rnd.random() < 0.78 else 2
        draw.line([(x, y), (x - length * 0.22, y + length)], fill=(196, 220, 255, a), width=width)
    return layer


def person(
    draw: ImageDraw.ImageDraw,
    x: float,
    ground_y: float,
    height: float,
    color: tuple[int, int, int, int],
    box: bool = False,
    lean: float = 0.0,
) -> tuple[float, float, float]:
    """几何剪影：头 / 躯干 / 腿（可选外卖箱）。不画五官。

    返回 (head_cx, head_cy, head_r)，方便场景给头部打轮廓光。
    """
    head_r = height * 0.115
    head_cy = ground_y - height + head_r
    lean_dx = lean * height * 0.16
    draw.ellipse([x - head_r, head_cy - head_r, x + head_r, head_cy + head_r], fill=color)
    neck = head_cy + head_r * 0.82
    sh_y = neck + height * 0.045
    sh_w = height * 0.145
    hip_y = ground_y - height * 0.42
    hip_w = height * 0.095
    draw.polygon(
        [
            (x - sh_w + lean_dx, sh_y),
            (x + sh_w + lean_dx, sh_y),
            (x + hip_w, hip_y),
            (x - hip_w, hip_y),
        ],
        fill=color,
    )
    leg_w = height * 0.055
    draw.polygon(
        [
            (x - hip_w, hip_y - 2),
            (x + hip_w, hip_y - 2),
            (x + leg_w * 0.8, ground_y),
            (x + leg_w * 0.1, ground_y),
        ],
        fill=color,
    )
    draw.polygon(
        [
            (x - hip_w + lean_dx, hip_y - 2),
            (x - leg_w * 0.2, hip_y - 2),
            (x - leg_w * 0.6, ground_y),
            (x - leg_w * 1.5, ground_y),
        ],
        fill=color,
    )
    if box:
        bw = height * 0.19
        bh = height * 0.17
        by = sh_y - bh * 0.25
        draw.rounded_rectangle(
            [x + sh_w * 0.25, by, x + sh_w * 0.25 + bw, by + bh], radius=6, fill=color
        )
    return (x + lean_dx * 0.4, head_cy, head_r)


def rim_light(img: Image.Image, x: float, y: float, r: float, color: tuple[int, int, int]) -> None:
    glow = radial_glow(img.width, img.height, x, y, r, color, 0.5)
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(6)))


# --------------------------------------------------------------------------- #
# 场景绘制                                                                   #
# --------------------------------------------------------------------------- #


def stage(
    seed: int,
    horizon: int = 690,
    sky_top: tuple[int, int, int] = NIGHT_TOP,
    sky_mid: tuple[int, int, int] = NIGHT_MID,
    glow_at: tuple[float, float] | None = None,
    glow_color: tuple[int, int, int] = ORANGE,
    glow_strength: float = 0.55,
    city: bool = True,
    city_color: tuple[int, int, int, int] = (9, 13, 24, 255),
    wet: bool = False,
    wet_strength: float = 0.42,
) -> Image.Image:
    img = vgradient(STILL_W, STILL_H, [(0.0, sky_top), (0.62, sky_mid), (1.0, NIGHT_LOW)])
    if glow_at is not None:
        img.alpha_composite(
            radial_glow(
                STILL_W, STILL_H, glow_at[0], glow_at[1], 560, glow_color, glow_strength
            )
        )
    if city:
        rnd = random.Random(seed)
        skyline(ImageDraw.Draw(img), STILL_W, horizon - 40, (11, 16, 30, 255), rnd, 120, 430)
        skyline(
            ImageDraw.Draw(img),
            STILL_W,
            horizon - 6,
            city_color,
            rnd,
            80,
            250,
            windows=True,
            window_color=(255, 186, 112, 70),
        )
    if wet:
        wet_ground(img, horizon, wet_strength)
    return img


def scene_establish(img: Image.Image) -> Image.Image:
    """场景建立：雨夜都市远景。"""
    d = ImageDraw.Draw(img)
    rnd = random.Random(7)
    for i, (cx, col, r) in enumerate(
        [(420, MAGENTA, 300), (1180, ORANGE, 340), (800, MAGENTA_DEEP, 260)]
    ):
        img.alpha_composite(radial_glow(STILL_W, STILL_H, cx, 470, r, col, 0.42))
    # 霓虹招牌（避开顶部字幕安全区）
    for x, y, w, h, col in [
        (170, 400, 150, 34, MAGENTA),
        (1210, 366, 190, 26, ORANGE),
        (556, 520, 96, 22, CYAN),
    ]:
        glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
        ImageDraw.Draw(glow).rounded_rectangle([x, y, x + w, y + h], radius=8, fill=col + (230,))
        img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(16)))
        d.rounded_rectangle([x, y, x + w, y + h], radius=8, fill=col + (255,))
    # 远处车灯
    for _ in range(9):
        x = rnd.uniform(60, STILL_W - 60)
        y = rnd.uniform(630, 682)
        col = ORANGE_HOT if rnd.random() < 0.5 else (255, 90, 90)
        d.ellipse([x, y, x + 7, y + 7], fill=col + (220,))
    d.rectangle([0, 682, STILL_W, 690], fill=(6, 9, 18, 255))
    wet_ground(img, 690, 0.45)
    return img


def scene_street(img: Image.Image) -> Image.Image:
    """路口 + 送餐员剪影 + 电动车。"""
    d = ImageDraw.Draw(img)
    hz = 690
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1180, 470, 420, ORANGE, 0.5))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 330, 520, 380, MAGENTA, 0.42))
    # 人行道 + 斑马线
    d.rectangle([0, hz - 6, STILL_W, hz], fill=(9, 12, 22, 255))
    for i in range(9):
        x = 60 + i * 178
        d.polygon([(x, hz - 4), (x + 96, hz - 4), (x + 62, hz + 66), (x - 34, hz + 66)], fill=(38, 46, 68, 190))
    # 信号灯
    d.rectangle([1350, 250, 1378, hz], fill=(10, 14, 26, 255))
    d.ellipse([1340, 286, 1388, 334], fill=(255, 70, 70, 220))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1364, 310, 130, (255, 70, 70), 0.55))
    # 电动车 + 骑手
    sx, sy = 700, hz + 18
    d.ellipse([sx - 150, sy - 46, sx - 84, sy + 20], fill=(7, 10, 18, 255))
    d.ellipse([sx + 60, sy - 40, sx + 122, sy + 22], fill=(7, 10, 18, 255))
    d.polygon([(sx - 120, sy - 44), (sx + 100, sy - 40), (sx + 60, sy - 8), (sx - 100, sy - 6)], fill=(9, 13, 24, 255))
    person(d, sx - 46, sy - 44, 300, (6, 9, 17, 255), box=True, lean=0.25)
    # 头灯光锥
    cone = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(cone).polygon(
        [(sx + 100, sy - 34), (sx + 520, sy - 96), (sx + 520, sy + 34)], fill=(255, 205, 140, 46)
    )
    img.alpha_composite(cone.filter(ImageFilter.GaussianBlur(22)))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, sx + 112, sy - 30, 150, ORANGE_HOT, 0.75))
    wet_ground(img, hz, 0.5)
    return img


def scene_silence(img: Image.Image) -> Image.Image:
    """引擎声被切断：声波弧被一刀剪断。"""
    d = ImageDraw.Draw(img)
    hz = 690
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 700, 700, 460, MAGENTA, 0.38))
    # 声波弧（压在画面下半，避免和顶部字幕打架）
    for i in range(6):
        r = 110 + i * 66
        alpha = int(150 - i * 22)
        if alpha <= 0:
            break
        d.arc([700 - r, 730 - r, 700 + r, 730 + r], start=-62, end=62, fill=MAGENTA + (alpha,), width=6)
    # 剪断线
    d.line([(0, 730), (STILL_W, 730)], fill=(10, 14, 26, 255), width=26)
    d.line([(0, 730), (STILL_W, 730)], fill=(255, 226, 196, 150), width=3)
    # 碎片
    rnd = random.Random(3)
    for _ in range(16):
        x = rnd.uniform(760, 1520)
        y = 730 + rnd.uniform(-110, 110)
        s = rnd.uniform(4, 13)
        d.polygon([(x, y), (x + s, y + s * 0.5), (x + s * 0.4, y + s)], fill=ORANGE + (rnd.randint(90, 190),))
    person(d, 1180, 830, 320, (6, 9, 17, 255), lean=0.1)
    wet_ground(img, hz, 0.45)
    return img


def scene_watch(img: Image.Image) -> Image.Image:
    """低头看表：手腕 + 表盘特写。"""
    d = ImageDraw.Draw(img)
    hz = 760
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1150, 470, 480, CYAN, 0.28))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 300, 300, 420, MAGENTA, 0.3))
    # 手臂
    d.polygon([(120, 900), (120, 720), (900, 560), (960, 660)], fill=(8, 11, 21, 255))
    d.polygon([(120, 900), (120, 760), (880, 640), (930, 760)], fill=(10, 14, 26, 255))
    # 表带
    d.polygon([(880, 520), (1010, 470), (1080, 590), (950, 640)], fill=(16, 21, 36, 255))
    draw_watch_face(d, 1000, 520, 168, "12:48", CYAN)
    wet_ground(img, hz, 0.3)
    return img


def scene_watch1248(img: Image.Image) -> Image.Image:
    """表盘 12:48 特写 —— 表盘是主角，顶部字幕说「表停了」。"""
    d = ImageDraw.Draw(img)
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 600, 640, CYAN, 0.34))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1240, 760, 420, MAGENTA, 0.26))
    d.rectangle([0, 830, STILL_W, STILL_H], fill=(6, 9, 17, 255))
    d.polygon([(0, 900), (0, 760), (520, 700), (600, 860)], fill=(8, 11, 21, 255))
    draw_watch_face(d, 800, 620, 250, "12:48", CYAN, big=True)
    return img


def draw_watch_face(
    d: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    r: float,
    digits: str,
    accent: tuple[int, int, int],
    big: bool = False,
) -> None:
    d.ellipse([cx - r * 1.09, cy - r * 1.09, cx + r * 1.09, cy + r * 1.09], fill=(22, 27, 44, 255))
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(6, 9, 17, 255))
    d.ellipse(
        [cx - r * 1.02, cy - r * 1.02, cx + r * 1.02, cy + r * 1.02],
        outline=(70, 84, 116, 255),
        width=max(2, int(r * 0.035)),
    )
    for i in range(12):
        a = math.radians(i * 30 - 90)
        x0 = cx + math.cos(a) * r * 0.86
        y0 = cy + math.sin(a) * r * 0.86
        x1 = cx + math.cos(a) * r * 0.95
        y1 = cy + math.sin(a) * r * 0.95
        d.line([(x0, y0), (x1, y1)], fill=(120, 138, 176, 255), width=max(1, int(r * 0.022)))
    size = int(r * 0.42) if big else int(r * 0.34)
    d.text((cx, cy - r * 0.02), digits, font=font(size, True), fill=WHITE, anchor="mm")
    if big:
        d.text((cx, cy + r * 0.34), "PM", font=font(int(r * 0.13), False), fill=accent, anchor="mm")


def scene_phone(img: Image.Image) -> Image.Image:
    """手机弹出「倒转五秒」提示 —— 手机靠右下，避开顶部字幕。"""
    d = ImageDraw.Draw(img)
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1250, 560, 520, MAGENTA, 0.34))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 380, 620, 420, ORANGE, 0.3))
    pw, ph = 380, 620
    px, py = 1250, 570
    d.rounded_rectangle([px - pw / 2, py - ph / 2, px + pw / 2, py + ph / 2], radius=42, fill=(12, 16, 28, 255))
    d.rounded_rectangle(
        [px - pw / 2 + 12, py - ph / 2 + 12, px + pw / 2 - 12, py + ph / 2 - 12],
        radius=32,
        fill=(19, 25, 43, 255),
    )
    d.rounded_rectangle([px - 58, py - ph / 2 + 20, px + 58, py - ph / 2 + 34], radius=7, fill=(6, 9, 17, 255))
    # 通知卡片
    cx0, cy0 = px - pw / 2 + 30, py - ph / 2 + 74
    cx1, cy1 = px + pw / 2 - 30, cy0 + 190
    glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(glow).rounded_rectangle([cx0, cy0, cx1, cy1], radius=18, fill=ORANGE + (110,))
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(26)))
    d.rounded_rectangle([cx0, cy0, cx1, cy1], radius=18, fill=(28, 34, 56, 255))
    d.rounded_rectangle([cx0, cy0, cx0 + 7, cy1], radius=4, fill=ORANGE)
    d.text((cx0 + 28, cy0 + 28), "倒转五秒", font=font(46, True), fill=WHITE)
    d.text((cx0 + 28, cy0 + 98), "可用一次", font=font(31, False), fill=MUTED)
    d.ellipse([cx1 - 50, cy0 + 26, cx1 - 18, cy0 + 58], fill=ORANGE)
    d.text((px, cy0 + 268), "系统提示", font=font(26, False), fill=DIM, anchor="mm")
    for i in range(4):
        y = cy0 + 320 + i * 46
        d.rounded_rectangle([cx0 + 20, y, cx1 - 20 - i * 34, y + 15], radius=8, fill=(38, 46, 74, 220))
    return img


def scene_smile(img: Image.Image) -> Image.Image:
    """人物剪影（不画脸），暖色轮廓光。"""
    d = ImageDraw.Draw(img)
    hz = 700
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 560, 620, ORANGE, 0.42))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1250, 420, 420, MAGENTA, 0.34))
    hx, hy, hr = person(d, 800, hz + 20, 300, (6, 9, 17, 255), lean=0.05)
    # 头部轮廓光
    rim = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(rim).arc(
        [hx - hr * 1.08, hy - hr * 1.08, hx + hr * 1.08, hy + hr * 1.08],
        start=-140,
        end=40,
        fill=ORANGE_HOT + (230,),
        width=6,
    )
    img.alpha_composite(rim.filter(ImageFilter.GaussianBlur(8)))
    wet_ground(img, hz, 0.5)
    return img


def scene_press(img: Image.Image) -> Image.Image:
    """指尖按下「倒转」按钮。"""
    d = ImageDraw.Draw(img)
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1020, 560, 520, MAGENTA, 0.45))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 300, 700, 380, ORANGE, 0.3))
    # 按钮
    cx, cy, r = 1020, 560, 210
    glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([cx - r, cy - r, cx + r, cy + r], fill=MAGENTA + (120,))
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(30)))
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(20, 12, 34, 255), outline=MAGENTA, width=7)
    d.ellipse([cx - r * 0.74, cy - r * 0.74, cx + r * 0.74, cy + r * 0.74], outline=(120, 48, 108, 255), width=3)
    d.text((cx, cy - 6), "倒转", font=font(84, True), fill=WHITE, anchor="mm")
    d.text((cx, cy + 78), "5 秒", font=font(34, False), fill=MAGENTA, anchor="mm")
    # 手指
    d.polygon([(120, 900), (150, 720), (620, 600), (700, 700), (420, 820), (330, 900)], fill=(7, 10, 19, 255))
    d.ellipse([600, 566, 760, 726], fill=(7, 10, 19, 255))
    wet_ground(img, 820, 0.2)
    return img


def scene_rewind(img: Image.Image) -> Image.Image:
    """回转特效：倒放的圆环与速度线。"""
    d = ImageDraw.Draw(img)
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 470, 600, MAGENTA_DEEP, 0.42))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1200, 620, 420, CYAN, 0.26))
    cx, cy, r = 800, 580, 240
    d.arc([cx - r, cy - r, cx + r, cy + r], start=40, end=330, fill=CYAN + (240,), width=16)
    d.polygon(
        [
            (cx + math.cos(math.radians(40)) * r, cy + math.sin(math.radians(40)) * r),
            (cx + math.cos(math.radians(18)) * (r + 56), cy + math.sin(math.radians(18)) * (r + 56)),
            (cx + math.cos(math.radians(64)) * (r - 44), cy + math.sin(math.radians(64)) * (r - 44)),
        ],
        fill=CYAN + (240,),
    )
    d.text((cx, cy), "-5s", font=font(120, True), fill=WHITE, anchor="mm")
    # 速度线
    rnd = random.Random(11)
    for _ in range(26):
        y = rnd.uniform(120, 820)
        x = rnd.uniform(0, STILL_W)
        length = rnd.uniform(90, 340)
        d.line([(x, y), (x + length, y)], fill=(150, 210, 255, rnd.randint(30, 90)), width=rnd.choice([1, 2]))
    return img


def scene_nowhere(img: Image.Image) -> Image.Image:
    """回放里的空路口 —— 没有人。"""
    d = ImageDraw.Draw(img)
    hz = 660
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 520, 640, (70, 92, 140), 0.32))
    d.rectangle([0, hz - 6, STILL_W, hz], fill=(8, 11, 20, 255))
    for i in range(10):
        x = 40 + i * 162
        d.polygon([(x, hz - 4), (x + 88, hz - 4), (x + 58, hz + 62), (x - 30, hz + 62)], fill=(30, 37, 56, 160))
    # 空着的信号灯
    d.rectangle([240, 250, 266, hz], fill=(10, 14, 26, 255))
    d.ellipse([232, 282, 274, 324], fill=(60, 70, 96, 200))
    # 一圈问号般的空位
    for i in range(2):
        rr = 120 + i * 90
        d.ellipse([800 - rr, 560 - rr * 0.4, 800 + rr, 560 + rr * 0.4], outline=(120, 140, 180, 70), width=3)
    wet_ground(img, hz, 0.46)
    return img


def scene_rooftop(img: Image.Image) -> Image.Image:
    """天台真相：栏杆 + 城市 + 远景里的另一个送餐员。"""
    d = ImageDraw.Draw(img)
    hz = 720
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1150, 260, 520, MAGENTA, 0.3))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 420, 300, 520, ORANGE, 0.34))
    rnd = random.Random(23)
    skyline(ImageDraw.Draw(img), STILL_W, hz - 30, (11, 16, 30, 255), rnd, 90, 300)
    skyline(
        ImageDraw.Draw(img),
        STILL_W,
        hz,
        (7, 10, 19, 255),
        rnd,
        120,
        330,
        windows=True,
        window_color=(255, 186, 112, 60),
    )
    d.rectangle([0, hz - 14, STILL_W, hz + 14], fill=(14, 18, 32, 255))
    for x in range(40, STILL_W, 120):
        d.rectangle([x, hz - 150, x + 12, hz - 14], fill=(17, 22, 38, 255))
    d.rectangle([0, hz - 162, STILL_W, hz - 148], fill=(22, 28, 46, 255))
    # 远处街上的另一个送餐员
    d.ellipse([300, hz - 34, 322, hz - 12], fill=(4, 6, 12, 255))
    d.rectangle([292, hz - 20, 330, hz - 12], fill=(4, 6, 12, 255))
    d.ellipse([286, hz - 46, 300, hz - 30], fill=(4, 6, 12, 255))
    person(d, 1130, hz + 26, 330, (6, 9, 17, 255), lean=0.05)
    wet_ground(img, hz + 14, 0.22)
    return img


def scene_name(img: Image.Image) -> Image.Image:
    """独白剪影 + 逐渐消散的粒子（人物压在右侧，避免和顶部字幕重叠）。"""
    d = ImageDraw.Draw(img)
    hz = 700
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1150, 640, 620, (86, 104, 150), 0.3))
    person(d, 1290, 900, 560, (6, 9, 17, 255))
    rnd = random.Random(5)
    for _ in range(90):
        x = rnd.gauss(1180, 160)
        y = rnd.uniform(380, hz)
        s = rnd.uniform(2, 8)
        a = rnd.randint(40, 150)
        d.ellipse([x, y, x + s, y + s], fill=(190, 210, 255, a))
    wet_ground(img, hz, 0.4)
    return img


def scene_name2(img: Image.Image) -> Image.Image:
    """名字被抹掉：粒子更密。"""
    d = ImageDraw.Draw(img)
    hz = 700
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 1150, 620, 620, MAGENTA_DEEP, 0.34))
    person(d, 1290, 900, 560, (7, 10, 19, 255))
    rnd = random.Random(9)
    for _ in range(200):
        x = rnd.gauss(1160, 200)
        y = rnd.uniform(340, hz)
        s = rnd.uniform(2, 9)
        a = rnd.randint(50, 200)
        col = MAGENTA if rnd.random() < 0.3 else (200, 216, 255)
        d.ellipse([x, y, x + s, y + s], fill=col + (a,))
    wet_ground(img, hz, 0.4)
    return img


def scene_door(img: Image.Image) -> Image.Image:
    """门口剪影 + 门缝里的光。"""
    d = ImageDraw.Draw(img)
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 980, 480, 520, ORANGE, 0.5))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 320, 620, 420, MAGENTA, 0.28))
    # 门
    dx0, dy0, dx1, dy1 = 920, 300, 1440, 860
    d.rectangle([dx0 - 18, dy0 - 18, dx1 + 18, dy1], fill=(13, 17, 30, 255))
    d.rectangle([dx0, dy0, dx1, dy1], fill=(24, 19, 16, 255))
    light = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(light).polygon(
        [(dx0 + 18, dy1), (dx1 - 18, dy1), (dx1 - 260, dy0 + 60), (dx0 + 40, dy0 + 60)], fill=(255, 196, 120, 90)
    )
    img.alpha_composite(light.filter(ImageFilter.GaussianBlur(26)))
    d.rectangle([dx0 + 16, dy0, dx0 + 34, dy1], fill=(255, 214, 150, 220))
    d.ellipse([dx0 + 54, 600, dx0 + 74, 620], fill=(180, 150, 110, 255))
    # 门前剪影
    person(d, 640, 880, 470, (6, 9, 17, 255), lean=0.05)
    # 敲门涟漪
    for i in range(3):
        rr = 90 + i * 66
        d.arc(
            [dx0 - rr, 540 - rr, dx0 + rr, 540 + rr],
            start=-64,
            end=64,
            fill=ORANGE_HOT + (max(10, 170 - i * 55),),
            width=4,
        )
    wet_ground(img, 880, 0.3)
    return img


def scene_brand(img: Image.Image) -> Image.Image:
    """品牌卡：倒转五秒。"""
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 560, 700, MAGENTA_DEEP, 0.4))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 900, 700, ORANGE, 0.3))
    d = ImageDraw.Draw(img)
    for i in range(9):
        rr = 230 + i * 62
        d.ellipse(
            [800 - rr, 560 - rr, 800 + rr, 560 + rr],
            outline=(255, 140, 90, max(4, 44 - i * 4)),
            width=2,
        )
    return img


def scene_brand_end(img: Image.Image) -> Image.Image:
    """品牌卡：分镜工坊。"""
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 800, 520, 660, ORANGE, 0.42))
    img.alpha_composite(radial_glow(STILL_W, STILL_H, 300, 700, 460, MAGENTA, 0.3))
    d = ImageDraw.Draw(img)
    # 标记：四个分镜格（落在副标题下方，不压字）
    for i in range(4):
        d.rectangle([660 + i * 74, 400, 660 + i * 74 + 58, 458], outline=(255, 160, 110, 190), width=3)
    return img


SCENES = {
    "establish": scene_establish,
    "street": scene_street,
    "silence": scene_silence,
    "watch": scene_watch,
    "watch1248": scene_watch1248,
    "phone": scene_phone,
    "smile": scene_smile,
    "press": scene_press,
    "rewind": scene_rewind,
    "nowhere": scene_nowhere,
    "rooftop": scene_rooftop,
    "name": scene_name,
    "name2": scene_name2,
    "door": scene_door,
    "brand": scene_brand,
    "brand_end": scene_brand_end,
}


# --------------------------------------------------------------------------- #
# 镜头画面（场景 + 文字）                                                      #
# --------------------------------------------------------------------------- #

# 标题层单独渲染（1280x720 RGBA），不烙进背景 —— 镜头叠化时两行大字
# 不会互相压字，这是短剧花字的基本要求。
TITLE_TOP = 92
TITLE_MAX_W = 980
TITLE_BIG_MAX = 74
TITLE_DESC_SIZE = 27
TITLE_FADE = 0.14  # 标题淡入/淡出（秒），淡出在新镜头入场前结束，绝不重叠


def render_title(big: str, desc: str) -> Image.Image:
    """渲染一个镜头的标题层：大字 + 副标题（透明底）。"""
    layer = Image.new("RGBA", (OUT_W, OUT_H), (0, 0, 0, 0))
    size, lines = fit_size(big, TITLE_MAX_W, TITLE_BIG_MAX, 36, bold=True)
    line_h = int(size * 1.3)
    cx = OUT_W // 2
    first_center = TITLE_TOP + size * 0.58

    d = ImageDraw.Draw(layer)
    d.rounded_rectangle(
        [cx - 75, TITLE_TOP - 26, cx + 75, TITLE_TOP - 20], radius=3, fill=ORANGE + (255,)
    )
    for i, line in enumerate(lines):
        glow_text(
            layer,
            (cx, first_center + i * line_h),
            line,
            font(size, True),
            fill=WHITE,
            glow=ORANGE,
            radius=22,
            anchor="mm",
        )
    desc_y = first_center + (len(lines) - 1) * line_h + int(line_h * 0.72)
    d.text((cx, desc_y), desc, font=font(TITLE_DESC_SIZE, False), fill=MUTED, anchor="mm")
    return layer


def render_shot(spec: dict) -> tuple[Image.Image, Image.Image]:
    """渲染一个镜头：(背景 1600x900 RGB, 标题层 1280x720 RGBA)。"""
    scene = spec["scene"]
    seed = sum(ord(c) for c in scene) + 100
    bg = stage(seed)
    bg = SCENES[scene](bg)
    return bg.convert("RGB"), render_title(spec["big"], spec["desc"])


# --------------------------------------------------------------------------- #
# 时间轴                                                                      #
# --------------------------------------------------------------------------- #


def build_timeline(cues: list[tuple[float, float, str]]) -> list[dict]:
    shots: list[dict] = []
    shots.append({**ESTABLISH, "start": 0.0, "end": cues[0][0]})
    for i, (start, end, _) in enumerate(cues):
        spec = CUE_SHOTS[i]
        if "split" in spec:
            mid = start + (end - start) * spec["split"]
            shots.append({**spec["a"], "start": start, "end": mid})
            shots.append({**spec["b"], "start": mid, "end": end})
        else:
            shots.append({**spec, "start": start, "end": end})
    brand_start = cues[-1][1]
    shots.append({**BRAND_SHOT, "start": brand_start, "end": 28.55})
    shots.append({**BRAND_END_SHOT, "start": 28.55, "end": DURATION})

    # 规整：首尾对齐、单调递增
    shots[0]["start"] = 0.0
    shots[-1]["end"] = DURATION
    for a, b in zip(shots, shots[1:]):
        b["start"] = a["end"]
    for i, s in enumerate(shots):
        s["start"] = round(max(0.0, s["start"]), 3)
        s["end"] = round(min(DURATION, s["end"]), 3)
        s["id"] = f"{s['scene']}-{i:02d}"  # 镜号唯一，避免同名镜头互相覆盖
    return shots


# --------------------------------------------------------------------------- #
# 旁白（TTS）                                                                 #
# --------------------------------------------------------------------------- #


def run(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"命令失败: {' '.join(cmd)}\n{proc.stderr}")


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    return float(out)


def synthesize_voice(work: Path, rate: int) -> list[Path]:
    """逐句合成旁白，返回 aiff 列表。"""
    out: list[Path] = []
    for i, line in enumerate(NARRATION):
        target = work / f"vo_{i:02d}.aiff"
        run(["say", "-v", TTS_VOICE, "-r", str(rate), "-o", str(target), line])
        out.append(target)
    return out


def layout_cues(durations: list[float]) -> list[tuple[float, float, str]]:
    """按句长对齐时间轴。"""
    cues: list[tuple[float, float, str]] = []
    t = TTS_START
    for text, dur in zip(NARRATION, durations):
        end = t + dur
        cues.append((round(t, 3), round(end, 3), text))
        t = end + TTS_GAP
    return cues


def build_voice_track(work: Path, clips: list[Path]) -> Path:
    """把逐句 aiff 按时间轴拼成一条 48kHz 立体声音轨。

    每句先 `adelay` 到它在成片里的绝对起点，再 `amix`（各句不重叠，求和即可）。

    ⚠️ ffmpeg 的 `adelay` 单位是**毫秒**，不是采样点 —— 传采样点会把人声
    推迟到 30 秒之外，成片里就只剩一片死寂了。
    """
    inputs: list[str] = []
    for clip in clips:
        inputs += ["-i", str(clip)]

    graph = ";".join(
        f"[{i}:a]aresample=48000,aformat=channel_layouts=stereo,"
        f"adelay={int(round(start * 1000))}:all=1[d{i}]"
        for i, (start, _) in enumerate(timeline_of(clips))
    )
    graph += ";" + "".join(f"[d{i}]" for i in range(len(clips)))
    graph += f"amix=inputs={len(clips)}:duration=longest:normalize=0[out]"

    out = work / "voice_track.wav"
    run(
        [
            "ffmpeg", "-y", "-v", "error",
            *inputs,
            "-filter_complex", graph,
            "-map", "[out]",
            "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
            str(out),
        ]
    )
    rms = audio_rms(out)
    if rms <= 0.001:
        raise RuntimeError(f"旁白音轨是静音的（RMS={rms:.6f}），时间轴对齐出了问题")
    return out


def timeline_of(clips: list[Path]) -> list[tuple[float, int]]:
    """每句旁白在成片时间轴上的起点（秒）与采样点。"""
    out: list[tuple[float, int]] = []
    t = TTS_START
    for clip in clips:
        out.append((t, int(round(t * 48000))))
        t += probe_duration(clip) + TTS_GAP
    return out


def audio_rms(path: Path) -> float:
    """解码音频并算整体 RMS —— 用来证明「真的去掉了 BGM」/「人声没丢」。"""
    proc = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-i", str(path),
            "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1",
        ],
        capture_output=True,
    )
    if proc.returncode != 0:
        return 0.0
    samples = np.frombuffer(proc.stdout, dtype="<f4")
    if samples.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))


# --------------------------------------------------------------------------- #
# 背景音乐（ffmpeg lavfi 合成）                                                #
# --------------------------------------------------------------------------- #


def build_bgm(work: Path) -> Path:
    """雨声（brown noise + 低通）+ 低频 drone + 心跳双拍脉冲。"""
    out = work / "bgm.wav"
    filter_complex = (
        # 雨：brown noise -> 带通 -> 轻微颤动
        "[0:a]lowpass=f=4200,highpass=f=260,tremolo=f=0.35:d=0.26,volume=0.62[rain];"
        # drone：58Hz 八度 + 87Hz 五度
        "[1:a]volume=0.26[dr1];[2:a]volume=0.14[dr2];"
        # 心跳：lub-dub 双拍
        "[3:a]volume=0.60[heart];"
        # 最后 6 秒的紧张感：上行的正弦
        "[4:a]volume=0.12[rise];"
        "[rain][dr1][dr2][heart][rise]amix=inputs=5:duration=first:normalize=0,"
        "alimiter=limit=0.85,volume=0.9[out]"
    )
    run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", "anoisesrc=color=brown:amplitude=0.55:duration=30:sample_rate=48000",
            "-f", "lavfi", "-i", "sine=frequency=58:duration=30:sample_rate=48000",
            "-f", "lavfi", "-i", "sine=frequency=87:duration=30:sample_rate=48000",
            "-f", "lavfi", "-i",
            "aevalsrc='(exp(-13*mod(t,0.92))+0.55*exp(-13*mod(t-0.24,0.92)))*sin(2*PI*54*t)':s=48000:d=30",
            "-f", "lavfi", "-i",
            "aevalsrc='0.6*sin(2*PI*(190+26*t)*t)*between(t,24,30)':s=48000:d=30",
            "-filter_complex", filter_complex,
            "-map", "[out]",
            "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
            str(out),
        ]
    )
    return out


def mix_audio(voice: Path, bgm: Path | None, work: Path, name: str) -> Path:
    """旁白（+可选 BGM）混合成最终音轨。"""
    out = work / f"{name}.wav"
    if bgm is None:
        run(
            [
                "ffmpeg", "-y", "-v", "error",
                "-i", str(voice),
                "-af", "alimiter=limit=0.95,apad",
                "-t", str(DURATION),
                "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
                str(out),
            ]
        )
    else:
        run(
            [
                "ffmpeg", "-y", "-v", "error",
                "-i", str(voice),
                "-i", str(bgm),
                "-filter_complex",
                "[0:a]volume=1.0[vo];[1:a]volume=0.42[bg];"
                "[vo][bg]amix=inputs=2:duration=first:normalize=0,"
                "alimiter=limit=0.95,apad[out]",
                "-map", "[out]",
                "-t", str(DURATION),
                "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
                str(out),
            ]
        )
    return out


# --------------------------------------------------------------------------- #
# 逐帧合成                                                                     #
# --------------------------------------------------------------------------- #


def ken_box(shot: dict, p: float) -> tuple[float, float, float, float]:
    z0, z1, px, py = shot["ken"]
    z = lerp(z0, z1, p)
    cw = STILL_W / z
    ch = STILL_H / z
    cx = STILL_W / 2 + px * (p - 0.5) * STILL_W * 0.05
    cy = STILL_H / 2 + py * (p - 0.5) * STILL_H * 0.05
    x0 = min(max(cx - cw / 2, 0), STILL_W - cw)
    y0 = min(max(cy - ch / 2, 0), STILL_H - ch)
    return (x0, y0, x0 + cw, y0 + ch)


def scaled(still: Image.Image, shot: dict, p: float) -> Image.Image:
    return still.crop(ken_box(shot, p)).resize((OUT_W, OUT_H), Image.LANCZOS)


def rewind_fx(frame: Image.Image, amount: float) -> Image.Image:
    """回转特效：横向切片错位 + 扫描亮线。"""
    w, h = frame.size
    bands = 18
    bh = h / bands
    out = frame.copy()
    for i in range(bands):
        shift = int(math.sin(i * 0.9 + amount * 9.0) * 26 * (0.4 + amount))
        if shift == 0:
            continue
        y0 = int(i * bh)
        y1 = int((i + 1) * bh)
        band = frame.crop((0, y0, w, y1))
        out.paste(band, (shift, y0))
    line = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ly = int((amount * 1.7 % 1.0) * h)
    ImageDraw.Draw(line).rectangle([0, ly, w, ly + 3], fill=(180, 230, 255, 120))
    out = Image.alpha_composite(out.convert("RGBA"), line.filter(ImageFilter.GaussianBlur(4)))
    return out.convert("RGB")


def draw_overlay(frame: Image.Image, shot: dict, t: float) -> Image.Image:
    """角标：镜号 + 时间码 + 品牌 + 底部进度条。"""
    d = ImageDraw.Draw(frame)
    # 镜号
    shot_no = shot.get("no", 1)
    d.rounded_rectangle([40, 34, 118, 68], radius=6, fill=ORANGE + (235,))
    d.text((79, 51), f"S{shot_no:02d}", font=font(21, True), fill=(12, 16, 28), anchor="mm")
    # 时间码 HH:MM:SS:FF
    total = int(round(t * 1000))
    ff = int((t * FPS) % FPS)
    secs = int(t)
    tc = f"{secs // 3600:02d}:{(secs // 60) % 60:02d}:{secs % 60:02d}:{ff:02d}"
    d.text((134, 51), tc, font=font(21, False), fill=(206, 216, 240), anchor="lm")
    # 品牌角标
    d.text((OUT_W - 40, 51), BRAND, font=font(21, False), fill=(178, 190, 220), anchor="rm")
    # 底部进度条
    d.rectangle([40, OUT_H - 26, OUT_W - 40, OUT_H - 22], fill=(48, 58, 84, 255))
    fill_w = int((OUT_W - 80) * min(max(t / DURATION, 0.0), 1.0))
    if fill_w > 0:
        d.rectangle([40, OUT_H - 26, 40 + fill_w, OUT_H - 22], fill=ORANGE + (255,))
    return frame


def title_for_frame(
    t: float, shots: list[dict], idx: int, titles: dict[str, Image.Image]
) -> tuple[Image.Image | None, float]:
    """决定这一帧画哪一层标题、画多实。

    背景是交叉溶解，但**标题在同一时刻只可能有一层**：
      转场窗口内 a = 0→1
        a <  0.5 → 旧标题淡出（1→0）
        a >= 0.5 → 新标题淡入（0→1）
    这样任何一帧都不会出现两套花字叠在一起（之前 Image.blend 把两套标题
    一起溶解，读起来像渲染 glitch）。
    """
    shot = shots[idx]
    if idx > 0 and t - shot["start"] < CROSSFADE:
        a = (t - shot["start"]) / CROSSFADE
        if a < 0.5:
            return titles[shots[idx - 1]["id"]], 1.0 - (a / 0.5)
        return titles[shot["id"]], (a - 0.5) / 0.5
    alpha = 1.0
    if idx == 0:
        alpha = min(alpha, t / TITLE_FADE)  # 片头淡入
    return titles[shot["id"]], alpha


def render_video(
    shots: list[dict],
    stills: dict[str, Image.Image],
    titles: dict[str, Image.Image],
    work: Path,
) -> Path:
    """逐帧渲染并通过管道喂给 ffmpeg。"""
    rain = [rain_sheet(OUT_W, OUT_H + 220, 190, 1000 + i) for i in range(4)]
    out = work / "video_only.mp4"
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{OUT_W}x{OUT_H}",
        "-framerate", str(FPS), "-i", "pipe:0",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-r", str(FPS), "-frames:v", str(TOTAL_FRAMES),
        "-an", str(out),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    for f in range(TOTAL_FRAMES):
        t = f / FPS
        idx = 0
        for i, s in enumerate(shots):
            if s["start"] <= t < s["end"]:
                idx = i
                break
        else:
            idx = len(shots) - 1
        shot = shots[idx]
        span = max(shot["end"] - shot["start"], 1e-6)
        p = min(max((t - shot["start"]) / span, 0.0), 1.0)
        frame = scaled(stills[shot["id"]], shot, p)
        if idx > 0 and t - shot["start"] < CROSSFADE:
            prev = shots[idx - 1]
            pspan = max(prev["end"] - prev["start"], 1e-6)
            pp = min(max((t - prev["start"]) / pspan, 0.0), 1.0)
            a = (t - shot["start"]) / CROSSFADE
            a = a * a * (3 - 2 * a)  # smoothstep（背景溶解）
            pf = scaled(stills[prev["id"]], prev, pp)
            frame = Image.blend(pf, frame, a)
        if shot["scene"] == "rewind":
            frame = rewind_fx(frame, (t - shot["start"]) / max(shot["end"] - shot["start"], 1e-6))
        # 雨层
        sheet = rain[f % len(rain)]
        offset = int((t * 260) % 220)
        layer = sheet.crop((0, offset, OUT_W, offset + OUT_H)).convert("RGBA")
        frame = Image.alpha_composite(frame.convert("RGBA"), layer)
        # 标题层：任何时刻只有一层，切换点取溶解中点
        title, alpha = title_for_frame(t, shots, idx, titles)
        if title is not None and alpha > 0.001:
            if alpha < 0.999:
                title = title.copy()
                title.putalpha(title.getchannel("A").point(lambda v: int(v * alpha)))
            frame = Image.alpha_composite(frame, title)
        frame = draw_overlay(frame.convert("RGB"), shot, t)
        proc.stdin.write(frame.convert("RGB").tobytes())
    proc.stdin.close()
    err = proc.stderr.read().decode() if proc.stderr else ""
    if proc.wait() != 0:
        raise RuntimeError(f"视频编码失败:\n{err}")
    return out


def mux(video: Path, audio: Path, target: Path) -> None:
    run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-i", str(video),
            "-i", str(audio),
            "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
            "-r", str(FPS), "-frames:v", str(TOTAL_FRAMES),
            "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
            "-t", str(DURATION),
            "-movflags", "+faststart",
            str(target),
        ]
    )


# --------------------------------------------------------------------------- #
# 文本资产                                                                     #
# --------------------------------------------------------------------------- #


def vtt_time(seconds: float) -> str:
    ms = int(round(seconds * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"


def write_captions(path: Path, cues: list[tuple[float, float, str]]) -> None:
    lines = ["WEBVTT", ""]
    for start, end, text in cues:
        lines.append(f"{vtt_time(start)} --> {vtt_time(end)}")
        lines.append(text)
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


LAUNCH_COPY = """《倒转五秒》

雨夜十一点，送餐员在路口急刹。
身后的引擎声，忽然被谁按了静音。

他低头看表——停在 12:48。
手机亮了一下：倒转五秒，可用一次。

他笑了。倒转五秒，就能看清刚才。
他按下倒转，画面往回转了五秒。

然后他看见了。
刚才他根本不在路口，他在天台。
路口那个送餐员，不是他。

他倒转了五秒，丢的不是时间，是一个人的名字。
第二天，那个人来敲他的门。

—— 《倒转五秒》· 每集一反转
分镜工坊·分镜即成片
"""

MEDIA_LICENSE = """《倒转五秒》样片素材 —— 授权说明
================================

一、素材来源
本目录下的样片素材全部由本项目**程序化合成**（programmatically generated），
不含任何第三方素材、音乐、录音、字体二进制或图库图片：

  * 画面（launch-film.mp4 / launch-film-no-music.mp4 / poster.jpg）
    为 Python + Pillow 渲染的原创设计感图形：程序绘制的几何剪影、霓虹渐变、
    雨丝与地面倒影，以及排版后的中文字幕文字。不含任何实拍素材或人物肖像。

  * 旁白（voiceover.mp3 及成片音轨中的人声）
    由 macOS 内置系统文本转语音引擎合成：
    `say -v Tingting`（zh_CN）。使用系统已安装的语音，不包含任何第三方声纹模型。

  * 背景音乐（仅 launch-film.mp4 中）
    由 ffmpeg 的 lavfi 滤镜实时合成：brown noise 雨声、低频 drone 正弦、
    心跳双拍脉冲。全部为程序生成的波形，不含任何采样素材或版权曲库。

  * 字幕（captions.vtt）与文案（launch-copy.txt）
    均为本项目原创中文文本。

二、字体
渲染时仅**引用**操作系统已安装的 /System/Library/Fonts/Hiragino Sans GB.ttc
（Hiragino Sans GB W3 / W6）。字体文件不随本样片包分发，渲染产物中不嵌入
任何字体轮廓数据；如需复现，请使用同类开源中文字体替换。

三、权利
本样片的原创贡献（构图、图形、文案、剪辑、合成配方）由本项目作者创作，
以 CC0 1.0 Universal 释出，可自由商用、修改、再分发，无需署名。
https://creativecommons.org/publicdomain/zero/1.0/

四、AIGC 生成内容声明
本样片属于**人工智能生成内容（AIGC）**：画面由程序渲染生成，旁白由系统 TTS
算法合成，配乐由信号合成生成。内容不描绘真实人物、不涉及真实个人隐私、
不包含任何真实事件或机构。片中「倒转五秒」为虚构设定，仅用于产品演示。

五、免责声明
本素材按「现状」提供，不对任何用途作担保；使用者应自行确保其使用方式
符合所在司法辖区的法规与平台规范。
"""

KIT_FILES = [
    "launch-film.mp4",
    "launch-film-no-music.mp4",
    "voiceover.mp3",
    "captions.vtt",
    "launch-copy.txt",
    "poster.jpg",
    "MEDIA-LICENSE.txt",
]


# --------------------------------------------------------------------------- #
# 海报                                                                         #
# --------------------------------------------------------------------------- #


def render_poster(path: Path) -> None:
    w, h = OUT_W, OUT_H
    img = vgradient(w, h, [(0.0, (7, 10, 20)), (0.55, (21, 28, 50)), (1.0, (6, 9, 17))])
    img = img.convert("RGBA")
    img.alpha_composite(radial_glow(w, h, 980, 300, 560, MAGENTA, 0.42))
    img.alpha_composite(radial_glow(w, h, 320, 560, 520, ORANGE, 0.4))
    d = ImageDraw.Draw(img)
    rnd = random.Random(77)
    skyline(d, w, 470, (10, 15, 28, 255), rnd, 70, 250, windows=True, window_color=(255, 186, 112, 80))
    skyline(d, w, 505, (6, 9, 17, 255), rnd, 40, 130)
    wet_ground(img, 505, 0.45)
    # 送餐员剪影
    person(d, 1010, 620, 330, (5, 8, 15, 255), box=True, lean=0.15)
    rim = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(rim).ellipse([1000 - 40, 300, 1000 + 40, 380], outline=ORANGE_HOT + (190,), width=5)
    img.alpha_composite(rim.filter(ImageFilter.GaussianBlur(10)))
    # 雨
    img.alpha_composite(rain_sheet(w, h, 150, 4242, 60))
    # 左侧压暗，给标题文字一块干净的底（否则楼群边缘会划过字）
    scrim = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    sd = ImageDraw.Draw(scrim)
    for x in range(w):
        k = max(0.0, 1.0 - x / 840.0)
        sd.line([(x, 0), (x, h)], fill=(4, 6, 12, int(205 * (k**1.35))))
    img.alpha_composite(scrim)
    # 文字
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([70, 74, 250, 112], radius=6, fill=ORANGE + (240,))
    d.text((160, 93), "短剧·第 01 集", font=font(23, True), fill=(12, 16, 28), anchor="mm")
    glow_text(img, (70, 250), "倒转五秒", font(126, True), fill=WHITE, glow=ORANGE, radius=34, anchor="lm")
    d.rectangle([72, 330, 300, 338], fill=ORANGE + (255,))
    d.text((70, 378), "丢的不是时间，是一个人的名字。", font=font(40, False), fill=MUTED, anchor="lm")
    d.text((70, 432), "每集一反转·今晚 8 点更新", font=font(30, False), fill=DIM, anchor="lm")
    # 品牌角标
    d.rounded_rectangle([70, 600, 74 + 240, 648], radius=8, outline=(90, 106, 140, 255), width=2)
    d.text((94, 624), BRAND, font=font(32, True), fill=WHITE, anchor="lm")
    d.text((330, 626), "分镜·一键成片", font=font(24, False), fill=MUTED, anchor="lm")
    img.convert("RGB").save(path, "JPEG", quality=92, optimize=True)


# --------------------------------------------------------------------------- #
# 主流程                                                                       #
# --------------------------------------------------------------------------- #


def main() -> int:
    parser = argparse.ArgumentParser(description="生成《倒转五秒》中文短剧样片")
    parser.add_argument("--out", default="public/sample", help="输出目录")
    parser.add_argument("--work", default="/tmp/make-sample", help="临时工作目录")
    parser.add_argument("--rate", type=int, default=TTS_RATE, help="TTS 语速")
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    out = (root / args.out).resolve()
    work = Path(args.work)
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True, exist_ok=True)
    out.mkdir(parents=True, exist_ok=True)

    for tool in ("ffmpeg", "ffprobe", "say", "python3"):
        if shutil.which(tool) is None:
            print(f"缺少工具: {tool}", file=sys.stderr)
            return 1

    # --- 1. 旁白合成与时间轴 -------------------------------------------------
    rate = args.rate
    for attempt in range(4):
        print(f"[1/6] 合成旁白 (rate={rate}) …")
        clips = synthesize_voice(work, rate)
        durations = [probe_duration(c) for c in clips]
        cues = layout_cues(durations)
        narration_end = cues[-1][1]
        print(f"      旁白 {narration_end:.2f}s / 台词 {len(NARRATION)} 句")
        if narration_end > NARRATION_MAX_END:
            rate += 10
            continue
        if narration_end < 26.0 and rate > 200:
            rate -= 10
            continue
        break
    else:
        raise RuntimeError("无法把旁白压进时间轴")

    # --- 2. 音轨 -------------------------------------------------------------
    print("[2/6] 拼接旁白 / 合成 BGM …")
    voice_track = build_voice_track(work, clips)
    bgm = build_bgm(work)
    music_mix = mix_audio(voice_track, bgm, work, "mix_music")
    clean_mix = mix_audio(voice_track, None, work, "mix_clean")

    # 两条音轨必须既都有人声，又确实不一样（无音乐版确实没有 BGM）
    rms_music = audio_rms(music_mix)
    rms_clean = audio_rms(clean_mix)
    if rms_clean <= 0.001:
        raise RuntimeError(f"无音乐版音轨是静音的（RMS={rms_clean:.6f}）")
    if abs(rms_music - rms_clean) < 0.0005:
        raise RuntimeError(
            f"两条音轨 RMS 几乎相同（{rms_music:.6f} / {rms_clean:.6f}），BGM 没有被去掉"
        )
    print(f"      RMS 带音乐={rms_music:.6f} / 无音乐={rms_clean:.6f}")

    # --- 3. 关键帧 -----------------------------------------------------------
    shots = build_timeline(cues)
    for i, s in enumerate(shots):
        s["no"] = i + 1
    check_glyphs()
    print(f"[3/6] 渲染 {len(shots)} 个镜头 …")
    stills: dict[str, Image.Image] = {}
    titles: dict[str, Image.Image] = {}
    for s in shots:
        stills[s["id"]], titles[s["id"]] = render_shot(s)

    # --- 4. 成片 -------------------------------------------------------------
    print("[4/6] 逐帧合成 720 帧 …")
    video = render_video(shots, stills, titles, work)
    mux(video, music_mix, out / "launch-film.mp4")
    mux(video, clean_mix, out / "launch-film-no-music.mp4")

    # --- 5. 旁白 mp3 / 字幕 / 文案 / 海报 / 授权 -----------------------------
    print("[5/6] 输出 mp3 / vtt / 文案 / 海报 / 授权 …")
    run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-i", str(voice_track),
            "-c:a", "libmp3lame", "-b:a", "160k", "-ar", "48000", "-ac", "2",
            "-t", f"{narration_end:.3f}",
            str(out / "voiceover.mp3"),
        ]
    )
    write_captions(out / "captions.vtt", cues)
    (out / "launch-copy.txt").write_text(LAUNCH_COPY, encoding="utf-8")
    (out / "MEDIA-LICENSE.txt").write_text(MEDIA_LICENSE, encoding="utf-8")
    render_poster(out / "poster.jpg")

    # --- 6. 打包 -------------------------------------------------------------
    print("[6/6] 打包 launch-kit.zip …")
    zip_path = out / "launch-kit.zip"
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for name in KIT_FILES:
            zf.write(out / name, arcname=name)

    print("\n完成：")
    for name in KIT_FILES + ["launch-kit.zip"]:
        p = out / name
        print(f"  {name:26s} {p.stat().st_size / 1024:9.1f} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
