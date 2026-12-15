#!/usr/bin/env python3
"""Pillow helper for the local render agent (see docs/clip-render-contract.md).

This machine's ffmpeg has **no libass and no drawtext** (Homebrew builds without
freetype), so every pixel of text is rasterised here with Pillow and handed to
ffmpeg as a PNG that gets burnt in with the `overlay` filter.

Two sub-commands only:

  subs  - render every caption of a RenderPlan into a tight transparent RGBA PNG
          (auto wrapped to ``maxWidth``, stroked, shrunk down to the minimum
          font size when it does not fit into ``maxLines``).  Prints the real
          pixel size of every PNG as JSON so node can build the overlay args.

  cover - compose the 1080x1920 cover JPEG out of an extracted frame plus the
          title / subtitle typography.

Text never travels through a shell or an ffmpeg filter argument: it is handed
over as JSON files, so Chinese is safe end to end.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

try:
    from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps
except ImportError as exc:  # pragma: no cover - environment problem, not code
    print(json.dumps({"ok": False, "error": f"pillow_missing: {exc}"}, ensure_ascii=False))
    sys.exit(2)


# Prefer CJK-capable faces; every one of these renders Chinese + Latin.
FONT_CANDIDATES = (
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)

MIN_FONT_SIZE = 48
MAX_LINES = 3


# --------------------------------------------------------------------------- #
# fonts
# --------------------------------------------------------------------------- #
def pick_font(explicit: str | None = None) -> str:
    """Return the first usable CJK font path, or raise."""
    candidates = (explicit,) + FONT_CANDIDATES if explicit else FONT_CANDIDATES
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    raise FileNotFoundError("font_not_found")


def load_font(path: str, size: int) -> ImageFont.FreeTypeFont:
    # .ttc files hold several faces; index 0 is the regular weight.
    try:
        return ImageFont.truetype(path, size, index=0)
    except Exception:  # pragma: no cover - fallback for exotic font files
        return ImageFont.truetype(path, size)


# --------------------------------------------------------------------------- #
# text measuring / wrapping
# --------------------------------------------------------------------------- #
def _is_cjk(ch: str) -> bool:
    code = ord(ch)
    return (
        0x3000 <= code <= 0x303F
        or 0x3400 <= code <= 0x4DBF
        or 0x4E00 <= code <= 0x9FFF
        or 0xF900 <= code <= 0xFAFF
        or 0xFF00 <= code <= 0xFFEF
        or 0x20000 <= code <= 0x2A6DF
    )


def tokenize(text: str) -> list[str]:
    """Split text into atomic units.

    CJK characters stand alone (Chinese has no spaces, so line breaking has to
    happen per character), latin words keep their trailing space.
    """
    tokens: list[str] = []
    buf = ""
    for ch in text:
        if _is_cjk(ch):
            if buf:
                tokens.append(buf)
                buf = ""
            tokens.append(ch)
        elif ch == " ":
            tokens.append(buf + " ")
            buf = ""
        else:
            buf += ch
    if buf:
        tokens.append(buf)
    return tokens


def measure(text: str, font: ImageFont.FreeTypeFont, stroke: int) -> float:
    """Ink width of `text` including the stroke that Pillow draws around it."""
    return font.getlength(text) + 2 * stroke


def _hard_split(token: str, font: ImageFont.FreeTypeFont, stroke: int, max_width: int) -> list[str]:
    """Break a single over-long token (e.g. a long URL) into chunks."""
    parts: list[str] = []
    current = ""
    for ch in token:
        if current and measure(current + ch, font, stroke) > max_width:
            parts.append(current)
            current = ch
        else:
            current += ch
    if current:
        parts.append(current)
    return parts


def wrap_text(
    text: str,
    font: ImageFont.FreeTypeFont,
    stroke: int,
    max_width: int,
) -> list[str]:
    """Greedy wrap; a single token wider than max_width is hard split."""
    lines: list[str] = []
    current = ""
    for token in tokenize(text):
        if measure(token, font, stroke) > max_width:
            if current.strip():
                lines.append(current.rstrip())
                current = ""
            for chunk in _hard_split(token, font, stroke, max_width):
                lines.append(chunk.rstrip())
            continue
        candidate = current + token
        if not current or measure(candidate, font, stroke) <= max_width:
            current = candidate
        else:
            lines.append(current.rstrip())
            current = "" if not token.strip() else token
    if current.strip():
        lines.append(current.rstrip())
    lines = [line for line in lines if line != ""]
    return lines or [""]


# --------------------------------------------------------------------------- #
# captions
# --------------------------------------------------------------------------- #
def render_caption(
    caption: dict[str, Any],
    out_dir: Path,
    font_path: str,
    index: int,
) -> dict[str, Any]:
    text = caption.get("text") or ""
    max_width = int(caption.get("maxWidth") or 968)
    font_size = int(caption.get("fontSize") or 82)
    stroke = int(caption.get("strokeWidth") or 0)
    align = str(caption.get("align") or "center").lower()
    fill = caption.get("fillColor") or "#FFFFFF"
    stroke_color = caption.get("strokeColor") or "#000000"

    # Shrink the font until the text fits into MAX_LINES lines (min 48px).
    lines: list[str] = []
    used_size = font_size
    while True:
        font = load_font(font_path, used_size)
        lines = wrap_text(text, font, stroke, max_width)
        if len(lines) <= MAX_LINES or used_size <= MIN_FONT_SIZE:
            break
        used_size = max(MIN_FONT_SIZE, used_size - 2)

    font = load_font(font_path, used_size)
    ascent, descent = font.getmetrics()
    line_height = ascent + descent
    widths = [measure(line, font, stroke) for line in lines]
    block_width = max(widths) if widths else 0

    pad = stroke + 2
    canvas_w = max(1, int(block_width) + 2 * pad)
    canvas_h = max(1, int(line_height * len(lines)) + 2 * pad)
    image = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    for i, line in enumerate(lines):
        line_width = widths[i]
        if align == "center":
            x = pad + (block_width - line_width) / 2
        elif align == "right":
            x = pad + (block_width - line_width)
        else:
            x = float(pad)
        y = pad + i * line_height
        draw.text(
            (x, y),
            line,
            font=font,
            fill=fill,
            stroke_width=stroke,
            stroke_fill=stroke_color,
            anchor="la",
        )

    # Crop to the real ink bounding box (stroke included) -> tight PNG.
    bbox = image.getbbox()
    if bbox:
        image = image.crop(bbox)

    name = f"cap-{index:03d}.png"
    out_path = out_dir / name
    image.save(out_path, "PNG")

    return {
        "index": index,
        "file": name,
        "path": str(out_path),
        "width": int(image.width),
        "height": int(image.height),
        "lines": len(lines),
        "fontSize": used_size,
    }


def cmd_subs(args: argparse.Namespace) -> dict[str, Any]:
    font_path = pick_font(args.font)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    payload = json.loads(Path(args.captions).read_text(encoding="utf-8"))
    captions = payload.get("captions") or []
    items = [render_caption(cap, out_dir, font_path, i) for i, cap in enumerate(captions)]
    return {"ok": True, "font": font_path, "items": items}


# --------------------------------------------------------------------------- #
# cover
# --------------------------------------------------------------------------- #
def _fit_font_size(
    text: str,
    font_path: str,
    size: int,
    stroke: int,
    max_width: int,
    max_lines: int,
) -> tuple[int, list[str]]:
    while True:
        font = load_font(font_path, size)
        lines = wrap_text(text, font, stroke, max_width)
        if len(lines) <= max_lines or size <= MIN_FONT_SIZE:
            return size, lines
        size = max(MIN_FONT_SIZE, size - 2)


def _draw_centered_block(
    draw: ImageDraw.ImageDraw,
    lines: list[str],
    font: ImageFont.FreeTypeFont,
    stroke: int,
    fill: str,
    stroke_fill: str,
    center_x: int,
    top_y: int,
) -> int:
    """Draw centered lines, returns the y just below the block."""
    ascent, descent = font.getmetrics()
    line_height = ascent + descent
    for i, line in enumerate(lines):
        width = font.getlength(line)
        x = center_x - width / 2
        y = top_y + i * line_height
        draw.text(
            (x, y),
            line,
            font=font,
            fill=fill,
            stroke_width=stroke,
            stroke_fill=stroke_fill,
            anchor="la",
        )
    return top_y + line_height * len(lines)


def cmd_cover(args: argparse.Namespace) -> dict[str, Any]:
    font_path = pick_font(args.font)
    width = int(args.width)
    height = int(args.height)
    title = args.title or ""
    subtitle = args.subtitle or ""

    frame = Image.open(args.frame).convert("RGB")

    # Background: the frame, cover-cropped, blurred and darkened.
    background = ImageOps.fit(frame, (width, height), method=Image.LANCZOS)
    background = background.filter(ImageFilter.GaussianBlur(radius=max(6, width / 18)))
    background = ImageEnhance.Brightness(background).enhance(0.42)

    # Sharp inset of the same frame on top of the blurred backdrop.
    inset_width = int(width * 0.84)
    scale = inset_width / frame.width
    sharp_size = (inset_width, max(1, int(frame.height * scale)))
    sharp = frame.resize(sharp_size, Image.LANCZOS)
    sharp_x = (width - sharp.width) // 2
    sharp_y = int(height * 0.17)
    background.paste(sharp, (sharp_x, sharp_y))

    canvas = background.convert("RGBA")
    draw = ImageDraw.Draw(canvas)

    # Bottom scrim so the typography stays readable.
    scrim_top = int(height * 0.52)
    scrim = Image.new("L", (1, height - scrim_top), 0)
    for i in range(height - scrim_top):
        scrim.putpixel((0, i), int(190 * (i / max(1, height - scrim_top - 1))))
    black = Image.new("RGBA", (width, height - scrim_top), (0, 0, 0, 255))
    black.putalpha(scrim.resize((width, height - scrim_top)))
    canvas.alpha_composite(black, (0, scrim_top))

    draw = ImageDraw.Draw(canvas)
    margin = 80
    max_text_width = width - 2 * margin

    title_size, title_lines = _fit_font_size(
        title, font_path, int(args.title_font_size), 6, max_text_width, 3
    )
    subtitle_size, subtitle_lines = _fit_font_size(
        subtitle, font_path, int(args.subtitle_font_size), 4, max_text_width, 3
    )

    title_font = load_font(font_path, title_size)
    subtitle_font = load_font(font_path, subtitle_size)

    title_top = int(height * 0.60)
    bottom = _draw_centered_block(
        draw,
        title_lines,
        title_font,
        6,
        "#FFFFFF",
        "#000000",
        width // 2,
        title_top,
    )
    _draw_centered_block(
        draw,
        subtitle_lines,
        subtitle_font,
        4,
        "#F2F2F2",
        "#101010",
        width // 2,
        bottom + int(title_size * 0.35),
    )

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.convert("RGB").save(out_path, "JPEG", quality=90)

    return {
        "ok": True,
        "output": str(out_path),
        "width": width,
        "height": height,
        "titleFontSize": title_size,
        "subtitleFontSize": subtitle_size,
    }


# --------------------------------------------------------------------------- #
# cli
# --------------------------------------------------------------------------- #
def main() -> int:
    parser = argparse.ArgumentParser(description="Pillow helper for the clip render agent")
    sub = parser.add_subparsers(dest="command", required=True)

    subs = sub.add_parser("subs", help="render caption PNGs")
    subs.add_argument("--out-dir", required=True)
    subs.add_argument("--captions", required=True, help="JSON file with {captions: [...]}")
    subs.add_argument("--font", default=None)
    subs.set_defaults(func=cmd_subs)

    cover = sub.add_parser("cover", help="compose the cover JPEG")
    cover.add_argument("--frame", required=True, help="PNG frame extracted by ffmpeg")
    cover.add_argument("--out", required=True)
    cover.add_argument("--width", type=int, default=1080)
    cover.add_argument("--height", type=int, default=1920)
    cover.add_argument("--title", default="")
    cover.add_argument("--subtitle", default="")
    cover.add_argument("--title-font-size", type=int, default=96)
    cover.add_argument("--subtitle-font-size", type=int, default=44)
    cover.add_argument("--font", default=None)
    cover.set_defaults(func=cmd_cover)

    args = parser.parse_args()
    try:
        result = args.func(args)
    except Exception as exc:  # noqa: BLE001 - the agent only cares about the message
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
