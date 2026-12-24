# Cloudflare 部署指南

> 本项目**没有 `wrangler.jsonc`**。部署走自定义脚本 `scripts/deploy.mjs`（底层调 `cf` CLI）。
> 本地预览走 `./start-local.sh`（= `pnpm dev` = `cf dev`），**不要用纯 `vite dev`** —— 它只有前端，没有 `/api/*`。
>
> 本文所有命令、变量名、参数都已对照源码核实（出处见附录）。标注「未核实」的条目不要当成确定事实。

---

## 0. 架构先看清楚

```
浏览器
  │
  ▼
Cloudflare Worker（站点）          ← scripts/deploy.mjs 部署的就是这一层
  · 鉴权 / D1 / 用量 / 任务状态
  · 同源 API（/api/config、/api/trend/*、/api/commerce/*）
  │
  │  RENDER_AGENT_URL
  ▼
渲染机（下载 / 转录 / 拆解 / 出图 / 装配）   ← 现在跑在你的 Mac 上（127.0.0.1:8788）
```

**核心矛盾**：Worker 在云端，渲染机在你 Mac 上。外部用户访问站点时，Worker 连不到你的电脑。
所以部署有两种媒体层拓扑，见第 6 节。**只部署 Worker 不等于功能完整。**

---

## 1. 前置条件

| 项 | 要求 |
|---|---|
| Cloudflare 账号 | 已开通 Workers + D1 |
| `cf` CLI | 已登录（`cf whoami` 能看到账号） |
| Node | ≥ 24（本机用 nvm：`nvm use 24`） |
| 域名 | 已托管在 Cloudflare（自定义域需要；纯 `*.workers.dev` 不需要） |
| Workers 额度 | 免费档与付费档的请求数 / CPU 毫秒 / D1 读写配额**未在仓库核实**，以 [Cloudflare Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/) 为准 |

---

## 2. 分步部署

### 2.1 部署前自检（不花钱、不改任何东西）

```bash
pnpm run deploy:check
```

`deploy:check` = `node scripts/deploy.mjs --dry-run`。它做构建 + `cf deploy --dry-run`，**不上传、不建资源**。

### 2.2 创建 D1 并应用迁移

```bash
node scripts/deploy.mjs \
  --url https://<worker名>.<子域>.workers.dev \
  --create-missing \
  --apply-migrations
```

- 数据库名 = Worker 名（`starter.json` 里是 `my-product`）+ `-commerce`。
- `--create-missing`：D1 不存在就建。
- `--apply-migrations`：跑 `commerce/migrations`（`0001_identity` … `0008_consistency_and_hardening`，记录在 `d1_migrations` 表）和 `media/migrations`（仅 media 启用时）。
- **幂等**：靠 history 表逐条比对，已应用的不重放；**历史顺序对不上会直接报错停止**，不会半截应用。

> ⚠️ **根目录 `migrations/`（`0001`–`0007`，含 `0006_trend_grants.sql` 的 `starter_manual_grants` 表和 `0007_trend_produce_usage.sql` 的出片用量列）不在 `--apply-migrations` 里。**
> `src/trend/store.ts` 的 `ensureSchema()` 只自建 analyses / products / usage / feed 表，**不建 `starter_manual_grants`**。
> 要做人工收款，必须**单独**跑（用独立 history 表，避免和 commerce 的 `d1_migrations` 冲突）：
>
> ```bash
> cf d1 migrations apply <db-uuid> --dir migrations --table starter_app_migrations
> ```

### 2.3 正式部署

```bash
node scripts/deploy.mjs \
  --url https://<worker名>.<子域>.workers.dev \
  --secrets-file .prod.secrets
```

- `--url` **必须与 `STARTER_COMMERCE_ORIGIN` 逐字相等**，否则脚本直接报错退出（`Match the exact deployment origin and --url.`）。
- `--secrets-file` 是 secret 绑定文件，**不要把密钥写进普通环境变量或提交进 git**。

### 2.4 绑定自定义域

`scripts/deploy.mjs` 的 `targetOrigin()` **强制 `--url` 必须是 `*.workers.dev`**，部署脚本本身不支持自定义域；`cf` CLI 里也**没有找到自定义域子命令**（未核实到任何 `cf workers domains` 类命令）。

自定义域走 Dashboard（[官方文档](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)，2026-12-16 核实）：

1. Workers & Pages → 你的 Worker → Settings → Domains & Routes → Add → Custom Domain
2. Cloudflare 自动建 DNS 记录并签发证书
3. **apex（裸域）和 www 互不覆盖**。要两者都通，需要额外一条 Redirect Rule + 一条代理 A 记录（`192.0.2.0`）或 AAAA（`100::`）

> 🔴 **`A7S_DOMAIN` 必须与实际访问的 origin 严格相等**（`src/admin/auth.ts` 的 `isOwner` 用 `url.origin === 'https://' + A7S_DOMAIN` 判断，且 `A7S_DOMAIN` 是**纯主机名、不带协议**）。
> 用户从 `www.example.com` 进来、而 `A7S_DOMAIN=example.com` → **owner 身份永远不成立**，且没有任何报错提示。绑域前先定死用哪个主机名。

---

## 3. 环境变量

### 3.1 构建期变量（部署时读 `process.env`，不是 `.dev.vars`）

`.dev.vars` 只在 `cf dev` 运行时生效。`cloudflare.config.ts` 是**构建期**读 `process.env` 的，所以部署前这些必须 export 到进程环境（`start-local.sh` 里手动 export `STARTER_RATE_LIMIT_DB_ID` 就是这个原因）。

| 变量 | 作用 | 取值 |
|---|---|---|
| `STARTER_COMMERCE_ACTIVE` | 启用 commerce | `true` |
| `STARTER_COMMERCE_DB_ID` | D1 UUID | 36 位，`cf d1 list` 查 |
| `STARTER_COMMERCE_ORIGIN` | 站点 origin | 必须与 `--url` 逐字相等 |
| `STARTER_COMMERCE_MODE` | 计费模式 | `test`（人工收款）或 `live`（真实支付） |
| `STARTER_COMMERCE_CATALOG` | 声明 `COMMERCE_CATALOG` secret 绑定 | `true` |
| `STARTER_COMMERCE_PASSWORD` | 声明 `COMMERCE_PASSWORD_AUTH` secret 绑定 | `true` |
| `STARTER_STRIPE_ENABLED` / `STARTER_DODO_ENABLED` / `STARTER_WAFFO_ENABLED` | 支付通道开关 | `true` 才启用对应通道 |

### 3.2 运行时 secret（放 `--secrets-file`，不进 git）

| Secret | 作用 | 要求 |
|---|---|---|
| `COMMERCE_CATALOG` | 商品目录 JSON | 见第 4 节，格式错 → `catalog_invalid` 503 |
| `COMMERCE_AUTH_SECRET` | 登录哈希与人工开通的 HMAC 密钥 | ≥ 32 字符，**线上与 `grant_subscription.mjs` 必须用同一个** |
| `COMMERCE_MODE` | 计费模式 | `test` 或 `live` |
| `DEMO_MODE` | `false` 才真正计费 | 见下方门禁 |
| `SESSION_SECRET` | 会话 | ≥ 32 字符 |
| `DEMO_ACCESS_CODE` | demo 访问码 | ≥ 24 字符（本地预览用） |

**计费门禁**（`src/commerce/billing.ts` 的 `mode()`，四条全满足才收费）：

```
DEMO_MODE === 'false'
且 COMMERCE_MODE ∈ {test, live}
且 TEST_PROTECTION !== 'true'
且 非 MEDIA_OWNER_MODE / 非 OFFICIAL_DEMO
```

任一不满足 → demo 放行（本地开发不会被锁死）。

### 3.3 A7s

| 变量 | 作用 |
|---|---|
| `A7S_DOMAIN` | 纯主机名，必须与访问 origin 严格相等（见 2.4） |
| `A7S_OWNER_EMAIL` | owner 邮箱 |
| `A7S_ADMIN_AUTH` | owner 认证（`account` / `access`） |
| `A7S_ENABLED` / `A7S_SITE_ID` / `A7S_SITE_KEY` | 行为追踪 |

自检缺哪些：`node scripts/a7s_check.mjs`。

> 前端的 A7s **引导入口已在源码里写死关闭，不是环境变量**，部署不会把它重新打开：
> - `src/studio/StudioApp.tsx` 的 `SHOW_A7S_LINKS = false`：顶部「Connect A7s.ai」、侧栏行为分析、底部分析卡片
> - `src/studio/Wish.tsx`：底部「发布到 A7s / 行为分析示例」（独立的一处写死，不走上面那个常量）
>
> 路由 `/analytics-preview`、`/starter-owner` 本身仍可达，只是页面上没有入口。要重新打开得改源码重新部署。

### 3.4 其它

| 变量 | 层级 | 用途 |
|---|---|---|
| `STARTER_RENDER_AGENT_URL` | 构建期 | Worker 调渲染机的地址（默认 `http://127.0.0.1:8788`，云端必填） |
| `STARTER_RENDER_AGENT_TOKEN` | 构建期 | 渲染机鉴权 token（不设则渲染机开放，**生产必设**） |
| `TREND_LLM_PROVIDER` | 渲染机 | `ollama`（本机）/ `openai`（云端 OpenAI 兼容） |
| `TREND_LLM_CLOUD_URL` / `_KEY` / `_MODEL` | 渲染机 | 云 LLM 端点 / key / 模型（如 MiniMax） |
| `TREND_LLM_CLOUD_MAX_TOKENS` | 渲染机 | 云 LLM max_tokens（推理模型要给够，默认 8192） |
| `TREND_LLM_CLOUD_REASONING_EFFORT` | 渲染机 | 推理强度，**默认 `low`**（实测 440s→136s）；写 `auto` 走云端默认 |
| `TREND_ASR_PROVIDER` / `TREND_ASR_CLOUD_URL` / `_KEY` / `_MODEL` | 渲染机 | 云 ASR（当前仍用本地 mlx-whisper） |

> 渲染机启动脚本：`scripts/start-render-agent-cloud.sh`（key 只从钥匙串读，不进命令行）。

## 4. commerce 商品目录

`COMMERCE_CATALOG` 是 secret，内容为 JSON。格式要求（`src/commerce/billing.ts` 的 `catalog()` 校验，错一项就 `catalog_invalid` 503）：

- 金额用**分**（整数）
- `currency` 三位大写
- `kind: "subscription"` + `interval: "monthly"`
- `refs` 的 ref 匹配 `/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/`
- `display` 只能是 `en | zh | ja | ko | de | fr | es | pt` 这 8 种

三档 SKU 名 `trend_lite` / `trend_pro` / `trend_studio` 是 `trendPlanIdFromSku` 的**硬约定**（正则匹配），改名会导致档位识别失败。拆解额度 30 / 150 / 500 条；出片额度 0 / 150 / 300 条。

```json
{
  "currency": "CNY",
  "products": [
    {
      "sku": "trend_lite",
      "kind": "subscription",
      "interval": "monthly",
      "amount": 9900,
      "currency": "CNY",
      "quota": 30,
      "refs": { "manual": "trend_lite_monthly" },
      "display": {
        "zh": { "name": "拆解版", "description": "每月 30 次爆款拆解" },
        "en": { "name": "Teardown", "description": "30 teardowns per month" }
      }
    },
    {
      "sku": "trend_pro",
      "kind": "subscription",
      "interval": "monthly",
      "amount": 19900,
      "currency": "CNY",
      "quota": 150,
      "refs": { "manual": "trend_pro_monthly" },
      "display": {
        "zh": { "name": "二创版", "description": "每月 150 次，含二创与成片" },
        "en": { "name": "Remix", "description": "150 per month, remix and film included" }
      }
    },
    {
      "sku": "trend_studio",
      "kind": "subscription",
      "interval": "monthly",
      "amount": 29900,
      "currency": "CNY",
      "quota": 500,
      "refs": { "manual": "trend_studio_monthly" },
      "display": {
        "zh": { "name": "工作室版", "description": "每月 500 次，全部功能" },
        "en": { "name": "Studio", "description": "500 per month, everything" }
      }
    }
  ]
}
```

> ⚠️ 上面 JSON 的**字段名（`products` / `quota` / `refs` 的键名）请以 `docs/订阅与收费-上线指南.md` 里那份已通过单测的 JSON 为准** —— 本文这份是按 `catalog()` 的校验规则整理的，**未单独跑过 `catalog()` 解析**。两份不一致时，以上线指南那份为准。

### test 与 live 的区别

| | `COMMERCE_MODE=test` | `COMMERCE_MODE=live` |
|---|---|---|
| 用途 | 人工收款（当前选择） | 真实支付通道扣款 |
| 开通方式 | `scripts/grant_subscription.mjs` 手动插订阅行 | 用户付款 → 通道 webhook 回调 |
| 过期 | **不会自动过期**，必须自己跑 `--expire` | 通道 webhook 的 `ended` 事件驱动 |
| 需要 | 无支付资质 | Stripe 需海外主体；Dodo / Waffo 面向国内 |

---

## 5. 人工收款闭环

订阅在 commerce 里就是 `starter_orders` 表的一行（`kind='subscription'`、`status='paid'`、`subscription_status='active'`）。
人工开通 = 插入这一行。

**为什么要单独记到期**：commerce 的过期靠支付通道 webhook（`event.state==='ended'` → `subscription_status='ended'`）。
没有通道就没有 webhook → **人工开通的订阅永不过期**。所以 `0006_trend_grants.sql` 另建了 `starter_manual_grants` 表记到期时间，靠 `--expire` 定期回收。

### 开通

```bash
export CLOUDFLARE_ACCOUNT_ID=<账号ID>
export CLOUDFLARE_API_TOKEN=<API Token>
export COMMERCE_DB_ID=<D1 UUID>
export COMMERCE_AUTH_SECRET=<与线上完全一致，≥32>

node scripts/grant_subscription.mjs \
  --email user@example.com \
  --plan pro \
  --days 30 \
  --note "首月试用，微信转账已核"
```

- `--plan`：`lite` / `pro` / `studio`
- `--days`：1–366，默认 30
- `--email`：用户**注册邮箱**（脚本用 `HMAC-SHA256(COMMERCE_AUTH_SECRET, 'email:'+email)` 找用户，找不到说明该邮箱还没注册）
- 写入 `starter_orders`（`provider='admin'`）+ `starter_manual_grants`

### 查看与回收

```bash
node scripts/grant_subscription.mjs --list      # 列出人工开通的订阅
node scripts/grant_subscription.mjs --expire    # 回收已到期的
```

`--expire` 要**定期跑**（cron 或手动），否则到期用户会一直享受付费额度。

> 收款账号（微信 / 支付宝）仓库里没有，按你自己的收款方式填，不进代码。

---

## 6. 媒体层拓扑

### A. 自用 / tunnel（0 额外成本）

渲染机继续跑在你 Mac 上（`node scripts/render-agent.mjs`，监听 8788），用 Cloudflare Tunnel 或同类内网穿透把它暴露出去，`RENDER_AGENT_URL` 指向穿透地址。

- **优点**：0 成本，现有代码不用改；**功能最全**（趋势拆解 + 一键出片都在本机跑）
- **缺点**：你的电脑必须一直开着；带宽和稳定性受家里网络限制；只适合自己用或少量内测
- ✅ `RENDER_AGENT_URL` / `RENDER_AGENT_TOKEN` 的生产绑定**已实现**（见 3.4 与附录 C）

### B. Cloudflare Containers（**已实现**，但只覆盖「一键出片装配」）

`media/config.ts` 已经把媒体层接进 Cloudflare Containers：

| 项 | 实际值 |
|---|---|
| 容器 | `<worker名>-media`，镜像来自 `media/Dockerfile`（debian + ffmpeg + python3 + CJK 字体） |
| 实例规格 | `standard-2`，`maxInstances = media.rendererPoolSize`（默认 4，可配到 32） |
| 调度 | Durable Object `MediaRenderer`（sqlite storage + container binding） |
| 容器内服务 | `media/render.py`，只暴露 `POST /render` —— **装配**（视频/配音/字幕/打包/发布包） |
| 额外资源 | 私有 R2 bucket + Queue，媒体迁移用独立历史表 `starter_media_migrations` |
| 前提 | **Workers 付费计划**（Containers 不在免费档） |

⚠️ **容器覆盖不到趋势拆解那条链**。下载 / ASR / LLM 拆解 / 出图 provider 全在
`scripts/render-agent.mjs`（Node，本机）里 —— 容器里的 `render.py` 不做这些。
所以真要「趋势拆解也全云端」，得走 **C 路（独立云渲染机）**；只用 B 的话，
爆款拆解仍需 A（Mac + Tunnel）或 C。

### C. 独立云渲染机（2C4G 服务器，**架构设想，仓库里没有代码**）

一台轻量服务器（2C4G 足够）跑下载 / 抽帧 / 装配这些纯 CPU 的活；ASR、LLM、出图走云 API。
`docs/媒体层全云端部署.md` 是这条路线的落地清单（服务器规格、依赖、环境变量、systemd、HTTPS）。

| 环节 | 云端方案 | 单条成本量级 |
|---|---|---|
| ASR | 云语音识别 | ≈ 0.01 元 |
| 拆解 LLM | 云大模型 | ≈ 0.02 元 |
| 出图 10 镜 | 即梦 / 小云雀 | ≈ 0.60 元 |
| 配音 | 云 TTS | 0–0.05 元 |
| **合计** | | **≈ 0.63 元/条** |

按这个单价：99 档 30 条成本约 19 元（健康）；199 档 150 条约 95 元（薄）。299 档拆解仍是 500 条，出片单独封顶 300 条，满额成本大约 195 元，售价 299 元。

**C 路当前差距（诚实说明）**：

- `scripts/render-agent.mjs` 是写死本机路径的单进程（本机 ffmpeg、本机 mlx-whisper、本机 Ollama、本机 ComfyUI）。
- 「2C4G 服务器跑下载/抽帧/装配 + 云 API」的**代码还没在本仓库实现** —— 有部署清单，没有现成镜像。
- 这条路做完之前，外部付费用户无法真正完成拆解和出片（A 路可以，只要你的 Mac 开着）。

---

## 7. 验收清单

部署后逐条执行。命令里的 `$ORIGIN` 换成你的实际地址。

| # | 检查 | 命令 / 操作 | 期望 |
|---|---|---|---|
| 1 | Worker 可访问 | `curl -s -o /dev/null -w '%{http_code}' $ORIGIN/` | `200` |
| 2 | 配置下发 | `curl -s $ORIGIN/api/config` | JSON 里 `"showSubscribe": true` |
| 3 | 三档套餐卡 | 浏览器打开站点 → 爆款拆解 | 看到 99 / 199 / 299 三张卡 |
| 4 | 购买链接 | 点非当前档位的「订阅」 | 跳到 `/account?sku=trend_lite`（或 pro / studio） |
| 5 | A7s 入口已隐藏 | 全站搜索 | 无「Connect A7s.ai」按钮、无指向 `a7s.ai` 的链接 |
| 6 | A7s 页面仍可达 | `curl -s -o /dev/null -w '%{http_code}' $ORIGIN/analytics-preview` | 非 404（未登录时是 401/403，正常） |
| 7 | owner 面板 | 用 owner 身份访问 `$ORIGIN/admin` | 200；非 owner 访问返回 403 |
| 8 | 迁移表存在 | `cf d1 execute <db> --command "SELECT name FROM sqlite_master WHERE type='table'"` | 含 `d1_migrations`、`starter_orders`；做人工收款的话还要有 `starter_manual_grants` |
| 9 | 计费模式 | `curl -s $ORIGIN/api/config` | `mode` 字段符合预期（`demo` / 计费中） |
| 10 | 渲染机连通 | Worker 日志里看一次拆解请求 | 能连上 `RENDER_AGENT_URL`；连不上会返回明确错误而不是假装成功 |

---

## 8. 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| `Match the exact deployment origin and --url.` | `--url` 与 `STARTER_COMMERCE_ORIGIN` 不一致 | 两者改成逐字相同 |
| owner 身份永远不成立、无报错 | `A7S_DOMAIN` 与实际访问的主机名不一致（www / 裸域） | 统一成一个主机名，改 `A7S_DOMAIN` 后重新部署 |
| `catalog_invalid` 503 | `COMMERCE_CATALOG` JSON 不合规 | 对照第 4 节逐项查：金额用分、currency 三位大写、`kind`+`interval`、`display` 语言、`refs` 字符集 |
| 购买后没有订阅 | 用户付的款没有对应的开通动作 | `test` 模式下要手动跑 `grant_subscription.mjs`；`live` 模式查 webhook 是否到达 `/api/commerce/webhooks/<provider>` |
| 到期用户仍是付费状态 | 人工开通的订阅不会自动过期 | 跑 `node scripts/grant_subscription.mjs --expire`，并设定期任务 |
| 拆解请求失败、提示连不上渲染机 | Worker 访问不到 `127.0.0.1:8788`（那是你的 Mac） | 见第 6 节：tunnel 或等全云端媒体层 |
| 本地 `cf dev` 没有 D1 | `cloudflare.config.ts` 构建期读不到 DB id | `start-local.sh` 会从 `.dev.vars` 读出并 export；手动启动时要自己 export `STARTER_RATE_LIMIT_DB_ID` |
| 单测里 `import.meta.glob is not a function` | `import.meta.glob` 是 Vite 专有，Node 里没有 | 这是测试环境问题，不影响部署；给单测用的模块不要直接 import 只在 Vite 成立的模块 |
| 迁移报历史顺序不符 | 手动改过已应用的迁移文件 | **不要改已应用的迁移**；新增用下一个编号 |
| `COMMERCE_AUTH_SECRET` 相关报错 | secret 短于 32 字符，或线上与脚本用的不是同一个 | 统一成同一个 ≥32 字符的值 |
| D1 缺失报错 | 没传 UUID 也没授权创建 | 加 `--create-missing --apply-migrations` |

---

## 附录 A · 变量速查

| 变量 | 层级 | 用途 |
|---|---|---|
| `STARTER_COMMERCE_ACTIVE` | 构建期 | 启用 commerce |
| `STARTER_COMMERCE_DB_ID` | 构建期 | D1 UUID |
| `STARTER_COMMERCE_ORIGIN` | 构建期 | 站点 origin，必须与 `--url` 逐字相等 |
| `STARTER_COMMERCE_MODE` | 构建期 | `test` / `live` |
| `STARTER_COMMERCE_CATALOG` | 构建期 | 声明 catalog secret 绑定 |
| `STARTER_COMMERCE_PASSWORD` | 构建期 | 声明密码认证 secret 绑定 |
| `STARTER_STRIPE_ENABLED` / `STARTER_DODO_ENABLED` / `STARTER_WAFFO_ENABLED` | 构建期 | 支付通道开关 |
| `STARTER_RATE_LIMIT_DB_ID` | 构建期 | 本地限流 D1（`start-local.sh` 会 export） |
| `COMMERCE_CATALOG` | 运行时 secret | 商品目录 JSON |
| `COMMERCE_AUTH_SECRET` | 运行时 secret | HMAC 密钥，≥32 |
| `COMMERCE_MODE` | 运行时 | `test` / `live` |
| `DEMO_MODE` | 运行时 | `false` 才计费 |
| `SESSION_SECRET` | 运行时 | 会话密钥，≥32 |
| `DEMO_ACCESS_CODE` | 运行时 | demo 访问码，≥24 |
| `CLOUDFLARE_ACCOUNT_ID` | 脚本用 | `grant_subscription.mjs` 访问 D1 |
| `CLOUDFLARE_API_TOKEN` | 脚本用 | 同上 |
| `COMMERCE_DB_ID` | 脚本用 | 同上，D1 UUID |
| `STARTER_RENDER_AGENT_URL` | 构建期 | Worker 要访问的渲染机地址（A 路 = Tunnel 公网地址；C 路 = 云渲染机） |
| `STARTER_RENDER_AGENT_TOKEN` | 构建期 | 渲染机 bearer token（`RENDER_AGENT_TOKEN`，常量时间比较） |
| `A7S_DOMAIN` | 运行时 | 纯主机名，必须与 origin 严格相等 |
| `A7S_OWNER_EMAIL` | 运行时 | owner 邮箱 |
| `A7S_ADMIN_AUTH` | 运行时 | owner 认证 |
| `A7S_ENABLED` / `A7S_SITE_ID` / `A7S_SITE_KEY` | 运行时 | 行为追踪 |
| `SHOW_SUBSCRIBE` | 运行时 | 默认显示，`false` 才隐藏 |
| `RENDER_AGENT_URL` | 运行时 | 渲染机地址，默认 `http://127.0.0.1:8788`，生产绑定未实现 |

> `COMMERCE_DB` **不是环境变量**。它是 D1 绑定名，由 `bindings.d1` 声明时固定，运行时改不了。

## 附录 B · 命令出处

| 命令 / 参数 | 出处 |
|---|---|
| `scripts/deploy.mjs` 的 `--url` `--secrets-file` `--dry-run` `--create-missing` `--apply-migrations` `--local-db` `--remote-check` `--reuse-media` `--repair-triggers` `--discover-url` | `scripts/deploy.mjs` |
| `pnpm run deploy` / `deploy:check` | `package.json` |
| `cf d1 migrations apply <db> --dir migrations --table starter_app_migrations` | `cf d1 migrations apply --help` |
| `scripts/grant_subscription.mjs` 的 `--email` `--plan` `--days` `--note` `--list` `--expire` | `scripts/grant_subscription.mjs` |
| 计费门禁四条件 | `src/commerce/billing.ts` `mode()` |
| catalog 校验规则 | `src/commerce/billing.ts` `catalog()` |
| `A7S_DOMAIN` 严格相等判断 | `src/admin/auth.ts` `isOwner` |
| `SHOW_SUBSCRIBE` 默认显示 | `src/server.ts`（仅 `=== 'false'` 时隐藏） |
| `RENDER_AGENT_URL` 默认值 | `src/clip-api.ts` |
| 自定义域 Dashboard 步骤 | [Cloudflare 文档](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)（2026-12-16） |

## 附录 C · 未核实 / 未实现（不要当成事实）

> 最后复核：2026-12-21 21:30。

1. **自定义域没有 CLI 命令**。`cf workers domains`、`cf workers scripts subdomains` 均报 Unknown command；
   2026-12-21 用 wrangler 4.176.1 复核，`wrangler --help` 里仍没有 domain/route 命令。**文档只给 Dashboard 步骤。**
2. **Workers 免费/付费额度的具体数字**未取到权威值，只给了文档链接。
3. ~~媒体层 B（全云端）没有代码~~ → **部分过时，已修正**：
   - **已实现**：Cloudflare Containers 媒体层（`media/config.ts` + `media/Dockerfile` + `media/render.py`），
     Durable Object `MediaRenderer` 调度 `standard-2` 容器池，私有 R2 + Queue + 独立迁移表。
     **但容器只做「出片装配」（`POST /render`），不含趋势拆解链。**
   - **仍未实现**：C 路「独立云渲染机」的代码（`render-agent.mjs` 上云）—— 只有部署清单。
4. **第 4 节的 `COMMERCE_CATALOG` JSON 未单独跑过 `catalog()` 解析**，字段名以 `docs/订阅与收费-上线指南.md` 里已通过单测的版本为准。
5. ~~`RENDER_AGENT_URL` 的生产绑定未实现~~ → **已过时，已修正**：
   `src/clip-api.ts` / `src/trend-api.ts` 都读 `env.RENDER_AGENT_URL` + `env.RENDER_AGENT_TOKEN`，
   `cloudflare.config.ts` 把 `STARTER_RENDER_AGENT_URL` / `STARTER_RENDER_AGENT_TOKEN` 绑进去，
   渲染机侧用 `timingSafeEqual` 做常量时间比较。**云端 Worker → 渲染机这条路已通。**
6. **收款账号**仓库里没有，需自行填写。
7. **本机没有 Cloudflare 凭证**（无 `cf` 登录 profile、无 `CLOUDFLARE_API_TOKEN`）——
   2026-12-21 只跑到 `deploy:check`（`--dry-run`）为止：本地构建 + `cf deploy --dry-run` 通过，
   Worker gzip **583,744 字节**，基础档只需 `DEMO_ACCESS_CODE` + `SESSION_SECRET` 两个 secret。
   **真实部署（建 D1 / 上传 / 绑域）尚未执行过。**
