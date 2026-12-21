# Ideogram 4.6 Dev 本地安装与实测（2026-12-21）

来源文章：@MinLiBuilds《NSFW黑马：Ideogram 4.6 Dev开源图像模型》（X Article 2130963181548015616）。
定位：**改图模型**（9.3B），「你让它改哪儿就只改哪儿」，整体换氛围/大角度转身改不动。
用户决定：**本地玩**（不接 Launch-Studio 产品）。

## ⚠️ 许可（必须记住）
- 权重：**Ideogram 4.6 Non-Commercial** 协议。
- 非商用免费；年收入（含关联方）< 100 万美元可商用。
- **不能拿它开 API / 做托管服务**（要另签）。
- NSFW 模型，部署方自己负责内容过滤。
- → 只在本机玩可以；接进任何收费服务前先看协议。

## 装了什么（全部在 ComfyUI 0.47.1 / MPS / M5 Pro 64GB）

19.4 GB 权重，从 `ideogram-ai/Ideogram-4.6-dev-Comfy`（gated=auto，需 HF 账号点过同意）用
aria2c 8 并发下载；**同时放了两份**（ComfyUI 安装目录 + ComfyUI-Shared 模型目录，供 Desktop 与裸 server 各用）

| 文件 | 大小 | 目录 |
|---|---|---|
| ideogram_4.6_int8_convrot.safetensors | 9.59 GB | models/diffusion_models/ |
| qwen3vl_8b_int8_convrot.safetensors | 9.35 GB | models/text_encoders/ |
| flux2-vae.safetensors | 0.34 GB | models/vae/ |
| qwen3vl_8b_ideogram_4.6_magic_prompt_lora_bf16.safetensors | 0.84 GB | models/loras/ |

ComfyUI 0.47.1 **原生支持 ideogram4**（`comfy/supported_models.py` 有 Ideogram4，CLIPLoader
type 枚举有 `ideogram4`，`nodes_ideogram4.py` 带 Ideogram4Scheduler）——不需要自定义节点包。

### 额外补的节点（新版 master 才有，0.47.1 缺）
`comfy_extras/nodes_ideogram4_ext.py`（从 upstream master 的 `nodes_ideogram4.py` 拆出）+ 在
`nodes.py` 的 extras 列表里注册：

- `Ideogram46Snapback` — 逐像素对比，没变的贴回原图（局部编辑必开）
- `Ideogram46MagicPrompt` — 用 qwen3vl LoRA 扩写提示词

两个坑：上游文件 `from utils.json_util import extract_first_json_object` 在本地模块里不存在
→ 补了个本地实现（不 import 上游）；upstream 的 `snapback()` 原生只接受 3D `[H,W,C]`
（`execute` 里逐张调用），别直接传 4D NCHW。

## 实测（200 张内自造图，non-NSFW）

| 测试 | 参数 | 耗时 | 结果 |
|---|---|---|---|
| 红杯→蓝杯 | 4 步，μ=1.25 σ=2.25，seed 7391 | ~40 s（模型已热） | 杯子变蓝，画面整体重绘（100% 像素变） |
| 红杯→蓝杯 | **12 步（模板默认）** | 132 s | 干净：蓝杯/灰背景/木桌，视觉最接近 |
| 改成夜晚 | 4 步 | 50 s | 基本没动 → 印证「整体氛围改不动」 |
| 改成夜晚 | 12 步 μ=0 σ=2.5 | 80 s | 强行改但**凭空加了椅子/桌腿/窗/花纹** → 别硬掰 |
| snapback 单测 | 512² 合成图，仅 100×100 块变化 | 即时 | 变化块保留、其余 100% 还原 ✅ |

- 首次出图前会把模型加载进内存（首次 4 步 run 共 61 s，含加载）。
- 固定 seed 完全可复现：同 prompt + 同 seed 重跑两次，输出逐字节一致。
- `mu` 默认 1.25 / `std` 2.25 是官方模板值；别乱调高 `std` 去做全局改动（会凭空加东西）。

## 现在的运行状态
- ✅ **已切回 ComfyUI Desktop App**（`/Applications/Comfy Desktop.app`），后端在 8188。
- 之前 Desktop 一直看不到 `Ideogram46Snapback`，两个原因叠一起：
  ① 那个 extras 文件里 `from utils.json_util import extract_first_json_object` 在 0.47.1 里不存在 →
     整个文件 import 失败 → 节点静默不注册（不报错，只是不出现）；
  ② 修好 import 后我改跑了裸 server，没再重启 Desktop。
  → **改 ComfyUI 的 python 文件后必须重启后端**，光重开 UI 没用。
- Desktop 的 input/output 是 `~/ComfyUI-Shared/input|output`（模型也读 `~/ComfyUI-Shared/models`）；
  裸 server（`.venv/bin/python3 main.py --port 8188`）用的是安装目录下的 `input|output`。
  两边模型都要放一份（已放）。
- Desktop 下端到端复测通过：4 步蓝杯改图 40 秒出图，输出在 `~/ComfyUI-Shared/output/`。

## snapback 的真实行为（补测，重要）
第一次端到端跑 snapback 时，输出和改图**逐字节一致**（0.00% 差异）→ 不是节点没生效，是
**参数撞上了素材性质**：我那张测试图是纯色块，模型整幅重绘（背景灰度 245→169），
**每个像素的差异都超过 change_threshold=15** → 全部被判成"变化区" → snapback 原样返回。
单元测试（512² 合成图，只改 100×100 块）→ 变化块保留、其余 **100% 还原** ✅。
→ 真实照片场景（大片没动的背景）才吃得到 snapback 的好处；纯色/重绘幅度大的图要调高
`change_threshold`，或先确认模型是否真的"只改了该改的"。

## 最小 API 工作流（改图）
节点：UNETLoader → CLIPLoader(type=ideogram4) → VAELoader(flux2-vae) →
LoadImage → ReferenceMultiLatent(images.image0, resolution="keep resolution") →
Ideogram4Scheduler(12,1024,1024,1.25,2.25) + KSamplerSelect(euler) + RandomNoise →
BasicGuider → SamplerCustomAdvanced → VAEDecode → SaveImage
（局部编辑可再串 Ideogram46Snapback：image=生成图、reference=原图）
