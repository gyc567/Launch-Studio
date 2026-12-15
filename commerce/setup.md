# Optional accounts and billing

[Private files, Agent keys and owner directory](resources.md)

From the a7S Builder repository, use `--modules image,credit-packs` for a new image tool. For a project you already generated, keep the same target and use `--add credit-packs`. `--add commerce` installs the same service. The server-side catalog determines which of subscriptions, credit packs and fixed-feature purchases are offered. The Launch Studio preset and installations without either selection have no Commerce files or payment SDK.

```sh
pnpm create:starter --target /path/to/avatar-tool --add credit-packs --plan
pnpm create:starter --target /path/to/avatar-tool --add credit-packs
cd /path/to/avatar-tool
pnpm install
pnpm build
pnpm typecheck
node --test commerce/tests/*.test.ts
```

The installer preserves the homepage, data, migrations and existing project files. It adds a navigation entry in the existing document shell, the SDK dependency and the necessary Worker bindings. If your document shell is fully custom, render `CommerceNavigation` from `src/commerce/navigation.tsx` there, or link to `/account` in your navigation. If a customized configuration uses a different entrypoint, apply the following changes in that project's configuration and rerun the generator.

- Import `commerceBindings` from `./commerce/bindings.ts` and spread its result after the demo binding in `worker.env`.
- Point the Worker at `./src/commerce/entry.ts`. If the Worker already has other modules, create a composition entry that imports their default Worker, exports its named handlers and classes, and exports `withCommerce(existingWorker)` as default. Keep its other bindings and triggers.
- Set `allowImportingTsExtensions` to `true` in the existing no-emit TypeScript configuration. Keep `@waffo/pancake-ts` at `0.30.0`.

## Local simulation

Run this in the generated project with live media disabled.

```sh
pnpm install
node commerce/local.mjs
# Optional on the same local port
node commerce/local.mjs --migrate-only
node commerce/local.mjs --teams --agent --password
# Local payment grant & refund simulation (loopback test DB only)
node commerce/local.mjs --simulate-grant 100 --sku credits-100
node commerce/local.mjs --simulate-refund latest
```

The command uses the official `cf` CLI to list pending migrations, apply them, replay the same set and check the local environment marker. It passes `--local` on every D1 command and sets `CI=true` with closed stdin only for the local apply commands. It stores a separate database identity and generated local bindings under the ignored `.cloudflare/` directory, reuses them on the same port and starts `cf dev` on loopback. Use `--port` to make another isolated preview. On a protected deployment or a busy port the preview stops with a message instead of changing the project.

Open `http://127.0.0.1:5173/`, choose **Account & credits**, then choose **Use a local test account**. No external mail or payment provider is called. The balance shows what the local database contains. Use `--simulate-grant` and `--simulate-refund` to exercise the full purchase, credit deduction, and refund-reclaim flow locally in minutes. These simulation flags are strictly blocked in production, live mode, `officialDemo`, or non-loopback origins.

To see the individual steps in a separately configured local project, use `pnpm exec cf d1 migrations list "$STARTER_COMMERCE_DB_ID" --dir commerce/migrations --local`, followed by `CI=true pnpm exec cf d1 migrations apply "$STARTER_COMMERCE_DB_ID" --dir commerce/migrations --local < /dev/null` twice. The second application should return `[]`. Use `cf d1 raw --local` for local SQL. For a remotely authorized test database, use its explicit profile and UUID in an interactive shell and review the confirmation.

Run `node commerce/local-smoke.mjs` in a disposable generated project for the local Worker runtime check. Commerce tests verify eight-language HTML + plain-text emails, multi-provider mail adapters, rate limiting, password and OAuth linking flows, signature verification, Stripe proration, Dodo flat discounts, cross-batch refund conservation, and owner operations.

## Charge site credits for customer generation

Install `image,media,credit-packs` for a self-hosted image workflow. On a site that already has an image example and account pages, install `--add media` to enable the shared path. Follow `media/setup.md` in the generated project or [the media guide in a7S Builder](https://github.com/A7s-AI/a7s-builder/blob/main/template/media/setup.md). Configure its Worker resources and selected provider, and choose a positive site-credit cost for each enabled capability in `site.config.json` under `media.units`. For example, use `"units": { "image": 3 }` only after deciding that three site credits is the right charge for this app's image. A missing service or price leaves that capability unavailable.

The built-in homepage switches to the priced generation flow when self-hosted media is enabled. If you customized your homepage, keep it and link to `/media` for the same workflow. The submission button shows the declared cost and posts to the shared media endpoint. The server checks the current account and quote, reserves those credits, settles once after successful output, and releases on terminal failure or cancellation. Each personal or team space owns its credits and results. Provider charges for upstream work already accepted are separate from site credits.

The free sample option and `/api/generate` always serve bundled examples. They never reserve credits or call a media or payment provider. For custom workflows choose a credit cost based on your own provider costs, retry behavior and product rules, then call the ledger from your server entrypoint using the contract below. Installation leaves existing custom actions and prices as authored.

## Payment provider sandbox verification

Before enabling live billing, verify your selected payment providers and product types on a dedicated HTTPS test deployment with its own Cloudflare profile, Worker, D1 database, mail sender, test identities, provider test keys and catalog. Use the exact test origin from the Worker configuration and keep live product IDs and credentials strictly separate. For the public demo leave `STARTER_COMMERCE_ACTIVE` unset. The entrypoint rejects Commerce provider calls when `DEMO_MODE` is true.

| Provider | Subscription | Credit pack | Fixed feature |
|---|---|---|---|
| Stripe | Supported (standard cycles auto-fulfilled; mid-cycle proration routed to manual review) | Supported | Supported |
| Dodo Payments | Supported | Supported (forward-verified percentage & flat discounts, tax excluded) | Supported |
| Waffo Pancake | Supported | Supported | Supported |

| Purpose | Build shell inputs | Worker secret names |
|---|---|---|
| Test / Live instance | `STARTER_COMMERCE_ACTIVE=true`, `STARTER_COMMERCE_MODE=test\|live`, `STARTER_COMMERCE_ORIGIN`, `STARTER_COMMERCE_DB_ID` | `COMMERCE_AUTH_SECRET` |
| Cloudflare Email Service | `STARTER_COMMERCE_EMAIL=true` | `COMMERCE_EMAIL_FROM` |
| Resend Email API | `STARTER_COMMERCE_RESEND=true` (or `STARTER_COMMERCE_MAIL_PROVIDER=resend`) | `COMMERCE_EMAIL_FROM`, `COMMERCE_RESEND_API_KEY` |
| HTTP / SMTP Relay Bridge | `STARTER_COMMERCE_SMTP_RELAY=true` (optional `STARTER_COMMERCE_SMTP_RELAY_AUTH=true`) | `COMMERCE_EMAIL_FROM`, `COMMERCE_SMTP_RELAY_URL`, `COMMERCE_SMTP_RELAY_TOKEN` |
| Optional Password Auth | `STARTER_COMMERCE_PASSWORD=true` | |
| Team and Agent | `STARTER_COMMERCE_TEAMS=true`, `STARTER_COMMERCE_AGENT=true` when needed | |
| Owner review | `STARTER_COMMERCE_REVIEW=true` | `COMMERCE_REVIEW_OWNER` |
| Product catalog | Set a provider flag or `STARTER_COMMERCE_CATALOG=true` | `COMMERCE_CATALOG` |
| Stripe | `STARTER_STRIPE_ENABLED=true` | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` |
| Dodo | `STARTER_DODO_ENABLED=true` | `DODO_API_KEY`, `DODO_WEBHOOK_SECRET`, `DODO_BUSINESS_ID` |
| Waffo | `STARTER_WAFFO_ENABLED=true` | `WAFFO_MERCHANT_ID`, `WAFFO_PRIVATE_KEY`, `WAFFO_STORE_ID` |

Set `STARTER_STRIPE_KEEP_EXISTING`, `STARTER_DODO_KEEP_EXISTING` or `STARTER_WAFFO_KEEP_EXISTING` to `true` with the corresponding credentials when retiring a channel for new orders. Leave its `_ENABLED` flag unset to take it out of new checkout. Existing signed notifications and billing actions still reach the original channel. Additional payment adapters can be registered through `registerPaymentProvider` and `registerProviderPolicy` without editing core billing orchestration.

Configure your preferred mail channel (Cloudflare Email Service, Resend API, or an HTTPS SMTP relay bridge) with a verified sender in `COMMERCE_EMAIL_FROM`. Supply secrets using an ignored file or secret binding, out of terminal output, screenshots and source. Declare products with their test-mode identifiers and exact pre-tax prices. For Waffo set the provider product's metadata `starter_sku` to the catalog SKU. Register HTTP webhooks on `/api/commerce/webhooks/stripe`, `/api/commerce/webhooks/dodo` and `/api/commerce/webhooks/waffo`. Use the corresponding test signing keys. Set `STARTER_WAFFO_CUSTOM_WEBHOOK_KEY=true` and the secret binding `WAFFO_WEBHOOK_PUBLIC_KEY` when the endpoint uses a distinct public key. Stripe server reads use API version `2025-02-24.acacia`.

Example catalog shape. Replace placeholder references in ignored configuration. Keep `sku` stable. The three example IDs have names in all eight languages. For your own products use `display` with language-keyed `name` and optional `description`, and set an accurate `interval` for subscriptions. Supported intervals are `weekly`, `monthly`, `quarterly` and `yearly`.

```json
{
  "defaultProvider": "stripe",
  "products": [
    { "sku": "pro-monthly", "kind": "subscription", "interval": "monthly", "amount": 900, "currency": "USD", "units": 100, "feature": "pro", "refs": { "stripe": "price_replace" } },
    { "sku": "credits-100", "kind": "pack", "amount": 500, "currency": "USD", "units": 100, "provider": "dodo", "refs": { "dodo": "pdt_replace" } },
    { "sku": "watermark-removal", "kind": "feature", "amount": 750, "currency": "USD", "units": 0, "feature": "no-watermark", "provider": "waffo", "refs": { "waffo": "PROD_replace" } }
  ]
}
```

1. Select each provider and SKU through the catalog on your isolated test site. Sign in via email, password, or Google and verify the expected account before checkout. Run local migration list, apply and replay first, then apply migrations to your dedicated remote D1 with explicit database UUID and profile. Set its environment marker to the dedicated HTTPS origin and `test`.
2. Submit checkout on `/account` using the provider's official test payment method. Verify provider test status, signed delivery, one order and charge and the expected current access. Reload the return page and redeliver the same webhook notification to confirm idempotency.
3. On a subscription, test renewal, failed renewal, pause or hold, scheduled cancellation, plan upgrade/downgrade, and period expiration. Mid-cycle proration adjustment invoices (`proration_requires_review`), overlapping period charges, ambiguous multi-subscription invoices, or mismatched amounts automatically retain the payment event and route to owner review without double-granting credits (until full sandbox verification defines automated proration rules).
4. On a 100-credit pack spend 60 through a task and hold 10 through another. Confirm an ambiguous or partial refund leaves access unchanged. A confirmed full refund revokes the remaining 40, releases pending reservations on untouched batches without double-recording, and exposes the spent 60 through the owner directory.
5. Verify settings, team invitations (automatic invitation email plus fallback code), and billing portal links. Reconcile using opaque identifiers without storing raw payment bodies or credentials.

Sources for the provider workflows: [Stripe Checkout](https://docs.stripe.com/payments/checkout), [Dodo Checkout Sessions](https://docs.dodopayments.com/api-reference/checkout-sessions/create), [Waffo Checkout Sessions](https://docs.waffo.ai/api-reference/endpoints/orders/create-checkout-session), [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/).

## Server integration

Use `resolveAccount(request, env)` and `requireCurrentScope(request, context)` with browser requests. The browser gets its scope from `GET /api/commerce/account` and supplies `X-Account-Scope: <accountId>:<scopeVersion>`. Agent tokens represent a single account and require active membership. Store no identity credentials in browser storage. Use the same idempotency key and canonical input digest across REST, MCP and the browser.

- Call `reserveTask(db, context, { taskKey, inputHash, units })` and persist the returned task ID with the work intent. The ledger owns the reservation and allocates batches in expiration order. Retrying the same request returns the same task. A different input or buyer with the same scoped key returns a conflict.
- On queue delivery, use `claimTask(db, taskId)` to fence overlapping runs and retain the lease in that attempt only. Use the task ID as the upstream idempotency key when available. Call `settleTask(db, taskId, lease)` only after successful work or `releaseTask(db, taskId, lease)` on terminal failure. Both return the persisted state. For an unclaimed reservation these functions take only the task ID. An expired lease never commits work.
- `recoverTaskReservation(db, { accountId, userId, taskKey, inputHash, units })` is for server-side compensation from a durable work intent. It looks up all five immutable fields. It confers no access to account APIs or task files. With the returned ID, release a stranded unclaimed reservation even after session or membership revocation.
- Use `readTask(db, context, taskId)` before serving artifacts and `taskFilePrefix(task)` for storage paths. Queue handlers use `taskOwner` to read the original ownership after a switch. Webhook verification never uses cookies, browser parameters, or raw return URL status as payment evidence.
- Sensitive endpoints (`POST /api/commerce/checkout`, `POST /api/commerce/auth/password/*`, `POST /api/commerce/keys`, `POST /api/owner/directory/*`) enforce IP and subject sliding-window rate limits and return `429 Too Many Requests` with a `Retry-After` header when exceeded.

## Customer sign-in and settings

Customer sign-in is optional on self-hosted sites. It does not unlock the protected demo, enable a merchant or replace site-owner access. Keep the same authentication secret, database, environment marker and origin when upgrading, and deploy matching Commerce runtime code and numbered migrations through `0008_consistency_and_hardening.sql` together (never run legacy Commerce writers against newer migrations). Migration preflight checks verify duplicate team owners, overlapping unrefunded subscription charges, and unsupported intermediate 5-column `starter_payment_events` schemas before applying; resolve any duplicate owners (`UPDATE starter_members SET role = 'member' WHERE account_id = '<account_id>' AND user_id = '<user_id>';`) or overlapping charges manually — preflight never silently demotes an owner or reverses historical usage.

- **Multi-channel transactional mail**: Supports Cloudflare Email Service (`COMMERCE_EMAIL`), Resend HTTP API (`COMMERCE_RESEND_API_KEY`), and generic HTTPS SMTP relay bridges (`COMMERCE_SMTP_RELAY_URL`). All emails ship with responsive eight-language HTML and plain-text bodies with strict HTML escaping. Team invitations automatically email the invitee when a mail channel is configured while keeping the invitation code as fallback.
- **Passwordless magic links & optional email + password with persistent verification**: Magic links expire in 15 minutes and require explicit confirmation, marking the mailbox as verified (`email_verified = 1`). When `STARTER_COMMERCE_PASSWORD=true` is enabled, password sign-ups start unverified (`email_verified = 0`) and cannot merge Google accounts, accept team invitations, or claim owner/review privileges until verified via `#verify-email=` (`POST /api/commerce/auth/verify-email`), a magic link, or password reset. Passwords use Web Crypto `PBKDF2-SHA256` (100,000 iterations, random 16-byte salt, constant-time comparison).
- **Google OpenID Connect with JWKS caching & verified linking**: Configure an HTTPS callback `<origin>/api/commerce/google/callback`, enable `STARTER_COMMERCE_GOOGLE=true`, and supply `COMMERCE_GOOGLE_ID` and `COMMERCE_GOOGLE_SECRET`. Google JWKS certificates are cached respecting `Cache-Control` (minimum 60s) and force-refreshed on key-ID miss. Accounts are never auto-merged from unverified OAuth claims; signed-in users with a verified email (`email_verified = 1`) may explicitly link their same-email Google identity via `POST /api/commerce/auth/google/link`.
- **Self-service account deletion & media cleanup**: Users can permanently delete their account with explicit `DELETE` confirmation after canceling and confirming termination of any personal subscriptions and leaving, transferring, or dissolving all team workspaces. Active sessions and API keys are revoked immediately, personal fields are scrubbed, personal completed media assets are atomically queued into `starter_file_purges` (team shared assets remain untouched), late/raced payments for deleted accounts route to manual review (`deleted_account_payment`) with zero auto-grant, and minimal anonymous financial ledger records are retained for accounting compliance.
- **Support & copyright**: For questions or security reports, contact `builder@a7s.ai`. Copyright © A7s AI.

Local checks use generated test data and do not require a provider account. In a disposable generated project run `pnpm test:commerce`, `node commerce/local-smoke.mjs` and `STUDIO_TEST_CHROME=true pnpm test:e2e account-settings.spec.ts account-ui.spec.ts`.
