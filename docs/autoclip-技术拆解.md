# AutoClip 技术拆解 —— 为「分镜工坊 · 一键剪辑」提取可复用方案

> 研究对象：`github.com/zhouxiaoka/autoclip`（MIT，Python + Tauri，"开源版 OpusClip"）
> 调研方式：GitHub API 逐文件读取（`gh api repos/zhouxiaoka/autoclip/contents/...`），未 clone 仓库。
> 调研日期：2026-02（HEAD 快照）。所有结论都标注了**仓库内文件路径 + 函数/常量名 + 真实数值**。
> 目标读者：为「分镜工坊」（Web 版 AI 短剧工具）设计「一键剪辑」功能的产品/架构决策者。

---

## 0. TL;DR —— 给「分镜工坊」的 8 条结论

1. **AutoClip 的高光选择有三代实现**，最新一代（Editorial v2）是「**确定性声学索引（纯 CPU）→ LLM 叙事候选 → LLM 闭合校验**」三层。**第一层完全不依赖模型**，只用 ffmpeg + NumPy，这正是 Web 版可以直接复刻的部分。
2. **`backend/pipeline/local_fallback_slicer.py` 是一个纯规则的端到端切片器**，权重、阈值全部硬编码在源码里（`0.45*密度 + 0.30*能量 + 0.25*钩子`），且已把分数压到 `[0.62, 0.88]` 的"可编辑带"。**这是给 Workers 用的最短路径**。
3. **AutoClip 自己给出了"零 LLM"的产品形态**：`prepare_media`（转写+抽帧，0 次 LLM）→ 宿主 Agent 自己读字幕选高光 → `render_from_plan`（本地渲染，0 次 LLM）。这与「分镜工坊 = Web + AI Agent」的定位几乎完全同构，**建议直接照抄这个协议形状**。
4. **字幕不是 drawtext，是 ASS（libass）**。样式表全部参数化（字号/描边/对齐/Margin），卡拉OK 效果不是 `\k` 标签，而是「每个词一条 Dialogue + `\c{accent}` 变色 + `\fscx86\fscy86\t(...)` 弹跳」。
5. **人脸检测是 OpenCV YuNet ONNX**（`backend/assets/models/face_detection_yunet_2023mar.onnx`，232 KB，MIT），**不是** mediapipe / insightface。Workers 里可用 onnxruntime-web 跑同一个 ONNX，但 `opencv-python-headless` 原生模块在 Workers 不可用。
6. **平台预设是一张 14 行的表**（`backend/services/platform_strategy.py::_STRATEGIES`），画幅/时长/字幕样式/标题样式/封面尺寸/响度目标全部在表里，可整表抄。
7. **响度统一 -14 LUFS / TP ≤ -1 dBTP**，两遍 loudnorm（`backend/services/studio/audio.py`），码率按 `W×H×fps×0.13` 算（1080×1920@30 ≈ 8 Mbps VBR）。
8. **必须依赖大模型/原生推理的只有 3 件事**：ASR 语音转文字、语义级高光判断、封面选帧（VLM）。其余（切点、声学、说话人、字幕排版、竖屏几何、渲染、封面排版、响度、码率）**全部是 ffmpeg + NumPy + PIL + 正则**。

---

## 1. 素材导入链路

### 1.1 支持的输入源

| 输入类型 | 支持范围 | 代码位置 |
| :--- | :--- | :--- |
| 本地文件 | `.mp4 / .mov / .mkv / .webm / .avi` | `backend/services/zero_key_pipeline.py::ALLOWED_VIDEO_SUFFIXES` |
| URL | **仅 HTTPS**，域名白名单 `youtube.com / youtu.be / bilibili.com / b23.tv` | `zero_key_pipeline.py::ALLOWED_URL_DOMAINS` + `_validate_source()` |
| 外部字幕 | `srt_path`，大小必须 `0 < size <= 4 MB` | `zero_key_pipeline.py::_validate_source()` |
| 直播回放 | OBS 录制目录 / Twitch 等 | `backend/services/obs/*`、`backend/services/replay_channels.py`、`backend/services/twitch_replay_media.py` |
| 录屏扫描 | 扫 `~/Movies`、`~/Videos`、OBS 设置目录 | `backend/mcp_server_parts/quick_and_jobs.py::list_recordings()` |

> **安全约束（对 Web 版尤其重要）**：`_validate_source()` 明确拒绝 `http://`（只允许 https）、拒绝 URL 内嵌用户名密码（`parsed.username/password`）、校验 `hostname` 必须在白名单内。`zero_key_pipeline` 还限制 `ALLOWED_URL_DOMAINS` 之外一律拒绝 —— 这一条建议在 Workers 里照做（防 SSRF）。

### 1.2 下载链路（yt-dlp）

`backend/services/zero_key_pipeline.py::_download_source_url()`：

```python
ydl_opts = {
    "outtmpl": str(raw_dir / "input.%(ext)s"),
    "format": "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
    "merge_output_format": "mp4",
    "quiet": True, "no_warnings": True,
    "writesubtitles": True, "subtitlesformat": "srt",
}
if browser:  # chrome / edge / firefox / safari
    ydl_opts["cookiesfrombrowser"] = (browser,)
```
产物统一改名 `input.mp4` / `input.srt`。

yt-dlp 本身是**热更新独立运行时**：`backend/services/ytdlp_runtime.py`，`YTDLP_PACKAGES = ["--no-deps", "yt-dlp"]`，自动更新冷却 `AUTO_UPDATE_COOLDOWN_SECONDS = 24*3600`。
国内网络兜底：模型/资源镜像 `MODEL_SOURCES = ("auto", "huggingface", "hf-mirror", "modelscope")`（`backend/services/whisper_model_manager.py`）。

### 1.3 转码 / 抽帧 / 切片

**统一编码参数表** —— `backend/services/video_encoder.py`：

```python
def _bitrate(width, height, fps=30) -> int:
    # ~0.13 bits per pixel per frame matches libx264 crf 20 on talking-head footage
    effective_fps = max(24, int(fps) if fps else DEFAULT_FPS)
    return max(1_500_000, int(width * height * effective_fps * 0.13))
```
→ 1080×1920@30 = `1080*1920*30*0.13` ≈ **8,084,736 bps ≈ 8 Mbps**。

| 场景 | 参数 | 位置 |
| :--- | :--- | :--- |
| 通用（CRF 模式） | `-b:v {rate} -maxrate {rate*1.5} -bufsize {rate*2}` + `-c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p` | `video_encoder.py::_args()` |
| 固定码率（ABR 封顶） | `-b:v {rate} -maxrate {rate} -bufsize {rate*2}` | 同上（`rate` 显式传入时） |
| 街头/访谈打包 | `STREET_INTERVIEW_SIZE=(1080,1920)`、`STREET_INTERVIEW_BITRATE = 2_000_000` | `video_encoder.py` |
| 硬件编码 | `h264_videotoolbox` / `h264_nvenc`(`-preset p4 -rc vbr -cq 21`) / `h264_qsv`(`-global_quality 21`, pix_fmt nv12) / `h264_amf`(`-quality balanced -rc vbr_peak`) | `video_encoder.py::_args()` |
| 片段提取（旧路径） | `-preset veryfast -crf 22` | `backend/utils/video_processor.py` |
| 视频下载后重封装 | `-preset veryfast -crf 23`（**不能用 `-c:v copy`**，B 站 `bestvideo[ext=mp4]` 常是 HEVC） | `video_processor.py` |
| 缩略图 | `-preset ultrafast -crf 28` | `video_processor.py` |

**关键帧抽取**（给宿主 Agent 做视觉上下文）—— `zero_key_pipeline.py::_extract_keyframes()`：
```python
cmd = [ffmpeg, "-y", "-ss", str(at), "-i", str(video_path),
       "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "5", str(dst)]
```
默认 `count = 8`，等距采样（`step = duration / (count+1)`，从第 1 个间隔开始，避开片头片尾）。

### 1.4 响度标准化（loudnorm）

`backend/services/studio/audio.py`：

```python
LOUDNORM_TARGET = {'I': -14.0, 'TP': -2.0, 'LRA': 11.0}
_RESAMPLE = 'aresample=48000:async=1:first_pts=0'
```
- **第一遍（测量）**：`[ffmpeg] -af '{_RESAMPLE},loudnorm=I=-14.0:TP=-2.0:LRA=11.0:print_format=json' -f null -`，解析 `input_i / input_tp / input_lra / input_thresh / target_offset`（`parse_loudnorm()`）。
- **第二遍（应用）**：
  ```
  aresample=48000:async=1:first_pts=0,
  loudnorm=I=-14.0:TP=-2.0:LRA=11.0:measured_I=..:measured_TP=..:measured_LRA=..
          :measured_thresh=..:offset=..:linear=true,
  aresample=48000
  ```
- 静音判定：`input_i <= -60` 或非有限 → 直接返回 None，不做二遍（避免给静音加噪声增益）。
- 音频编码：`-c:a aac -b:a 160k`，`-ar 48000 -ac 2`。

**QA 阈值** —— `backend/services/studio/qa/loudness.py`：
```python
DEFAULT_TARGET = (-14.0, 1.0, -1.0)   # 积分 LUFS / 容差 LU / 真峰上限 dBTP
```
测量用 `-af ebur128=peak=true`（不解码视频）。判定档位：`in_target / peak / peak_and_level / loud_1_3 / loud_gt3 / quiet_1_3 / quiet_gt3`。

**场景音频混合**（切点处不留爆音）—— `backend/services/studio/audio.py::cut_filters()`：
```
[0:a:0]aresample=48000:async=1:first_pts=0,
       aformat=sample_fmts=fltp:channel_layouts=stereo[original];
[N:a:0][original]amix=inputs=2:duration=longest:normalize=0,
       atrim=duration={duration},asetpts=PTS-STARTPTS,
       afade=t=in:st=0:d={min(0.008, dur/4)},
       afade=t=out:st={dur-min(0.012,dur/4)}:d={min(0.012,dur/4)}[audioout]
```

### 1.5 字幕烧录方式：**ASS（libass），不是 drawtext**

- 生成：`backend/services/studio/packaging_render.py::scene_ass()`，每个场景写一份 `{i}.ass`（`backend/services/studio/render_parts/encoder.py:251`）。
- 烧录：`packaging_render.scene_video_graph(draft, scene, i, ass_path, w, h)`，用 `subtitles=` 滤镜交给 libass。
- ASS 头：`ScriptType: v4.00+` / `PlayResX/PlayResY` / `WrapStyle: 0` / `ScaledBorderAndShadow: yes`。
- **完全参数化的样式表**（下表为 1080×1920 竖屏分支，`psc(px)` = `max(12, round(px*size_scale))`）：

| Style | 字号 | Bold | BorderStyle | Outline | Shadow | Alignment | MarginL/R |
| :--- | ---: | :--- | :---: | ---: | :---: | :---: | ---: |
| `Title` | 112 | 1 | 1 | 0 | 0 | 8 | 40 |
| `TitleAccent` | 112 | 1 | 1 | 0 | 0 | 8 | 40 |
| `Caption` | **62** | 1 | 1 | **5**（border=3 时 14） | 1 | **2** | 48 |
| `Words`（卡拉OK） | **82** | 1 | 0 | `max(6, cap_outline_w_p)` | 1 | **2** | 60 |
| `Original`（双语原文） | 36 | 0 | 1 | 0 | 0 | 8 | 64 |
| `Secondary` | 46 | 0 | 1 | 3 | 1 | 8 | 56 |
| `Hook` | 66 | 1 | 3 | 22 | 0 | 8 | 60 |
| `Tag` | 60 | 1+斜体 | 1 | 5 | 2 | 5 | 40 |
| `PlateName` / `PlateRole` / `PlateBar` | 46 / 32 / 10 | — | 3 | 14 / 12 / 0 | 0 | 7 | 0 |
| `CaptionBox` | 58 | 1 | 3 | 14 | 0 | 2 | 48 |
| `TagPill` | 48 | 1 | 3 | 14 | 0 | 5 | 40 |
| `Cine` / `CineGlow` | 64 | 1 / 0 | 2 / 1 | 5 / 3 | 0 | 2 | 60 |

横屏分支（`width >= height`）按 `scale = height/1080` 缩放：Title 88 / Caption 54 / Words 64 / Original 32 / Secondary 40 / Hook 56 / Tag 44 / CaptionBox 50 / Cine 56，`margin_x = max(48, round(width*0.05))`。

- **字幕位置（竖屏）**：`y = 1420`（`\an2` 底部居中），双语原文 `orig_y = 1442`；横屏 `y = height*0.89`（双语时 0.86），`orig_y = height*0.88`。

---

## 2. 高光 / 精彩片段选择（核心）

### 2.1 四代实现全景

| 代 | 入口 | 依赖 | 说明 |
| :--- | :--- | :--- | :--- |
| ① 经典 4 步 | `step1_outline → step2_timeline → step3_scoring → step4_title` | LLM 全程 | 5000 字符分块，每块 4 次调用 + JSON 修复 |
| ② 一次成型 | `backend/pipeline/clip_finder.py::find_clips()` | LLM 一次 | 整段字幕进模型，60 分钟窗口 + 4 分钟重叠 |
| ③ **Editorial v2** | `backend/pipeline/editorial_v2/engine.py::find_editorial_clips()` | 声学索引(纯CPU) + LLM×2 | **当前主路径** |
| ④ **本地兜底** | `backend/pipeline/local_fallback_slicer.py::slice_locally()` | **零模型** | 规则打分器，Web 版可直接抄 |

调度逻辑在 `backend/pipeline/clip_finder.py::find_clips_with_fallback()`：LLM 失败 → 降级 ④。

### 2.2 ① / ② LLM 打分维度与阈值

**评分提示词**：`backend/prompt/推荐理由.txt`（按体裁分目录：`backend/prompt/{knowledge,business,entertainment,experience,opinion,speech}/推荐理由.txt`）。

四大核心原则（原文）：
1. **信息价值** —— 是否提供独特见解/知识/信息？信息密度高吗？
2. **情感共鸣** —— 能否引发强烈情绪（喜悦/愤怒/好奇/共鸣）？观点鲜明吗？
3. **传播潜力** —— 有没有"金句"或"梗"？易讨论易分享吗？
4. **结构完整性** —— 讨论是否逻辑清晰、有始有终？

输出 `final_score` ∈ **[0.0, 1.0]** + `recommend_reason`（15–30 字）。

**分数阈值**：
- `backend/core/shared_config.py:117` → `MIN_SCORE_THRESHOLD = 0.7`
- `backend/pipeline/step3_scoring.py::resolve_min_score_threshold()` 优先级：**CLI `--min-score` 覆盖 > 设置页 `settings.json` 的 `min_score_threshold`（热重载，限 0<v≤1）> 代码默认 0.7**。
- 质量下限 `standalone_score >= 0.70` 在 Editorial v2 的提示词中再次显式声明（"冷启动独立可理解度与传播潜力，>= 0.70 才算优质"）。

**筛选逻辑** `backend/pipeline/quality.py::select_clips()`：
```
阈值之上全留（selected_by="threshold"）
不足 min_keep → 按分补齐（selected_by="fallback"）
超过 max_clips → 按分截断
最后按 id（时间序）排序输出
```

**时长档位** `backend/pipeline/quality.py::profile_for(total_sec)`：

| tier | 触发 | min_clip_sec | target_clip_sec | max_clip_sec | topics_hint | min_keep | max_clips |
| :--- | :--- | ---: | :--- | ---: | :--- | ---: | ---: |
| `short` | < 8 min | **10** | 30–90 | 150 | 3–6 | 2 | 6 |
| `medium` | < 30 min | **45** | 60–180 | 300 | 4–10 | 3 | 10 |
| `long` | ≥ 30 min | **90** | 120–360 | 480 | max(6, 6h) – max(12, 14h) | 3 | max(12, 16h) |

附加参数：`snap_window_sec = 3.0`（吸附到最近字幕行的搜索窗口）、`merge_gap_sec = 5.0`、`overlap_merge_ratio = 0.5`。
短视频平台另有覆盖：`backend/pipeline/clip_finder.py::short_video_profile()` → `min_clip_sec=60, target=(90,180), max_clip_sec=300`。

**② 一次成型的窗口参数**（`clip_finder.py`）：
```python
WINDOW_SEC = 60 * 60        # 3600
OVERLAP_SEC = 4 * 60        # 240
WINDOW_CHARS = 70_000       # 一个请求塞进 128K token
DUPLICATE_OVERLAP = 0.5     # 两条候选重叠超过较短者的 50% 视为同一时刻
LOCAL_WINDOW_SEC = 20 * 60  # 本地模型窗口
LOCAL_WINDOW = WindowSize(1200, 80, 12_000, 'local')
_MIN_LOCAL_CHARS = 800
_OLLAMA_PROBE_TIMEOUT_SEC = 1.5
_OLLAMA_COLD_DEFAULT_CTX = 4_096
```

### 2.3 ③ Editorial v2 —— 三层架构

`backend/pipeline/editorial_v2/engine.py::find_editorial_clips()` 是总入口。

```
Layer 1  discourse_index   → DiscourseDocument   （确定性，零模型下载）
Layer 2  narrative_finder  → AlignedCandidate[]  （LLM）
Layer 3  closure_verifier  → EditorialClip[]      （LLM + 确定性）
```

#### Layer 1：确定性声学索引（**纯 CPU，Web 版可直接抄**）

`backend/pipeline/editorial_v2/discourse_index_parts/srt_acoustics.py`

**ffmpeg 解码命令**（整条音频一次解码）：
```
ffmpeg -v error -i <video> -vn -ac 1 -ar 16000 \
       -af "highpass=f=280,lowpass=f=3400" -f s16le -
```
关键常量：
```python
_SAMPLE_RATE = 16_000
_FRAME_MS = 25.0                      # 25 ms 一帧
_FRAME_SAMPLES = 400
_LOCAL_WINDOW_SEC = 30.0              # 局部窗 30 s
_VALLEY_CONTRAST_MIN = 2.1            # 谷值判定对比度门槛
_ACOUSTIC_VALLEY_GAP_SEC = 0.38
_PAUSE_TAG_MIN_SEC = 0.75             # 超过才打 [pXs] 停顿标签
```

**谷值（voice valley）检测算法**（`build_voice_valley_index()`）：
1. 16 kHz 单声道 PCM → 分成 25 ms 帧 → 每帧 voice-band RMS。
2. 30 s 滑窗（步长 = 窗长/2），窗内取 `p12 = percentile(seg,12)`、`p80 = percentile(seg,80)`。
3. `contrast = p80 / max(1e-5, p12)`；若 `contrast >= 2.1` 且 `p80 >= 5e-4` → 该窗存在谷值。
4. 阈值 `threshold = p12 + 0.18 * (p80 - p12)`，窗内 `RMS <= threshold` 的帧标记为谷值。
5. 连续谷值帧 ≥ `min_valley_sec = 0.18` s → 生成一个 `VoiceValley(start, end, floor_rms, contrast_ratio)`。
6. **BGM 底噪检测**：窗内 `p80 >= 0.012` 记为 speech window；若同时 `p12 >= 0.0015` 且 `p12/p80 >= 0.008` 记为 bgm window → `bgm_bed_ratio = bgm/speech`。

**说话人聚类（零下载，6 维声学特征）**（`_extract_6d_acoustic_features()` / `_cluster_acoustic_speakers()`）：
- 特征向量 6 维：`[median_F0, IQR_F0, spectral_centroid, band_120_450Hz, band_450_1800Hz, band_1800_3800Hz]`
- F0：自相关法，搜索区间 `lag ∈ [16000/340, 16000/75]`，浊音判定 `peak >= 0.30`；`_F0_FRAME_LEN=640, _F0_HOP=480, _F0_WINDOW = hanning`
- 聚类：标准化 → **最远点初始化** → 2-means（最多 15 轮）→ **轮廓系数检验，`silhouette < 0.22` 直接放弃说话人标注**（返回空标签）
- 频段掩码：`_F0_LOW_MASK = 120–450 Hz`，`_F0_MID_MASK = 450–1800 Hz`，`_F0_HIGH_MASK = 1800–3800 Hz`

**轮次（turn）划分与角色分类**（`discourse_index_parts/turns_genre.py`）：
- 角色：`question_turn` / `preamble_question_turn` / `substantive_speech_turn` / `intro_outro_monologue` / `backchannel_or_noise`
- 紧凑标签：`Q` / `Q-SETUP` / `ANS` / `INTRO` / `NOISE`（`contracts.TURN_ROLE_TO_TAG`）
- 体裁判定（5 类，确定性）：`interview_qa / panel_debate / monologue_insight / irl_stream / documentary_narrative`

**体裁时长包络** `backend/pipeline/editorial_v2/contracts.py::envelope_for_genre()`：

| genre | sweet_spot_sec | safety_max_sec |
| :--- | :--- | ---: |
| `interview_qa` | 40 – 210 | 480 |
| `panel_debate` | 45 – 240 | 480 |
| `monologue_insight` | 35 – 180 | 480 |
| `irl_stream` | 25 – 120 | **360** |
| `documentary_narrative` | 40 – 210 | 480 |

- `soft_min_sec`：`total < 480 s` → **10.0**，否则 **15.0**（`SHORT_SOURCE_THRESHOLD_SEC = 480.0`）
- `topics_hint`：<480s → (2,5)；<1800s → (4,12)；<5400s → (6,18)；否则 (8,24)
- 铁律（提示词原文）：**"No-Hard-Duration-Scissors"** —— `soft_min` 只过滤碎片，`sweet_spot` 只是偏好，完整 3–5 分钟的故事允许保留到 `safety_max`，绝不拦腰砍断，也绝不把无关话题粘在一起。

#### Layer 2：LLM 叙事候选

提示词：`backend/pipeline/editorial_v2/prompts.py::EDITORIAL_DISCOVERY_PROMPT`（云端 128K 版）+ `COMPACT_EDITORIAL_PROMPT`（本地 4K–16K 版）。

要求 LLM 输出的 JSON 字段：
```json
{"clips":[{"start":0,"end":10,
  "start_quote":"...","end_quote":"...",     // 6–20 词/字，用于消除行号漂移
  "arc_type":"qa_exchange|standalone_thesis|story_anecdote|debate_clash|irl_encounter",
  "thesis":"一句话主旨（中文 15–45 字）",
  "payoff_quote":"片段内最核心的金句原文摘抄（必须出现在 start..end 内）",
  "title":"中文爆款标题（<= 20 字，不夸大不编造）",
  "reason":"推荐理由（15–30 字）",
  "standalone_score":0.85,                    // 0.0–1.0，>= 0.70 才算优质
  "has_substantive_answer":true}]}
```
**红线**：禁选只有主持铺垫无嘉宾回答的片段；禁选纯开场白/片尾；禁在未回答的提问句处结束。

#### Layer 3：闭合校验（LLM + 确定性兜底）

`backend/pipeline/editorial_v2/closure_verifier.py` 阈值表：

| 常量 | 值 | 作用 |
| :--- | ---: | :--- |
| `_VERIFY_BATCH_SIZE` | 4 | 每批校验候选数 |
| `_CTX_BEFORE_SEC` / `_CTX_AFTER_SEC` | 30.0 / 45.0 | 送给 LLM 的上下文窗口 |
| `_MAX_SETUP_BEFORE_ANSWER_SEC` | **15.0** | 主持铺垫最长可接受秒数 |
| `_MAX_QUESTION_ROW_LEAD_SEC` | **18.0** | 问题行领先回答的最大秒数 |
| `_PREAMBLE_RATIO_TRIGGER` | **0.70** | 铺垫占比超过此值触发 shift/reject |
| `_MIN_SUBSTANTIVE_ANSWER_SEC` | **10.0** | 实质回答最短秒数 |
| `_MAX_GAP_TO_FOLLOWING_ANSWER_SEC` | **20.0** | 找不到后续回答的最大间隔 |
| `_HEAD_VALLEY_LEAD_SEC` | 0.08 | 头部吸附谷值提前量 |
| `_TAIL_VALLEY_MAX_PAD_SEC` | 0.26 | 尾部谷值最大填充 |
| `_TAIL_VALLEY_FRAC` | 0.55 | 尾部填充 = min(0.26, 0.55×谷值时长) |
| `_MIN_INNER_VALLEY_SEC` | 0.18 | 内部谷值最短时长 |
| `_DEFAULT_OVERLAP_DROP_RATIO` | 0.35 | 重叠超过 35% 时丢弃其中一条 |

四种裁决动作：`keep_or_polish` / `shift_to_answer` / `rollback_trailing_leak` / `reject`。

### 2.4 ④ **纯规则切片器（Web 版首选）**

`backend/pipeline/local_fallback_slicer.py::slice_locally()` —— **完全不需要任何模型**。

**分段算法** `_segment_rows()`：
```
PAUSE_BOUNDARY_SEC = 1.2

对每个候选切点（时长已 >= min_sec）：
  b_score = pause_bonus          # gap >= 1.2s → 1.6 ; gap >= 0.5s → 0.7 ; 否则 0
         + turn_bonus           # 下一行是轮次起点 → 1.2
         + sent_bonus           # 当前行以句末标点结束 → 0.9
         - dist_penalty         # |dur - target_mid| / target_mid
取 b_score 最大的点作为切点
```

**钩子/爆点正则** `_HOOK_SIGNAL_RE`（原文）：
```python
r'[?？!！]|\d+(?:[%％万亿kKmMbB]|年|倍|个|分钟|小时)'
r'|其实|关键|核心|为什么|但是|然而|真相|秘密|一定|千万|建议|总结'
r'|\b(?:actually|however|secret|key|why|never|always|important|truth|lesson)\b'
```

**打分权重**（核心数字）：
```python
density_ratio = min(2.0, seg_density / median_density)
density_norm = clamp(density_ratio / 1.6, 0, 1)
hook_norm    = min(1.0, hook_hits / 4.0)
energy_norm  = clamp(0.5 + (seg_energy - median_energy) / 12.0, 0, 1)   # ±6 dB 映射到 0..1

raw_score = 0.45*density_norm + 0.30*energy_norm + 0.25*hook_norm     # 有能量数据
raw_score = 0.60*density_norm + 0.40*hook_norm                        # 无能量数据（纯字幕）

final_score = round(0.62 + 0.26 * raw_score, 3)                        # 落在 [0.62, 0.88]
```
**能量数据来源**（ffmpeg，无 numpy 依赖）`_probe_audio_rms_timeline()`：
```python
cmd = [ffmpeg, '-hide_banner', '-nostats', '-vn', '-i', path,
       '-af', 'asetnsamples=48000,astats=metadata=1:reset=1,'
             'ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-',
       '-f', 'null', '-']
# 超时 10 s；解析 pts_time 与 lavfi.astats.Overall.RMS_level，dB 裁剪到 [-60, 0]
```
**语速密度** `_speech_density()`：`(CJK字数 + 英文词数*1.4) / 秒数`。
**条数上限**：`max_clips = max(1, min(int(prof.max_clips or 8), 8))`。
**标题** `_clean_title()`：取前 4 行的首个短句（≥4 字），截断到 **24 字**。

### 2.5 钩子（Hook）相关启发式

`backend/services/studio/hooks.py`：
```python
HOOK_ANGLES = ('contrarian', 'result', 'question')   # 三个角度
_MIN_HIGHLIGHT_SEC = 1.6
_MAX_HIGHLIGHT_SEC = 4.8
_MAX_CANDIDATES = 16
```
- `extract_highlight_candidates()`：把字幕行切成 **1.6–4.8 s 的原子高光候选**，聚合窗口 2.2 s，行间隙容差 0.65 s，quote ≥ 6 字符；候选超过 16 个时**沿时间轴等距采样**（保证末尾的梗也被代表）。
- 前置偏移：`min_clip_offset = min(3.0, total*0.2)`（总时长 ≥10 s 时），否则 `min(2.0, total*0.15)`。
- 标题党前缀过滤 `_CLICKBAIT_PREFIX_RE`：`震惊! / 太炸裂了! / 一定要看! / 千万别错过! / SHOCKING! / MUST WATCH! / WAIT UNTIL THE END!`。

---

## 3. 竖屏重构（Smart Reframe）

### 3.1 人脸检测模型

**OpenCV YuNet ONNX**，仓库内置：
`backend/assets/models/face_detection_yunet_2023mar.onnx`（**232,589 字节**，MIT，`backend/assets/models/face_detection_yunet-LICENSE.txt`）。

> **不是 mediapipe，不是 insightface，不是 OpenCV DNN 之外的东西。**

`backend/services/studio/framing.py`：
```python
PACKAGES = ["opencv-python-headless>=4.10,<5"]
MAX_CV2_MAJOR = 4          # OpenCV 5.0+ 会破坏 PP-HumanSeg ONNX 的 mask 对齐
MODEL = .../assets/models/face_detection_yunet_2023mar.onnx
AUTO_RETRY_COOLDOWN_SECONDS = 30 * 60
```
创建检测器 `framing_parts/detection.py::create_detector()`：
```python
cv2.FaceDetectorYN.create("onnx", model_bytes, b"", (width, height),
                          score_threshold=TRACK_SCORE,   # 0.6
                          nms_threshold=0.3, top_k=50)
```
（用内存字节而非文件路径加载，规避 Windows 非 ASCII 路径的 C++ ANSI 码页问题。）

### 3.2 检测阈值表

`backend/services/studio/framing_parts/detection.py`：

| 常量 | 值 | 含义 |
| :--- | ---: | :--- |
| `CUT_THRESHOLD` | 0.3 | ffmpeg scene 分数阈值 |
| `MIN_SHOT` | 0.4 s | 最短镜头 |
| `MAX_SHOTS` | 120 | 单片最多镜头数（超出等距降采样） |
| `CUT_MARGIN` | 0.3 s | 采样时避开切点帧的边距 |
| `TAIL_SHOT` | 0.15 s | 尾部碎片最小可独立时长 |
| `LONG_SHOT` | 6.0 s | 长镜头判定 |
| `PAIR_GAP` | 0.25 s | 帧对间隔（用 fps=4 的 fps filter 一次解码多帧） |
| `FRAME_WIDTH` | 480 | 抽帧缩放宽度 |
| `MOTION_THRESHOLD` | 4.0 | 嘴部运动判定阈值（谁是说话人） |
| `MIN_FACE` | 0.035 | 人脸框最小占比 |
| `NOSE_OUTSIDE` / `NOSE_OPEN` | 0.09 / 0.13 | 鼻子在眼距外的比例 → 判定非正面 |
| `OPEN_EYE` | 0.30 | 睁眼比例 |
| `FRONTAL_EYE_MIN` | 0.15 | 正面判定：眼距不塌缩 |
| `MIN_SCORE` | 0.72 | 认定为"主体人脸"的分数 |
| `TRACK_SCORE` | 0.6 | 跟踪用检测阈值 |
| `WIDE_SCORE` | 0.45 | 远景人脸阈值 |
| `PERSON_MIN` | 0.02 | 人体框最小占比 |
| `SAMPLE_INTERVAL` | 1.0 s | 每个镜头的采样间隔 |
| `DISSOLVE_STEP` / `DISSOLVE_WINDOW` / `DISSOLVE_DRIFT` | 0.25 / 1.0 / 0.22 | 叠化检测 |
| `MAX_FACE` | 0.55 | 单张脸最大占比 |
| `EDGE_FACE` | 0.22 | 贴边脸判定 |

### 3.3 「按镜头工作」而非「按时钟工作」

`framing_parts/detection.py::detect_cuts()` = 硬切 + 叠化：

**硬切**（ffmpeg scene score）：
```
ffmpeg -v info -nostats -ss {start} -t {len} -i <video> -an \
       -vf "scale=320:-2,select='gt(scene,0.3)',showinfo" -f null -
```
从 stderr 解析 `pts_time:`。

**叠化**（`_dissolve_cuts()`）：以 `fps=4`、96×54 灰度帧流解码，算逐帧平均绝对差 `_pixel_distance`。
判定叠化需同时满足：窗口内（≤1.0 s）首尾帧差 ≥ **0.22**；**没有任何单步** ≥ 0.22（否则算硬切）；**至少 2 步** ≥ 0.05。

### 3.4 说话人切换跟随主体

`backend/services/studio/framing_parts/speaker_tracking.py`：

```python
PAN_EASE = 0.45       # 平移缓动时长（秒）
REVERSAL_GAP = 0.8
CLUSTER_RADIUS = 0.18 # 同一说话人的横向位置聚类半径
MIN_SEGMENT = 1.2     # 最短稳定段
```

**说话人 cue 抽取** `cues_from_entries()`：
1. 方括号标签 `[Speaker]` **永远优先**；
2. `Name:` 形式 —— 只有当**同一个名字至少标注 2 条 cue** 才认（避免一个 `Guest:` 就把整个转写稿改名）；
3. 否则 `>>` 标记 = 新轮次，交替 `speaker_a / speaker_b`；
4. **都没有 → 留空**，此时竖屏跟随"正面说话的脸"而不是绑定某个人。

**每帧投票** `_vote_x()`：
```
1 个正面人脸            → 用它
恰好 1 张嘴在动(≥4.0)  → 用它
≥2 张嘴在动            → 用动得最明显的（且 motion ≥ 次名的 1.5×）
否则                    → 返回 None（该帧不投票）
```

**绑定** `bind_speakers()`：每个说话人的横向位置取中位数；后续投票若偏离中位数 > `CLUSTER_RADIUS(0.18)` 则丢弃（"更响的听众抢不走绑定"）。

**稳定化** `segment_track()`（`geometry.py`）：
```python
MIN_HOLD = 2      # 需要连续 2 个采样点（约 2 秒）位置确实变了才移动窗口
MIN_JUMP = 0.12   # 位置变化幅度门槛
```
移动时取 pending 采样的**中位数**，避免一来一回甩镜头。

**贴边人脸修正** `crop_x_for_subject()`：若人脸框贴到画面边缘（`_EDGE_TOUCH = 0.02`），窗口向内平移约一个脸宽（上限 = 窗口宽的一半）；两侧都贴边或脸比窗口还宽 → 退回居中。

### 3.5 **无人物时的兜底**

`backend/services/studio/framing_parts/pipeline.py::auto_frame()` 注释原文：
> "Scenes get a track only when somebody is visible somewhere in the draft; **a clip with no people at all (gameplay, screen recording) keeps the layout the user chose untouched.**"

即：
- **全局无人物**（游戏录屏、PPT、录屏）→ **完全不动布局**，沿用用户选择的 `blur` / `fit`。
- `export_framing_track()` 的 `fallback_cx` 默认 **0.5**（中心裁切），`crop_x` 可被 draft 覆盖。
- `draft.layout == 'fit'` → mode = `"fit"`，整幅缩放 + 模糊背景垫底（`geometry.fit_spans()` / `layout_filter()`）。

### 3.6 渲染表达式

`framing_parts/geometry.py::crop_expression()` —— 逐点嵌套的 ffmpeg 表达式：
```
if(lt(t,17.5), if(lt(t,10.0),0.3,0.8), 0.3)
```
带缓动的点：
```
if(lt(t,{start}),{prev},
   if(lt(t,{start+ease}), ({prev}+({delta})*(t-{start})/{ease}), {x}))
```
`on_cut_frames()`：把每个轨点起点 **提前 0.006 s**（`CUT_EDGE`），保证切点帧上还是旧构图。

实际滤镜链 `layout_filter()`：
```
scale=W:H:force_original_aspect_ratio=increase,
crop=W:H:x='(iw-ow)*<expr>':y=(ih-oh)/2, setsar=1
```
`fit` 模式叠加：
```
[0:v]split=3[c][bg][fg];
[c]<cropped>[cropped];
[bg]<blurred_backdrop(w,h)>[bg2];
[fg]scale=W:H:force_original_aspect_ratio=decrease[fg2];
[bg2][fg2]overlay=(W-w)/2:(H-h)/2[fitted];
[cropped][fitted]overlay=0:0:enable='between(t,a,b)'[base]
```

---

## 4. 字幕

### 4.1 ASR 引擎

| 引擎 | 实现 | 位置 |
| :--- | :--- | :--- |
| **faster-whisper**（本地，默认） | CTranslate2，不依赖 PyTorch | `backend/utils/speech_parts/whisper_engine.py` |
| **SenseVoice**（本地，中文更强） | FunASR `SenseVoiceSmall` | `backend/services/sensevoice_runtime.py` |
| 云端 | openai / dashscope / diarized 三种适配器 | `backend/services/cloud_transcription.py`、`backend/core/asr_model_catalog.py` |

**本地 faster-whisper 模型清单**（`backend/presets/asr_catalog.json::local_models`）：

| model_id | repo_id |
| :--- | :--- |
| `tiny` | `Systran/faster-whisper-tiny` |
| `base` | `Systran/faster-whisper-base`（默认） |
| `small` | `Systran/faster-whisper-small` |
| `medium` | `Systran/faster-whisper-medium` |
| `large-v3-turbo` | `mobiuslabsgmbh/faster-whisper-large-v3-turbo` |
| `large-v3` | `Systran/faster-whisper-large-v3` |

**推理参数**：
```python
# backend/utils/speech_parts/types_and_audio.py::resolve_local_whisper_backend()
device = os.getenv("AUTOCLIP_WHISPER_DEVICE", "cpu")
cpu       → ("cpu", "int8")
cuda      → ("cuda", "float16")
auto      → ("auto", "default")

# backend/utils/speech_parts/whisper_engine.py
WhisperModel(model, device=..., compute_type=..., download_root=models_dir,
             cpu_threads=recommended_whisper_cpu_threads(), num_workers=1)

transcribe_kwargs = {
    "language": language,
    "vad_filter": True,        # 失败时降级为 False 重试
    "word_timestamps": True,    # ← 卡拉OK 字幕的词级时间戳来源
}
if language == "zh":
    transcribe_kwargs["initial_prompt"] = SIMPLIFIED_ZH_INITIAL_PROMPT
```

**云端 ASR 模型**（同一份 catalog）：
- `openai`: `whisper-1`（openai 适配器）、`gpt-4o-transcribe-diarize`（diarized 适配器，支持时间戳 + 说话人）；`gpt-4o-transcribe` / `gpt-4o-mini-transcribe` **明确 unsupported**（无时间戳）
- `dashscope`: `qwen3-asr-flash`、`qwen-audio-3.0/3.1-asr-flash`、`fun-asr-flash-2026-06-15`、`qwen3-asr-flash-filetrans`、`fun-asr`、`paraformer-v2`（后者需公网音频地址，未接入）
- `siliconflow`: `FunAudioLLM/SenseVoiceSmall`
- `glm`: `glm-asr-2512`（无适配器，未接入）

### 4.2 分句 / 断行（纯规则）

`backend/services/studio/caption_layout.py` —— 保证**任何输出帧都不超过两行**：

- **宽度模型**：全角字符（汉字/假名/谚文/全角标点）= **1.0**，拉丁 = **0.55**，组合记号 = 0。
- **分句**：`CLAUSE` 正则按 `，。！？!?；;、,：:،؛؟۔` 切子句，数字内逗号不切（`1,000,000` / `10:30` / `16:9`）。
- **超长子句再切** `_cut()`：优先在自然接缝切 —— 空格（rank 5）> `的了着过地得们吗呢吧啊` 之后 / `和与及在把被就而但又还也都让对从向为` 之前（rank 1）> CJK-CJK 之间（rank 3）；`rank` 越小越优先，同 rank 取填满更多的那个。
- **禁则（避头尾）**：`NO_LINE_START`（`，。！？、；：,.!?;:」』）)]}` 等不能行首）、`NO_LINE_END`（`「『（([【` 等不能行尾）；日语小假名/长音符/叠字符不换行；阿拉伯语带 diacritics 需整词。
- **孤字/功能词保护**：英文与阿拉伯语的功能词集合（`a/an/the/of/to/and/or/in/on/for/at/by/as/from` + 阿语集合）不落行尾。
- **屏幕上屏**：`split_screens()` 把行两两配对，用 ASS 硬换行 `\N` 连接 → 每屏最多 2 行。
- **填充词清理** `_FILLER`：`(?i)(?<![A-Za-z])(?:uh+|um+|erm)(?![A-Za-z])`。
- **角色前缀剥离** `strip_speaker_prefix()`：去掉行首的 `主持人：/嘉宾：/采访者：/记者：/host:/interviewer:/guest:` 等。

### 4.3 字幕样式预设

`backend/services/studio/caption_appearance.py` —— **4 个轴渐进披露**：

```python
CaptionFontPreset    = "default" | "sans" | "serif" | "rounded"
CaptionSizePreset    = "small" | "medium" | "large"
CaptionColorPreset   = "classic_white" | "cinema_yellow" | "high_contrast" | "warm_gold"
CaptionPositionPreset= "upper" | "bottom" | "lower"
```

| 轴 | 取值 → 具体参数 |
| :--- | :--- |
| font | default=继承；sans=`Noto Sans CJK SC`；serif=`Noto Serif CJK SC`；rounded=`PingFang SC` |
| size | small=**0.86×**，medium=**1.0×**，large=**1.16×** |
| color | classic_white：primary `&H00FFFFFF` / outline `&H00000000` / back `&H80000000` / border **1**<br>cinema_yellow：primary `&H004CE0FF`(#FFE04C) / outline 黑 / border 1<br>high_contrast：primary 白 / outline `&H20101012` / back `&H20101012` / border **3**（不透明底框）<br>warm_gold：primary `&H0066D2FF`(#FFD266) / outline `&H000A141E` / border 1 |
| position | upper = **−0.10**（−140 px）；bottom = **0**；lower = **+0.045**（+72 px） |

> ASS 颜色是 `&HAABBGGRR`（BGR 顺序）。

### 4.4 逐词高亮 / 卡拉OK

**不是 `\k` 标签**，而是「**每个词生成一条 Dialogue，当前词用 `\c{accent}` 变色**」。

`backend/services/studio/packaging_render.py`（约 460–505 行）：
```python
non_karaoke_langs = ('zh', 'zh-Hant', 'ja', 'ko', 'fa', 'ar', 'hi', 'th')
if style == 'boxed' or packaging.audience_language in non_karaoke_langs:
    # 静态字幕 + 高亮词染色（\c{accent}）
else:
    # 英文等：逐词上屏 + 弹跳
    for chunk in _chunks(words):
        for j, (w0, _, _) in enumerate(chunk):
            for k, (token, _, _) in enumerate(display_chunk):
                active = k == j or token.strip('.,?!;:').lower() in highlights
                parts.append(f'{{\\c{accent}}}{_esc(token)}{{\\c{WHITE}}}' if active else _esc(token))
            stop = chunk[j+1][0] if j+1 < len(chunk) else chunk_end
            pop = '{\\fscx86\\fscy86\\t(0,110,\\fscx100\\fscy100)}' if j == 0 else ''
            add_caption(2, w0, stop, 'Words', f'{{\\an2\\fs{size}\\pos({cx},{words_y})}}{pop}' + ' '.join(parts))
```
- `Words` 样式字号：竖屏 **82 px**，横屏 **64 px**；`words_y` 竖屏 **1400**、横屏 `height*0.89`。
- 首词有 86%→100% 的缩放弹跳（110 ms）。
- **CJK 不做逐词**，只对"高亮词"染色（因为中文分词没有天然词边界）。

其他字幕模式：`cinematic`（`Cine`/`CineGlow` 双层 + `\blur8\alpha&H70&`，每次 2–5 词一组）、`classic`（`\fad(60,60)`）、`spotlight`（`\move(...)\fad(120,60)`）。

---

## 5. 封面生成

### 5.1 三条路径

| 路径 | 实现 | 依赖 |
| :--- | :--- | :--- |
| A. VLM 选帧 + 排版 | `backend/services/cover.py::generate_cover()` + `backend/services/cover_planner.py` | 多模态模型（可选） |
| B. **本地排版封面** | `backend/services/studio/cover_design.py`（PIL） | **纯 CPU** |
| C. 视频截帧兜底 | `COVER_FRAME_FALLBACK = "已用视频截帧作为封面"` | 纯 CPU |

降级链（`backend/services/cover.py`）：
```python
COVER_IMAGE_FALLBACK = "生图失败，已改成本地排版或截帧"
COVER_TITLE_FALLBACK  = "生图标题校对未通过，已改成本地排版"
COVER_FRAME_FALLBACK  = "已用视频截帧作为封面"
```

### 5.2 尺寸规格

`backend/services/cover.py::PLATFORMS`（生图用）与 `backend/services/platform_strategy.py::cover_size`（排版用）：

| 平台 | cover_size（排版输出） | 生图 model_w×model_h |
| :--- | :--- | :--- |
| douyin / wechat_channels / kuaishou / tiktok / instagram_reels / youtube_shorts / threads / bluesky | **1080 × 1920** | 720 × 1280 |
| **xiaohongshu** | **1080 × 1440**（3:4，不是 9:16！） | — |
| **bilibili** | **1146 × 717** | 1280 × 720 |
| youtube_long / x / linkedin | 1280 × 720 | — |
| 默认（未登记） | 1280×720（横源）或 1080×1920（竖源） | — |

`cover_design.py::size_for(strategy_id, source_w, source_h)`：
```python
if strategy_id in SIZES: return SIZES[strategy_id]
return (1280, 720) if source_w >= source_h else (1080, 1920)
```

### 5.3 封面排版实现（纯 CPU，PIL）

`backend/services/studio/cover_design.py`：
- 字体：`FONT = backend/assets/fonts/NotoSansSC-Medium.ttf`（**10,589,080 字节**），仓库内置字体清单：
  `NotoSansSC-Medium.ttf`(10.6MB) / `NotoSansSC-Regular.ttf`(17.8MB) / `NotoSerifSC-Regular.ttf`(25.1MB) / `ZCOOLQingKeHuangYou-Regular.ttf`(8.3MB) / `Anton-Regular.ttf` / `BarlowCondensed-Black.ttf` / `Montserrat.ttf` / `Poppins-Bold.ttf` / `Poppins-ExtraBold.ttf` / `PressStart2P-Regular.ttf`
- 系统字体 fallback 路径：`/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc` 等。
- `missing_glyphs(font, text)`：比较 `.notdef` 字形（`\U0010ffff` 的 mask），避免缺字方框。
- 绘制：`Image.new('RGBA', (width,height), (0,0,0,0))` + `ImageDraw` + `textbbox` 排版。
- 裁切：`_crop(source, width, height, crop_centre)`。

### 5.4 VLM 选帧提示词

`backend/services/cover_planner.py::TASK`：
> "你是这一条视频的封面编辑。观看编号照片，结合时间对应的原话、目标平台和画幅，决定谁或什么承载标题。"

流程：抽 6 张候选帧 → 连同字幕上下文送给 VLM（多模态）→ 返回 `{frame_index, direction{lines, emphasis}}`。
校验 `_evaluate_direction()`：标题必须**逐字**出现在 direction.lines 里（防止模型编造标题），否则判失败并降级。
无 token 预算用 quick_screening 的 1000 上限；明确不复用（6 张候选帧需要更多）。

### 5.5 简单截帧兜底

`backend/utils/thumbnail_generator.py::_get_optimal_thumbnail_time()`：
```python
if duration < 30:    optimal_time = duration * 0.5
elif duration < 300: optimal_time = duration * 0.1
else:                optimal_time = duration * 0.05
```
命令：`-vframes 1 -vf scale=W:H:force_original_aspect_ratio=decrease,pad=W:H:...`。

---

## 6. 发布文案生成

`backend/services/studio/post_copy.py` —— **一个 prompt 出全部平台的文案**。

### 6.1 平台规则表 `RULES`（`PostRules(language, title_max, description_max, tags, style)`）

| 平台 | 语言 | 标题上限 | 描述上限 | 话题数 | 风格要求 |
| :--- | :--- | ---: | ---: | :--- | :--- |
| **douyin** | zh | **30** | 300 | 3–5 | 标题像钩子，口语、有冲突或悬念；描述一两句补充看点，结尾抛问题引导评论 |
| **xiaohongshu** | zh | **20** | 600 | 5–8 | 标题像笔记标题，有获得感；描述分 2–4 小段写要点与个人感受，可少量 emoji |
| **wechat_channels** | zh | **30** | 300 | 3–5 | 像朋友圈能转发的一句判断，稳重有信息量；自然引导点赞转发 |
| **kuaishou** | zh | **30** | 300 | 3–5 | 接地气、直接抛结论或反差；结尾口语问句引发讨论 |
| **bilibili** | zh | **80** | 250 | 5–10 | 信息完整、可带人物与核心观点；描述交代出处与看点，克制不浮夸 |
| tiktok | en | 100 | 300 | 3–5 | punchy hook as the title, one-line caption, casual tone |
| instagram_reels | en | 100 | 400 | 5–10 | hook line + short caption with one takeaway |
| youtube_shorts | en | 100 | 300 | 3–5 | clear searchable title, short description naming the guest and topic |
| youtube_long | en | 100 | 800 | 5–10 | descriptive searchable title; description credits the source |
| x | en | 100 | **240** | 2–4 | sharp one-line takeaway; body under 240 chars |
| linkedin | en | 100 | 600 | 3–5 | clear professional insight; 2-3 short paragraphs |
| threads | en | 100 | 350 | 3–5 | conversational opening line; candid caption inviting replies |
| bluesky | en | 100 | **240** | 2–4 | direct, thoughtful hook; under 240 chars without clickbait |
| original | zh | 60 | 300 | 3–5 | 标题概括核心观点，描述交代出处 |

- `TAG_CHARS = 20`（单个话题词截断长度）
- `POST_COPY_BUDGET_SEC = 120`（LLM 调用超时）
- 标题硬上限来自平台上传表单（小红书 20、B 站 80、YouTube 100）；描述长度和话题数是**编辑口味**，不是平台限制。

### 6.2 Prompt（原文要点）

`post_copy.py::PROMPT`：
> "你是短视频运营编辑。根据这段视频的字幕 lines 与参考标题 title_hint，为 platforms 里的每个平台写发布文案。rules 给出每个平台的语言、标题字数上限、描述字数上限、话题数量与风格。
> 要求：**忠于原文，不编造事实和数据，不夸大**；标题与描述用该平台要求的语言；tags 是不带 # 的话题词，具体到人物、领域或观点，不要「干货」「必看」这类泛词；source 是已知素材出处（节目或频道名）。
> source 为空时不写出处、节目名、频道名，不用空括号占位，也不根据人物或话题猜测；人物身份和经历只用 lines 中明确给出的事实，不根据 title_hint 补充身份。
> 只返回 JSON：`{"posts":{"平台id":{"title":"...","description":"...","tags":["..."]}}}`"

### 6.3 反幻觉校验（值得抄）

`_tags(raw, rules, evidence=...)`：
- 话题词必须是**字幕里逐字出现过的词**（`literal not in evidence` → 丢弃）；
- CJK 话题词额外严格；不允许 LLM 凭空造人名/公司名。
- `_fit(text, limit)`：超长时优先在 `。！？!?.；;，, ` 处切（若切点 ≥ limit 的 60%），否则硬切。

### 6.4 标题生成

- 经典路径：`backend/pipeline/step4_title.py` + `backend/prompt/标题生成.txt`
- Editorial v2：LLM 直接在发现阶段输出 `title`（≤20 字，中文）+ `thesis`（15–45 字）+ `reason`（15–30 字）
- 兜底：`local_fallback_slicer._clean_title()`（首个短句，截 24 字）

---

## 7. 平台预设总表

### 7.1 `backend/services/platform_strategy.py::_STRATEGIES`（14 个平台）

> 源码注释（实测日期 2026-12）："Hard limits checked 2026-12: Douyin uploads up to ~15 min, WeChat Channels up to 1h, Kuaishou up to 57 min, TikTok up to 60 min, Reels up to 20 min (<=3 min recommended), YouTube Shorts 3 min (180s), X free tier 140s, Threads 5 min (300s), Bluesky 3 min (180s), LinkedIn up to 15 min."

| id | label | transport | 画幅 | layout | duration_policy | min_rec | max(hard) | rec_max | subtitle_style | title_style | title_motion | cover_aspect | cover_size | template | audience |
| :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **douyin** | 抖音 9:16 | download_only | 1080×1920 | blur | short | 15 | — | **90** | accent | comic | ✅ | portrait | 1080×1920 | interview_zh | zh |
| **xiaohongshu** | 小红书 9:16 | download_only | 1080×1920 | blur | short | **20** | — | **90** | box | card | ✅ | portrait | **1080×1440** | interview_zh | zh |
| **wechat_channels** | 微信视频号 9:16 | download_only | 1080×1920 | blur | short | 15 | — | **90** | accent | card | ✅ | portrait | 1080×1920 | interview_zh | zh |
| **kuaishou** | 快手 9:16 | download_only | 1080×1920 | blur | short | 15 | — | **90** | accent | comic | ✅ | portrait | 1080×1920 | interview_zh | zh |
| **bilibili** | B站横屏 | bilibili_direct | 1920×1080 | fit | adaptive | **180** | — | — | clean | editorial | ❌ | landscape | **1146×717** | landscape | zh |
| **tiktok** | TikTok 9:16 | upload_post | 1080×1920 | **crop** | short | 15 | — | **90** | bold | comic | ✅ | portrait | 1080×1920 | podcast_en | en |
| **instagram_reels** | IG Reels 9:16 | upload_post | 1080×1920 | **crop** | short | 15 | — | **180** | bold | card | ✅ | portrait | 1080×1920 | podcast_en | en |
| **youtube_shorts** | Shorts 9:16 | upload_post | 1080×1920 | **crop** | short | 15 | **180** | **60** | bold | card | ✅ | portrait | 1080×1920 | podcast_en | en |
| **youtube_long** | YouTube 横屏 | upload_post | 1920×1080 | fit | long | **180** | — | — | clean | editorial | ❌ | landscape | 1280×720 | landscape | en |
| **x** | X 16:9 | upload_post | 1920×1080 | fit | short | 15 | **140** | **90** | bold | editorial | ❌ | landscape | 1280×720 | landscape | en |
| **linkedin** | LinkedIn 16:9 | upload_post | 1920×1080 | fit | adaptive | **30** | — | **180** | clean | editorial | ❌ | landscape | 1280×720 | landscape | en |
| **threads** | Threads 9:16 | upload_post | 1080×1920 | crop | short | 15 | **300** | **90** | bold | card | ✅ | portrait | 1080×1920 | podcast_en | en |
| **bluesky** | Bluesky 9:16 | upload_post | 1080×1920 | crop | short | 15 | **180** | **90** | bold | card | ✅ | portrait | 1080×1920 | podcast_en | en |
| **original** | 原画重编码 | download_only | 原生 | none | adaptive | — | — | — | clean | plain | ❌ | original | — | none | zh |

- `loudness_target`：**所有平台统一 `(-14.0, 1.0, -1.0)`**（`PlatformStrategy.loudness_target` 默认值）。
- 别名映射 `_ALIASES`：`xhs`→xiaohongshu、`wechat`/`shipinhao`/`channels`→wechat_channels、`ks`→kuaishou、`reels`/`instagram`→instagram_reels、`shorts`→youtube_shorts、`bsky`→bluesky、`twitter`→x。

### 7.2 码率 / 分辨率

| 项 | 值 | 位置 |
| :--- | :--- | :--- |
| 通用码率 | `max(1.5 Mbps, W*H*fps*0.13)` → 1080×1920@30 ≈ **8.08 Mbps** | `video_encoder.py::_bitrate()` |
| VBR 参数 | `-b:v {rate} -maxrate {rate*1.5} -bufsize {rate*2}` | 同上 |
| 街头/访谈打包 | 固定 **2 Mbps**（ABR 封顶，maxrate == b:v） | `STREET_INTERVIEW_BITRATE` |
| 软件编码 | `libx264 -preset veryfast -crf 20 -pix_fmt yuv420p` | 同上 |
| 硬件编码 | videotoolbox / nvenc(`-cq 21`) / qsv(`-global_quality 21`, nv12) / amf | 同上 |
| 兜底重编码 | `libx264 -preset veryfast -crf 23 -pix_fmt yuv420p` | `render_parts/encoder.py` |
| 音频 | `-c:a aac -b:a 160k -ar 48000 -ac 2` | 同上 |
| 帧率 | `DEFAULT_FPS`；源 fps ≥55 → 60；否则取最接近 24/25/30 的标准帧率 | `video_encoder.py` |

### 7.3 安全区与字幕位置（竖屏画布 1080×1920）

模板定义在 `backend/assets/templates/{street,editorial,news,cinema}/template.yaml`：

| 模板 | font_px | inset_px | source_limit | paging_mode | hook top | subtitle top | safe_area | head_zone |
| :--- | ---: | ---: | ---: | :--- | ---: | ---: | :--- | :--- |
| **street**（街头快剪） | **64** | **30** | 42 | sentence | **1812** | **1318** | xiaohongshu | [0, 1290] |
| **editorial**（杂志风） | **52** | **60** | 34 | grouped_screen（screen_chars **8**, screen_sec **2.6**, hold_slack **2**） | **1110** | **1560** | xiaohongshu | [280, 820] |
| **news**（新闻） | **42** | **72** | 34 | phrase | **220** | **1556** | douyin | [240, 900] |
| **cinema**（电影） | **40** | **80** | 34 | phrase | **160** | **1668** | douyin | [220, 980] |

补充：
- 共享样式表 `backend/assets/templates/_shared/ac-motion-kit.css`：`.ac-mk-caption { position:absolute; left:56px; width:968px; bottom:190px; }`
  → **左右各留 56 px，底部留 190 px**（1080 宽画布）。
- `overlay_fill.py`：`_CANVAS = 1080`；`caption_line_limit(template, safe_area) = (1080 - 2*inset_px) // font_px`
  → street 行容量 = (1080−60)//64 = **15 全角字**；editorial = (1080−120)//52 = **18**；news = (1080−144)//42 = **22**；cinema = (1080−160)//40 = **23**。
- 字幕样式位置预设（额外偏移）：upper −140 px / bottom 0 / lower +72 px。
- 双语模式下原文行位置：竖屏 1442（横屏 `height*0.88`）。

### 7.4 各平台字幕位置的差异（实际代码路径）

| 场景 | 字幕 Y | 字号 |
| :--- | ---: | ---: |
| 竖屏 · 非 boxed（逐词卡拉OK） | **1400** | 82 |
| 竖屏 · boxed / cinematic | **1420** | 58 / 64 |
| 竖屏 · cinematic 双语 | 1320（原文 1344） | 64 |
| 横屏 · 非 boxed | `height*0.89`（双语时 0.86） | 64 |
| 横屏 · boxed / cinematic | `height*0.89` | 50 / 56 |

**平台 → 字幕样式的映射**（`subtitle_style` 字段）：`clean`（bilibili/youtube_long/linkedin/original）· `bold`（tiktok/reels/shorts/x/threads/bluesky）· `box`（xiaohongshu）· `accent`（douyin/wechat_channels/kuaishou）。

---

## 8. MCP 工具（给 AI Agent 的接口粒度）

`backend/mcp_server.py`（stdio，`mcp` SDK 1.x/2.x 兼容）+ `backend/mcp_server_parts/{quick_and_jobs,publish_and_v2,prompts}.py`。

### 8.1 核心工具 `register_core_tools()`

| 工具 | 参数 | 返回要点 |
| :--- | :--- | :--- |
| `get_version` | — | `{"version": ...}` |
| **`prepare_media`** | `source: str`, `name=None`, `srt_path=None`, `browser=None`（chrome/edge/firefox/safari）, `transcribe=True`, `extract_keyframes=False` | `project_id / video_path / srt_path / transcription_engine / duration_sec / width / height / cue_count / transcript_preview(≤120) / transcript_truncated / keyframes / llm_calls:0` |
| **`render_from_plan`** | `project_id: str`, `clips: List[Dict]`, `platforms=None`, `template=None`, `subtitles=True`, `brand_outro=False`, `export_kits=True`, `portrait_layout="auto"` | 每平台视频/封面/文案路径 + ZIP 发布包；`llm_calls:0` |
| `list_recordings` | `directory=None`, `limit=10`（上限 50）, `since_hours=None` | `[{name, path, size_mb, modified_at, age_hours}]` |
| `start_quick_output` | `source`, `platforms=None`, `name=None`, `srt_path=None`, `instruction=""`, `browser=None`, `portrait_style="auto"`, `template=None`, `goal="auto"`(auto/content/highlight/promo), `replay_source=None`(obs/twitch_file), `max_clips=None`(1–20), `start_sec=None`, `end_sec=None`, `portrait_layout="auto"` | 立即返回 `project_id` + 进度字段 |
| `get_quick_output_status` | `project_id`, `export_kits=False` | `status / progress / stage / eta / poll_after_sec` + 各平台产物 |
| `clip_video` | `video_path`, `ctx`, `srt_path=None`, `name=None`, `category="default"`, `min_score=None`, `provider=None`, `model=None`, `base_url=None` | 同步，带 `ctx.report_progress` |
| `start_clip_job` | 同上（异步版） | `{project_id, hint:"用 get_job_status 轮询"}` |
| `get_job_status` | `project_id` | 进度 / stage / eta |
| `get_project` | `project_id` | 切片列表（标题/时间/评分/文件）+ 合集 + 输出目录 |
| `list_projects` | `limit=20` | 最近项目 |
| `list_providers` | — | `{current, cloud:[12家], local_presets:[ollama/lmstudio]}` |

### 8.2 发布工具 `register_publish_tools()`

| 工具 | 参数 |
| :--- | :--- |
| `export_clip` | `project_id`, `clip_id`, `preset="douyin"`, `subtitles=True`, `title_card=True` |
| `publish_clip` | `project_id`, `clip_id`, `platforms: List[str]`, `user=None`, `preset=None`, `title=None`, `description=None`, `subtitles=True`, `title_card=True`, `scheduled_date=None`, `timezone=None`, `extra=None`, `tid=21`, `visibility="private"` |
| `publish_bilibili` | 同上（B 站直发） |
| `get_publish_status` | `request_id`, `project_id=None` |
| `list_publish_profiles` | — |
| `check_environment` | — |

### 8.3 v2 门控工具 `_V2_SPECS`（需 `mcp_v2_tools` 开关）

- `cancel_job(project_id)` —— 取消进行中的任务，停掉它的 ffmpeg（**不删已产出文件**）
- `list_styles()` —— 返回 `editorial / street / news / cinema / classic`

### 8.4 Prompt 预设 `register_prompts()`

`clip_obs_gaming_highlights` / `clip_podcast_to_shorts` / `clip_zero_api_key` / `clone_viral_style` / `batch_repurpose_folder`

### 8.5 **值得直接抄的三点**

1. **零 LLM 双段协议**：`prepare_media`（转写+抽帧，0 LLM）→ **宿主 Agent 自己读 `transcript_preview` 选高光** → `render_from_plan`（渲染，0 LLM）。
   MCP server 的 `INSTRUCTIONS` 里写得很清楚：
   > "如果未配置 AUTOCLIP_API_KEY 且桌面端也没有配模型，直接走两步零模型调用链路：1) 调用 prepare_media(source=...) 获取 project_id 与本地转写字幕 transcript_preview / srt_path（0 LLM 调用）；2) 由你（当前宿主 Agent）自行阅读字幕选出高光片段、标题与发布文案；3) 调用 render_from_plan(project_id=..., clips=[...], platforms=[...], template=...) 本地渲染成片、封面与发布包（0 LLM 调用）。"

2. **统一返回形状**：`{"ok": bool, "error_code": "invalid_input"|"disabled"|"failed"|"unknown"|"interrupted", "error": str, ...}`。
3. **进度轮询形状**：`backend/services/mcp_jobs.py::progress_fields()` → `status / progress / stage / eta / poll_after_sec`；**查不到 = `unknown`，进程不在 = `interrupted`，绝不把查不到的项目报成 completed**。

### 8.6 `render_from_plan` 的 plan 契约

`backend/services/zero_key_pipeline.py`：

```python
class ExternalSceneSpec:   # 一个场景（可多段拼接）
    start: float >= 0 ; end: float > 0 ; label: str <= 120
    # 校验：end - start >= 0.5 秒

class ExternalClipSpec:
    id: str|None (^[a-zA-Z0-9_-]{1,64}$)
    title: str (1..200)
    start: float|None ; end: float|None
    scenes: List[ExternalSceneSpec]|None   # max 30
    hook: str <= 120 ; cover_title: str <= 120 ; caption: str <= 2000
    tags: List[str] <= 20
    # 没给 scenes 就用 start/end 造一个

class ExternalRenderPlan:
    clips: List[ExternalClipSpec] (1..20)
    platforms: List[str] (1..16)
    template: str|None <= 80
    subtitles: bool = True ; brand_outro: bool = False
    portrait_layout: "auto"|"crop"|"blur" = "auto"
```
**硬校验**：切片起点不能超过素材总长；终点不能超过 `duration + 0.5`。

---

## 9. 本地化 / 离线

### 9.1 LLM 本地接入（Ollama / LM Studio）

`backend/core/local_presets.py` + `backend/core/llm_providers_parts/openai_compat.py`（OpenAI 兼容协议）。

**上下文长度探测**（`backend/pipeline/clip_finder.py`）：
```python
_OLLAMA_PROBE_TIMEOUT_SEC = 1.5
_OLLAMA_COLD_DEFAULT_CTX = 4_096          # 冷启动默认 4096
_parse_ollama_num_ctx(parameters)         # 解析 ollama ps 输出里的 num_ctx
_parse_ollama_model_info_ctx(model_info)  # 解析 *.context_length
_lmstudio_context_length(base_url, target)
```
探测结果直接决定切窗大小：
```python
CLOUD_WINDOW = WindowSize(3600, 240, 70_000, 'cloud')
LOCAL_WINDOW = WindowSize(1200, 80, 12_000, 'local')   # 20 分钟 / 12K 字符 ≈ 8K token
_MIN_LOCAL_CHARS = 800
```
源码注释：
> "Local servers often default to a 4–8K context (Ollama num_ctx, LM Studio context length) and silently drop the start of a longer prompt. ~12K characters is ~8K tokens of transcript, which with the instructions and the answer fits a 16K context; **the UI asks local users for >= 16384**."

### 9.2 本地 ASR 体量

| 组件 | 体量 / 版本 |
| :--- | :--- |
| faster-whisper 运行时 | `faster-whisper==1.2.1` + ctranslate2 + onnxruntime + av + huggingface_hub；源码注释："**运行时 ~200-400MB**，比官方 whisper 快数倍，跨平台" |
| 模型缓存 | `<data_dir>/whisper-models`（通过 `HF_HOME` 收口），安装目录 `<data_dir>/whisper-runtime` |
| 模型下载源 | `MODEL_SOURCES = ("auto", "huggingface", "hf-mirror", "modelscope")`（ModelScope 直下，`_MODELSCOPE_CHUNK_BYTES = 256KB`） |
| SenseVoice 包 | `funasr==1.3.14`, `torch==2.8.0`（非 darwin 加 `+cpu`）, `torchaudio==2.8.0`, `setuptools==80.9.0`, `huggingface-hub<1`, `transformers==4.57.6`, `numpy<3`, `editdistance==0.8.1` |
| SenseVoice 模型 | `SenseVoiceSmall`，需要 `model.pt` + `vad_model` 两个文件，位于 `<data_dir>/sensevoice/models/` |
| SenseVoice 锁 | 独占锁等待上限 `TRANSCRIBE_LOCK_WAIT_SECONDS = 30*60`（30 分钟） |

### 9.3 性能与成本基准（README 实测，Apple Silicon）

| 场景 | 输入 | 耗时 / 产出 | 估算 LLM 成本（qwen-plus） |
| :--- | :--- | :--- | :--- |
| 已有字幕 | Jensen Huang 1h43m（EN→小红书） | **7.5 min / 10 clips** | **¥0.09** |
| 无字幕（本地 Whisper） | TIM × 罗永浩 2h52m（ZH→抖音） | **29.5 min / 10 clips** | **¥0.20** |

> 注：不含云端 ASR 与 AI 生图费用。

---

## 10. 技术选型取舍：**哪些必须有重型模型，哪些纯 ffmpeg 就能做**

> 这是本报告最重要的一节。**给「分镜工坊 · 一键剪辑」的选型结论。**

### 10.1 ✅ 纯 ffmpeg / 正则 / NumPy 就能做（**Workers 里 100% 可行**）

| # | 能力 | 算法与阈值（可直接抄） | AutoClip 位置 |
| :--- | :--- | :--- | :--- |
| 1 | **下载 + 探测** | yt-dlp `bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best`，`merge_output_format=mp4`；ffprobe 取 duration/width/height | `zero_key_pipeline.py::_download_source_url` |
| 2 | **响度测量 + 标准化** | 两遍 loudnorm，`I=-14.0 TP=-2.0 LRA=11.0`；QA 判据 `(-14.0, ±1.0, ≤-1.0 dBTP)`，用 `ebur128=peak=true` 测 | `studio/audio.py`、`studio/qa/loudness.py` |
| 3 | **镜头切点（硬切）** | `select='gt(scene,0.3)'`，解析 `pts_time` | `framing_parts/detection.py::_hard_cuts` |
| 4 | **镜头切点（叠化）** | 96×54 灰度、fps=4；窗口内首尾像素差 ≥0.22 且**无单步 ≥0.22** 且**≥2 步 ≥0.05** | `framing_parts/detection.py::_dissolve_cuts` |
| 5 | **语音停顿（voice valley）** | 16 kHz 单声道 + `highpass=280,lowpass=3400`；25 ms 帧；30 s 滑窗 p12/p80，`contrast=p80/p12 ≥ 2.1`；阈值 `p12+0.18*(p80−p12)`；谷值 ≥0.18 s | `editorial_v2/discourse_index_parts/srt_acoustics.py::build_voice_valley_index` |
| 6 | **说话人聚类（无需 pyannote/HF）** | 6 维声学向量 `[medF0, IQR_F0, centroid, 120-450, 450-1800, 1800-3800]`；F0 自相关 `lag ∈ [16000/340, 16000/75]`，浊音阈值 0.30；标准化 + 最远点初始化 + 2-means(15 轮)；**silhouette < 0.22 则放弃标注** | 同上 `_extract_6d_acoustic_features` / `_cluster_acoustic_speakers` |
| 7 | **音频能量曲线** | `asetnsamples=48000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`，解析 dB 裁剪到 [-60,0] | `local_fallback_slicer.py::_probe_audio_rms_timeline` |
| 8 | **规则化高光打分** | `0.45*密度 + 0.30*能量 + 0.25*钩子`；密度 = `(CJK字数 + 英文词×1.4)/秒`；能量 ±6 dB 归一；钩子 `hits/4`；**最终分 `0.62 + 0.26*raw`（落在 0.62–0.88）** | `local_fallback_slicer.py::slice_locally` |
| 9 | **切点打分** | `pause_bonus(1.6/0.7) + turn_bonus(1.2) + sent_bonus(0.9) − |dur−target_mid|/target_mid`；`PAUSE_BOUNDARY_SEC=1.2` | 同上 `_segment_rows` |
| 10 | **钩子/爆点关键词** | 12 类中文 + 10 类英文关键词正则 + 数字+单位模式 | 同上 `_HOOK_SIGNAL_RE` |
| 11 | **字幕分句 / 断行 / 避头尾** | 宽度模型（全角 1 / 拉丁 0.55）；子句正则；接缝 rank（空格 5 > 词尾助词 1 > CJK-CJK 3）；禁则集合；功能词保护；两行一屏（`\N`） | `studio/caption_layout.py` |
| 12 | **ASS 字幕生成与烧录** | libass + 参数化样式表；**不用 drawtext** | `studio/packaging_render.py::scene_ass` |
| 13 | **逐词卡拉OK** | 每词一条 Dialogue + `\c{accent}` + 首词 `\fscx86\fscy86\t(0,110,...)` | 同上 |
| 14 | **竖屏裁切几何** | `crop_x_for_center` / `crop_x_for_subject`；`MIN_HOLD=2` 采样、`MIN_JUMP=0.12`；切点前移 `0.006 s`；`\if(lt(t,...))` 嵌套表达式 | `framing_parts/geometry.py` |
| 15 | **无人物兜底** | 全局无人 → 不动布局；局部无人 → `fallback_cx=0.5` 中心裁切；`fit` 模式 → 模糊背景垫底 | `framing_parts/pipeline.py::auto_frame` / `export_framing_track` |
| 16 | **封面排版** | PIL + 内置 NotoSansSC 字体；`missing_glyphs` 检测 .notdef；`textbbox` 排版 | `studio/cover_design.py` |
| 17 | **截帧兜底封面** | `duration<30 → 50%`，`<300 → 10%`，else `5%` | `utils/thumbnail_generator.py` |
| 18 | **关键帧抽取** | 8 帧等距，`scale=640:-2 -q:v 5` | `zero_key_pipeline.py::_extract_keyframes` |
| 19 | **码率 / 编码参数** | `max(1.5Mbps, W*H*fps*0.13)`；VBR `maxrate 1.5× / bufsize 2×`；`crf 20` 或 `cq 21` | `services/video_encoder.py` |
| 20 | **平台预设查表** | 14 行表：画幅/时长/字幕样式/标题样式/封面尺寸/模板/受众语言 | `services/platform_strategy.py` |
| 21 | **文案长度裁剪** | `_fit(text, limit)`：优先在 `。！？!?.；;，, ` 处切（切点 ≥60% 才用），否则硬切；话题词 20 字截断 | `studio/post_copy.py` |
| 22 | **视频号/抖音 UI 安全区** | 每行字幕宽度 `(1080 − 2*inset_px)//font_px`；街道 15 字 / 杂志 18 字 / 新闻 22 字 / 电影 23 字 | `studio/overlay_fill.py::caption_line_limit` |

### 10.2 ⚠️ 需要"模型"但**不重**（Workers 里勉强可行）

| 能力 | 依赖 | Worker 可行性 |
| :--- | :--- | :--- |
| **人脸检测（竖屏重构）** | OpenCV YuNet ONNX，**232 KB**，MIT | ✅ **onnxruntime-web 跑同一个 ONNX** 即可。难点不是模型而是 **OpenCV 的 `FaceDetectorYN` 前处理（人脸对齐 + NMS）要自己用 ONNX Runtime Web 重写**。参考常量：`score_threshold=0.6, nms_threshold=0.3, top_k=50`；正面判定用 5 点 landmark（鼻在眼距外 → 侧面）。**没有模型也能做**：降级为中心裁切 / 模糊垫底（AutoClip 自己就提供这条兜底路径）。 |
| **词级时间戳（卡拉OK）** | ASR 的 `word_timestamps=True` | ⚠️ 依赖 ASR，见下。若 ASR 在远端做，词级时间戳一并传回来即可。 |

### 10.3 ❌ 必须有重型模型 / 外部服务（**Workers 里做不了，必须外置**）

| 能力 | 依赖 | 替代方案 |
| :--- | :--- | :--- |
| **ASR 语音转文字** | faster-whisper（CTranslate2，原生 .so）/ SenseVoice（PyTorch 2.8） | ① **浏览器端** whisper.cpp / transformers.js（WebGPU）—— 推荐；② 远端 ASR API（OpenAI `whisper-1`、DashScope `qwen3-asr-flash`）；③ Workers AI 暂无 Whisper |
| **语义级高光判断** | LLM（Editorial v2 Layer 2/3） | ✅ **AutoClip 的"零 LLM"模式就是答案** —— 由宿主 Agent（分镜工坊的 AI 助手）读字幕选高光，后端只做渲染。**这就是最适合「分镜工坊」的架构**。 |
| **封面选帧（VLM）** | 多模态模型 | ✅ 降级：本地 PIL 排版封面 + 视频截帧（AutoClip 的 `COVER_FRAME_FALLBACK` 路径） |
| **标题 / 发布文案生成** | LLM | ✅ 同上：宿主 Agent 生成，后端只做长度裁剪与平台查表 |
| **人像分割（Behind-subject 深度排版）** | PP-HumanSeg ONNX，**6,163,938 字节** | ❌ Workers 不建议；可用模糊/描边替代 |

### 10.4 一句话总结

> **除了 ASR、人脸框、VLM 选帧三件事，AutoClip 的"一键剪辑"几乎全部是 ffmpeg + 正则 + NumPy 的确定性计算。**
> 而 ASR 与 LLM 在「分镜工坊」的形态下**根本不需要放在后端** —— 让浏览器里的 AI Agent 承担 ASR 之后的全部语义决策（选高光、写标题、写文案），后端只做「切点 → 渲染」这段纯 ffmpeg 工作。这正好对上 AutoClip 自己给出的 `prepare_media` → `render_from_plan` 零 LLM 协议。

---

## 11. Web 后端 MVP（Cloudflare Workers + ffmpeg.wasm / 远程渲染）

> 目标：**「分镜工坊」一键剪辑**的最小可行版本。假设：用户上传/粘贴一个长视频，期望得到 N 条竖屏短片 + 字幕 + 封面 + 发布文案。

### 阶段划分

**M0 · 素材落地（远端渲染机 / 浏览器侧完成）**
1. 浏览器把文件（或 yt-dlp 代理下载的 YouTube/B 站链接）放到对象存储（R2）。
2. 远端渲染机（不是 Workers）执行：
   - `ffprobe` 取 duration/width/height；
   - **音频一次性解码**：`ffmpeg -vn -ac 1 -ar 16000 -af highpass=f=280,lowpass=f=3400 -f s16le -`（存成 PCM 或直接算指标）；
   - 同步抽 8 帧关键帧（`scale=640:-2 -q:v 5`）。
3. **ASR**：浏览器端 whisper.cpp / WebGPU，或调用远端 ASR API，返回 **SRT + 词级时间戳 JSON**。
4. 把 `{duration, srt, word_timing, keyframes}` 存进 DB（D1 / KV），把媒体留在 R2。

**M1 · 纯 CPU 切片（Workers 内可跑，但 ffmpeg.wasm 处理 16 kHz 音频建议放远端）**
5. **Layer 1 声学索引**（照抄 `srt_acoustics.py`）：
   - 16 kHz PCM → 25 ms 帧 → 30 s 滑窗 p12/p80 → `contrast ≥ 2.1` → 谷值（≥0.18 s）；
   - 每条字幕的 `pause_after_sec = max(SRT 间隔, 最长覆盖谷值)`；
   - 说话人 6 维特征 + 2-means + silhouette ≥0.22 → 轮次（turn）与角色（Q / Q-SETUP / ANS / INTRO / NOISE）。
6. **规则切片**（照抄 `local_fallback_slicer.py`）：
   - 分段：`pause_bonus(1.6/0.7) + turn_bonus(1.2) + sent_bonus(0.9) − dist_penalty`；
   - 打分：`0.45*密度 + 0.30*能量 + 0.25*钩子` → `0.62 + 0.26*raw`；
   - 条数：`min(profile.max_clips, 8)`；时长档位用 `profile_for()`（short/medium/long）。
7. **【可插拔 LLM 层】**：把带 `[T0 S1 Q]` `[p1.2s]` 标注的 transcript 发给宿主 Agent / LLM，让它输出 `start/end/title/reason/score`（Editorial v2 的 JSON 契约）。**LLM 不可用时自动回落到第 6 步的规则结果**（这正是 AutoClip 的 `find_clips_with_fallback` 模式）。
8. **闭合校验（纯规则版）**：用 `_MAX_SETUP_BEFORE_ANSWER_SEC=15.0` / `_PREAMBLE_RATIO_TRIGGER=0.70` / `_MIN_SUBSTANTIVE_ANSWER_SEC=10.0` / `_MAX_GAP_TO_FOLLOWING_ANSWER_SEC=20.0` 判定并修剪：去掉 INTRO/NOISE 开场、把起点滑到核心问题句、去掉尾部悬空问句。

**M2 · 渲染（远端渲染机）**
9. **竖屏重构**：
   - 有 YuNet 能力 → 按 `framing_parts/` 逻辑出 `crop_track`；**没有 → 直接走 `layout=blur`**（AutoClip 的 Douyin/小红书/视频号默认就是 `blur`！这是最省事且最不容易出错的路径）；
   - 输出：`scale=1080:1920:force_original_aspect_ratio=increase, crop=1080:1920:x='(iw-ow)*<expr>':y=(ih-oh)/2` 或 `blur` 滤镜链。
10. **字幕**：
    - 用 `caption_layout.py` 的分句/断行 → 生成 ASS（竖屏 `Caption` 62px / `Words` 82px，Alignment 2，Margin 48/60，MarginV 0，位置 y=1420）；
    - 词级时间戳可用 → 逐词 `\c{accent}` 卡拉OK；不可用（中文）→ 静态字幕 + 高亮词染色；
    - 烧录：`subtitles=xxx.ass`（libass），字体用打包的 `NotoSansSC`。
11. **音频**：拼接后两遍 loudnorm（`I=-14 TP=-2 LRA=11`），`-c:a aac -b:a 160k -ar 48000 -ac 2`。
12. **编码**：`-b:v 8000000 -maxrate 12000000 -bufsize 16000000 -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p`（或走平台固定 2 Mbps）。
13. **封面**：PIL 排版（`cover_design.py`），尺寸按平台（小红书 **1080×1440**、抖音/视频号/快手/TikTok **1080×1920**、B 站 **1146×717**）。

**M3 · 发布文案与交付**
14. 文案由宿主 Agent 生成（prompt 用 `post_copy.py::PROMPT` + `RULES` 表），后端只做：`_fit()` 长度裁剪 + 20 字话题词截断 + **反幻觉校验**（话题词必须逐字出现在字幕里）。
15. 输出 ZIP 发布包：每平台一个视频 + 封面 + `copy.json`（title/description/tags）。

### 11.1 MVP 建议取舍（省时间）

| 做 | 先不做 |
| :--- | :--- |
| ✅ 规则切片 + 声学停顿索引（纯 CPU） | ❌ Editorial v2 的完整三层 LLM 校验 |
| ✅ ASS 字幕（libass）+ 静态样式 | ❌ 逐词卡拉OK（除非有词级时间戳） |
| ✅ `blur` 竖屏（AutoClip 抖音/小红书/视频号默认） | ❌ YuNet 人脸跟踪的复杂版 |
| ✅ PIL 本地排版封面 + 截帧兜底 | ❌ VLM 选帧 |
| ✅ 两遍 loudnorm + 平台码率表 | ❌ 硬件编码（远端机用 libx264 即可） |
| ✅ 宿主 Agent 出文案，后端只裁剪 | ❌ 后端内置 LLM 调用 |

### 11.2 Workers 侧的职责切分建议

```
┌─ Cloudflare Workers（无状态 / 低 CPU） ─────────────────┐
│  • HTTP API：上传/链接、项目状态、导出包下载              │
│  • D1/KV：项目、切片方案、字幕、渲染任务状态              │
│  • R2：源视频、关键帧、封面、成片、ZIP                    │
│  • 编排：调度远端渲染机（Queue + Durable Object 串行化）  │
│  • MCP/Agent 接口：prepare_media / render_from_plan 同构   │
└───────────────────────────────────────────────────────────┘
              │ 任务投递（Queue）
┌─ 远端渲染机（CPU 足够，不需 GPU） ─────────────────────┐
│  • ffmpeg / ffprobe                                      │
│  • 16kHz 声学分析 + NumPy 声学聚类                        │
│  • Pillow 封面排版                                       │
│  • （可选）ONNX Runtime：YuNet 人脸框                     │
└───────────────────────────────────────────────────────────┘
              │ ASR（浏览器端 Whisper 或远端 API）
┌─ 浏览器 ────────────────────────────────────────────────┐
│  • WebGPU Whisper（whisper.cpp / transformers.js）        │
│  • 宿主 AI Agent：读字幕 → 选高光 / 写标题 / 写文案        │
└───────────────────────────────────────────────────────────┘
```

**关键结论**：**Workers 本身不需要跑 ffmpeg.wasm 做视频渲染**（性能与内存都不划算）。Workers 只需要：
1. 存元数据（D1/KV）+ 媒体（R2）；
2. 用 Queue 把重活投给远端渲染机；
3. 提供一个 **与 AutoClip `prepare_media` / `render_from_plan` 同构** 的 MCP/HTTP 接口，让浏览器端的 Agent 完成所有语义决策。

如果确实要在 Workers 里做**轻量预览**（只出 480p 短片），ffmpeg.wasm 可以胜任第 9–12 步中的"裁切 + ASS 烧录"，但要接受单文件内存上限（~128 MB wasm heap，1080p 视频基本不可行，只能降分辨率或分段处理）。

---

## 附录 A：关键文件速查表

| 主题 | 文件 |
| :--- | :--- |
| **纯规则切片器（★ 最重要）** | `backend/pipeline/local_fallback_slicer.py` |
| 确定性声学索引 | `backend/pipeline/editorial_v2/discourse_index_parts/srt_acoustics.py` |
| 轮次/体裁分类 | `backend/pipeline/editorial_v2/discourse_index_parts/turns_genre.py` |
| Editorial v2 编排 | `backend/pipeline/editorial_v2/engine.py` |
| LLM 发现提示词 | `backend/pipeline/editorial_v2/prompts.py` |
| 闭合校验阈值 | `backend/pipeline/editorial_v2/closure_verifier.py` |
| 闭合校验规则实现 | `backend/pipeline/editorial_v2/closure_verifier_parts/deterministic.py` |
| 时长档位 / 评分筛选 | `backend/pipeline/quality.py` |
| 经典评分提示词 | `backend/prompt/推荐理由.txt`（+ 体裁子目录） |
| 一次成型切窗 | `backend/pipeline/clip_finder.py` |
| **竖屏重构** | `backend/services/studio/framing.py` + `framing_parts/{detection,geometry,pipeline,speaker_tracking,runtime}.py` |
| 人脸模型 | `backend/assets/models/face_detection_yunet_2023mar.onnx` |
| **字幕排版** | `backend/services/studio/caption_layout.py` |
| **字幕样式预设** | `backend/services/studio/caption_appearance.py` |
| **ASS 生成** | `backend/services/studio/packaging_render.py::scene_ass()` |
| 逐词时间戳对齐 | `backend/services/studio/packaging_render.py::_cue_word_timing()` |
| 模板安全区 | `backend/assets/templates/*/template.yaml` |
| **平台预设表** | `backend/services/platform_strategy.py` |
| **编码参数** | `backend/services/video_encoder.py` |
| **响度** | `backend/services/studio/audio.py` + `backend/services/studio/qa/loudness.py` |
| **发布文案** | `backend/services/studio/post_copy.py` |
| 封面排版 | `backend/services/studio/cover_design.py` |
| 封面 VLM 选帧 | `backend/services/cover.py` + `backend/services/cover_planner.py` |
| ASR 本地引擎 | `backend/utils/speech_parts/whisper_engine.py` |
| ASR 模型清单 | `backend/presets/asr_catalog.json` |
| SenseVoice 运行时 | `backend/services/sensevoice_runtime.py` |
| **MCP Server** | `backend/mcp_server.py` + `backend/mcp_server_parts/*.py` |
| **零 LLM 协议** | `backend/services/zero_key_pipeline.py` |
| Hook 启发式 | `backend/services/studio/hooks.py` |
| 已烧字幕检测 | `backend/services/studio/burned_subtitles.py` |

## 附录 B：AutoClip 没有做但对短剧有用的东西

1. **没有"短剧"专属的镜头/景别理解** —— 它的语义单元是"话语轮次"（Q / ANS / NOISE），不是"分镜"（特写 / 中景 / 反应镜头）。**「分镜工坊」的核心增量就在这里**：短剧的高光不是"哪句话金句"，而是"哪个镜头组合有戏"。AutoClip 的 `split_shots()` + `crop_track`（按镜头工作、每个镜头独立构图）恰好是**为短剧准备好的基础设施**——把 `arc_type` 从「问答弧」扩展成「戏剧弧」（对峙 / 反转 / 反应 / 情绪爆发）即可。
2. **没有角色/人物一致性管理** —— YuNet 只做人脸框，不做人脸聚类到"角色 A / 角色 B"。短剧需要，可复用 `srt_acoustics.py::_cluster_acoustic_speakers()` 的**最远点初始化 + silhouette 检验**这套纯 NumPy 模式，换成 128 维人脸 embedding 即可。
3. **没有 B-roll / 素材库拼接** —— `templates/cloner_parts/` 有 style cloner（复刻参考视频的字幕风格），但没有素材检索。
4. **短剧特有的"爆点"节奏** —— AutoClip 的 `final_score` 落在 `[0.62, 0.88]`，刻意避免"满分神片"，因为它的场景是访谈/播客。短剧可以直接把这个映射改成绝对分。
