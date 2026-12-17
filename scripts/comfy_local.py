"""本地 ComfyUI 客户端（图像 / 图生图 / 图生视频）。

本机环境（M5 Pro / 64GB / MPS，ComfyUI 0.47.1 已跑在 127.0.0.1:8188）：
  - 模型根目录 /Users/jie/ComfyUI-Shared/models/
  - 服务端 input/output：/Users/jie/ComfyUI-Shared/{input,output}
    （与 ComfyUI 启动参数 --input-directory / --output-directory 一致）

图像模型：Z-Image Turbo（UNETLoader z_image_turbo_bf16 + CLIPLoader qwen_3_4b/lumina2 + VAE ae）
官方配方：ModelSamplingAuraFlow(shift=3) + KSampler(steps=8, cfg=1, res_multistep, simple)

MPS 约束（踩过的坑，写在代码里避免重犯）：
  1. 宽高必须 16 对齐，否则 VAEDecode 报形状不合法。
  2. fp16 权重在 MPS 上会出彩虹色错变 → 视频用 fp8_scaled + lightx2v 4 步 LoRA。
  3. img2img 的参考图必须先缩放到目标尺寸：VAEEncode 出的 latent 尺寸跟图走，
     与采样 latent 尺寸不一致会报形状错误。
  4. LoadImage 按路径缓存张量 → 参考图文件名必须带尺寸，否则换了尺寸还拿到旧图。
  5. ComfyUI 报错时响应体里是 JSON（error.message + node_errors），不是纯文本。
"""
import json
import os
import shutil
import subprocess
import time
import urllib.error
import urllib.request

HOST = os.environ.get("COMFY_HOST", "http://127.0.0.1:8188")
INPUT_DIR = os.environ.get("COMFY_INPUT", os.path.expanduser("~/ComfyUI-Shared/input"))
OUTPUT_DIR = os.environ.get("COMFY_OUTPUT", os.path.expanduser("~/ComfyUI-Shared/output"))

# ---- Z-Image Turbo（图像） ----
ZIMG_UNET = "z_image_turbo_bf16.safetensors"
ZIMG_CLIP = "qwen_3_4b.safetensors"
ZIMG_VAE = "ae.safetensors"

# ---- Wan 2.2 I2V（视频） ----
WAN_HIGH = "wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors"
WAN_LOW = "wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors"
WAN_LORA_LOW = "wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors"
WAN_LORA_HIGH = "wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors"
WAN_VAE = "wan2.2_vae.safetensors"
WAN_CLIP = "umt5_xxl_fp8_e4m3fn_scaled.safetensors"
# MPS 不支持 fp8 权重运算，fp8_e4m3fn_fast 加载时转 fp16 计算（MPS 兼容）
WEIGHT_DTYPE = os.environ.get("COMFY_WEIGHT_DTYPE", "fp8_e4m3fn_fast")

WAN_NEGATIVE = (
    "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，"
    "最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，"
    "画得不好的脸部，畸形的，比例失调，多余肢体，静止画面，水印，文字"
)


def _post(path, payload):
    req = urllib.request.Request(
        HOST + path, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="ignore")
        msg = body
        try:
            detail = json.loads(body)
            msg = detail.get("error", {}).get("message", body)
            node_err = detail.get("node_errors", {})
            if node_err:
                msg += " | 节点错误: " + json.dumps(node_err, ensure_ascii=False)[:800]
        except Exception:
            msg = body[:800]
        raise RuntimeError(f"ComfyUI 拒绝任务: {msg}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"连不上 ComfyUI ({HOST}): {e} — 服务没起？") from None


def _get(path):
    with urllib.request.urlopen(HOST + path, timeout=120) as r:
        return json.loads(r.read().decode())


def health():
    try:
        s = _get("/system_stats")
        return {
            "ok": True,
            "version": s["system"].get("comfyui_version"),
            "ram_free_gb": round(s["system"].get("ram_free", 0) / 1e9, 1),
        }
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)[:200]}


def snap(v, mult=16):
    """对齐到 16 的倍数（MPS 上非整除尺寸会在 VAEDecode 报形状不合法）。"""
    return max(mult, int(round(v / mult)) * mult)


def _run(graph, timeout=3600, poll=2.0):
    """提交任务并轮询历史，返回 outputs 里所有文件描述符。"""
    res = _post("/prompt", {"prompt": graph})
    pid = res["prompt_id"]
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            hist = _get(f"/history/{pid}")
        except Exception:  # noqa: BLE001
            hist = {}
        if pid in hist:
            entry = hist[pid]
            status = entry.get("status", {})
            if status.get("status_str") == "error":
                detail = ""
                for nid, nerr in (status.get("messages") or []):
                    if isinstance(nerr, list) and len(nerr) > 1:
                        detail = str(nerr[1])[:600]
                raise RuntimeError(f"ComfyUI 任务失败: {detail or str(status)[:500]}")
            files = []
            for node_out in entry.get("outputs", {}).values():
                files.extend(node_out.get("images", []))
                for v in node_out.get("videos", []) or []:
                    files.append(v)
                for v in node_out.get("gifs", []) or []:
                    files.append(v)
            if files:
                return files, res
        time.sleep(poll)
    raise TimeoutError(f"ComfyUI 任务超时 {timeout}s")


def _copy_out(f, dest):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    src = os.path.join(OUTPUT_DIR, f.get("subfolder", ""), f["filename"])
    shutil.copy(src, dest)
    return dest


def _scale_to(src, dest, width, height):
    """等比缩放并居中裁切到 width x height（服务端 VAEEncode 要求尺寸一致）。"""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y", "-i", src,
            "-vf", f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}",
            dest,
        ],
        check=True,
    )
    return dest


# ---------------------------------------------------------------- 图像


def _zimg_graph(prompt, seed, width, height, steps=8, cfg=1.0, negative=None,
                use_negative_node=False):
    """Z-Image Turbo 官方配方。

    use_negative_node=False → 官方 turbo 配方（cfg=1 + ConditioningZeroOut），负向提示词不参与。
    use_negative_node=True  → 用真实负向条件 + cfg>1，能压制文字/畸变，但偏离 turbo 蒸馏配方。
    """
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": ZIMG_UNET, "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": ZIMG_CLIP, "type": "lumina2", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": ZIMG_VAE}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": prompt}},
        "5": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}},
        "6": {"class_type": "EmptySD3LatentImage",
              "inputs": {"width": width, "height": height, "batch_size": 1}},
        "7": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["1", 0], "shift": 3.0}},
        "8": {"class_type": "KSampler",
              "inputs": {"model": ["7", 0], "positive": ["4", 0], "negative": ["5", 0],
                         "latent_image": ["6", 0], "seed": seed, "steps": steps,
                         "cfg": cfg, "sampler_name": "res_multistep", "scheduler": "simple",
                         "denoise": 1.0}},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": "launchstudio_frames"}},
    }
    if use_negative_node and negative:
        g["11"] = {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": negative}}
        g["8"]["inputs"]["negative"] = ["11", 0]
    return g


def generate_image(prompt, dest, width=2048, height=1152, seed=None, steps=8, cfg=1.0,
                   negative=None, use_negative_node=False, timeout=3600, prefix="launchstudio_frames"):
    """文生图（Z-Image Turbo）。"""
    width, height = snap(width), snap(height)
    graph = _zimg_graph(prompt, int(seed) if seed is not None else int(time.time()) % 2**31,
                        width, height, steps, cfg, negative, use_negative_node)
    graph["10"]["inputs"]["filename_prefix"] = prefix
    files, _ = _run(graph, timeout=timeout)
    return _copy_out(files[0], dest)


def generate_img2img(prompt, ref_image, dest, denoise=0.5, width=2048, height=1152, seed=None,
                      steps=8, cfg=1.0, negative=None, use_negative_node=False, timeout=3600,
                      crop=None, prefix="launchstudio_frames"):
    """以参考图起步的 img2img。

    crop: (x, y, w, h) 归一化 (0~1) 裁切框 —— 先从参考图里截取相关局部（脸/手）再喂给模型，
          这是让「远景参考 → 特写镜头」不至于变成同一构图的关键。
    """
    width, height = snap(width), snap(height)
    os.makedirs(INPUT_DIR, exist_ok=True)
    stem = os.path.splitext(os.path.basename(ref_image))[0]
    # 文件名带尺寸：LoadImage 按路径缓存，同名不同尺寸会拿到旧图
    name = f"{stem}_{width}x{height}.png"
    staged = os.path.join(INPUT_DIR, name)
    if crop:
        x, y, cw, ch = crop
        px, py = int(x * width), int(y * height)
        pw, ph = int(cw * width), int(ch * height)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", ref_image,
             "-vf", f"crop={pw}:{ph}:{px}:{py},scale={width}:{height}:force_original_aspect_ratio=increase,"
                    f"crop={width}:{height}",
             staged],
            check=True,
        )
    else:
        _scale_to(ref_image, staged, width, height)

    graph = _zimg_graph(prompt, int(seed) if seed is not None else int(time.time()) % 2**31,
                        width, height, steps, cfg, negative, use_negative_node)
    graph["10"]["inputs"]["filename_prefix"] = prefix
    graph["11"] = {"class_type": "LoadImage", "inputs": {"image": name}}
    graph["12"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["11", 0], "vae": ["3", 0]}}
    graph["6"] = {"class_type": "EmptySD3LatentImage",
                  "inputs": {"width": width, "height": height, "batch_size": 1}}
    graph["8"]["inputs"]["latent_image"] = ["12", 0]
    graph["8"]["inputs"]["denoise"] = denoise
    files, _ = _run(graph, timeout=timeout)
    return _copy_out(files[0], dest)


def read_image_size(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",
         "stream=width,height", "-of", "csv=p=0", path],
        capture_output=True, text=True,
    ).stdout.strip()
    try:
        w, h = out.split(",")
        return int(w), int(h)
    except Exception:  # noqa: BLE001
        return None


# ---------------------------------------------------------------- 视频


def generate_video_i2v(prompt, first_frame, dest, width=832, height=480, length=49,
                       steps=4, shift=5.0, fps=16, cfg=1.0, seed=None, timeout=5400,
                       prefix="launchstudio_clips"):
    """Wan 2.2 I2V（14B fp8 + lightx2v 4 步 LoRA）图生视频。

    两段采样对应 Wan 2.2 双模型结构：高噪 0→steps/2（加噪），低噪 steps/2→steps（不加噪）。
    """
    width, height = snap(width), snap(height)
    os.makedirs(INPUT_DIR, exist_ok=True)
    stem = os.path.splitext(os.path.basename(first_frame))[0]
    name = f"{stem}_{width}x{height}.png"
    _scale_to(first_frame, os.path.join(INPUT_DIR, name), width, height)
    seed = int(seed) if seed is not None else int(time.time()) % 100000

    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": WAN_LOW, "weight_dtype": WEIGHT_DTYPE}},
        "2": {"class_type": "UNETLoader", "inputs": {"unet_name": WAN_HIGH, "weight_dtype": WEIGHT_DTYPE}},
        "3": {"class_type": "LoraLoaderModelOnly",
              "inputs": {"model": ["1", 0], "lora_name": WAN_LORA_LOW, "strength_model": 1.0}},
        "4": {"class_type": "LoraLoaderModelOnly",
              "inputs": {"model": ["2", 0], "lora_name": WAN_LORA_HIGH, "strength_model": 1.0}},
        "5": {"class_type": "CLIPLoader", "inputs": {"clip_name": WAN_CLIP, "type": "wan", "device": "default"}},
        "6": {"class_type": "VAELoader", "inputs": {"vae_name": WAN_VAE}},
        "7": {"class_type": "LoadImage", "inputs": {"image": name}},
        "8": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["5", 0], "text": prompt}},
        "9": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["5", 0], "text": WAN_NEGATIVE}},
        # WanImageToVideo 输出：[0]=正COND [1]=负COND [2]=LATENT
        "10": {"class_type": "WanImageToVideo",
               "inputs": {"positive": ["8", 0], "negative": ["9", 0], "vae": ["6", 0],
                          "width": width, "height": height, "length": length, "batch_size": 1,
                          "start_image": ["7", 0]}},
        "11": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["3", 0], "shift": shift}},
        "12": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["4", 0], "shift": shift}},
        "13": {"class_type": "KSamplerAdvanced",
               "inputs": {"model": ["12", 0], "add_noise": "enable", "noise_seed": seed,
                          "steps": steps, "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                          "positive": ["10", 0], "negative": ["10", 1], "latent_image": ["10", 2],
                          "start_at_step": 0, "end_at_step": steps // 2,
                          "return_with_leftover_noise": "enable"}},
        "14": {"class_type": "KSamplerAdvanced",
               "inputs": {"model": ["11", 0], "add_noise": "disable", "noise_seed": seed,
                          "steps": steps, "cfg": cfg, "sampler_name": "euler", "scheduler": "simple",
                          "positive": ["10", 0], "negative": ["10", 1], "latent_image": ["13", 0],
                          "start_at_step": steps // 2, "end_at_step": steps,
                          "return_with_leftover_noise": "disable"}},
        "15": {"class_type": "VAEDecode", "inputs": {"samples": ["14", 0], "vae": ["6", 0]}},
        "16": {"class_type": "CreateVideo",
               "inputs": {"images": ["15", 0], "fps": fps, "bit_depth": 8,
                          "color_space": "sRGB", "chroma_subsampling": "auto", "codec": "auto"}},
        "17": {"class_type": "SaveVideo", "inputs": {"video": ["16", 0], "filename_prefix": prefix,
                                                     "format": "auto", "codec": "auto"}},
    }
    files, _ = _run(g, timeout=timeout)
    for f in files:
        if str(f.get("filename", "")).endswith((".mp4", ".webm")):
            return _copy_out(f, dest)
    outdir = os.path.join(OUTPUT_DIR, prefix)
    if os.path.isdir(outdir):
        cands = sorted(
            [os.path.join(outdir, f) for f in os.listdir(outdir) if f.endswith((".mp4", ".webm"))],
            key=os.path.getmtime,
        )
        if cands:
            return _copy_out({"filename": os.path.basename(cands[-1]), "subfolder": prefix}, dest)
    raise RuntimeError(f"未找到视频产物: {files}")
