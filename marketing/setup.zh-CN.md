# 营销外壳模块配置（Marketing Module）

[English](setup.md)

可选的 `marketing` 模块在不覆盖你已有首页和工作台的前提下，为项目一次性补齐 8 语种完整产品官网外壳：

- `/landing` — 8 语种产品落地页（Hero、特性、工作流、FAQ、CTA 与页脚）
- `/pricing` — 由 `src/marketing/pricing-config.ts` 驱动的月付/年付切换定价页（支持订阅、积分包与一次性买断卡片；在 `catalogConfigured: true` 前明确标示为示例价格，接入 Commerce 后自动带 `?sku=<sku>` 跳转 `/account`）
- `/blog` 与 `/blog/$slug` — 基于本地 Markdown + Frontmatter（`src/marketing/content/blog/`）的博客系统（未知文章返回 HTTP `404` 及 `noindex, nofollow`）
- `/changelog` — 基于 `src/marketing/content/changelog.md` 的版本更新日志
- `/waitlist` 与 `POST /api/marketing/waitlist` — 带限流、去重、邮箱严格校验、隐私提示与可选 A7s.ai 行为事件（`waitlist_signup`）的候补名单 / 邮件订阅接口

## 可选：将落地页设为首页 `/`

交互工作台始终挂载在 `/studio`。默认情况下 `/landing` 不会改动你的 `src/routes/index.tsx`。如果你希望访问 `/` 时直接展示落地页、同时保留 `/studio` 作为工作台，可将 `src/routes/index.tsx` 替换为：

```tsx
import { createFileRoute } from '@tanstack/react-router'
import { LandingView } from '../marketing/LandingView'
import { buildHeadMeta } from '../seo'
import { officialDemo, siteSeo, testProtection } from '../studio/site'

export const Route = createFileRoute('/')({
  head: () => buildHeadMeta({
    title: siteSeo.title || siteSeo.siteName || 'Launch Studio',
    description: siteSeo.description,
    siteName: siteSeo.siteName,
    siteUrl: siteSeo.siteUrl,
    canonicalPath: '/',
    ogImage: siteSeo.ogImage,
    twitterCard: siteSeo.twitterCard,
    robots: { officialDemo, testProtection },
  }),
  component: () => <LandingView studioPath="/studio" />,
})
```

`MarketingLayout` 与 `LandingView` 中的所有「打开工作台 / 体验工作台」按钮均读取 `studioPath`（默认 `'/studio'`），并自动透传当前 `?lang=<locale>` 语言参数。

## 与 Commerce 商品目录对齐定价

编辑 `src/marketing/pricing-config.ts`，使其中的 SKU 与价格和 `COMMERCE_CATALOG`（见 `commerce/setup.zh-CN.md`）保持一致：

- 默认示例 SKU：`pro-monthly`（`$9/月`，每周期 100 积分）、`credits-100`（`$5`，100 积分包）、`watermark-removal`（`$7.50` 一次性解锁）。
- 预览阶段保持 `catalogConfigured: false`，让 `/pricing` 清晰提示当前为示例价，避免误导访客。
- Commerce 与 `COMMERCE_CATALOG` 上线后，将 `catalogConfigured` 设为 `true`，按钮即路由至 `/account?sku=<sku>&lang=<locale>`。

## 生产环境持久化候补名单（D1 必填）

- **本地预览（`localhost` / `127.0.0.1` / `[::1]`）**：未绑定数据库时，`POST /api/marketing/waitlist` 会显式启用进程内预览存储并返回 `storage: "memory_preview"`。
- **生产部署**：必须绑定 `WAITLIST_DB`（或复用 `COMMERCE_DB`）。未绑定时生产环境返回 `503 waitlist_storage_unconfigured`；D1 写入异常时返回 `503 waitlist_storage_unavailable`（绝不静默降级为内存或假装返回 `201`）。

### 1. 在 `cloudflare.config.ts` 绑定 `WAITLIST_DB`

```ts
// 在 cloudflare.config.ts 的 worker.env 中添加：
WAITLIST_DB: bindings.d1({ id: process.env.STARTER_WAITLIST_DB_ID! }),
```

### 2. 应用 Waitlist D1 迁移

```sh
pnpm exec cf d1 migrations list "$STARTER_WAITLIST_DB_ID" --dir marketing/migrations --table starter_marketing_migrations
pnpm exec cf d1 migrations apply "$STARTER_WAITLIST_DB_ID" --dir marketing/migrations --table starter_marketing_migrations
```

### 3. 验证重启后持久化

1. 在 `/waitlist` 提交测试邮箱，确认返回 HTTP `201` 与 `{"ok":true,"status":"subscribed","storage":"d1"}`。
2. 重启本地 Worker（或查询远端 D1）并读回记录：

```sh
pnpm exec cf d1 raw "$STARTER_WAITLIST_DB_ID" --sql "SELECT email_hash, source, locale, created_at FROM starter_marketing_waitlist ORDER BY created_at DESC LIMIT 5"
```

3. 重复提交同一邮箱，确认返回 HTTP `200` 与 `{"ok":true,"status":"already_subscribed","storage":"d1"}`。
