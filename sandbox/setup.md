# Agent Sandbox & Cloudflare Containers Module (`--add sandbox`)

[简体中文](setup.zh-CN.md)

The optional `sandbox` module delivers a typed, caller-side isolated execution contract (`src/sandbox/`) designed for **AI Agent products** running on **Cloudflare Workers + D1 + R2 + Durable Objects + Cloudflare Containers / `@cloudflare/sandbox`**.

- **What this module ships**:
  - `SandboxExecutor` SOLID interface (`contracts.ts`, `executors.ts`, `index.ts`);
  - `DryRunSandboxExecutor` for `$0` Docker-free local previews and contract tests (automatically selected when no runner binding is attached or in Demo Mode);
  - `HttpSandboxExecutor` and `CloudflareContainerSandboxExecutor` caller-side adapters supporting Durable Object stubs, Service Binding `Fetcher`s, custom `fetch`, optional Bearer token auth, response size hard caps, and UTF-8 safe byte truncation (`maxOutputBytes`, `truncated`);
  - A reference Cloudflare Containers + `@cloudflare/sandbox@^1.0.3` Durable Object bridge template at `sandbox/runner-do.example.ts` (aligned with the 1.x architecture where your Durable Object owns `this.ctx.container.exec(...)` and `@cloudflare/sandbox` provides `Files`, `S3Mount`, and `DirectoryBackup`).
- **What the host application & companion runner own**:
  - **No public execution routes are exposed by this module**. Your host Worker route or `/mcp` tool handler must enforce user authentication, authorization, and rate limiting before calling `executor.exec(...)`.
  - **Companion runner required for live execution**: Pointing a Cloudflare Container binding directly at `docker.io/cloudflare/sandbox:latest` does **not** automatically expose a `POST /exec` HTTP endpoint. For production isolated execution, deploy a companion `@cloudflare/sandbox` Durable Object runner (see `sandbox/runner-do.example.ts`) or your own container runner implementing the `POST /exec` JSON contract below.

## Install or Add Incrementally

Run from your `a7s-builder` checkout (always preview with `--plan` first; customized `src/routes/index.tsx` is preserved):

```sh
pnpm create:starter --target ../my-agent-product --add sandbox --plan
pnpm create:starter --target ../my-agent-product --add sandbox
cd ../my-agent-product
pnpm run test:sandbox
```

## Security Invariants (Enforced by `src/sandbox/contracts.ts` & `executors.ts`)

1. **Explicit `argv` Arrays Only**: Raw shell command strings (e.g., `sh -c ...` concatenation) are rejected at validation time to eliminate shell injection risks.
2. **Zero Host Secret Leakage**: `filterSandboxEnv()` automatically strips host Worker secrets (`*_API_KEY`, `*_SECRET*`, `*_TOKEN`, `STRIPE_*`, `DODO_*`, `WAFFO_*`, `BF16_*`, `EVOLINK_*`, `TURNSTILE_*`, `CF_*`, etc.) before forwarding env vars — even if listed in an allowlist.
3. **Strict Path, Timeout & Output Guardrails**:
   - Rejects relative `cwd`, `..` traversal, and control characters;
   - Caps `timeoutMs` (100 ms – 60,000 ms) and passes it to the runner;
   - Enforces a hard response body byte cap (`sandbox_response_too_large`) and UTF-8 safe `stdout`/`stderr` byte truncation (`maxOutputBytes`, default `65_536`, returns `truncated: boolean`).
4. **Demo Mode Lock**: Official demos and `DEMO_MODE=true` always stay on `DryRunSandboxExecutor`.

## Runner `POST /exec` Contract & Responsibilities

Your companion `@cloudflare/sandbox` Durable Object runner (or custom container runner) must implement:

- **Request**: `POST /exec`, `Content-Type: application/json`, optional `Authorization: Bearer <SANDBOX_RUNNER_TOKEN>`:
  ```json
  {
    "argv": ["python3", "script.py"],
    "cwd": "/workspace",
    "env": { "APP_MODE": "analysis" },
    "timeoutMs": 15000,
    "maxOutputBytes": 65536
  }
  ```
- **Response** (`200 OK`, `application/json`):
  ```json
  {
    "exitCode": 0,
    "stdout": "...",
    "stderr": "",
    "truncated": false,
    "timedOut": false
  }
  ```
- **Timeout & Session Semantics**:
  - **Remote process termination**: The runner must enforce `timeoutMs` on the child process and return `{ exitCode: 124, timedOut: true, ... }` when killed; caller-side `AbortSignal.timeout(timeoutMs)` only aborts the HTTP wait (`sandbox_request_timeout`) and does not prove the remote process terminated.
  - **Session isolation**: Route per-tenant/per-session IDs (`SANDBOX_SESSION_ID` or per-request `sessionId`) to distinct Durable Object instances so different users never share container filesystem state.
- **Cloudflare Infrastructure Rule**: Always declare bindings via the official **`cf` CLI** and `cloudflare.config.ts` — never `wrangler`.
