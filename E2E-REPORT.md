# 分镜工坊 · 本地端到端验收报告

- 日期：2026-12-15 18:12–18:57（UTC+8）
- 代码：`~/code/Launch-Studio` @ `03cbdb5`（远程 `gyc567/Launch-Studio` main）
- 服务：http://localhost:5173/ （`./start-local.sh`，node 24.24.0 / pnpm 10.34.5）
- 访问码：`demo-local-preview-2026x`

## 一、三层验证结果

| 层 | 手段 | 结果 |
|---|---|---|
| 项目自带 E2E | `pnpm exec playwright test`（39 用例） | **29 通过 / 0 失败 / 10 按设计跳过** |
| API 客观测量 | 自写脚本 74 项断言（状态码 / 字段 / 字节 / ffprobe） | **73 通过 / 1 项为真实产品发现** |
| 真实浏览器 UI | 登录 → 填设定 → 预览样例 → 出下载 | **全链路通** |

### 1.1 Playwright 套件
首次运行 **27 通过 / 2 失败 / 10 跳过**。两条失败根因相同：**文案定制后上游测试断言没跟着改**：

- `tests/launch.spec.ts:372` 期望 `# Launch Studio Demo` → 现产品标题是 `# 分镜工坊 Demo`
- `tests/media-ui.spec.ts:47,52` 期望 textbox 名 `Product description` → 现 `brief` 标签已改为 `Story premise`

已更新断言并复跑：**29 通过 / 0 失败**。跳过的 10 条是 `test.skip` 的设计条件
（wish composer 需 opt-in、official 演示模式、完整 preset 场景），不是失败。

> 前置条件：本机 Playwright 浏览器版本落后，已 `pnpm exec playwright install chromium`（94.7 MB）。

### 1.2 API 客观测量（74 项）
- 鉴权：错误码 401 `invalid_code` / 正确码 200 `signedIn` + `launch_demo` cookie / 跨域 Origin 403 / 未登录取素材 401
- 生成：5 种 studio 模式全 200，素材清单与 `src/catalog.ts` 逐字一致；非法 kind 400
- 下载：7 类素材全 200，Content-Type 逐个核对，ZIP 7 条目 CRC 全过
- 媒体属性（ffprobe，非「命令没报错」）：
  - `launch-film.mp4` / `launch-film-no-music.mp4` = h264+aac，**15.000s，1280×720，24fps**
  - `voiceover.mp3` = mp3，15.00s；`poster.jpg` = JPEG 1280×720
  - `captions.vtt` 以 `WEBVTT` 开头
- 路由：`/ /studio /landing /pricing /blog /changelog /waitlist /account /starter-owner` 全 200；
  `/agent.md` 404 与 `/owner/directory` 403 **是设计如此**（前者要 `PUBLIC_AGENT_GUIDE`，后者要激活 Commerce）

### 1.3 真实浏览器 UI
首页 / `/studio` 渲染正常，品牌「分镜工坊」、中文导航、8 语言选择器可用。
登录（输访问码 → 点登录）→ 成功切到工作台，五个模式页签（短剧工作台 / 首帧海报 / 视频 / 配音 / Agent API）齐全。
填入中文设定 → 点「预览样例」→ 出现「样例已就绪。」→「倒转五秒 预制样例」+ 7 个下载项；
`<video>` 实际加载 `/sample/launch-film.mp4`，浏览器实测 `videoWidth=1280 / videoHeight=720 / duration=15`。

## 二、发现项

### 🔴 P1 样片素材与产品品牌完全不符（真实问题，未修）
UI 侧已全中文定制（「分镜工坊」「短剧工作台」「倒转五秒」），但**下载到的样片素材仍是上游 a7s 模板的
英文虚构品牌 FOCAL ARC**：

- `launch-copy.txt` → `FOCAL ARC / Make space for deep work.`
- `captions.vtt` → 三条英文字幕
- `poster.jpg` → 整张 FOCAL ARC 专注计时器海报
- `launch-film.mp4` → 15 秒英文专注计时器广告（抽帧确认）
- `MEDIA-LICENSE.txt` 明确写着 "Focal Arc is a fictional product invented for this sample"

影响：演示号称「一句话创意进去，分镜、首帧、配音、15 秒成片出来」，但用户点开成片看到的是一个
不相关的英文计时器广告 —— 演示可信度受损。

三个可选方案（需决策）：
- **A. 重做样片**：出一套中文「倒转五秒」短剧样片（海报 + 15s 短片 + 字幕 + 文案），替换 `public/sample/`
- **B. 如实标注**：保留上游素材，在 UI 明示「示例素材来自 A7s 官方模板」（0 成本，但演示仍弱）
- **C. 只换文案层**：copy/captions 改中文，海报与视频仍是 FOCAL ARC（半吊子，不推荐）

素材授权：`MEDIA-LICENSE.txt` 声明本次原创贡献以 CC0 释出，配音用 Piper `en_US-ljspeech-medium`（训练集公开），
不含第三方音乐与字体二进制 —— 商用无风险。

### 🟢 P2 上游测试断言过期（已修）
见 1.1。两处断言已改为新品牌/新标签，复跑全绿。

### 🟡 P3 biome 在本机异常退出（未动，非本次改动引起）
`pnpm exec biome check <任意文件>` 在**未改动文件上同样**报 `Linter process terminated abnormally (possibly out of memory)`，
加大 NODE_OPTIONS 也一样 → 判定为本机 biome 二进制/环境问题，非代码问题。`tsc --noEmit` 类型检查全过。

## 三、本次未覆盖（需额外授权/资源）
- **真实 AI 生成链路**（`/api/media/**`）：需要 BF16/EvoLink key + `media.enabled: true` + 激活 Commerce，
  当前是 Demo 模式，产出全是预置样片。Playwright 套件用 route mock 覆盖了该路径的**交互契约**，未触真实生成。
- **MCP 接口**：`POST /mcp` 由 Playwright 用例 23 覆盖（工具发现 + 下载样例），已通过。
- **上云部署**：未做（Workers Paid $5/月 + 模型预算，需批准才建计费资源）。

## 四、结论
本地版**功能面全绿**：鉴权、5 种模式、7 类素材下载、媒体格式、路由、真实 UI 主链路全部通过，
项目自带 E2E 套件 29/29 通过。唯一需要决策的是 P1 样片品牌 —— 界面是中文短剧工具，
样片却是一个英文专注计时器广告。
