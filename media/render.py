"""Render Starter media on a host with FFmpeg and ffprobe."""
import argparse
import base64
import html
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
from tempfile import TemporaryDirectory
import wave
from unicodedata import east_asian_width
from http.server import BaseHTTPRequestHandler, HTTPServer
from zipfile import ZipFile, ZIP_DEFLATED

SECOND = 48000
LIMIT = 17 * 1024 * 1024
FILM_LENGTH = 15
PICTURE_WIDTH, PICTURE_HEIGHT = 720, 1280
NAMES = {
    "film": "launch-film.mp4", "clean": "launch-film-no-music.mp4",
    "voice": "voiceover.mp3", "captions": "captions.vtt",
    "music": "music.mp3", "bundle": "launch-kit.zip",
}


def resolve_binary(name, env_key):
    override = os.environ.get(env_key, "").strip()
    candidates = [
        override,
        f"/opt/homebrew/opt/ffmpeg-full/bin/{name}",
        f"/usr/local/opt/ffmpeg-full/bin/{name}",
        name,
    ]
    for candidate in candidates:
        if not candidate:
            continue
        if os.path.sep in candidate or candidate.startswith("/"):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return candidate
            continue
        found = shutil_which(candidate)
        if found:
            return found
    return name


def shutil_which(name):
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory:
            continue
        full = os.path.join(directory, name)
        if os.path.isfile(full) and os.access(full, os.X_OK):
            return full
    return ""


FFMPEG = resolve_binary("ffmpeg", "FFMPEG_PATH")
FFPROBE = resolve_binary("ffprobe", "FFPROBE_PATH")


def command(*args, cwd):
    binary = args[0]
    if binary == "ffmpeg":
        args = (FFMPEG, *args[1:])
    elif binary == "ffprobe":
        args = (FFPROBE, *args[1:])
    return subprocess.run(args, cwd=cwd, check=True, timeout=60,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def ffmpeg(work, *args):
    command("ffmpeg", "-nostdin", "-v", "error", "-threads", "2", "-filter_complex_threads", "2",
            "-y", *args, cwd=work)


def audio(work, path, name, tempo=1):
    ffmpeg(work, "-protocol_whitelist", "file", "-f", "mp3", "-i", path,
           "-af", f"silenceremove=start_periods=1:start_threshold=-48dB,atempo={tempo}",
           "-t", "21", "-ar", str(SECOND), "-ac", "1", name)
    with wave.open(str(work / name), "rb") as clip:
        samples = clip.readframes(clip.getnframes())
    if len(samples) < SECOND // 5:
        raise ValueError("narration is empty")
    return samples


def vtt_time(frame):
    seconds, milliseconds = divmod(round(frame * 1000 / SECOND), 1000)
    minutes, seconds = divmod(seconds, 60)
    return f"00:{minutes:02}:{seconds:02}.{milliseconds:03}"


def pcm_file(work, name, pcm):
    with wave.open(str(work / name), "wb") as track:
        track.setparams((1, 2, SECOND, 0, "NONE", ""))
        track.writeframes(pcm)


def music_track(work):
    # Original low-level instrumental accompaniment. Each chord decays over five seconds.
    frames = bytearray(FILM_LENGTH * SECOND * 2)
    chords = [(130.81, 164.81, 196), (110, 130.81, 164.81), (146.83, 174.61, 220)]
    for frame in range(FILM_LENGTH * SECOND):
        seconds = frame / SECOND
        beat = seconds % 5
        envelope = min(beat / 0.08, 1) * math.exp(-beat / 1.45) * min(1, (15 - seconds) / 0.6)
        sample = sum(math.sin(math.tau * hz * seconds) for hz in chords[int(seconds // 5)])
        struct.pack_into("<h", frames, frame * 2, int(970 * envelope * sample))
    pcm_file(work, "music.wav", frames)
    ffmpeg(work, "-i", "music.wav", "-c:a", "libmp3lame", "-b:a", "96k", NAMES["music"])


def save_source(payload, work):
    source = payload["source"]
    if set(source) != {"video", "voice0", "voice1", "image"}:
        raise ValueError("missing source")
    decoded = {key: base64.b64decode(encoded, validate=True) for key, encoded in source.items()}
    if sum(map(len, decoded.values())) > 12 * 1024 * 1024 or not all(decoded.values()):
        raise ValueError("invalid source")
    poster = "poster.png" if decoded["image"].startswith(b"\x89PNG\r\n\x1a\n") else "poster.jpg"
    (work / poster).write_bytes(decoded["image"])
    clip = decoded["video"]
    if clip[4:8] != b"ftyp":
        raise ValueError("invalid video")
    (work / "source-clip.mp4").write_bytes(clip)
    for index in range(2):
        (work / f"input{index}.mp3").write_bytes(decoded[f"voice{index}"])
    return poster


def subtitles_and_voice(work, lines):
    positions = [SECOND // 6, SECOND * 8]
    limits = [SECOND * 7 - positions[0], SECOND * 15 - positions[1] - SECOND // 6]
    track = bytearray()
    captions = ["WEBVTT", ""]
    for index, line in enumerate(lines):
        pcm = audio(work, f"input{index}.mp3", f"segment{index}.wav")
        frames = len(pcm) // 2
        if frames > limits[index]:
            tempo = frames / (limits[index] - SECOND // 10)
            if tempo > 1.25:
                raise ValueError("narration exceeds available duration")
            pcm = audio(work, f"input{index}.mp3", f"segment{index}.wav", tempo)
        start = positions[index]
        stop = start + len(pcm) // 2
        if len(pcm) // 2 > limits[index]:
            raise ValueError("narration exceeds available duration")
        track.extend(bytes(start * 2 - len(track)))
        track.extend(pcm)
        captions.extend((vtt_time(start) + " --> " + vtt_time(stop), html.escape(line, quote=False), ""))
    rest = FILM_LENGTH * SECOND * 2 - len(track)
    if rest < 0:
        raise ValueError("narration exceeds available duration")
    track.extend(bytes(rest))
    (work / NAMES["captions"]).write_text("\n".join(captions) + "\n", encoding="utf-8")
    pcm_file(work, "voice.wav", track)
    ffmpeg(work, "-i", "voice.wav", "-c:a", "libmp3lame", "-b:a", "128k", NAMES["voice"])
    return stop / SECOND


def checked_brand(value):
    if value is None:
        return None
    fields = ("product", "category", "tagline", "cta", "closing")
    if not isinstance(value, dict) or any(
        not isinstance(value.get(key), str) or not value[key].strip() or len(value[key]) > 44
        or "\n" in value[key] or "\r" in value[key] for key in fields
    ):
        raise ValueError("invalid brand text")
    return {key: value[key].strip() for key in fields}


def brand_labels(work, brand, bookends, closing_start):
    if brand is None:
        return []
    colors = ("0xF5B985", "0xFFF4E4", "0xF8E4CE")

    def label(role, content, size, y, group, ink):
        path = role + ".txt"
        (work / path).write_text(content, encoding="utf-8")
        units = sum(1 if east_asian_width(char) in ("W", "F") else 0.62 for char in content)
        size = min(size, int((280 if bookends == "clip" else 580) / max(units, 1)))
        x = "w-tw-56" if bookends == "clip" else "64"
        if bookends == "clip":
            start, peak, tail, end = ((0.15, 0.5, 3.55, 4.05) if group == "opening"
                                      else (closing_start, closing_start + 0.4, 15, 15.5))
        elif group == "opening":
            start, peak, tail, end = 0.15, 0.55, 4.45, 4.9
        else:
            start, peak, tail, end = 10.15, 10.65, 14.55, 15
        alpha = f"if(lt(t,{peak}),(t-{start})/({peak}-{start}),if(gt(t,{tail}),({end}-t)/({end}-{tail}),1))"
        # drawtext opens one face. Unlike libass, it cannot fall back for a missing glyph.
        face = "Liberation Sans"
        if re.search(r"[\uac00-\ud7af]", content):
            face = "Noto Sans CJK KR"
        elif re.search(r"[\u3040-\u30ff]", content):
            face = "Noto Sans CJK JP"
        elif re.search(r"[\u3400-\u9fff]", content):
            face = "Noto Sans CJK SC"
        return (f"drawtext=font='{face}':textfile={path}:fontsize={size}:"
                f"fontcolor={colors[ink]}:x={x}:y={y}:shadowcolor=0x10131A@0.75:shadowx=0:shadowy=2:"
                f"expansion=none:alpha='{alpha}':enable='between(t,{start},{end})'")

    if bookends == "clip":
        labels = [
            label("intro-category", brand["category"].upper(), 20, 62, "opening", 0),
            label("intro-brand", brand["product"], 55, 94, "opening", 1),
        ]
        return labels + ([
            label("outro-brand", brand["product"].upper(), 20, 62, "closing", 0),
            label("outro-action", brand["cta"], 48, 96, "closing", 1),
        ] if closing_start <= 14.35 else [])
    return [
        label("intro-category", brand["category"].upper(), 22, 245, "opening", 0),
        label("intro-brand", brand["product"], 76, 276, "opening", 1),
        label("intro-tagline", brand["tagline"], 31, 367, "opening", 2),
        label("outro-brand", brand["product"].upper(), 22, 245, "closing", 0),
        label("outro-action", brand["cta"], 61, 276, "closing", 1),
        label("outro-line", brand["closing"], 31, 352, "closing", 2),
    ]


def compose_picture(work, poster, brand, bookends, caption_end):
    metadata = json.loads(command("ffprobe", "-v", "error", "-select_streams", "v:0",
                                  "-show_entries", "stream=avg_frame_rate,duration", "-of", "json",
                                  "source-clip.mp4", cwd=work))["streams"][0]
    rate = metadata["avg_frame_rate"]
    fps = int(rate.split("/")[0]) if rate in {"24/1", "25/1", "30/1"} else 30
    width, height = PICTURE_WIDTH, PICTURE_HEIGHT
    crop = f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},setsar=1"
    captions = ("subtitles=captions.vtt:force_style='FontName=Liberation Sans,FontSize=15,MarginV=26,"
                "OutlineColour=&H00141820,Alignment=2,Outline=2,Shadow=0,MarginL=18,MarginR=18'")
    closing_start = round(max(12.6, caption_end + 0.1), 3)
    overlays = ",".join([*brand_labels(work, brand, bookends, closing_start), captions])
    clip_input = ("-protocol_whitelist", "file", "-f", "mov", "-i", "source-clip.mp4")
    if bookends == "clip":
        duration = float(metadata.get("duration", 0))
        if not math.isfinite(duration) or duration < 1:
            raise ValueError("clip must have at least one second of timed video")
        scale_time = (FILM_LENGTH - 1 / fps) / (duration - 1 / fps)
        # Retiming runs from first to last frame once. Interpolation avoids long holds on either card.
        filters = (f"[0:v]{crop},fps={fps},settb=AVTB,setpts={scale_time:.9f}*(PTS-STARTPTS),"
                   f"framerate=fps={fps},tpad=stop_mode=clone:stop=2[base];")
        if brand:
            filters += (f"color=c=0x101820@0.87:s=328x126:r={fps}:d=15,format=yuva420p,split[head][tail];"
                        "[head]fade=t=in:st=0.12:d=0.38:alpha=1,fade=t=out:st=3.6:d=0.45:alpha=1[headcard];"
                        f"[tail]fade=t=in:st={closing_start:g}:d=0.4:alpha=1[tailcard];"
                        "[base][headcard]overlay=x=W-w-32:y=34:enable='lt(t,4.05)'[opening];"
                        f"[opening][tailcard]overlay=x=W-w-32:y=34:enable='gte(t,{closing_start:g})*lte({closing_start:g},14.35)'[edited];")
        filters += ("[edited]" if brand else "[base]") + overlays + "[picture]"
        inputs = clip_input
    else:
        overlap_frames = round(fps * 0.2)
        overlap = overlap_frames / fps
        still_frames = fps * 5 + overlap_frames
        cfr = f"setpts=PTS-STARTPTS,fps={fps},format=yuv444p"
        still = f"d={still_frames}:s={width}x{height}:fps={fps},{cfr}"
        opening = f"zoompan=z='1+on*0.0009':x='iw/2-iw/zoom/2':y='(ih-ih/zoom)*0.54':{still}"
        closing = f"zoompan=z='1.17-on*0.00085':x='iw/2-iw/zoom/2':y='(ih-ih/zoom)*0.62':{still}"
        filters = (
            f"[0:v]{crop},split=2[opening][closing];"
            f"[opening]{opening}[first];[closing]{closing}[last];"
            f"[1:v]{crop},tpad=stop_mode=clone:stop_duration=0.5,trim=duration=5,{cfr}[middle];"
            f"[first][middle]xfade=transition=fade:duration={overlap:g}:offset=5,{cfr}[joined];"
            f"[joined][last]xfade=transition=fade:duration={overlap:g}:offset={10-overlap:g},"
            f"tpad=stop_mode=clone:stop_duration=0.1,{overlays}[picture]"
        )
        inputs = ("-protocol_whitelist", "file", "-i", poster, *clip_input)
    ffmpeg(work, *inputs,
           "-filter_complex", filters, "-map", "[picture]", "-an", "-frames:v", str(FILM_LENGTH * fps), "-c:v", "libx264",
           "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "21", "-maxrate", "2200k",
           "-bufsize", "4400k", "-threads", "2", "picture.mp4")


def render(payload, work):
    lines = payload["lines"]
    copy = payload["copy"]
    music = payload["music"]
    brand = checked_brand(payload.get("brand"))
    bookends = payload.get("bookends", "poster")
    if bookends not in ("poster", "clip"):
        raise ValueError("invalid bookends")
    if type(music) is not bool or not isinstance(lines, list) or len(lines) != 2 or not all(
        isinstance(line, str) and 0 < len(line) <= 100 and "\n" not in line and "\r" not in line for line in lines
    ) or not isinstance(copy, str) or not 0 < len(copy) <= 800:
        raise ValueError("invalid script")
    poster = save_source(payload, work)
    (work / "launch-copy.txt").write_text(copy, encoding="utf8")
    caption_end = subtitles_and_voice(work, lines)
    compose_picture(work, poster, brand, bookends, caption_end)
    without = NAMES["clean"] if music else NAMES["film"]
    mux = ("-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-t", "15", "-movflags", "+faststart")
    ffmpeg(work, "-i", "picture.mp4", "-i", "voice.wav", "-map", "0:v", "-map", "1:a", *mux, without)
    outputs = ["film", "voice", "captions"]
    if music:
        music_track(work)
        ffmpeg(work, "-i", "picture.mp4", "-i", "voice.wav", "-i", "music.wav", "-filter_complex",
               "[1:a][2:a]amix=inputs=2:normalize=0,alimiter=limit=0.95:latency=1[a]",
               "-map", "0:v", "-map", "[a]", *mux, NAMES["film"])
        outputs.extend(("clean", "music"))
    with ZipFile(work / NAMES["bundle"], "w", ZIP_DEFLATED) as bundle:
        for name in [poster, "launch-copy.txt", "source-clip.mp4", *(NAMES[key] for key in outputs)]:
            bundle.write(work / name, name)
        for index in range(2):
            bundle.write(work / f"input{index}.mp3", f"voice-{index + 1:02d}.mp3")
    outputs.append("bundle")
    if sum((work / NAMES[key]).stat().st_size for key in outputs) > 13 * 1024 * 1024:
        raise ValueError("output is too large")
    return {key: base64.b64encode((work / NAMES[key]).read_bytes()).decode("ascii") for key in outputs}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def setup(self):
        self.request.settimeout(100)
        super().setup()

    def do_GET(self):
        self.send_response_only(204 if self.path == "/health" else 404)
        self.end_headers()

    def do_POST(self):
        if self.path != "/render":
            self.send_response_only(404)
            self.end_headers()
            return
        status = 422
        body = b'{"error":"composition_failed"}'
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= LIMIT or self.headers.get_content_type() != "application/json":
                raise ValueError("invalid request")
            with TemporaryDirectory(prefix="starter-render-") as directory:
                result = render(json.loads(self.rfile.read(size)), Path(directory))
                body = json.dumps(result, separators=(",", ":")).encode()
                status = 200
        except (ValueError, TypeError, KeyError, OSError, subprocess.SubprocessError):
            pass
        self.send_response_only(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def render_offline(source, output, brand, bookends="poster"):
    if output.exists():
        raise ValueError("the output directory already exists")
    poster = next((source / name for name in ("poster.jpg", "poster.png") if (source / name).is_file()), None)
    if poster is None:
        raise ValueError("missing poster")
    fallback = {"video": ("source-clip.mp4", "clip.mp4"),
                "voice0": ("voice-01.mp3", "voice0.mp3"), "voice1": ("voice-02.mp3", "voice1.mp3")}
    inputs = {"image": poster}
    for kind, names in fallback.items():
        for name in names:
            if (source / name).is_file():
                inputs[kind] = source / name
                break
        else:
            raise ValueError("missing original source")
    captions = (source / "captions.vtt").read_text(encoding="utf-8")
    lines = [html.unescape(line) for line in re.findall(r"-->[^\n]+\n([^\n]+)", captions)]
    payload = {"source": {key: base64.b64encode(path.read_bytes()).decode("ascii") for key, path in inputs.items()},
               "lines": lines, "copy": (source / "launch-copy.txt").read_text(encoding="utf-8"),
               "brand": brand, "bookends": bookends, "music": True}
    with TemporaryDirectory(prefix="starter-offline-") as directory:
        assets = render(payload, Path(directory))
    output.mkdir(mode=0o700)
    for key, encoded in assets.items():
        (output / NAMES[key]).write_bytes(base64.b64decode(encoded))
    with ZipFile(output / NAMES["bundle"]) as kit:
        # Extract the enumerated originals only, never arbitrary paths from an archive.
        for name in [poster.name, "source-clip.mp4", "voice-01.mp3", "voice-02.mp3", "launch-copy.txt"]:
            (output / name).write_bytes(kit.read(name))


def check_image():
    """Exercise the installed codecs, font files and writable scratch space as the image user."""
    with TemporaryDirectory(prefix="starter-check-") as directory:
        work = Path(directory)
        for face in ("Liberation Sans", "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK KR"):
            if face not in command("fc-match", "-f", "%{family}", face, cwd=work).decode():
                raise RuntimeError("Missing image font: " + face)
        (work / "label.txt").write_text("示例 100%", encoding="utf-8")
        (work / "captions.vtt").write_text("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n字幕 テスト 테스트\n",
                                           encoding="utf-8")
        ffmpeg(work, "-f", "lavfi", "-i", "sine=d=0.4", "-c:a", "libmp3lame", "tone.mp3")
        ffmpeg(work, "-f", "lavfi", "-i", "color=black:s=320x240:d=0.4", "-i", "tone.mp3",
               "-vf", "drawtext=font='Noto Sans CJK SC':textfile=label.txt:expansion=none,subtitles=captions.vtt",
               "-c:v", "libx264", "-c:a", "aac", "check.mp4")
        codecs = command("ffprobe", "-v", "error", "-show_entries", "stream=codec_name",
                         "-of", "json", "check.mp4", cwd=work)
        if {s["codec_name"] for s in json.loads(codecs)["streams"]} != {"h264", "aac"}:
            raise RuntimeError("FFmpeg output check failed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--offline", type=Path, metavar="SOURCE")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--brand", type=Path)
    parser.add_argument("--bookends", choices=("poster", "clip"))
    args = parser.parse_args()
    if args.check:
        check_image()
    elif args.offline:
        if not args.output:
            parser.error("--offline requires --output")
        rendered_brand = json.loads(args.brand.read_text(encoding="utf-8")) if args.brand else None
        render_offline(args.offline.resolve(), args.output.resolve(), rendered_brand, args.bookends or "poster")
    else:
        if args.output or args.brand or args.bookends:
            parser.error("Use --offline with --output, --brand or --bookends")
        host = os.environ.get("MEDIA_RENDERER_HOST", "127.0.0.1")
        with HTTPServer((host, 8789), Handler) as server:
            server.serve_forever()
