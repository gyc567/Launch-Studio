# Deploy a generated project to Cloudflare

Run commands from the generated project. Use Node 24 LTS+ (`>=24.0.0`, compatible with Node 26 LTS), pnpm 10.34.5 and the pinned official cf CLI (never `wrangler`). Choose a profile scoped to one account. The scripts forward `--profile` to every cf invocation and disable credential overrides. A Worker origin must match its exact HTTPS workers.dev address. These commands do not set up DNS, register a subdomain, enable a subscription or connect a merchant.

## Pick one runtime

| Runtime | Activation | Resources |
| --- | --- | --- |
| Samples | Default | Worker, static assets, version metadata |
| Official demo | Set both `officialDemo` and `testProtection` to true | The same Worker with Worker-first assets, a code, a session secret and a version token |
| Commerce | Install Commerce, set `STARTER_COMMERCE_ACTIVE=true` | Dedicated D1 and a server-side auth secret |
| Media for account holders | Also install media, enable `media.enabled` and set feature prices | Same D1 with a separate migration table, private R2, queue, consumer and a per-minute cron |
| Media for one owner | Use the [owner studio command](media/owner-setup.md) with Commerce and external media access off | Independent owner D1, private R2, queue, consumer and cron. No merchant or email required |
| Launch film | Owner setup configures rendering automatically. For customer billing, choose a positive `launch-assistant` credit price. | One SQLite-backed MediaRenderer Durable Object class and a serverless Cloudflare Containers pool (default `rendererPoolSize: 4`, configurable up to `32` `standard-2` instances) |

Installing code alone provisions nothing. The official Demo requires the complete launch preset and rejects live media, Commerce and payment flags. Keep the homepage and its hashed app assets public. The Worker checks a signed session before sending originals. Admin access is separate. Only configure Access when that is the chosen admin authentication method. Account admin requires Commerce. Statistics reads need the additional server-only key. Never use the demo code as an admin credential.

## Check locally

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run deploy:check --profile default
```

The last command performs a real cf build, checks the emitted Worker bindings and static files, profiles startup using `cf workers check --prebuilt`, then runs `cf deploy --dry-run --prebuilt --no-provision`. It does not inspect cloud resources. Without a secrets file it reports required names only. Add `--secrets-file /private/path/runtime.json` to validate a complete set locally. For Commerce or owner mode, add `--local-db` to apply and replay SQL in the local simulator. Without an explicit database UUID the local check generates a disposable identity.

General web, SaaS, LLM, image, TTS, marketing, and commerce apps need **no local Docker**. When the FFmpeg launch-film renderer (`media/Dockerfile`) is enabled, a local Docker engine with Buildx and `linux/amd64` support is required for a first-time local image build or after editing `media/Dockerfile`; building in cloud CI or resuming an interrupted upload of that same pending build via `--resume-image-tag` (with the same profile, existing local receipt, and without re-passing `--secrets-file`) requires no local Docker rebuild. The image installs Python, FFmpeg, ffprobe, Liberation Sans and Noto CJK. The build checks the executable paths and fonts as a non-root user. The image also supports `python3 /app/render.py --check` for a synthetic media test. Runtime encoding happens 100% serverless inside Cloudflare Containers. No separate host or local rendering daemon is required. The optional offline test suite has its own Python and FFmpeg requirements.

## Resolve the site and prepare bindings

```sh
node scripts/deploy.mjs --profile default --discover-url
```

This read-only command prints one JSON object with `origin`. An existing Worker provides its own subdomain URL. For a new Worker, discovery can derive the account suffix from one existing Worker. If unavailable, pass the known exact origin explicitly. Check the profile before proceeding.

- Commerce uses `STARTER_COMMERCE_ORIGIN`, `STARTER_COMMERCE_MODE=test` or `live`, and optionally `STARTER_COMMERCE_DB_ID`. Enable only the features listed in `commerce/setup.md` that you intend to use.
- Owner mode uses `STARTER_MEDIA_OWNER_ORIGIN`, optionally `STARTER_MEDIA_OWNER_DB_ID`, and a separate server secret `MEDIA_OWNER_LOGIN_HASH`. Set the origin before deploying. The owner setup command supplies the origin and login hash automatically. Keep the owner database separate.
- For customer accounts, set `media.units`, exact trusted output hostnames and an HTTPS callback origin equal to the site origin. The owner command handles those settings in a separate project. A film needs both `BF16_API_KEY` and `EVOLINK_API_KEY`. API keys alone cannot provide task ownership, a queue, storage, callback access, model entitlement or a renderer. Review `media/setup.md` for provider settings. Keep commercial sandbox and acceptance credentials out of standard deployments.
- Store only declared secrets in a private JSON file outside the project, with mode 0600. Use independent random values of at least 24 characters for `DEMO_ACCESS_CODE` and 32 for `SESSION_SECRET`, `VERSION_READ_TOKEN` and `COMMERCE_AUTH_SECRET` when required. Existing names can be reused on subsequent uploads. The CLI cannot read existing secret values. Use `STARTER_VERSION_READ_TOKEN` for the currently active protected version.

## Authorized cloud operations

```sh
pnpm run deploy --profile default --remote-check --url "$ORIGIN" --secrets-file "$SECRET_FILE"
pnpm run deploy --profile default --url "$ORIGIN" --secrets-file "$SECRET_FILE"
```

Remote check builds locally and reads control-plane metadata. It fails on missing prerequisites and never creates a migration history table. On first use of a database or live media, review all names, fees and SQL, then add `--create-missing --apply-migrations` to the deployment command only. These flags authorize creating absent selected resources and applying pending SQL. Check Workers Paid, private R2 availability, registry access and available usage before enabling a film. The [Container](https://developers.cloudflare.com/containers/platform/pricing/) and [Durable Object](https://developers.cloudflare.com/durable-objects/platform/pricing/) meters are separate. Review [R2 billing units](https://developers.cloudflare.com/r2/pricing/) as well.

## Resume and verify

1. Keep the same profile, generated name, mode, origin and ignored `.cloudflare/starter-resources.json`. This local receipt holds resource identities and the pending tag. Keep it private. Use the explicit D1 UUID for an existing database. By default discovery matches the exact Worker name plus `-commerce` or `-owner`. Origin or mode mismatches stop deployment. Use `--init-empty --apply-migrations` only for a verified empty, unmarked database.
2. The bucket, queue and film application use the Worker name plus `-media`, shortened with a hash for long names. Review ownership before using `--reuse-media` to adopt resources missing from the receipt. Public buckets and foreign queue participants stop deployment. No cleanup or data moves run during deployment.
3. After interruption run `--remote-check`. Omit the secrets file once those secrets are active. Resolve Docker login or image upload failures using an isolated Docker configuration. Re-run with the original flags. A matching Worker tag can coexist with a missing container. For a missed trigger update on a matching version, use `--repair-triggers` after checking its trigger list.
4. Compare the active 100% deployment ID and tag with `/api/version`. Check that protected anonymous reads fail. Verify the real consumer, cron execution, container pool rollout (`rendererPoolSize`, default `4`, up to `32`), one authorized task, downloadable bytes and ownership separately. Changing container scheduling policy requires a separate application and explicit migration planning; never replace an existing application in place.

### When the image was uploaded before deployment stopped

Keep the original build and receipt. Verify the repository and tag from the interrupted upload using `pnpm exec cf containers images list --profile default --filter '^YOUR-WORKER-media$'`. Use the exact tag you already verified, including the shortened repository name for long Worker names. Do not select a tag solely by recency.

```sh
pnpm run deploy --profile default --url "$ORIGIN" --create-missing --resume-image-tag "$TAG"
```

The script checks the pending build against the active control-plane version and your receipt. It validates the exact repository and tag, rechecks the prebuilt configuration against that managed registry reference, deploys and restores the local build configuration. This path does not upload new secrets. Confirm the deployed image, namespace and application. An application can exist while the HTTP service is still starting. The renderer shares the startup check, monitors container exit and retries the health probe only. Its internal 503 status header distinguishes timeout from a reported process exit code. Check image file modes and the non-root Python entrypoint for exit code 2.
