# Media generation for customer accounts

Use this guide when customers sign in and spend site credits. For your own films, [set up the owner studio](owner-setup.md) with your two provider keys. That path uses a separate database and a one-time studio code.

From the a7S Builder checkout, install media alongside the features you want to offer. If the target already has Commerce, add `--add media` to its generator command.

```sh
pnpm create:starter --target ../my-project --modules launch-assistant,agent-api,media,commerce
pnpm create:starter --target ../my-project --add image
```

Open `/media` to use live generation without changing an existing homepage. The default homepage also lets customers switch back to the free sample. A generation request that cannot run live returns an error or stays in its recorded state. The official protected configuration forces the bundled demo. Demo samples require no media provider, queue, bucket, or renderer and use the license shipped with the samples.

## Cloudflare configuration

Use the official `cf` CLI in the generated project and the authorized isolated account. Choose and reuse the same D1 database from Commerce, a private R2 bucket and a queue. The media config uses the generated Worker name with the `-media` suffix for the bucket and queue. Long names are shortened with a stable hash. Check `media/config.ts` before creating resources. Install the separate media migration in the Commerce database using a distinct migration history table.

```sh
pnpm exec cf d1 migrations list "$STARTER_COMMERCE_DB_ID" --dir media/migrations --table starter_media_migrations
pnpm exec cf d1 migrations apply "$STARTER_COMMERCE_DB_ID" --dir media/migrations --table starter_media_migrations
pnpm deploy:check
```

The first deployment with composition enabled needs an existing Workers Paid plan. `cf deploy` orchestrates the renderer inside a serverless **Cloudflare Containers** pool (`media.rendererPoolSize`, default `4`, configurable up to `32` `standard-2` instances). Local Docker Buildx (`linux/amd64`) is only needed when editing and building a custom `media/Dockerfile` locally; reusing a prebuilt registry image or `--resume-image-tag` requires no local Docker. Keep the R2 bucket private and check that the TLS Worker origin accepts provider callbacks. Retry a partial deploy with the saved configuration and existing resources. A Worker version response alone does not confirm that the Container rollout has completed.

Add a `media` section to the generated `site.config.json`.

```json
{
  "media": {
    "enabled": true,
    "external": false,
    "music": true,
    "ttsModel": "qwen-audio-3.1-tts-flash",
    "callbackOrigin": "https://your-test-site.example",
    "outputHosts": ["files.evolink.ai", "cdn.evolink.ai"],
    "units": { "launch-assistant": 10, "image": 3, "video": 5, "tts": 2, "agent-api": 1 }
  }
}
```

These values are illustrative site credits. Choose the cost for your own installation. `outputHosts` defaults to the exact EvoLink hosts shown. An explicit list replaces that default. The Worker blocks redirects and restricts downloads to HTTPS on the listed hostnames. A custom worker can host model implementations following the same wire contract. See the provider HTTP adapters in `src/media/providers.ts` and configure a trusted HTTPS base origin through server-side bindings when using a compatible alternative. Switch off a feature by removing its credit price from the configuration.

`ttsModel` defaults to `qwen-audio-3.1-tts-flash`. Set it to `doubao-seed-audio-1-0` to use Seed Audio 1.0 for standalone TTS and launch narration. The selected model is saved with each new task, so changing the setting affects new submissions only. Both routes return a provider task ID, poll that same task and archive its MP3 on success. Seed Audio charges by speech duration, up to 120 seconds per upstream request. The launch renderer applies its shorter narration windows to fit the 15-second film. A narration that exceeds those windows and the supported tempo adjustment fails the film and releases the local credit hold.

| Capability | Runtime requirements |
| --- | --- |
| Copy | `BF16_API_KEY` |
| Image, video, narration | `EVOLINK_API_KEY`, Worker callback origin and an exact output host allowlist |
| Release film and optional accompaniment | Private `MEDIA_RENDERER` Durable Object binding to Cloudflare Containers and all required model secrets |
| Reservations, assets and usage | Installed Commerce bindings, private R2 bucket, Queue and both migration sets |
| External REST and MCP | `media.external`, installed Agent API, Commerce Agent tokens enabled and the caller’s revocable token |

Set provider secrets through the server's secret store. Keep them out of generated configuration, public instructions, browser code, commits and log files. Commerce account settings issue and revoke Agent tokens. With both modules installed the generated entrypoint wraps the media Worker with `withCommerce` and exports `MediaRenderer`. Custom Worker entrypoints can use `src/starter-combined.ts` as the integration pattern.

## Requests and recovery

The browser, REST and MCP look up the same normalized inputs by `taskKey` within the current account. Replays of that key use the original reservation. Changing the input requires a new key and cost confirmation. The latest tasks and app usage are visible in the browser. Enable external access to publish `/agent.md` with the currently available tools and credit prices.

If a submission's response is lost, query the original site task key. The Worker submits each provider step at most once and polls stored provider job IDs. The EvoLink callback can recover a lost ID. It supplies a hint that the Worker checks via EvoLink's authenticated task API. If the provider offers no way to identify an unconfirmed request, the site shows that the operation needs reconciliation. The same site key never submits that step again. An authorized user can cancel and release the site credit hold. The provider may still finish an already accepted job and charge the configured provider account.

The renderer stays inside Cloudflare. It builds a 720×1280 film using the poster for opening and closing and a single five-second provider clip in the middle. It retains the source frame rate for 24, 25 or 30 fps. Short crossfades join the shots. The two narration cues are scheduled at 0.167 s and 8 s. Caption end times use the actual trimmed speech. Burned captions and the independent VTT track share those timecodes. The ZIP holds the poster, copy, source clip, both original speech segments and the standalone mixed narration. With music enabled, the Container generates the instrumental and adds it and both film mixes to the ZIP.

Set an optional `media.brand` object with `product`, `category`, `tagline`, `cta` and `closing` for branded openings and endings. Use single lines of at most 44 characters and supply only known product claims. The brand text sits above the captions. Omit `brand` for a film without added brand text.

Set `media.bookends` to `clip` to use a single continuous pass through the source video from opening to closing. The renderer retimes and interpolates the source to fill 15 seconds. The cards use the category and product at the start and the product and CTA after the last subtitle, when enough time remains to read it. The poster remains an independent asset and stays in the ZIP. The default `poster` mode uses the poster for both cards and the generated video in the middle.

Saved assets can be rerendered without provider credentials. Extract a launch ZIP into a working directory or use the saved poster, source clip, copy, two voice files and VTT directly. Point the same renderer at a separate output directory.

```sh
python3 media/render.py --offline ./saved-assets --output ./branded-delivery --brand ./brand.json --bookends clip
```

`brand.json` uses the same five fields as `media.brand`. The offline command renders both music variants and refuses to overwrite an existing output directory.

## Reproduce verification

From a generated full preset, run the tests below. The media contract uses SQLite, a controlled provider replacement and the real renderer. The separate render test checks 15-second H.264/AAC output, motion in the middle shot, caption timing and pixels, voice and music levels, and the individual ZIP entries.

```sh
pnpm build
pnpm typecheck
pnpm test:media
python3 tests/media/render_test.py
pnpm test:e2e
```

Install FFmpeg with libass, drawtext and ffprobe for offline rendering and tests. Owner media contract tests generate a reproducible synthetic ZIP fixture automatically; you can optionally set `STARTER_OWNER_MEDIA_FIXTURE` to test against a specific authorized launch ZIP. For the real Commerce contract test against local source and migrations, set `STARTER_COMMERCE_FIXTURE` to the absolute path of the project containing `src/commerce/tasks.ts` and `commerce/migrations`. [Seed Audio task and pricing API](https://evolink.ai/docs/en/api-manual/audio-series/doubao-seed-audio/doubao-seed-audio-1-0)

[Cloudflare Container deployment](https://developers.cloudflare.com/containers/guides/deploy/) · [Cloudflare Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)
