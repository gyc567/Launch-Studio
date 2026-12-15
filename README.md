# Launch Studio

[简体中文](README.zh-CN.md)

This project was generated with a7S Builder. Run these commands here with Node 24 LTS+ (`>=24.0.0`, compatible with Node 26 LTS) and pnpm 10.34.5.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the local URL. In the full launch assistant, choose **Use an example** → **Preview sample**. Play the 15-second film with English captions, then download the poster, VTT or ZIP. Smaller projects show only the installed tools. Every sample uses prebuilt files and needs no provider keys.

## Generate your own film

On a separate self-hosted full preset, run `pnpm media:owner --dry-run` for a local project check. Follow the [owner studio guide](media/owner-setup.md) to deploy with an authorized Cloudflare profile and your BF16.ai and EvoLink keys. Keep the two keys in a private JSON file outside the repository with permissions `0600`. Never paste them into chat or a web form.

Approve cloud costs before deployment. Open the returned `studio` URL with the one-time code from the local `credential` file. Approve model charges for each task. No customer login or credits needed. Official demos stay on prebuilt samples.

## Accounts and credits

For a separate customer product with `commerce` or `credit-packs`, run `node commerce/local.mjs` and open `/account` for a local preview with checkout disabled. See `commerce/setup.md` and `commerce/resources.md` for sign-in, balances, files and Agent keys. [Customer media](media/setup.md) uses the site’s credit prices. Samples remain free.

## Cloudflare

Run `pnpm typecheck` and `pnpm run deploy:check --profile default` locally. Review the Worker name, bindings and [deployment checklist](cloudflare.md) before authorizing any upload. Use a separate Worker per environment. Keep its name, profile and local resource receipt when resuming. After deployment, compare the source commit, version and tag at `GET /api/version`.

## Set up A7s.ai after preview

With `a7s` installed, open **Behavior analytics sample** at `/analytics-preview?lang=en` in local preview or after Demo sign-in. It uses sample data. Copying a setup task grants no access. Real reports at `/admin` require separate owner authorization and a read-only key stored on the Worker. The owner
can skip collection or configure an approved registration by setting
`analytics.enabled`, `analytics.domain`, `analytics.siteKey` and the matching
`analytics.cookieless` in `site.config.json`. Set the exact hostname and a
different site key for each environment. Set `enabled` to `false` to turn it off.

The primary funnel is the landing page, `demo_sample_ready`, then
`asset_download_success`. Sample readiness records `mode=demo` and an
allowlisted `feature` after a pre-made result is ready. Export records
`mode=demo` and `asset` after receiving the complete bytes and handing them
to the browser, once per asset in a preview. The save dialog and final save
location are outside the browser's observation. Live generation requires its
own confirmed completion event.

See the [A7s.ai setup guide](https://a7s.ai/agent.md), the
[MIT license](LICENSE) and the [sample media credits](https://github.com/A7s-AI/a7s-builder/blob/main/template/public/sample/MEDIA-LICENSE.txt).

## Verification and resuming

Install the local Chromium binary once with `pnpm exec playwright install chromium`.
Run `pnpm test` after installing project dependencies. It builds the Worker,
checks types, runs the applicable Commerce and media tests, and runs browser
E2E. The full media preset also needs Python 3, FFmpeg with libass, and ffprobe
for the offline renderer assertions. All suites use local fixtures.

Use `pnpm test:e2e` for browser checks on their own. Each run gets an
independent loopback port and disposable sign-in credentials. Screenshots are
written to `test-results/`.

For interrupted deployments, follow [Cloudflare recovery](cloudflare.md). Verify the live version and any queue consumers and rendering containers before treating an upload as complete.

Record the following in the authorized test site's analytics:

| Action | What to check |
| --- | --- |
| Generate | The pre-made preview opens and `demo_sample_ready` records a sample occurrence. |
| Export | The complete ZIP downloads and `asset_download_success` increases by one. Re-export it from the same preview and verify the count stays the same. |

For read-only evidence, compare the event total in the site's A7s.ai Events view
before and after. You can also query
`GET /api/sites/{site_id}/stats/timeseries?period=today&metric=events&filter=event:is:asset_download_success`
on A7s.ai with an authorized read credential. The metric counts occurrences in
the returned human and AI buckets. An automated browser can instead appear
in event-filtered other-bot visits under `ai-readers`. A zero in the event
series alone cannot establish installation status. Use the same time range
for both readbacks and share only sanitized counts and the Worker version.
Wait at least 30 seconds between identical Stats API queries and allow time
for collection to appear in the dashboard.
Localhost is for tests with the analytics stub.

## Protected test Worker

Sample media is public by default. For a protected test Worker set `testProtection: true` in `site.config.json`. Official demos also set `officialDemo: true`. Store independent random `DEMO_ACCESS_CODE` (24+ characters) and `SESSION_SECRET` (32+ characters) as Worker secrets.
Add a random `VERSION_READ_TOKEN` (32+ characters) to its secret bindings
alongside the two demo secrets. Log in before previewing or exporting assets.
`GET /api/version` accepts the signed session or the version-only bearer token.
For protected version checks, set `STARTER_VERSION_READ_TOKEN` in the local
environment so the CLI can read the active version before and after upload.

The sign-in UI and its required frontend assets stay accessible.
`publicAgentGuide` controls anonymous availability of `/agent.md`. Agents can
send `Accept: text/markdown`. The Agent API example also offers an in-page
guide and a clipboard action. The Agent API module exposes Demo REST and
Streamable HTTP MCP at `/mcp`, using the same signed session and sample provider.
