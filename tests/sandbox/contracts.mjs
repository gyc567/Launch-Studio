import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import {
  CloudflareContainerSandboxExecutor,
  createSandboxExecutor,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  DryRunSandboxExecutor,
  filterSandboxEnv,
  HttpSandboxExecutor,
  SandboxPolicyError,
  truncateUtf8Bytes,
  validateSandboxCommand,
} from '../../src/sandbox/index.ts'

test('validateSandboxCommand enforces explicit argv array, maxOutputBytes, and rejects shell strings or control chars', () => {
  assert.throws(
    () => validateSandboxCommand({ argv: [] }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_argv_required',
  )
  assert.throws(
    () => validateSandboxCommand({ argv: ['python3 -c "print(1)"'] }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_executable_invalid',
  )
  assert.throws(
    () => validateSandboxCommand({ argv: ['python3', 'bad\x00arg'] }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_argv_control_char',
  )
  assert.throws(
    () => validateSandboxCommand({ argv: ['python3', '-V'], cwd: '../etc' }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_cwd_invalid',
  )
  assert.throws(
    () => validateSandboxCommand({ argv: ['python3', '-V'], maxOutputBytes: 64 }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_max_output_invalid',
  )
  const valid = validateSandboxCommand({
    argv: ['python3', '-c', 'print("ok")'],
    cwd: '/workspace',
    timeoutMs: 5000,
    env: { APP_MODE: 'analysis', STRIPE_SECRET_KEY: 'sk_live_blocked', BF16_API_KEY: 'blocked' },
  })
  assert.deepEqual(valid.argv, ['python3', '-c', 'print("ok")'])
  assert.deepEqual(valid.env, { APP_MODE: 'analysis' })
  assert.equal(valid.maxOutputBytes, DEFAULT_SANDBOX_MAX_OUTPUT_BYTES)
})

test('filterSandboxEnv strictly strips host Worker secrets even if listed in allowlist', () => {
  const filtered = filterSandboxEnv(
    {
      SAFE_TASK_ID: 'task-42',
      LANG: 'en_US.UTF-8',
      BF16_API_KEY: 'bf16-live',
      EVOLINK_API_KEY: 'evo-live',
      STRIPE_SECRET_KEY: 'sk_live_xxx',
      TURNSTILE_SECRET_KEY: 'ts_live_xxx',
      COMMERCE_AUTH_SECRET: 'auth_secret',
      SESSION_SECRET: 'session_secret',
      CF_API_TOKEN: 'cf_tok',
      CUSTOM_TOKEN: 'tok_123',
    },
    ['SAFE_TASK_ID', 'BF16_API_KEY', 'STRIPE_SECRET_KEY', 'CUSTOM_TOKEN'],
  )
  assert.deepEqual(filtered, { SAFE_TASK_ID: 'task-42' })
})

test('DryRunSandboxExecutor and createSandboxExecutor stay Docker-free locally and fail closed in Demo Mode', async () => {
  const dry = createSandboxExecutor({})
  assert.ok(dry instanceof DryRunSandboxExecutor)
  const res = await dry.exec({
    argv: ['python3', 'analyze.py', '--input', 'report.csv'],
    env: { LOCALE: 'en', EVOLINK_API_KEY: 'never-leaked' },
  })
  assert.equal(res.ok, true)
  assert.equal(res.mode, 'dry-run')
  assert.equal(res.truncated, false)
  assert.equal(res.image, DEFAULT_SANDBOX_IMAGE)
  const parsed = JSON.parse(res.stdout)
  assert.deepEqual(parsed.argv, ['python3', 'analyze.py', '--input', 'report.csv'])
  assert.deepEqual(parsed.envKeys, ['LOCALE'])
  assert.equal(parsed.maxOutputBytes, DEFAULT_SANDBOX_MAX_OUTPUT_BYTES)

  // Even if SANDBOX_CONTAINER is present, DEMO_MODE or OFFICIAL_DEMO locks to DryRun
  const stub = { idFromName: name => name, get: () => ({ fetch: async () => new Response('should not run') }) }
  assert.equal(createSandboxExecutor({ DEMO_MODE: 'true', SANDBOX_CONTAINER: stub }).mode, 'dry-run')
  assert.equal(createSandboxExecutor({ OFFICIAL_DEMO: 'true', SANDBOX_CONTAINER: stub }).mode, 'dry-run')
})

test('CloudflareContainerSandboxExecutor executes via Durable Object stub, sends bearer token, and fails closed on errors', async () => {
  let seenBody = null
  let seenAuth = null
  const executor = createSandboxExecutor({
    DEMO_MODE: 'false',
    SANDBOX_SESSION_ID: 'agent-session-1',
    SANDBOX_RUNNER_TOKEN: 'runner_secret_token',
    SANDBOX_CONTAINER: {
      idFromName: name => ({ name }),
      get: () => ({
        async fetch(request) {
          seenAuth = request.headers.get('authorization')
          seenBody = await request.json()
          return Response.json({ exitCode: 0, stdout: '42\n', stderr: '' })
        },
      }),
    },
  })
  assert.ok(executor instanceof CloudflareContainerSandboxExecutor)
  const result = await executor.exec({
    argv: ['node', '-e', 'console.log(42)'],
    env: { RUN_ID: 'r1', STRIPE_WEBHOOK_SECRET: 'whsec_blocked' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'cloudflare-container')
  assert.equal(result.stdout, '42\n')
  assert.equal(result.truncated, false)
  assert.equal(result.timedOut, false)
  assert.equal(seenAuth, 'Bearer runner_secret_token')
  assert.deepEqual(seenBody.env, { RUN_ID: 'r1' })
  assert.equal(seenBody.maxOutputBytes, DEFAULT_SANDBOX_MAX_OUTPUT_BYTES)

  const failing = new CloudflareContainerSandboxExecutor({
    namespace: {
      idFromName: name => name,
      get: () => ({ async fetch() { return new Response('boom', { status: 503 }) } }),
    },
  })
  await assert.rejects(
    () => failing.exec({ argv: ['python3', '-V'] }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_http_error',
  )
})

test('P1-4: HttpSandboxExecutor truncates UTF-8 output safely, rejects oversized responses, distinguishes timeouts, and supports custom fetch/Fetcher', async () => {
  // 1. UTF-8 safe byte truncation without splitting multi-byte Chinese chars (3 bytes each)
  const cut = truncateUtf8Bytes('中文测试ABCD', 7)
  assert.equal(cut.truncated, true)
  assert.equal(cut.value, '中文')
  assert.equal(Buffer.byteLength(cut.value, 'utf8'), 6)

  const longChinese = '沙箱输出'.repeat(120) // 1,440 bytes
  let capturedHeader = null
  const truncatingExecutor = new HttpSandboxExecutor({
    endpoint: 'https://runner.internal.example/exec',
    authToken: 'tok_custom_runner',
    maxOutputBytes: 256,
    fetchImpl: async request => {
      capturedHeader = request.headers.get('authorization')
      return Response.json({ exitCode: 0, stdout: longChinese, stderr: 'ok' })
    },
  })
  const truncRes = await truncatingExecutor.exec({ argv: ['python3', 'gen.py'] })
  assert.equal(capturedHeader, 'Bearer tok_custom_runner')
  assert.equal(truncRes.ok, true)
  assert.equal(truncRes.truncated, true)
  assert.ok(Buffer.byteLength(truncRes.stdout, 'utf8') <= 256)
  assert.equal(truncRes.stdout.includes('\uFFFD'), false)

  // 2. Oversized runner response body triggers hard cap before JSON parsing
  const oversizedExecutor = new HttpSandboxExecutor({
    fetcher: {
      async fetch() {
        return new Response(JSON.stringify({ exitCode: 0, stdout: 'x'.repeat(5000), stderr: '' }))
      },
    },
    maxOutputBytes: 256,
    maxResponseBytes: 1024,
  })
  await assert.rejects(
    () => oversizedExecutor.exec({ argv: ['python3', 'flood.py'] }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_response_too_large',
  )

  // 3. Runner-reported process timeout returns ok=false, timedOut=true cleanly
  const remoteTimeoutExecutor = new HttpSandboxExecutor({
    fetcher: {
      async fetch() {
        return Response.json({ exitCode: 124, stdout: 'partial', stderr: 'process timed out', timedOut: true })
      },
    },
  })
  const remoteTimeoutRes = await remoteTimeoutExecutor.exec({ argv: ['python3', 'slow.py'], timeoutMs: 1000 })
  assert.equal(remoteTimeoutRes.ok, false)
  assert.equal(remoteTimeoutRes.timedOut, true)
  assert.equal(remoteTimeoutRes.exitCode, 124)

  // 4. Caller-side AbortSignal timeout throws sandbox_request_timeout
  const localAbortExecutor = new HttpSandboxExecutor({
    fetcher: {
      async fetch(request) {
        return await new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'TimeoutError'
            reject(err)
          })
        })
      },
    },
  })
  await assert.rejects(
    () => localAbortExecutor.exec({ argv: ['python3', 'hang.py'], timeoutMs: 120 }),
    err => err instanceof SandboxPolicyError && err.code === 'sandbox_request_timeout',
  )

  // 5. Real local HTTP server sending HTTP 200 + partial JSON, then stalling past timeoutMs
  //    must also map to SandboxPolicyError('sandbox_request_timeout'), never raw TimeoutError(23)
  let pendingTimer = null
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"exitCode":0,"stdout":"part')
    pendingTimer = setTimeout(() => {
      if (!res.destroyed) {
        res.end('ial","stderr":""}')
      }
    }, 450)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const addr = server.address()
    const streamExecutor = new HttpSandboxExecutor({
      endpoint: `http://127.0.0.1:${addr.port}/exec`,
    })
    await assert.rejects(
      () => streamExecutor.exec({ argv: ['python3', 'stream-stall.py'], timeoutMs: 120 }),
      err => err instanceof SandboxPolicyError && err.code === 'sandbox_request_timeout',
    )
  } finally {
    if (pendingTimer) clearTimeout(pendingTimer)
    await new Promise(resolve => server.close(resolve))
  }
})

test('runner-do.example.ts aligns with @cloudflare/workers-types (DurableObject, numeric SIGKILL, ArrayBuffer UTF-8 truncation)', async () => {
  const { readFileSync } = await import('node:fs')
  const exampleSource = readFileSync(new URL('../../sandbox/runner-do.example.ts', import.meta.url), 'utf8')
  const blocks = [...exampleSource.matchAll(/\/\*([\s\S]*?)\*\//g)]
  assert.ok(blocks.length >= 2, 'runner-do.example.ts must contain a doc comment and an extractable TS code block')
  const code = blocks[1][1]

  assert.match(code, /import\s*\{\s*DurableObject\s*\}\s*from\s*'cloudflare:workers'/)
  assert.match(code, /class\s+AgentSandboxRunner\s+extends\s+DurableObject<RunnerEnv>/)
  assert.match(code, /new\s+Files\(container\)/)
  assert.match(code, /new\s+TextDecoder\(\)/)
  assert.match(code, /proc\.kill\(SIGKILL\)/)
  assert.doesNotMatch(code, /proc\.kill\??\(\s*['"]SIGKILL['"]\s*\)/)
  assert.match(code, /proc\.exitCode/)

  // Execute the exact cutUtf8Bytes body from runner-do.example.ts against a real 480-byte CJK ArrayBuffer
  const fnMatch = code.match(/export function cutUtf8Bytes\([\s\S]*?\):\s*\{[^}]+\}\s*\{\n([\s\S]*?)\n\}/)
  assert.ok(fnMatch, 'expected cutUtf8Bytes helper in runner-do.example.ts')
  const cutUtf8Bytes = new Function('input', 'maxBytes', 'const decoder = new TextDecoder();\n' + fnMatch[1])

  const cjkText = '中'.repeat(160) // 160 * 3 = 480 UTF-8 bytes
  const encoded = new TextEncoder().encode(cjkText)
  const rawArrayBuffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength)
  assert.equal(rawArrayBuffer instanceof ArrayBuffer, true)
  assert.equal(rawArrayBuffer.byteLength, 480)

  const truncated = cutUtf8Bytes(rawArrayBuffer, 256)
  assert.equal(truncated.truncated, true)
  assert.equal(new TextEncoder().encode(truncated.value).byteLength, 255)
  assert.equal(truncated.value, '中'.repeat(85))
  assert.equal(truncated.value.includes('\uFFFD'), false)

  const intact = cutUtf8Bytes(rawArrayBuffer, 480)
  assert.equal(intact.truncated, false)
  assert.equal(intact.value, cjkText)
})
