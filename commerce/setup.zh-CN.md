# 可选账户与账务

[私有文件、Agent 密钥与站主运营目录](resources.zh-CN.md)

要给已生成的项目加积分包，在需求文件中写「加积分包」，再从 a7S Builder 仓库运行 `pnpm create:starter --target ../my-product --brief /path/to/change.md --plan` 预览，再去掉 `--plan` 安装。也可直接用 `--add credit-packs`，或在新项目用 `--modules image,credit-packs`。安装保留首页定制和历史数据，同一安装可重跑。首页的「账户与积分」进入 `/account`。如果项目使用完全自定义的根壳，在自家导航加入 `/account` 或挂载 `src/commerce/navigation.tsx` 的 `CommerceNavigation`。

## 本地预演、迁移与模拟发分

在关闭真实媒体的生成项目中执行：

```sh
pnpm install
node commerce/local.mjs
# 按需开启本地团队、Agent 与密码登录
node commerce/local.mjs --migrate-only
node commerce/local.mjs --teams --agent --password
# 本地开发 5 分钟闭环调试：模拟支付成功发分与全额退款回收（仅限回环测试库）
node commerce/local.mjs --simulate-grant 100 --sku credits-100
node commerce/local.mjs --simulate-refund latest
```

命令用官方 `cf` 列出待迁移项、应用、重放并核对环境标记。每次 D1 调用都带 `--local`，只有两次本地 apply 以 `CI=true` 和关闭 stdin 运行。独立数据库标识和本地绑定由命令生成，放在 Git 忽略的 `.cloudflare/`，同一端口可以重跑。用 `--port` 建另一套独立预览。远端迁移必须使用独立测试库 UUID 与指定账号 profile，在交互终端阅读并确认。

打开 `http://127.0.0.1:5173/` →「账户与积分」→「使用本地测试账户」。余额读本地库，回环地址不发送外部邮件、不向支付商户发起真实扣款。借助 `--simulate-grant` 与 `--simulate-refund` 可直接在本地演练购分、任务扣点、退款回收与复核完整闭环；模拟开关内置多重硬阻断，严禁在生产环境、`live` 模式或 `officialDemo` 模式下运行。

## 自建生成和扣点

已有图片工具加装 `--add media`，或从 `--modules image,media,credit-packs` 开始。按生成项目的 `media/setup.md` 或[仓库中的媒体指南](https://github.com/A7s-AI/a7s-builder/blob/main/template/media/setup.md)配置所选服务、队列、存储、媒体迁移，再由站主在 `site.config.json` 的 `media.units` 为要启用的动作明确填成本。例如确认站内一次成功生成图片值 3 积分后，才设置 `"units": { "image": 3 }`。默认首页会显示真实生成入口。若已定制首页，可直接链接到 `/media`，两处共用同一个服务端账本。

确认价格后，服务端按当前个人或团队空间预留积分。成功只扣一次，取消或终结失败会释放，同请求键重放取原任务。供应商已经接收的计算可能产生该站自己的上游费用。首页预制样例和 `/api/generate` 始终免费，无扣点和外部模型调用。自定义动作由站主核算模型、重试和业务成本，确定其积分价格后按服务端接口接入。

## 商品目录与支付沙箱验证

站主通过服务端目录配置积分包、固定功能一次性买断和订阅。保留稳定 `sku`。示例的专业版月付、100 积分包、去水印提供八语显示。自有商品建议提供按语言键设置的 `display.name` 和可选 `description`，订阅设定真实 `interval`。

支付层基于可插拔的 `PaymentAdapter` 与策略注册表实现，支持 Stripe（标准新购与续费周期自动履约；期中升降级折算差价单 `proration` 当前统一保留支付记录并转入人工复核队列 `proration_requires_review`，防止重叠周期双倍发分，待三家官方沙箱实测后按明确口径扩展）、Dodo Payments（基于已绑定商品标价正向验算百分比与固定金额 `flat` 折扣券，彻底剥离税费独立核验折扣资格）与 Waffo Pancake，新增支付商无需改动核心编排逻辑。完整配置表、独立测试站及验收步骤见 [支付沙箱联调手册](./setup.md#payment-provider-sandbox-verification)。本地可运行 `node commerce/local-smoke.mjs` 与 `node --test commerce/tests/*.test.ts` 验证本地 Worker、多通道邮件、原子条件限流、模拟支付签名、跨批次退款账本守恒与站主写操作审计。

## 顾客登录和账户设置

顾客登录只用于自建产品，按需启用。升级时沿用原身份密钥、数据库、环境标记和站点来源，并**成套发布** Commerce 运行时代码与顺序迁移至 `0008_consistency_and_hardening.sql`（切勿在旧版 Commerce 运行时上混入新版迁移）。升级前预检会自动核验重复 Owner、存量未退款重叠订阅付款及中间 5 列事件表形态；若存在多 Owner 团队请由人工确认后显式降级多余成员（`UPDATE starter_members SET role = 'member' WHERE account_id = '<account_id>' AND user_id = '<user_id>';`），若存在存量重叠付款请人工对账后再继续迁移，迁移预检绝不静默降级或冲销历史消费。

- **多通道邮件服务**：支持 Cloudflare Email Service（`STARTER_COMMERCE_EMAIL=true`）、Resend HTTP API（`STARTER_COMMERCE_RESEND=true`）与通用 HTTPS SMTP Relay 桥接（`STARTER_COMMERCE_SMTP_RELAY=true`），所有通知（登录、密码重置、邮箱验证、团队邀请）均提供八语响应式 HTML + 纯文本双格式模板并严格转义防注入。团队生成邀请时若已配置邮件通道会自动发送邀请邮件，并保留邀请码降级方案。
- **魔法链接与可选邮箱密码登录（持久邮箱验证）**：魔法链接 15 分钟有效、单次消费，确认登录自动将邮箱标记为已验证（`email_verified = 1`）。启用 `STARTER_COMMERCE_PASSWORD=true` 后可与魔法链接并存，密码注册默认处于待验证态（`email_verified = 0`），完成一次性验证链接（`#verify-email=` / `POST /api/commerce/auth/verify-email`）、魔法链接或密码重置前，不得绑定 Google、接受团队邀请或获得站主/复核权限。底层采用 Web Crypto `PBKDF2-SHA256`（100,000 次迭代 + 随机 16B salt + 恒定时间比对），并受原子条件滑动窗口限流保护。
- **Google 登录（JWKS 缓存 + 已验证同邮箱绑定）**：启用 `STARTER_COMMERCE_GOOGLE=true` 并配置 `COMMERCE_GOOGLE_ID` 与 `COMMERCE_GOOGLE_SECRET`。Google 公钥证书遵守 `Cache-Control`（至少 60 秒）缓存，遇到 `kid` 未命中自动刷新。未验证邮箱绝不静默合并账户；已登录且完成邮箱验证的用户可通过 `POST /api/commerce/auth/google/link` 主动验证同邮箱后安全绑定 Google 身份，后续任一方式进入同一账号。
- **用户自助注销账户与媒体清理**：账户设置页提供带 `DELETE` 二次确认的安全注销流程。注销前会拦截未终止的个人订阅（需先通过账单门户取消并确认终止）及未退出/未解散的团队（团队所有者可先移交所有者或解散空团队）。注销时立即吊销全部会话与 API 密钥、脱敏个人标识、将个人空间已完成媒体文件原子写入 `starter_file_purges` 待清理队列（绝不误删团队共享作品）；注销竞态下的迟到续费事件仅保留财务记录并转入人工复核（`deleted_account_payment`），绝不自动发分；最小匿名财务账本记录按合规要求保留。
- **技术支持与版权**：如有接入或安全反馈，请联系 `builder@a7s.ai`。版权所有 © A7s AI。

在一次性生成目录执行 `pnpm test:commerce`、`node commerce/local-smoke.mjs` 和 `STUDIO_TEST_CHROME=true pnpm test:e2e account-settings.spec.ts account-ui.spec.ts`。
