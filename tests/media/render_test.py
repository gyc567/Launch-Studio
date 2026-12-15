"""Exercise the HTTP renderer and inspect the actual encoded files and ZIP."""
import base64
import importlib.util
import json
from pathlib import Path
import re
import struct
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.request import Request, urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("media_renderer", ROOT / "media/render.py")
MEDIA = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MEDIA)


class RenderTest(unittest.TestCase):
    def test_with_and_without_music_and_download_bundle(self):
        with TemporaryDirectory(prefix="starter-render-test-") as directory:
            work = Path(directory)
            fixture = ROOT / "public/sample"
            MEDIA.ffmpeg(work, "-f", "lavfi", "-i", "color=c=0x241839:s=270x480:r=30:d=5",
                         "-f", "lavfi", "-i", "testsrc2=s=270x185:r=30:d=5",
                         "-filter_complex", "overlay=x='mod(t*60,110)-55':y=15", "-c:v", "libx264", "clip.mp4")
            for index, start in enumerate([0.5, 5.5]):
                MEDIA.ffmpeg(work, "-ss", str(start), "-i", str(fixture / "voiceover.mp3"),
                             "-t", "2.2", "-c:a", "libmp3lame", f"voice{index}.mp3")
            MEDIA.ffmpeg(work, "-f", "lavfi", "-i", "color=c=0x172014:s=270x480",
                         "-vf", "drawbox=x=80:y=50:w=80:h=100:c=blue:t=fill", "-frames:v", "1", "poster.jpg")
            source = {key: base64.b64encode(path.read_bytes()).decode() for key, path in {
                "image": work / "poster.jpg", "video": work / "clip.mp4",
                "voice0": work / "voice0.mp3", "voice1": work / "voice1.mp3",
            }.items()}
            lines = re.findall(r"-->[^\n]*\n([^\n]+)", (fixture / "captions.vtt").read_text())[:2]
            with MEDIA.HTTPServer(("127.0.0.1", 0), MEDIA.Handler) as server:
                thread = Thread(target=server.serve_forever, daemon=True)
                thread.start()
                url = f"http://127.0.0.1:{server.server_port}/render"
                try:
                    with urlopen(url.replace("/render", "/health"), timeout=5) as readiness:
                        self.assertEqual(readiness.status, 204)
                    for music in [False, True]:
                        with self.subTest(music=music):
                            payload = {"source": source, "lines": lines, "copy": "Fixture launch copy", "music": music,
                                       "brand": {"product": "Orbit Focus", "category": "Focus timer",
                                                 "tagline": "A timer for deep work", "cta": "Try a session",
                                                 "closing": "Choose one task"}}
                            if music:
                                payload["bookends"] = "clip"
                            request = Request(url, data=json.dumps(payload).encode(),
                                              headers={"Content-Type": "application/json"})
                            with urlopen(request, timeout=90) as response:
                                encoded = json.loads(response.read())
                            self.verify(work, encoded, payload)
                finally:
                    server.shutdown()
                    thread.join()

    def verify(self, work, encoded, payload):
        music = payload["music"]
        required = {"film", "voice", "captions", "bundle"} | ({"music", "clean"} if music else set())
        self.assertEqual(set(encoded), required)
        dest = work / ("mixed" if music else "clean")
        dest.mkdir()
        for asset, value in encoded.items():
            (dest / MEDIA.NAMES[asset]).write_bytes(base64.b64decode(value))
        film = MEDIA.NAMES["film"]
        files = [film] + ([MEDIA.NAMES["clean"]] if music else [])
        for name in files:
            streams = json.loads(MEDIA.command("ffprobe", "-v", "error", "-show_streams", "-show_format",
                                               "-of", "json", name, cwd=dest))
            self.assertAlmostEqual(float(streams["format"]["duration"]), 15, delta=0.05)
            self.assertEqual([stream["codec_name"] for stream in streams["streams"]], ["h264", "aac"])
            video = streams["streams"][0]
            self.assertEqual((video["width"], video["height"], video["r_frame_rate"], video["nb_frames"]),
                             (720, 1280, "30/1", "450"))

        captions = (dest / MEDIA.NAMES["captions"]).read_text()
        self.assertIn("00:00:00.167 -->", captions)
        times = re.findall(r"00:00:(\d\d\.\d\d\d) --> 00:00:(\d\d\.\d\d\d)", captions)
        self.assertEqual(len(times), 2)
        self.assertEqual(float(times[1][0]), 8)
        self.assertLess(float(times[0][1]), float(times[1][0]))
        self.assertLess(float(times[1][1]), 15)
        for line in payload["lines"]:
            self.assertIn(line, captions)

        def pcm(file, seconds):
            raw = MEDIA.command("ffmpeg", "-v", "error", "-ss", str(seconds), "-i", file, "-map", "0:a:0",
                                "-t", "0.10", "-ar", "8000", "-f", "s16le", "-", cwd=dest)
            return max(map(abs, struct.unpack("<" + "h" * (len(raw) // 2), raw)))

        clean_film = MEDIA.NAMES["clean"] if music else film
        self.assertGreater(pcm(clean_film, 0.7), 100)
        self.assertGreater(pcm(clean_film, float(times[1][0]) + 0.4), 100)
        self.assertLess(pcm(clean_film, 6), 50)
        if music:
            self.assertGreater(pcm(film, 6), 100)

        def subtitle_pixels(seconds):
            frame = MEDIA.command("ffmpeg", "-v", "error", "-ss", str(seconds), "-i", film, "-frames:v", "1",
                                  "-vf", "crop=550:190:85:1010,format=gray", "-f", "rawvideo", "-", cwd=dest)
            return sum(pixel > 200 for pixel in frame)
        self.assertGreater(subtitle_pixels(0.7), subtitle_pixels(0.04) + 50)
        def brand_pixels(seconds):
            region = "crop=310:125:366:36" if payload.get("bookends") == "clip" else "crop=560:210:60:220"
            frame = MEDIA.command("ffmpeg", "-v", "error", "-ss", str(seconds), "-i", film, "-frames:v", "1",
                                  "-vf", region + ",format=gray", "-f", "rawvideo", "-", cwd=dest)
            return sum(pixel > 210 for pixel in frame)
        self.assertGreater(brand_pixels(1.1), brand_pixels(0.04) + 100)
        if payload.get("bookends") == "clip":
            self.assertGreater(brand_pixels(13.2), brand_pixels(12.4) + 100)
        else:
            self.assertGreater(brand_pixels(11.2), brand_pixels(10.05) + 100)
        def shot_frame(seconds):
            return MEDIA.command("ffmpeg", "-v", "error", "-ss", str(seconds), "-i", film, "-vf",
                                 "crop=400:280:70:110", "-frames:v", "1", "-f", "framemd5", "-", cwd=dest
                                 ).decode().splitlines()[-1].split(",")[-1]
        self.assertGreater(len({shot_frame(time) for time in (5.4, 6.4, 7.4, 8.4, 9.4)}), 2)
        def average_pixel(seconds):
            return MEDIA.command("ffmpeg", "-v", "error", "-ss", str(seconds), "-i", film, "-frames:v", "1",
                                 "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-", cwd=dest)
        opening, video, closing = [average_pixel(seconds) for seconds in (0.4, 5.4, 10.4)]
        if payload.get("bookends") == "clip":
            self.assertGreater(len({shot_frame(time) for time in (0.6, 1.3, 2.0, 2.7, 3.4)}), 3)
            self.assertGreater(len({shot_frame(time) for time in (11.4, 12.1, 12.8, 13.5, 14.2)}), 3)
            self.assertGreater(opening[0], 40)
            self.assertGreater(closing[0], 40)
        else:
            self.assertGreater(abs(video[0] - opening[0]), 20)
            self.assertGreater(abs(video[0] - closing[0]), 20)
            self.assertLess(abs(opening[0] - closing[0]), 8)
        with ZipFile(dest / MEDIA.NAMES["bundle"]) as bundle:
            self.assertIsNone(bundle.testzip())
            expected = {"poster.jpg", "source-clip.mp4", "launch-copy.txt", "voice-01.mp3", "voice-02.mp3",
                        *(MEDIA.NAMES[key] for key in required if key != "bundle")}
            self.assertEqual(set(bundle.namelist()), expected)
            self.assertEqual(bundle.read("launch-copy.txt").decode(), payload["copy"])
            self.assertEqual(bundle.read("source-clip.mp4"), base64.b64decode(payload["source"]["video"]))
            self.assertEqual(bundle.read("poster.jpg"), base64.b64decode(payload["source"]["image"]))
            self.assertEqual(bundle.read("voice-01.mp3"), base64.b64decode(payload["source"]["voice0"]))
            self.assertEqual(bundle.read("voice-02.mp3"), base64.b64decode(payload["source"]["voice1"]))
            for key in required - {"bundle"}:
                self.assertEqual(bundle.read(MEDIA.NAMES[key]), base64.b64decode(encoded[key]))


if __name__ == "__main__":
    unittest.main()
