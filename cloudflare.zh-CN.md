# 将生成的项目部署到 Cloudflare

在生成目录内操作。使用 Node 24 LTS+（兼容 Node 26 LTS，`>=24.0.0`）、pnpm 10.34.5 和项目锁定的官方 `cf` CLI（严禁 `wrangler`）。选择只关联一个账户的授权配置。所有 cf 调用都传入 `--profile`，脚本会移除可能覆盖该配置的环境凭据。站点使用目标 Worker 的 HTTPS workers.dev 根地址。脚本不会修改 DNS、注册子域、开通套餐或连接商户。

## 选择运行模式

| 场景 | 开启方式 | 云端资源 |
| --- | --- | --- |
| 样例 | 默认 | Worker、静态资源和版本元数据 |
| 官方演示 | 同时将 `officialDemo` 和 `testProtection` 设为 true | 静态请求先经过 Worker，设置访问码、会话密钥和版本读取令牌 |
| 账务 | 安装 Commerce 并设置 `STARTER_COMMERCE_ACTIVE=true` | 专属 D1 和服务端认证密钥 |
| 账户媒体 | 另装媒体模块，启用 `media.enabled` 并设置功能价格 | 共用账务 D1，另设媒体迁移表，添加私有 R2、队列、消费者及每分钟一次的定时任务 |
| 独立站主 | 使用[站主工作室命令](media/owner-setup.md)，保持 Commerce 与外部媒体访问关闭 | 单独的站主 D1、私有 R2、队列、消费者和定时任务，无需邮箱和商户 |
| 短片合成 | 站主命令自动配置。顾客按积分生成时，需为 `launch-assistant` 设置正整数单价 | 采用 SQLite 的 MediaRenderer Durable Object 类与 Serverless Cloudflare Containers 容器池（默认 `rendererPoolSize = 4`，最高支持 `32` 个 `standard-2` 实例） |

只安装代码不会创建云资源。官方演示要求完整样例，并拒绝真实媒体、账务和支付开关。首页和应用的哈希资源可公开访问，下载原始文件需要有效会话。管理员认证独立配置，只有选用 Access 的站点需要接入 Access。账户管理员需要账务模块，读取统计另需专属服务端密钥。不得将样例访问码作为管理凭据。

## 本地检查

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run deploy:check --profile default
```

最后一条命令执行真实 cf 构建，检查 Worker 绑定与静态文件，运行 `cf workers check --prebuilt` 检查本地启动，再用 `cf deploy --dry-run --prebuilt --no-provision` 验证产物。默认不查询云端，未提供密钥文件时只列所需名称。加 `--secrets-file /private/path/runtime.json` 可本地校验全套凭据。账务或站主模式下加 `--local-db` 可以本地应用及重放 SQL。未指定数据库 UUID 时，本地模拟使用临时标识。

通用 Web、SaaS、文案、图片、配音、营销与账务应用**全程免 Docker**；仅当启用 FFmpeg 短片成片渲染器（`media/Dockerfile`）且在本机进行首次镜像构建或修改 `media/Dockerfile` 时，才需要具备 Buildx 与 `linux/amd64` 能力的本地 Docker 引擎；在云端 CI 构建，或对同一次未完成构建的已上传镜像使用 `--resume-image-tag` 续跑（要求同 profile、保留本地收据且不重传 `--secrets-file`）时无需本地重编。镜像安装 Python、FFmpeg、ffprobe、Liberation Sans 和 Noto CJK，构建时以普通用户检查可执行路径及字体。镜像内可用 `python3 /app/render.py --check` 测试编码与字幕。正式编码 100% Serverless 运行在 Cloudflare Containers 容器池中，无需第二台服务器或本地常驻渲染程序。可选离线测试套件另有 Python 和 FFmpeg 环境要求。

## 发现地址和准备绑定

```sh
node scripts/deploy.mjs --profile default --discover-url
```

这条只读命令向标准输出写一行 JSON，包含 `origin`。已存在的 Worker 从自身元数据读取地址。新 Worker 可从账户内一条已有 Worker 元数据推导后缀。无法发现时需显式提供已知的 `--url`，操作前核对所属账户。

- 账务模式需设置 `STARTER_COMMERCE_ORIGIN` 和 `STARTER_COMMERCE_MODE`，后者为 test 或 live。可选 `STARTER_COMMERCE_DB_ID`。按需参阅 `commerce/setup.zh-CN.md`。
- 站主工作室命令会推导 `STARTER_MEDIA_OWNER_ORIGIN` 并生成 `MEDIA_OWNER_LOGIN_HASH`。可用 `STARTER_MEDIA_OWNER_DB_ID` 指定独立数据库，不与账务共用。
- 顾客按积分生成时需设置 `media.units`、可信的精确产物主机名和与站点一致的 HTTPS 回调根地址。独立站主模式由命令自动配置。短片依赖 `BF16_API_KEY` 与 `EVOLINK_API_KEY`，还须确保账户与任务归属、队列、存储、回调访问、模型权限和容器都已就绪。参阅[顾客媒体配置](media/setup.md)。常规部署不得带入商户沙箱或专项验收凭据。
- 项目外的私有 JSON 文件权限设为 0600，只放已声明的密钥。使用彼此独立的随机值，`DEMO_ACCESS_CODE` 至少 24 字符，`SESSION_SECRET`、`VERSION_READ_TOKEN` 和 `COMMERCE_AUTH_SECRET` 按需设置且至少 32 字符。已部署的密钥可以按名称复用，CLI 不能读取原值。核验当前受保护版本时使用 `STARTER_VERSION_READ_TOKEN`。

## 经授权的云端操作

```sh
pnpm run deploy --profile default --remote-check --url "$ORIGIN" --secrets-file "$SECRET_FILE"
pnpm run deploy --profile default --url "$ORIGIN" --secrets-file "$SECRET_FILE"
```

远端预检只在本地构建并读取云端元数据。前置条件不足会报错，预检不会创建迁移历史表。首次启用数据库或媒体前，先复核名称、费用和 SQL，仅在实际部署命令后加 `--create-missing --apply-migrations`，授权创建所选模块缺少的资源和应用待执行的 SQL。启用合成前核对 Workers Paid、私有 R2、镜像仓库权限和当期用量。[容器](https://developers.cloudflare.com/containers/platform/pricing/)与 [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) 分别计费，另请关注 [R2 进位规则](https://developers.cloudflare.com/r2/pricing/)。

## 恢复与核验

1. 使用原授权配置、Worker 名、运行模式、站点和本地忽略文件 `.cloudflare/starter-resources.json`。文件保存资源标识和待生效标签，请私密保留。已有 D1 可传 UUID，缺省按 Worker 名加 `-commerce` 或 `-owner` 精确查找。站点或模式标记不符时停止。仅对已确认未写入业务数据、缺少环境标记的空库使用 `--init-empty --apply-migrations`。
2. 桶、队列和合成应用使用 Worker 名加 `-media`，长名称会截短并添加哈希。若本地记录缺失，核实资源归属后再加 `--reuse-media`。公开桶和包含其他参与者的队列会阻止部署。部署过程不会清库或搬迁数据。
3. 中断后先执行 `--remote-check`。密钥已生效则去掉密钥文件参数。若 Docker 登录或镜像上传失败，使用隔离的 Docker 配置解决后再执行原命令。即使 Worker 标签一致，容器仍可能缺失。若只缺触发器，可在核对清单后使用 `--repair-triggers`。
4. 将控制面承载全部流量的版本 ID 和标签与 `/api/version` 比对，确认匿名访问受保护资源时被拒绝。另行核验消费者、定时执行、容器池（`rendererPoolSize` 默认 `4`，上限 `32`）镜像更新、一次已授权任务、下载文件及归属。切换容器调度策略需要新建应用并另行设计迁移，禁止在已有应用原地切换。

### 镜像已上传但应用未完成部署

保留原构建和本地记录，使用 `pnpm exec cf containers images list --profile default --filter '^YOUR-WORKER-media$'` 核对中断时对应的仓库和标签。长名称用实际缩短后的仓库名。不要仅凭上传先后选择标签。

```sh
pnpm run deploy --profile default --url "$ORIGIN" --create-missing --resume-image-tag "$TAG"
```

脚本先将待生效构建与云端活跃版本和本地记录比对，再校验仓库、精确标签和替换为托管镜像引用后的构建输出。部署后恢复本地构建配置。此路径不重复上传密钥。核对应用、命名空间及选中镜像后，还需要确认 HTTP 服务就绪。渲染器共享启动检查，监测容器退出，仅重试健康请求。内部 503 响应头区分就绪超时和进程退出码。若退出码为 2，检查镜像文件权限和普通用户能否打开 Python 入口。
