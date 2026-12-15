# Private files, Agent access and owner directory

[简体中文](resources.zh-CN.md) · [Account setup](setup.md)

These features use the optional Commerce module. A site without it needs no account database or credentials. Files reuse the media module's private R2 bucket. Do not enable a public bucket hostname. There is no upload form or second copy of generated files.

## Install or upgrade

1. Install Commerce and apply all numbered migrations in `commerce/migrations` (through `0008_consistency_and_hardening.sql`) to its D1 database. For media, also apply `media/migrations` to that same database. Keep the DB bound to its original environment. The generator preserves existing source files. If upgrading an already customized Commerce installation, merge the Worker, account and media changes before enabling the panels.
2. `0005_resources.sql` has no dependency on the media table at migration time. It adds a private purge queue and metadata for existing and new key digests. `0006_auth_and_audit.sql` recreates the fixed cross-batch refund trigger and adds tables for optional password credentials, verified OAuth identity links, account status, immutable owner audit logs, and review resolutions. `0007_integrity_and_verification.sql` safely rebuilds legacy billing/ledger/task/adjustment tables so business semantics, column defaults (`email_verified DEFAULT 0`), indexes, and trigger protections converge equivalently across all upgrade paths, adding persistent `email_verified`, structured `task_kind`, and unique `request_id` idempotency keys. `0008_consistency_and_hardening.sql` keeps `starter_payment_events` backward-compatible at 4 columns, adds `starter_payment_event_details`, `starter_pending_renewals`, `starter_early_refunds`, and `starter_active_service_windows`, switches `starter_charges` cycle uniqueness to active rows only, and installs DB-enforced audit immutability triggers. Always upgrade Commerce runtime code and numbered migrations together (passing duplicate-owner and overlapping-charge preflight checks first); never mix new migrations with older Commerce runtime code.
3. The account UI can mount `AccountSlot` from `src/commerce/resource-slot.tsx` once per enabled section. The component supplies the heading and the anchor. Bind the active session and account, clear the view on account changes, and use the account page's refresh handler for stale requests. Keep only one key manager.
4. For local checks in a disposable generated project with live media disabled, use the following commands.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test:commerce
STARTER_COMMERCE_FIXTURE="$PWD" pnpm test:media
node commerce/local.mjs --migrate-only --port 5173
node commerce/local.mjs --teams --agent --port 5173
```

The last command starts a loopback Worker with local D1. You can skip teams and keys by omitting their flags. The in-memory file tests provide simulated objects, team removal and failed purges even when no bucket is configured.

## Files and keys

- At `/account#files`, filter completed outputs by format. Team members can read shared team results. Only the creator or the current account owner can delete a file. Deleting a file also invalidates its task ZIP if present, since it can contain the same data. A failed R2 purge leaves the links disabled. Choose retry to remove the remaining objects. This does not affect credit records or downloaded copies.
- At `/account#keys`, give each key a name and save its value immediately. Only the digest is retained for authentication. If the response is lost, refresh the list and revoke the corresponding key before creating another. The scope defaults to read-only. Full media access allows submission and cancellation and can spend credits. Each key is bound to the issuing user and selected account.
- Agent access requires `STARTER_COMMERCE_AGENT=true`. The live REST and MCP routes also require the [media configuration](https://github.com/A7s-AI/a7s-builder/blob/main/template/media/setup.md) in the generated project’s `media/setup.md` and external access. All key creation and revocation traffic is unified under `/api/commerce/keys` and `/api/commerce/keys/revoke` with sliding-window rate limiting.
- Browser requests to `/api/commerce/files` and `/api/commerce/keys` use the session cookie, `X-Account-Scope`, the current `X-Account-Session` marker and zero-based `page`. Use the returned task and asset pair for `files/download` and `files/remove`. Mutations require a same-origin JSON POST. Create with `keys` using `label` and `permission` (`read` or `media`). Revoke with `keys/revoke` using the listing's opaque `id`.

## Owner directory and audit operations

With the a7S module and verified site-owner authentication enabled, open `/owner/directory` from `/admin`. For Cloudflare Access, protect `/owner/directory` and `/api/owner/directory*` with the same application and policy as analytics. Both paths verify the owner on the server. The local preview account has no access.

Search by exact display name, email or an ID prefix. For accounts created through Google without a verified email link, use the name or ID. The email is matched using the login fingerprint. Each membership shows that account's current balance.

Verified owners can execute three audited write operations with same-origin enforcement, rate limiting, and explicit confirmation:

- **Suspend / restore users** (`POST /api/owner/directory/ban`): records the reason and optional expiry timestamp, immediately revokes all active browser sessions and Agent keys, and blocks subsequent sign-ins and API/MCP requests.
- **Manual credit adjustment** (`POST /api/owner/directory/credits`): grants or deducts credits strictly through traceable `admin_adjust` ledger entries in expiration order (soonest expiry first, then start time and ID), computing atomic balance snapshots with `request_id` idempotency and preventing negative balances. Passing the same `requestId` deduplicates retries (including concurrent balance-exhausting deductions); omitting `requestId` treats every call as a distinct adjustment without automatic deduplication.
- **Resolve refund & billing review items** (`POST /api/owner/directory/reviews/resolve`): records the resolution note, operator, and timestamp on refunds or exception reviews.

Every write operation appends an immutable entry to `starter_admin_audit`, inspectable in the **Audit log** tab (`GET /api/owner/directory?view=audit`). Support contact: `builder@a7s.ai` · Copyright © A7s AI.
