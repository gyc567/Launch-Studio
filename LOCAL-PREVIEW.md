# 本地预览说明

a7S Builder 脚手架，本地零成本预览。

## 一句话

```bash
cd /Users/jie/code/Launch-Studio
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm use 24
pnpm dev
```

打开 **http://localhost:5173/** ，用访问码 `demo-local-preview-2026x` 登录。

## 环境

| 项 | 要求 | 本机实际 |
|---|---|---|
| Node | ≥ 24.0.0 | 24.24.0（nvm 装） |
| pnpm | 10.34.5 | 10.34.5（corepack 装） |
| Docker | **不需要** | — |
| 费用 | **$0** | Demo 模式返回预置样片 |

系统 node 是 v22，pnpm 是 12.4.1 —— **必须用 nvm 切到 24**，否则 `engines` 不满足。

## 访问码

`.dev.vars` 里两个值，**必须是虚构值，不要放真 key**：

```
DEMO_ACCESS_CODE=demo-local-preview-2026x   # 长度必须 ≥ 24
SESSION_SECRET=<32+ 字符的随机串>            # 长度必须 ≥ 32
```

长度不够的话，`src/server.ts` 的 `access()` 返回 `unavailable`，
登录接口直接 503 `access_unavailable` —— 页面显示"此部署暂未开放演示"。
**这个提示非常含糊，看不出是长度问题**，卡住时直接去读 `src/server.ts` 的 `access()`。

`.dev.vars*` 已在 `.gitignore` 里，不会进仓库。

## ⚠️ 装了 commerce 会关掉免费演示

默认 7 模块预设**不含** `commerce`。一旦 `--add commerce`，
首页和 `/studio` 都会变成登录门，演示模式被关掉。

想在保留全部模块的同时还能给人试，就用访问码登录（当前配置就是）。
所以访问码不是可选项 —— 是 commerce 模块开着时的必需品。

## 已定制内容（2026-12-15）

产品定位：**AI 短剧生产线**，品牌名「分镜工坊」。

| 文件 | 改了什么 |
|---|---|
| `site.config.json` | `seo.siteName` / `title` / `description` |
| `src/i18n.ts` | 工作台 68 个 key 的中文 + 英文 |
| `src/marketing/locales/zh.ts` | 中文落地页：hero / 四个卖点 / 三步流程 / FAQ / CTA |
| `src/marketing/locales/en.ts` | 英文落地页，同上 |
| `src/studio/ui.tsx` | 品牌名从硬编码 `'Launch Studio'` 改成读 `siteSeo.siteName` |
| `src/studio/Wish.tsx` | 「体验发布助手」→「体验短剧工作台」等 |
| `src/agent-docs.ts` | agent 接入文档标题 |

其余 6 种语言（ja/ko/de/fr/es/pt）暂留英文原文。

`src/studio/ui.tsx` 那处硬编码值得注意：它不走 i18n 也不走 site.config，
只改配置的话左上角品牌名不会变 —— 必须改代码。

## 已装模块（10 个）

`launch-assistant` `image` `video` `tts` `agent-api` `media` `a7s`
`marketing` `commerce` `sandbox`

## 能试什么

| 路由 | 内容 |
|---|---|
| `/` | 首页（需访问码登录） |
| `/studio` | 主工作台：5 种模式出素材 |
| `/landing` | 营销落地页（8 语言） |
| `/pricing` | 定价页（月/年切换） |
| `/blog` `/changelog` | Markdown 博客 |
| `/waitlist` | 候补名单 |
| `/account` | 账户与积分 |
| `/starter-owner` | 站主本地指南 |
| `/owner/directory` | 只读审计目录（需激活 Commerce，本地 403 正常） |
| `/agent.md` | 外部 agent 接入说明（需 live media，本地 404 正常） |

## 工作台五种模式

`POST /api/session` 登录拿 cookie → `POST /api/generate`

| kind | 产出 |
|---|---|
| `launch-assistant` | 7 件全套：素材包 ZIP + 文案 + 海报 + 配音 + 字幕 + 带配乐短片 + 无配乐短片 |
| `image` | 海报 JPEG |
| `video` | 短片 MP4 + 字幕 |
| `tts` | 配音 MP3 + 字幕 |
| `agent-api` | 文案 TXT |

产出规格（实测）：短片 15.000 秒 / 1280×720 / 24fps / H.264 + AAC 48kHz，
海报 1280×720，素材包 5.1MB ZIP。

## Demo 模式 vs Live

现在跑的是 **Demo 模式**（`DEMO_MODE='true'`）——所有生成返回**预置样片**，$0 成本。

要真生成（live media）需要三件事：
1. `site.config.json` 里 `media.enabled: true`（并配 `media.units` / `callbackOrigin` / `outputHosts`）
2. 激活 Commerce（`STARTER_COMMERCE_ACTIVE=true` + D1/Origin/Mode）或 standalone owner 模式
3. `.dev.vars` 里放真实的 `BF16_API_KEY` / `EVOLINK_API_KEY`

**在此之前不要开云资源** —— 规则要求任何计费资源部署前必须先拿到用户明确批准。

## 上云预算提示

- 本地预览 **$0**
- Cloudflare 上线：Workers Paid **$5/月起**（D1/R2 有免费额度）
- BF16.ai（文案/文本模型）+ EvoLink（图片/视频/TTS）验证用 **约 $10**

合计 **约 $10 的起步预算**。但这一步要用户点头。

## 重新生成脚手架

```bash
cd /Users/jie/code/HyperFlow-H3-Flash-Flow/a7s-builder
node scripts/create.mjs --target ../my-product --preset launch-assistant --plan   # 先 plan
node scripts/create.mjs --target ../my-product --preset launch-assistant
```

增量加模块用 `--add`（会保留已定制的 `src/routes/index.tsx`）：
```bash
node scripts/create.mjs --target ../my-product --add marketing,commerce,sandbox --plan
```

源码仓库：https://github.com/A7s-AI/a7s-builder （MIT）
本机 checkout 的 SHA：`777f39781819585ac2d2c7de72b93965a8537817`
