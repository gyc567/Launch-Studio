# 渲染机契约（Worker ↔ Render Agent）

> 渲染机 = 一台跑着 ffmpeg 的机器。本地模式是用户自己的 Mac（`http://localhost:8788`），
> 云端模式是一台 VPS。**两种形态用同一套协议**，所以今天能本地跑通的代码，上云不用重写。

## 1. 环境事实（已实测，别再假设）

| 事实 | 值 | 后果 |
|---|---|---|
| ffmpeg | 8.1（Homebrew，/opt/homebrew/bin/ffmpeg） | — |
| **无 libass / 无 drawtext** | `--enable-libfreetype` 不在 configure 里 | **字幕不能用 ffmpeg 烧**，也不能用 drawtext 画封面标题 |
| 有 `overlay` / `scale` / `crop` / `pad` / `loudnorm` | ✅ | 字幕走 **PIL 渲染 PNG → overlay 滤镜** |
| Pillow | 13.0.0（系统 python3） | 字幕 PNG 与封面标题都用 Pillow 画 |
| 中文字体 | `/System/Library/Fonts/Hiragino Sans GB.ttc`（首选）、`/System/Library/Fonts/Supplemental/Songti.ttc`、`/System/Library/Fonts/Arial Unicode.ttf` | 必须用 `textfile=` 或 Pillow 传字体路径，**不要**把中文写进 ffmpeg 滤镜命令行 |
| node | 24.24.0（nvm） | 渲染 Agent 用 Node 写，0 npm 依赖 |

> ⚠️ **不要用 drawtext**。要画字就用 Pillow 先画成 PNG 再 overlay。
> ⚠️ **不要静默降级**：任何一步失败必须让任务失败并返回错误原因，不能悄悄少烧字幕、少输出文件。

## 2. HTTP 协议

### `GET /health`
```json
{ "ok": true, "ffmpeg": "8.1.0", "ffmpegPath": "/opt/homebrew/bin/ffmpeg", "version": "1.0.0" }
```
ffmpeg 不存在 → 返回 200 但 `{"ok": false, "error": "ffmpeg_not_found"}`。

### `POST /render`
请求体 = 一个 **RenderPlan**（见第 3 节）。
响应（同步，最多等 `RENDER_TIMEOUT_MS`，默认 10 分钟）：
```json
{
  "jobId": "clip-20261215-0001",
  "status": "succeeded",
  "outputs": [
    { "platform": "douyin", "video": "douyin/clip-01.mp4", "cover": "douyin/cover.jpg",
      "copy": "douyin/publish.json", "zip": "douyin/publish-kit.zip",
      "durationSec": 15.0, "width": 1080, "height": 1920, "bytes": 3123456 }
  ],
  "log": ["…关键 ffmpeg 行…"]
}
```
失败：
```json
{ "jobId": "...", "status": "failed", "error": "ffmpeg exited 1", "log": ["…最后 30 行 stderr…"] }
```

### `GET /outputs/<相对路径>`
返回二进制（`Content-Type` 按扩展名）。路径必须防目录穿越（`..` 拒绝）。

### `GET /jobs/<jobId>`
返回上面同样的结构（用于轮询）。

## 3. RenderPlan 契约

```jsonc
{
  "jobId": "clip-20261215-0001",
  "platform": "douyin",              // douyin | wechat_channels
  "source": {
    "url": "http://localhost:5173/sample/launch-film.mp4",
    "name": "launch-film.mp4"
  },
  "render": {
    "width": 1080, "height": 1920, "fps": 30,
    "layout": "blur",                // blur | crop | pad
    "videoBitrate": 8000000, "maxrate": 12000000, "bufsize": 16000000,
    "crf": 20, "preset": "veryfast", "pixFmt": "yuv420p",
    "audio": { "bitrate": "160k", "sampleRate": 48000, "channels": 2 },
    "loudness": { "i": -14.0, "tp": -1.0, "lra": 11.0 }
  },
  "segments": [
    {
      "index": 1, "start": 0.0, "end": 15.0, "title": "倒转五秒", "score": 0.81,
      // 本段自己的字幕（时间相对**本段起点**）与发布文案 —— 渲染机逐段独立出片
      "captions": [ { "start": 0.3, "end": 2.8, "text": "……", "fontSize": 82, "strokeWidth": 5,
        "strokeColor": "#000000", "fillColor": "#FFFFFF", "align": "center",
        "x": 56, "y": 1400, "maxWidth": 968 } ],
      "copy": { "title": "……", "description": "……", "tags": ["……"] },
      "cover": { "atSec": 2.0, "title": "……", "subtitle": "……", "width": 1080, "height": 1920,
        "titleFontSize": 96, "subtitleFontSize": 44, "titleMaxChars": 24, "subtitleMaxChars": 20 }
    }
  ],
  "captions": [
    { "start": 0.32, "end": 2.806, "text": "Make space for the work that matters.",
      "fontSize": 82, "strokeWidth": 5, "strokeColor": "#000000",
      "fillColor": "#FFFFFF", "align": "center",
      "x": 56, "y": 1400, "maxWidth": 968 }
  ],
  "cover": {
    "atSec": 2.0,
    "title": "倒转五秒",
    "subtitle": "一句设定，15 秒成片",
    "width": 1080, "height": 1920,
    "titleFontSize": 96, "subtitleFontSize": 44
  },
  "copy": {
    "title": "倒转五秒：送餐员丢了一秒记忆",
    "description": "一句创意进去，分镜、首帧、配音、15 秒成片出来。",
    "tags": ["短剧", "反转", "分镜工坊"]
  }
}
```

## 3.1 多段输出（2026-12-15 新增：用户定「每次导出 2 条」）

`plan.segments` 是**要分别出片的若干条短视频**，不是「一条片的分段信息」。
渲染机必须**逐段独立渲染**，每段产出：

```
<平台>/clip-01.mp4            第 1 条（该段 start→end，字幕用该段自己的 captions）
<平台>/clip-01-cover.jpg      第 1 条的封面（atSec 相对该段起点）
<平台>/clip-01-publish.json   第 1 条的发布文案（该段自己的 copy）
<平台>/clip-01-kit.zip        第 1 条的发布包（mp4 + cover + publish.json，3 条目）
<平台>/clip-02.mp4            第 2 条 ……
```

返回体的 `outputs[]` **每条一个元素**：
```json
{ "platform": "douyin", "index": 1,
  "video": "douyin/clip-01.mp4", "cover": "douyin/clip-01-cover.jpg",
  "copy": "douyin/clip-01-publish.json", "zip": "douyin/clip-01-kit.zip",
  "durationSec": 14.6, "width": 1080, "height": 1920, "bytes": 2717768 }
```
兼容：**若某段的 `captions` / `copy` / `cover` 缺失，则回退到顶层的 `plan.captions` / `plan.copy` / `plan.cover`**，
并且要把字幕时间**加上该段的 start 偏移**（顶层 captions 是相对第一段的）。

## 4. 渲染步骤（必须按序执行，失败即任务失败）

### 4.1 取源
1. `GET source.url` 下载到临时目录（`jobId`-命名子目录）
2. `ffprobe -v quiet -print_format json -show_format -show_streams` 读出真实 duration/width/height
3. **校验**：真实 duration 与 plan 里 segments 的最大 end 不符（差 > 0.5s）→ 报错 `source_duration_mismatch`

### 4.2 竖屏重构（layout=blur）
16:9 → 9:16 的 blur 布局：
```
[0:v]split=2[bg][fg];
[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=30[bgb];
[fg]scale=1080:-2[fgs];
[bgb][fgs]overlay=(W-w)/2:(H-h)/2[base]
```
`layout=crop` → `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920`
`layout=pad`  → `scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2`

### 4.3 字幕烧录（Pillow → overlay）
1. 用 Pillow 为**每条 caption** 渲染一张 RGBA PNG（透明底）：
   - 字体：`/System/Library/Fonts/Hiragino Sans GB.ttc`（找不到就依次尝试备选；都没有 → 报错 `font_not_found`）
   - 描边：`strokeWidth` 像素，`strokeColor` 描边、`fillColor` 填充
   - 自动换行：单行宽度超 `maxWidth` 就折行，最多 3 行，超了缩小字号（最小 48）后再折行
   - PNG 尺寸 = 文字实际包围盒 + 描边留白，**不要**做成 1080×1920 大图
2. ffmpeg 每个 PNG 作为一路输入（`-loop 1 -i cap.png`），
   overlay：`overlay=x=<x>:y=<y>:enable='between(t,<start>,<end>)'`
   - 字幕 PNG 自身已按 `maxWidth` 折行并居中 → PNG 放在 x=56（左边距），y=1400（顶部基线位置）
   - **PNG 的左上角对齐到 (x, y)**，所以渲染 PNG 时要保证 PNG 高度就是文字块高度
3. 多条字幕 → 多路 overlay 串联（`[base][c0]overlay=...[v0];[v0][c1]overlay=...[v1];…`）

### 4.4 音频与编码
- 响度：`loudnorm=I=-14.0:TP=-1.0:LRA=11`（**两遍**：第一遍测出 measured_*，第二遍带 measured 值应用）
- 视频：`libx264 -preset veryfast -crf 20 -pix_fmt yuv420p -b:v 8000000 -maxrate 12000000 -bufsize 16000000 -r 30`
- 音频：`aac -b:a 160k -ar 48000 -ac 2`
- 音频不足时（源无音频流）→ 加 `anullsrc` 静音轨，**并如实记录**在输出的 `warnings[]` 里

### 4.5 封面
1. `ffmpeg -ss <atSec> -i <source> -frames:v 1` 抽帧为 PNG
2. Pillow 合成：缩放到 1080×1920（cover 背景取该帧，模糊+暗化或纯色），
   把 `title`（titleFontSize）与 `subtitle`（subtitleFontSize）排版上去
3. 存 `cover.jpg`（JPEG，quality 90）

### 4.6 发布包
- `publish.json` = `{ platform, title, description, tags[] }`（UTF-8，不转义中文）
- `publish-kit.zip` = 视频 + 封面 + publish.json

## 5. 验收（渲染机自己的自检，必须在返回前跑完）

- ffprobe 实测输出：width==1080, height==1920, fps==30, 音频流存在
- 实测时长 == 计划分段时长（差 ≤ 0.2s）
- **字幕确实烧进去了**：抽 1 帧到亮度直方图，与同时间点无字幕帧对比，
  字幕区域（y ∈ [1400-120, 1400+260]）的边缘像素密度必须显著高于背景 —— 打印这个比值到 log
- 封面 PNG/JPEG 尺寸 == cover.width × cover.height
- ZIP 里有 3 个条目

任何一项不过 → `status: "failed"`，`error` 写明是哪一项。

## 6. 安全与边界

- 只接受 `http/https` 的 source.url；拒绝 `file://`、拒绝非 127.0.0.1/局域网以外的地址（除非配置 `ALLOW_REMOTE_SOURCE=true`）
- 输出目录用 jobId 命名，jobId 只允许 `[A-Za-z0-9_-]`
- 单次渲染硬超时 10 分钟，超时 kill 子进程并返回 `status: "failed"`
- 并发上限 2（超出排队）
