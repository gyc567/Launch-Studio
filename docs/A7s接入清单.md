# 接入 A7s.ai · 清单

> 状态（2026-12-18）：**代码侧已就绪**，缺的是平台凭证与域名。
> 自检：`node scripts/a7s_check.mjs` → 会逐项列出还缺什么。

---

## 一、代码侧已经做了什么

| 能力 | 位置 | 状态 |
|---|---|---|
| A7s feature 启用 | `src/features/installed/a7s.ts` | ✅ 已启用（`installed('a7s')` 为真） |
| owner 后台入口 | Studio 侧栏 owner 入口 → `/owner/directory` | ✅ 代码就绪，缺 owner 认证配置 |
| A7s 站点追踪 | `https://a7s.ai/js/a7s.js` | ✅ 代码就绪，缺 `A7S_SITE_ID` / `A7S_SITE_KEY` |
| 增长入口 | `https://launch.a7s.ai/` | ✅ 代码就绪 |
| **订阅按钮隐藏** | 一键剪辑订阅区 + TrendLab 三档套餐 | ✅ **默认隐藏**（见下） |

### 关于「先把这个按钮隐藏掉」
订阅/购买入口现在**默认不显示**（一键剪辑的 39.9 元订阅区、TrendLab 的 99/199/299 三档套餐，
以及所有「去升级」链接全部隐藏）。原因：接入 A7s.ai 后，订阅由平台统一处理，
页面不该出现两套订阅入口。

- **后端门禁照旧生效** —— 该锁的功能还是锁着，只是入口不见了。
- 要自己开卖：部署环境加 `SHOW_SUBSCRIBE=true`，两处入口一起回来。
- 开关由 `/api/config` 的 `showSubscribe` 下发（`src/server.ts` → `src/catalog.ts` → 前端 props）。

---

## 二、还缺什么（`node scripts/a7s_check.mjs` 会实时列）

### ① 站点与 owner 认证
| 变量 | 说明 |
|---|---|
| `A7S_DOMAIN` | 你的站点域名（带 https://，必须与部署 origin 完全一致） |
| `A7S_OWNER_EMAIL` | owner 账号邮箱（判定「你是不是站长」） |
| `A7S_ADMIN_AUTH` | `account`（用 commerce 账号登录）或 `access`（Cloudflare Access JWT） |
| `A7S_ACCESS_TEAM` / `A7S_ACCESS_AUD` | 仅 `access` 模式需要 |

owner 认证逻辑在 `src/admin/auth.ts` 的 `isOwner()`：要求 `A7S_DOMAIN` 与请求 origin 严格相等，
所以**本地开发拿不到 owner 权限**（这是对的）。

### ② 部署模式
| 变量 | 说明 |
|---|---|
| `STARTER_MEDIA_OWNER_DB_ID` / `STARTER_MEDIA_OWNER_ORIGIN` | owner 模式（媒体/站点数据） |
| `STARTER_COMMERCE_ACTIVE` / `STARTER_COMMERCE_DB_ID` / `STARTER_COMMERCE_ORIGIN` | commerce 模式（订阅/订单） |

owner 与 commerce 是**两套独立模式**（`scripts/deploy.mjs`：`site.media?.ownerMode` vs
`STARTER_COMMERCE_ACTIVE`）。两个都要的话，两套变量都配、D1 也建两套。

### ③ 平台追踪
`A7S_ENABLED='true'`、`A7S_SITE_ID`、`A7S_SITE_KEY`（可选 `A7S_COOKIELESS`）。

---

## 三、部署步骤

```bash
# 1. 自检（把变量填进部署环境后跑）
node scripts/a7s_check.mjs

# 2. owner 模式部署（--url 必须与 STARTER_MEDIA_OWNER_ORIGIN 完全一致）
pnpm run deploy -- --url https://你的域名 --create-missing --apply-migrations

# 3. 打开 https://你的域名/owner/directory
#    —— 管理已上架应用、credits、reviews（ban/unban）

# 4. 到 builder.a7s.ai 提交上架申请
```

⚠️ 部署脚本的硬约束（`scripts/deploy.mjs`）：
- `--url` 必须与对应模式的 ORIGIN 变量完全一致，否则直接报错；
- D1 缺失时要显式 `--create-missing --apply-migrations`，不会偷偷建；
- 换身份/换绑定需要 `--reuse-media` 之类的显式确认，不会静默覆盖。

---

## 四、上架后用户怎么付费

现在页面上的订阅入口是隐藏的（见第一节）。两条路：

1. **走 A7s 统一订阅**（当前默认）：用户在 A7s 侧开通，本站的 `commerce` 订阅记录由平台同步，
   门禁读到的就是平台给的订阅状态 → 我们的三档 SKU（`trend_lite/pro/studio`）需要与 A7s 的商品对应。
2. **自己开卖**：设 `SHOW_SUBSCRIBE=true`，页面恢复订阅入口，走 `docs/订阅与收费-上线指南.md`
   的 commerce 配置（Stripe / Dodo / Waffo，或人工收款 + `scripts/grant_subscription.mjs`）。

---

## 五、别踩的坑

- **`A7S_DOMAIN` 必须与部署 origin 严格相等** —— 写成 `https://x.com` 而部署在 `https://www.x.com`，
  owner 面板会 404，而且不报错（只是永远不是 owner）。
- **owner 与 commerce 模式互不替代** —— 只配 commerce 就没有 `/owner/directory`。
- **本地拿不到 owner 权限** —— 别在本地找 owner 入口，那是对的。
- **analytics 脚本是 `https://a7s.ai/js/a7s.js`** —— 本地 E2E 已经 stub 它（`stubAnalytics`），
  不会真的联网。
