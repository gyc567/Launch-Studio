/**
 * Reference Durable Object / Runner bridge for Cloudflare Containers + `@cloudflare/sandbox@^1.0.3`.
 *
 * IMPORTANT:
 * - `--add sandbox` ships ONLY the caller-side contract, `DryRunSandboxExecutor`,
 *   `HttpSandboxExecutor`, and `CloudflareContainerSandboxExecutor`.
 * - Pointing a container binding directly at `docker.io/cloudflare/sandbox:latest`
 *   does NOT automatically expose a `POST /exec` endpoint.
 * - Per `@cloudflare/sandbox@^1.0.3` (1.x architecture; 0.x `Sandbox` class was removed in 1.0):
 *   your own `DurableObject` owns `this.ctx.container`, runs commands via `container.exec(argv, ...)`,
 *   receives `ArrayBuffer` stdout/stderr from `proc.output()`, terminates timed-out processes with
 *   numeric POSIX signals (`proc.kill(9)`), and uses `@cloudflare/sandbox` (`Files`, `S3Mount`,
 *   `DirectoryBackup`) for structured file/bucket ops.
 * - This reference snippet is kept commented so the base Worker does not require `@cloudflare/sandbox`
 *   or `@cloudflare/workers-types` until you deploy a companion Runner Worker. Extract the block below
 *   into your companion Runner Worker (with `@cloudflare/sandbox@^1.0.3` and `@cloudflare/workers-types`
 *   installed) to typecheck and deploy.
 */

/*
import { DurableObject } from 'cloudflare:workers'
import { Files } from '@cloudflare/sandbox'

interface RunnerEnv {
  SANDBOX_RUNNER_TOKEN?: string
}

interface ExecPayload {
  argv: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  maxOutputBytes: number
}

const SIGKILL = 9
const KILL_EXIT_WAIT_MS = 2_000
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function cutUtf8Bytes(
  input: ArrayBuffer | Uint8Array,
  maxBytes: number,
): { value: string; truncated: boolean } {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength <= maxBytes) {
    return { value: decoder.decode(bytes), truncated: false }
  }
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return { value: decoder.decode(bytes.subarray(0, end)), truncated: true }
}

export class AgentSandboxRunner extends DurableObject<RunnerEnv> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'POST' || url.pathname !== '/exec') {
      return Response.json({ error: 'not_found' }, { status: 404 })
    }

    const expected = this.env.SANDBOX_RUNNER_TOKEN?.trim()
    if (expected) {
      const provided = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim()
      if (!provided || provided !== expected) {
        return Response.json({ error: 'unauthorized' }, { status: 401 })
      }
    }

    const container = this.ctx.container
    if (!container) {
      return Response.json({ error: 'container_binding_missing' }, { status: 503 })
    }
    if (!container.running) {
      const image = container.images.sandbox
      if (image) {
        container.start({ image, enableInternet: false })
      } else {
        container.start({ enableInternet: false })
      }
    }

    const body = (await request.json()) as ExecPayload
    if (!Array.isArray(body.argv) || body.argv.length === 0) {
      return Response.json({ error: 'invalid_argv' }, { status: 400 })
    }
    const maxBytes = Math.min(Math.max(256, Number(body.maxOutputBytes) || 65_536), 1_048_576)
    const timeoutMs = Math.min(Math.max(100, Number(body.timeoutMs) || 15_000), 60_000)

    // Official `@cloudflare/sandbox@^1.0.3` structured workspace file API accepts `this.ctx.container` directly.
    const files = new Files(container)
    await files.mkdir(body.cwd, { recursive: true }).catch(() => undefined)

    const proc = await container.exec(body.argv, { cwd: body.cwd, env: body.env })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = await Promise.race([
        proc.output().then(res => ({ timedOut: false as const, res })),
        new Promise<{ timedOut: true }>(resolve => {
          timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
        }),
      ])

      if (outcome.timedOut) {
        let exitWaitTimer: ReturnType<typeof setTimeout> | undefined
        try {
          proc.kill(SIGKILL)
        } catch {
          // Process may have exited immediately before kill().
        }
        try {
          await Promise.race([
            proc.exitCode.catch(() => 124),
            new Promise<void>(resolve => {
              exitWaitTimer = setTimeout(resolve, KILL_EXIT_WAIT_MS)
            }),
          ])
        } finally {
          if (exitWaitTimer) clearTimeout(exitWaitTimer)
        }
        return Response.json({
          exitCode: 124,
          stdout: '',
          stderr: 'Sandbox process timed out inside runner.',
          truncated: false,
          timedOut: true,
        })
      }

      const stdout = cutUtf8Bytes(outcome.res.stdout, maxBytes)
      const stderr = cutUtf8Bytes(outcome.res.stderr, maxBytes)
      return Response.json({
        exitCode: outcome.res.exitCode,
        stdout: stdout.value,
        stderr: stderr.value,
        truncated: stdout.truncated || stderr.truncated,
        timedOut: false,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'sandbox_exec_failed'
      const cut = cutUtf8Bytes(encoder.encode(msg), maxBytes)
      return Response.json({
        exitCode: 1,
        stdout: '',
        stderr: cut.value,
        truncated: cut.truncated,
        timedOut: false,
      })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
*/
export {}
