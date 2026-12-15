# Marketing Module Setup

The optional `marketing` module adds a localized storefront shell without overwriting your existing homepage or studio workflow:

- `/landing` — 8-language landing page (Hero, Features, Workflow, FAQ, CTA, Footer)
- `/pricing` — Monthly/Yearly toggle driven by `src/marketing/pricing-config.ts` (Subscription, Credit Pack, and One-Time Unlock cards; shows explicit sample pricing until `catalogConfigured: true` and passes `?sku=<sku>` to `/account` when Commerce is configured)
- `/blog` & `/blog/$slug` — Markdown + frontmatter blog powered by local files in `src/marketing/content/blog/` (returns HTTP `404` with `noindex, nofollow` for unknown slugs)
- `/changelog` — Markdown-driven release log in `src/marketing/content/changelog.md`
- `/waitlist` & `POST /api/marketing/waitlist` — Rate-limited, deduplicated waitlist / newsletter signup with strict email validation, privacy notice, and optional A7s.ai behavior event (`waitlist_signup`)

## Optional: Use the Landing Page as Your Homepage

The interactive studio is always mounted at `/studio`. By default `/landing` keeps your existing `src/routes/index.tsx` untouched. To serve the landing page at `/` while keeping the studio reachable at `/studio`, replace `src/routes/index.tsx` with:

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

All **Open Studio / Launch Studio / Try Studio** buttons in `MarketingLayout` and `LandingView` use `studioPath` (default `'/studio'`) and preserve the active `?lang=<locale>` query parameter.

## Align Pricing with Your Commerce Catalog

Edit `src/marketing/pricing-config.ts` so its SKUs and prices match `COMMERCE_CATALOG` (see `commerce/setup.md`):

- Default illustrative SKUs: `pro-monthly` (`$9/mo`, 100 credits/cycle), `credits-100` (`$5`, 100 credits), `watermark-removal` (`$7.50` one-time unlock).
- Keep `catalogConfigured: false` while previewing so `/pricing` clearly marks offers as sample pricing and avoids misleading checkout promises.
- Set `catalogConfigured: true` once Commerce and `COMMERCE_CATALOG` are live so offer buttons route to `/account?sku=<sku>&lang=<locale>`.

## Persist Waitlist Signups in D1 (Required in Production)

- **Local preview (`localhost` / `127.0.0.1` / `[::1]`)**: Without a database binding, `POST /api/marketing/waitlist` uses an explicit process-local preview store and returns `storage: "memory_preview"`.
- **Production deployments**: A D1 binding (`WAITLIST_DB` or `COMMERCE_DB`) is required. Without a database binding, production returns `503 waitlist_storage_unconfigured`. If a bound D1 write fails, the API logs a sanitized diagnostic and returns `503 waitlist_storage_unavailable` (it never silently falls back to memory or returns `201`).

### 1. Bind `WAITLIST_DB` in `cloudflare.config.ts`

```ts
// Inside worker.env in cloudflare.config.ts:
WAITLIST_DB: bindings.d1({ id: process.env.STARTER_WAITLIST_DB_ID! }),
```

### 2. Apply the Waitlist Migration

```sh
pnpm exec cf d1 migrations list "$STARTER_WAITLIST_DB_ID" --dir marketing/migrations --table starter_marketing_migrations
pnpm exec cf d1 migrations apply "$STARTER_WAITLIST_DB_ID" --dir marketing/migrations --table starter_marketing_migrations
```

### 3. Verify Persistence Across Restarts

1. Submit a test address on `/waitlist` and confirm HTTP `201` with `{"ok":true,"status":"subscribed","storage":"d1"}`.
2. Restart the local Worker (or inspect the remote D1 database) and read back the stored row:

```sh
pnpm exec cf d1 raw "$STARTER_WAITLIST_DB_ID" --sql "SELECT email_hash, source, locale, created_at FROM starter_marketing_waitlist ORDER BY created_at DESC LIMIT 5"
```

3. Re-submit the same address and verify HTTP `200` with `{"ok":true,"status":"already_subscribed","storage":"d1"}`.
