# Agent 容器与沙箱模块（`--add sandbox`）

[English](setup.md)

可选的 `sandbox` 模块为构建 **AI Agent 类产品** 提供类型化、强安全隔离的**调用侧代码执行抽象层**（`src/sandbox/`），面向 **Cloudflare Workers + D1 + R2 + Durable Objects + Cloudflare Containers / `@cloudflare/sandbox`** 架构设计。

- **本模块交付内容**：
  - SOLID `SandboxExecutor` 抽象接口与安全校验（`contracts.ts`、`executors.ts`、`index.ts`）；
  - 免本机 Docker 的 `DryRunSandboxExecutor`（未绑定云端执行端或处于 Demo Mode 时自动启用，用于 `$0` 本地预览与契约测试）；
  - 调用侧 `HttpSandboxExecutor` 与 `CloudflareContainerSandboxExecutor`，支持 Durable Object stub、Service Binding `Fetcher`、自定义 `fetch`、可选 Bearer Token 鉴权、响应体硬字节上限保护与 UTF-8 安全字节截断（`maxOutputBytes`、`truncated`）；
  - Cloudflare Containers + `@cloudflare/sandbox@^1.0.3` Durable Object 执行端桥接参考模板：`sandbox/runner-do.example.ts`（适配 1.x 架构：由自有 Durable Object 调用 `this.ctx.container.exec(...)`，`@cloudflare/sandbox` 提供 `Files` / `S3Mount` / `DirectoryBackup`）。
- **宿主应用与配套执行端职责边界**：
  - **本模块本身不暴露任何公开执行路由**。宿主应用在 Worker 路由或 `/mcp` 工具中调用 `executor.exec(...)` 之前，必须自行完成用户身份认证、权限校验与限流。
  - **生产真实隔离执行需配套执行端**：直接把容器绑定指向 `docker.io/cloudflare/sandbox:latest` 并不会自动暴露 `POST /exec` HTTP 接口；生产环境需部署配套的 `@cloudflare/sandbox` Durable Object 执行端（参考同目录 `runner-do.example.ts`）或自建实现下文 `POST /exec` JSON 契约的隔离 Runner。

## 增量安装与本地验证

回到 `a7s-builder` 目录执行（先 `--plan` 核对，自动保留你已定制的首页 `src/routes/index.tsx`）：

```sh
pnpm create:starter --target ../my-agent-product --add sandbox --plan
pnpm create:starter --target ../my-agent-product --add sandbox
cd ../my-agent-product
pnpm run test:sandbox
```

## 内置安全红线（`src/sandbox/contracts.ts` 与 `executors.ts` 强制执行）

1. **强制显式 `argv` 数组**：严禁拼接裸 Shell 命令字符串，所有可执行文件与参数必须通过 `argv` 数组显式传递，杜绝命令注入。
2. **严禁向沙箱注入宿主 Worker 密钥**：`filterSandboxEnv()` 在进入容器前自动拦截并清除宿主敏感变量（`*_API_KEY`、`*_SECRET*`、`*_TOKEN`、`STRIPE_*`、`DODO_*`、`WAFFO_*`、`BF16_*`、`EVOLINK_*`、`TURNSTILE_*`、`CF_*` 等），即便被误写入白名单也会被拦截。
3. **路径、超时与输出字节硬护栏**：
   - 拒绝相对路径、含 `..` 的 `cwd` 与控制字符；
   - 限制 `timeoutMs`（100 ms – 60,000 ms）并透传给执行端；
   - 读取响应时强制校验响应体字节硬上限（超限抛 `sandbox_response_too_large`），并对 `stdout`/`stderr` 执行 UTF-8 安全字节截断（`maxOutputBytes`，默认 `65_536`，返回 `truncated: boolean`）。
4. **Demo Mode 强制锁定**：官方演示与 `DEMO_MODE=true` 下始终锁定在 `DryRunSandboxExecutor`。

## 执行端 `POST /exec` 契约与职责划分

配套部署的 `@cloudflare/sandbox` Durable Object Runner（或自建隔离容器 Runner）须实现以下契约：

- **请求**：`POST /exec`，`Content-Type: application/json`，可选 `Authorization: Bearer <SANDBOX_RUNNER_TOKEN>`：
  ```json
  {
    "argv": ["python3", "script.py"],
    "cwd": "/workspace",
    "env": { "APP_MODE": "analysis" },
    "timeoutMs": 15000,
    "maxOutputBytes": 65536
  }
  ```
- **返回**（`200 OK`，`application/json`）：
  ```json
  {
    "exitCode": 0,
    "stdout": "...",
    "stderr": "",
    "truncated": false,
    "timedOut": false
  }
  ```
- **超时与会话隔离职责**：
  - **远端进程终止**：执行端必须按 `timeoutMs` 终止子进程并在超时时返回 `{ exitCode: 124, timedOut: true, ... }`；调用侧的 `AbortSignal.timeout(timeoutMs)` 仅中止本地 HTTP 等待（抛 `sandbox_request_timeout`），不等同于证明远端进程已终止。
  - **会话隔离**：按租户/会话维度为每次调用指定独立的 `sessionId`（路由到不同 Durable Object 实例），避免不同用户共享容器文件系统。
- **Cloudflare 基础设施规则**：所有绑定均通过官方 **`cf` CLI** 与 `cloudflare.config.ts` 声明，严禁使用 `wrangler`。
