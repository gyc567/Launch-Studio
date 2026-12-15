# AGENTS.md — Engineering Rules for This a7S Builder Project

This project was generated with **a7S Builder v1.0.0** (MIT, by A7s AI, `https://github.com/A7s-AI/a7s-builder`). Follow these rules whenever you extend, test, or deploy it with **Codex**, **Orca**, **Claude Code**, **Antigravity**, or any other coding agent.

## 1. Non-Negotiable Ground Rules

- **Match the User's Language**: Always communicate, propose plans, write summaries, and author user-facing product copy in the language the user uses. Keep CLI commands, code identifiers, and URLs verbatim.
- **Search Live Docs — Never Trust Stale Pre-Trained Memory**: Cloudflare (`cf` CLI, Workers, D1, R2, Containers, Sandbox SDK, Workflows, Agents SDK, Email Service, Turnstile) and external AI / payment APIs evolve rapidly. Whenever unsure about a binding, SDK option, CLI flag, model ID, or error, **actively run live web search / doc fetch** against `https://developers.cloudflare.com/llms.txt`, `https://developers.cloudflare.com/cf/llms.txt`, `https://bf16.ai/llms.txt`, `https://evolink.ai/llms.txt`, and `https://evolink.ai/docs/llms.txt`, and verify locally with `pnpm exec cf cli search "<task>"` or `pnpm exec cf schema <cmd>`.
- **Default Provider & Infrastructure Routing Rules (Cloudflare + EvoLink + BF16.ai)**:
  - **All LLMs / Text / Reasoning → BF16.ai** (`https://api.bf16.ai/v1` OpenAI / `https://api.bf16.ai` Anthropic; keyless live models `GET https://api.bf16.ai/v1/models`; official MCP `npx -y bf16-mcp-server`).
  - **All Multimodal (Audio/TTS/Music, Image, Video) → EvoLink** (`https://api.evolink.ai`; live catalog `https://evolink.ai/llms.txt` & `GET https://direct.evolink.ai/v1/models`; official remote MCP `https://mcp.evolink.ai/mcp` or stdio `npx -y @evolinkai/mcp`).
  - **All Infrastructure → Cloudflare (`cf` CLI Only — Never `wrangler`)**: Use the pinned official `cf` CLI (`pnpm exec cf`, `pnpm dev`, `pnpm build`, `pnpm deploy:check`, `pnpm deploy`) and `cloudflare.config.ts` exclusively. **NEVER** install or run `wrangler` / `npx wrangler`, and **NEVER** create `wrangler.toml` or `wrangler.jsonc`. Standardize on **Workers (Static Assets) + D1 + R2** plus **Cloudflare Email Service** (default mail), opt-in **Cloudflare Turnstile** (`src/turnstile.ts`, focused on template sign-up and sign-in: email magic-link login/sign-up, password registration, and password login), and **Containers / `@cloudflare/sandbox` / Workflows / Agents SDK / Browser Rendering** as needed.
- **Runtime Toolchain**: Require **Node.js 24 LTS+** (compatible with Node 26 LTS, `engines.node: ">=24.0.0"`) and `pnpm 10.34.5`.
- **Secret & Cost Hygiene**:
  - Never ask for API keys, webhook secrets, or tokens in chat, and never commit `.dev.vars`, `.env*`, or `*.secrets.json`.
  - Keep runtime secrets in an untracked local `.dev.vars` (for `cf dev`) or an external `0600` JSON file passed to `pnpm run deploy --secrets-file` / `pnpm media:owner --secrets-file`.
  - Never create billable cloud resources or deploy without explicit user approval.

## 2. Architecture & SOLID Extension Points

Keep domain orchestration decoupled from external vendors by using the built-in registries and interfaces:

- **AI Model Providers (`src/media/ai/registry.ts`)**:
  - Default text provider: **BF16.ai** (`BF16_API_KEY`, default `deepseek/deepseek-v4.1-flash-uncensored`).
  - Default image / video / TTS provider: **EvoLink** (`EVOLINK_API_KEY`).
  - Override or plug in custom providers via `ProviderRegistry` and `MEDIA_{TEXT,IMAGE,VIDEO,TTS}_PROVIDER` without editing task orchestration.
- **Payment Providers & Billing Policies (`src/commerce/providers/`)**:
  - Built-in full-loop support for **Stripe**, **Dodo Payments**, and **Waffo Pancake** across subscriptions, credit packs, and one-time unlocks.
  - Add new gateways via `registerPaymentProvider()` and `registerProviderPolicy()` without altering the D1 ledger state machine or numbered SQL migrations (`commerce/migrations/0001..0008`).
- **Transactional Mail (`src/commerce/mail/`)**:
  - Default channel: **Cloudflare Email Service** (`STARTER_COMMERCE_EMAIL=true` or `STARTER_COMMERCE_MAIL_PROVIDER=cloudflare` + `COMMERCE_EMAIL_FROM`).
  - Swappable to Resend (`STARTER_COMMERCE_RESEND=true`) or HTTPS SMTP Relay (`STARTER_COMMERCE_SMTP_RELAY=true`) via the `MailProvider` strategy.
- **Serverless Compute & Containers**:
  - Video composition runs server-side inside **Cloudflare Containers** (`MEDIA_RENDERER`, SQLite-backed Durable Object pool, default `rendererPoolSize: 4`, max `32`).
  - For dynamic Python / Shell / code-interpreter workloads, extend on the same Workers + Containers stack with `@cloudflare/sandbox`.

## 3. Design System (`--a7s-*` Tokens)

Preserve visual consistency across light and dark modes by using `--a7s-*` CSS custom properties exclusively:

- **Light (Warm Rice Paper)**: surface `#FAF8F3`, subtle panel `#F2EFE7`, primary ink `#1D1C1A`, vermilion seal accent `#8F2429`.
- **Dark (Obsidian Inkstone)**: surface `#141311`, elevated panel `#1D1B18`, primary ink `#F2EFE9`, seal accent `#C94A4E`.
- Respect system color scheme, maintain clear typographic hierarchy (editorial serif headlines + clean sans UI + tabular numerals for balances and metrics), and keep all 8 locales (`en`, `zh`, `ja`, `ko`, `de`, `fr`, `es`, `pt`) cleanly wired when adding UI copy.

## 4. Adding Modules Incrementally (`--add`)

To add optional modules later without overwriting your customized `src/routes/index.tsx`, run the generator from your `a7s-builder` checkout pointing back at this directory:

```sh
cd /path/to/a7s-builder
pnpm create:starter --target /path/to/this-project --add marketing --plan
pnpm create:starter --target /path/to/this-project --add marketing
cd /path/to/this-project
pnpm install --frozen-lockfile
```

Available modules: `launch-assistant`, `image`, `video`, `tts`, `agent-api`, `media`, `sandbox`, `marketing`, `a7s`, `commerce` (alias: `credit-packs`). Always review `--plan` first and verify `conflicts` is empty before applying.

## 5. Verification, Deployment, Growth & Upstream Issue Reporting

Run these inside this project directory:

```sh
pnpm run lint                       # Biome check
pnpm run typecheck                  # Route generation + tsc --noEmit
pnpm run build                      # Official cf build
pnpm run test:core                  # Core runtime hardening & Turnstile tests
pnpm run test:media                 # Media contracts (when media installed)
pnpm run test:commerce              # Commerce ledger & payment tests (when commerce installed)
pnpm run test:marketing             # Marketing SSR & waitlist tests (when marketing installed)
pnpm run test:sandbox               # Agent sandbox contracts (when sandbox installed)
pnpm run deploy:check --profile default
pnpm run deploy --profile default --remote-check --url "$ORIGIN" --secrets-file "$SECRET_FILE"
```

For optional **A7s.ai user behavior analytics** (analyze how users actually use your product, see where they get stuck, and iterate from real data):

- **Built-In Payment Attribution (`a7s_visitor_id`)**: When `commerce` is installed, checkout synchronously reads `window.a7s?.('visitor')` without blocking payment, validates strictly against `/^[a-f0-9]{32}$/` (zero PII), and forwards `a7s_visitor_id` into Stripe, Dodo Payments, and Waffo Pancake checkout metadata automatically.
- **Official A7s.ai Agent Ecosystem**: Follow the playbook at `https://a7s.ai/agent.md` (including `a7s-privacy.js` URL masking, server-side `A7S_SECRET_KEY` AI crawler tracking, funnels, and migrations), connect the official remote MCP (`https://a7s.ai/mcp`, exposing 20–46 tools depending on connector and auth scope per `https://a7s.ai/docs/mcp.md`), and install the MIT offline skills (`npx skills add A7s-AI/a7s`).
- **Local Behavior-Driven Iteration** (run from `a7s-builder`):

```sh
pnpm growth site --target /path/to/this-project
pnpm growth cmo --config /private/path/cmo.json
pnpm growth preview --target /path/to/this-project --config /private/path/cmo.json
pnpm growth draft --target /path/to/this-project --config /private/path/cmo.json
```

**Upstream Issue Reporting (`A7s-AI/a7s-builder`)**: If you hit a suspected `a7S Builder` bug or missing capability, offer to draft a strictly sanitized report (including `starter.json` commit SHA, Node/`cf` versions, OS, enabled modules, minimal repro — zero keys, zero cloud IDs, zero local user paths), show it to the user for explicit approval, and then submit via `gh issue create --repo A7s-AI/a7s-builder` (if authenticated) or share `https://github.com/A7s-AI/a7s-builder/issues/new/choose`.

See [README.md](README.md) and [cloudflare.md](cloudflare.md) for full deployment, recovery, and testing details.
