# 私有文件、Agent 密钥与站主运营目录

[English](resources.md) · [账户接入](setup.zh-CN.md)

这些功能随可选的 Commerce 模块安装。未安装该模块的站点无需配置账户数据库或密钥。文件库沿用媒体模块的私有 R2 存储桶。请关闭桶的公开访问。文件库不提供上传入口，也不会重复保存结果。

## 安装与升级

1. 安装 Commerce，按顺序对其 D1 数据库应用 `commerce/migrations` 下的所有迁移（至 `0008_consistency_and_hardening.sql`）。启用媒体时，在同一数据库应用 `media/migrations`。不要改变已有数据库的环境归属。生成器会保留已有源码。升级已定制的 Commerce 项目时，请先合入 Worker、账户和媒体模块变更，再启用面板。
2. `0005_resources.sql` 在迁移时不依赖媒体表，它会增加清理队列并为新旧密钥摘要建立管理记录。`0006_auth_and_audit.sql` 会重建修复后的跨批次退款触发器，并新增可选密码凭证、已验证 OAuth 身份关联、账户封禁/注销状态、站主不可变审计日志与复核结案表。`0007_integrity_and_verification.sql` 会安全重建历史订单、账本、任务与调分表，使业务语义、列默认值（`email_verified DEFAULT 0`）、索引与触发器保护在全部升级路径等价收敛，并补齐持久 `email_verified`、结构化 `task_kind` 与唯一 `request_id` 幂等键。`0008_consistency_and_hardening.sql` 保持 `starter_payment_events` 四列向后兼容，新增 `starter_payment_event_details`、`starter_pending_renewals`、`starter_early_refunds` 与 `starter_active_service_windows`，将 `starter_charges` 周期唯一约束改为仅生效于未退款有效记录，并在数据库层强制锁定审计表不可修改与不可删除。升级 Commerce 时须将运行时代码与编号迁移成套发布，并先通过重复 Owner 与存量重叠付款预检，切勿将新版迁移单独套用于旧版 Commerce 运行时代码。
3. 账户页按启用的栏目分别挂载一次 `src/commerce/resource-slot.tsx` 中的 `AccountSlot`。组件自身提供标题和锚点。传入当前会话和账户信息，账户变更时清空界面，请求失效时通过账户页的刷新回调恢复。只保留一个密钥管理入口。
4. 在一次性生成的项目中关闭线上媒体后，可运行以下本机检查。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test:commerce
STARTER_COMMERCE_FIXTURE="$PWD" pnpm test:media
node commerce/local.mjs --migrate-only --port 5173
node commerce/local.mjs --teams --agent --port 5173
```

最后一条命令在回环地址启动 Worker 和本机 D1。省略对应参数即可跳过团队和密钥功能。没有绑定存储桶时，内存测试仍会模拟文件、移除成员和清理失败。

## 文件与密钥

- 在 `/account#files` 按格式筛选完成的输出。团队成员可以读取本团队共享结果，只有任务创建者和当前账户所有者能够删除。压缩包可能含有相同内容，因此删除文件时会同时撤下该任务的压缩包。即使 R2 清理失败，下载链接也会先失效。选择重试即可继续清理，不影响额度记录和已经下载的副本。
- 在 `/account#keys` 为密钥命名，创建后立即保存。服务端只保留用于认证的摘要。如果未收到创建响应，先刷新并撤销对应密钥，再重新创建。密钥默认只读，完整媒体权限可创建和取消任务，可能消耗额度。每把密钥都绑定创建者和所选账户。
- Agent 访问需启用 `STARTER_COMMERCE_AGENT=true`。真实 REST 与 MCP 还需要按生成项目的 `media/setup.md` 完成[媒体配置](https://github.com/A7s-AI/a7s-builder/blob/main/template/media/setup.md)并启用外部访问。全部密钥创建与撤销已统一收敛至 `/api/commerce/keys` 与 `/api/commerce/keys/revoke`，并启用滑动窗口速率限制。
- 浏览器以会话 Cookie、`X-Account-Scope` 和当前 `X-Account-Session` 标记请求 `/api/commerce/files` 和 `/api/commerce/keys`，页码 `page` 从 0 开始。用返回的任务与资产组合请求 `files/download` 和 `files/remove`。修改操作采用同源 JSON POST。创建时向 `keys` 传入 `label` 和 `permission`（`read` 或 `media`）。撤销时向 `keys/revoke` 传入列表中的 `id`。

## 站主运营目录与审计操作

安装 a7S 模块并配置站主认证后，从 `/admin` 打开 `/owner/directory`。使用 Cloudflare Access 时，请为 `/owner/directory` 和 `/api/owner/directory*` 应用与增长面板相同的应用和策略。页面与接口均在服务端核验站主身份，本机演示账户无权访问。

支持完整显示名称、邮箱或 ID 前缀查询。尚未绑定邮箱的 Google 用户请用显示名称或 ID 查找。邮箱使用登录指纹匹配。每条成员关系显示该账户余额。

经核验的站主可在同源校验、滑动窗口限流与显式二次确认保护下执行三项核心运营写操作：

- **封禁 / 解封用户**（`POST /api/owner/directory/ban`）：记录原因与可选到期时间，封禁瞬间吊销其全部活跃会话与 Agent 密钥，并阻断新登录与 API/MCP 调用。
- **人工补偿 / 扣除积分**（`POST /api/owner/directory/credits`）：严格通过可追溯的 `admin_adjust` 账本流水发放，或按先到期先扣顺序（按过期时间升序，同到期时间再按生效时间与 ID 升序）原子扣减，在同一事务内生成精确余额快照并支持 `request_id` 幂等去重，杜绝负数余额。传入相同 `requestId` 可对重试及并发扣尽余额返回一致幂等快照；省略 `requestId` 时每次请求均视为独立调分，不自动去重。
- **退款与异常复核结案**（`POST /api/owner/directory/reviews/resolve`）：标记复核条目为已处理，记录处理备注、操作人与时间戳。

所有写操作均写入不可变审计表 `starter_admin_audit`，可在「审计日志」标签页（`GET /api/owner/directory?view=audit`）实时查询。技术支持：`builder@a7s.ai` · 版权所有 © A7s AI。
