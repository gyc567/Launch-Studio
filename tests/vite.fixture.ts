import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { bindings } from 'cf/config'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import site from '../site.config.json' with { type: 'json' }

export default defineConfig(({ command }) => {
  const { STUDIO_TEST_CODE: code, STUDIO_TEST_SESSION: secret, STUDIO_TEST_VERSION_TOKEN: versionToken } = process.env
  if (command !== 'serve' || !code || !secret || !versionToken) {
    throw new Error('Start this isolated fixture through pnpm test:e2e.')
  }
  const officialDemo = 'officialDemo' in site && site.officialDemo === true
  return {
    define: {
      __OFFICIAL_DEMO__: officialDemo,
      __OFFICIAL_LAUNCH_LINK__: officialDemo && 'officialLaunchLink' in site && site.officialLaunchLink === true,
    },
    server: {
      warmup: {
        clientFiles: ['./src/router.tsx', './src/routes/index.tsx'],
        ssrFiles: ['./src/router.tsx'],
      },
    },
    plugins: [
      cloudflare({
        persistState: false,
        remoteBindings: false,
        inspectorPort: false,
        viteEnvironment: { name: 'ssr' },
        config(current) {
          const worker = current.worker
          if (!worker || !('name' in worker)) throw new Error('Fixture needs a configured Worker.')
          return {
            worker: {
              name: worker.name,
              entrypoint: worker.entrypoint,
              compatibilityDate: worker.compatibilityDate,
              compatibilityFlags: worker.compatibilityFlags,
              workersDev: false,
              previewUrls: false,
              assets: { ...worker.assets, runWorkerFirst: ['/sample/*'] },
              env: {
                ASSETS: bindings.assets(),
                CF_VERSION_METADATA: bindings.versionMetadata(),
                DEMO_MODE: bindings.text('true'),
                DEMO_ACCESS_CODE: bindings.text(code),
                SESSION_SECRET: bindings.text(secret),
                TEST_PROTECTION: bindings.text('true'),
                OFFICIAL_DEMO: bindings.text(String('officialDemo' in site && site.officialDemo === true)),
                VERSION_READ_TOKEN: bindings.text(versionToken),
                // 本地 D1（一键剪辑词表）：E2E 里要能真的存进去再读回来
                ...(process.env.STARTER_RATE_LIMIT_DB_ID?.trim()
                  ? { RATE_LIMIT_DB: bindings.d1({ id: process.env.STARTER_RATE_LIMIT_DB_ID.trim() }) }
                  : {}),
                PUBLIC_AGENT_GUIDE: bindings.text('true'),
                A7S_ENABLED: bindings.text('true'),
                A7S_DOMAIN: bindings.text('127.0.0.1'),
                A7S_SITE_KEY: bindings.text('s_browser_fixture'),
                A7S_COOKIELESS: bindings.text('true'),
                BF16_API_KEY: bindings.text('unused-test-binding'),
                EVOLINK_API_KEY: bindings.text('unused-test-binding'),
              },
            },
          }
        },
      }),
      {
        name: 'starter-test-listener',
        configureServer(server) {
          const listener = server.httpServer
          if (!listener) throw new Error('Fixture needs a loopback HTTP listener.')
          listener.once('listening', () => {
            const address = listener.address()
            if (!address || typeof address === 'string') throw new Error('Fixture did not bind a TCP port.')
            process.stdout.write(`Starter E2E listening on ${address.port}\n`)
          })
        },
      },
      tanstackStart(),
      react(),
    ],
  }
})
