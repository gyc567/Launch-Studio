import {
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_MAX_OUTPUT_BYTES,
  MAX_SANDBOX_RESPONSE_BYTES,
  SandboxPolicyError,
  type SandboxCommand,
  type SandboxExecutionPolicy,
  type SandboxExecutor,
  type SandboxResult,
  truncateUtf8Bytes,
  validateSandboxCommand,
} from './contracts.ts'

export interface SandboxContainerStub {
  fetch(request: Request): Promise<Response>
}

export interface SandboxContainerNamespace {
  idFromName(name: string): unknown
  get(id: unknown): SandboxContainerStub
}

export interface HttpSandboxExecutorOptions {
  readonly endpoint?: string
  readonly fetcher?: SandboxContainerStub
  readonly fetchImpl?: typeof fetch
  readonly authToken?: string
  readonly image?: string
  readonly maxOutputBytes?: number
  readonly maxResponseBytes?: number
}

export interface SandboxEnv {
  DEMO_MODE?: string
  OFFICIAL_DEMO?: string
  SANDBOX_IMAGE?: string
  SANDBOX_SESSION_ID?: string
  SANDBOX_RUNNER_TOKEN?: string
  SANDBOX_CONTAINER?: SandboxContainerNamespace
}

function isTimeoutOrAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!error || typeof error !== 'object') return false
  const name = 'name' in error ? String((error as { name?: unknown }).name) : ''
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined
  return name === 'TimeoutError' || name === 'AbortError' || code === 23 || code === 20
}

async function readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new SandboxPolicyError(
      'sandbox_response_too_large',
      `Sandbox runner response exceeded hard limit (${maxBytes} bytes).`,
    )
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new SandboxPolicyError(
          'sandbox_response_too_large',
          `Sandbox runner response exceeded hard limit (${maxBytes} bytes).`,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8').decode(merged)
}

export class DryRunSandboxExecutor implements SandboxExecutor {
  readonly mode = 'dry-run' as const
  private readonly image: string

  constructor(image = DEFAULT_SANDBOX_IMAGE) {
    this.image = image
  }

  async exec(command: SandboxCommand, policy?: SandboxExecutionPolicy): Promise<SandboxResult> {
    const validated = validateSandboxCommand(command, policy)
    const started = Date.now()
    const summary = JSON.stringify({
      dryRun: true,
      image: this.image,
      argv: validated.argv,
      cwd: validated.cwd,
      envKeys: Object.keys(validated.env).sort(),
      timeoutMs: validated.timeoutMs,
      maxOutputBytes: validated.maxOutputBytes,
    })
    const out = truncateUtf8Bytes(summary, validated.maxOutputBytes)
    return {
      ok: true,
      exitCode: 0,
      stdout: out.value,
      stderr: '',
      truncated: out.truncated,
      timedOut: false,
      durationMs: Math.max(0, Date.now() - started),
      mode: 'dry-run',
      image: this.image,
    }
  }
}

/**
 * Caller-side HTTP / Service-Binding / Durable Object stub executor.
 * Sends validated JSON to a separately deployed runner implementing `POST /exec`,
 * enforces response size caps and UTF-8 byte truncation, and distinguishes local
 * request aborts (`sandbox_request_timeout`) from runner-reported process timeouts (`timedOut: true`).
 */
export class HttpSandboxExecutor implements SandboxExecutor {
  readonly mode = 'cloudflare-container' as const
  private readonly endpoint: string
  private readonly fetcher?: SandboxContainerStub
  private readonly fetchImpl?: typeof fetch
  private readonly authToken?: string
  private readonly image: string
  private readonly defaultMaxOutputBytes: number
  private readonly maxResponseBytes?: number

  constructor(options: HttpSandboxExecutorOptions) {
    if (!options.fetcher && !options.fetchImpl && !options.endpoint) {
      throw new SandboxPolicyError(
        'sandbox_runner_required',
        'HttpSandboxExecutor requires a fetcher binding, fetchImpl, or runner endpoint.',
      )
    }
    this.endpoint = options.endpoint?.trim() || 'http://sandbox.internal/exec'
    this.fetcher = options.fetcher
    this.fetchImpl = options.fetchImpl
    this.authToken = options.authToken?.trim() || undefined
    this.image = options.image?.trim() || DEFAULT_SANDBOX_IMAGE
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_SANDBOX_MAX_OUTPUT_BYTES
    this.maxResponseBytes = options.maxResponseBytes
  }

  async exec(command: SandboxCommand, policy?: SandboxExecutionPolicy): Promise<SandboxResult> {
    const mergedPolicy: SandboxExecutionPolicy = {
      ...policy,
      maxOutputBytes: policy?.maxOutputBytes ?? this.defaultMaxOutputBytes,
    }
    const validated = validateSandboxCommand(command, mergedPolicy)
    const started = Date.now()
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`

    const signal = AbortSignal.timeout(validated.timeoutMs)
    const req = new Request(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(validated),
      signal,
    })

    let response: Response
    try {
      if (this.fetcher) {
        response = await this.fetcher.fetch(req)
      } else {
        const transport = this.fetchImpl ?? globalThis.fetch
        response = await transport(req)
      }
    } catch (error) {
      const isTimeout = isTimeoutOrAbortError(error, signal)
      throw new SandboxPolicyError(
        isTimeout ? 'sandbox_request_timeout' : 'sandbox_unavailable',
        isTimeout
          ? 'Caller aborted waiting for sandbox runner HTTP response; process termination is enforced by the runner.'
          : 'Sandbox runner request failed.',
      )
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new SandboxPolicyError(
        'sandbox_http_error',
        `Sandbox runner returned HTTP ${response.status}.`,
      )
    }

    const hardResponseLimit = Math.min(
      this.maxResponseBytes ?? Math.max(validated.maxOutputBytes * 4 + 16_384, 262_144),
      MAX_SANDBOX_RESPONSE_BYTES,
    )
    let rawText: string
    try {
      rawText = await readResponseTextWithLimit(response, hardResponseLimit)
    } catch (error) {
      if (error instanceof SandboxPolicyError) throw error
      const isTimeout = isTimeoutOrAbortError(error, signal)
      throw new SandboxPolicyError(
        isTimeout ? 'sandbox_request_timeout' : 'sandbox_unavailable',
        isTimeout
          ? 'Caller aborted while streaming sandbox runner response body; process termination is enforced by the runner.'
          : 'Sandbox runner response stream failed.',
      )
    }

    let payload: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object')
      payload = parsed as Record<string, unknown>
    } catch {
      throw new SandboxPolicyError('sandbox_bad_response', 'Sandbox runner returned invalid JSON.')
    }

    const timedOut = payload.timedOut === true
    const exitCode = typeof payload.exitCode === 'number' && Number.isInteger(payload.exitCode)
      ? payload.exitCode
      : 1
    const rawStdout = typeof payload.stdout === 'string' ? payload.stdout : ''
    const rawStderr = typeof payload.stderr === 'string' ? payload.stderr : ''
    const stdoutCut = truncateUtf8Bytes(rawStdout, validated.maxOutputBytes)
    const stderrCut = truncateUtf8Bytes(rawStderr, validated.maxOutputBytes)
    const truncated = payload.truncated === true || stdoutCut.truncated || stderrCut.truncated

    return {
      ok: !timedOut && exitCode === 0,
      exitCode,
      stdout: stdoutCut.value,
      stderr: stderrCut.value,
      truncated,
      timedOut,
      durationMs: Math.max(0, Date.now() - started),
      mode: 'cloudflare-container',
      image: this.image,
    }
  }
}

export class CloudflareContainerSandboxExecutor implements SandboxExecutor {
  readonly mode = 'cloudflare-container' as const
  private readonly namespace: SandboxContainerNamespace
  private readonly sessionId: string
  private readonly image: string
  private readonly authToken?: string
  private readonly maxOutputBytes: number
  private readonly maxResponseBytes?: number

  constructor(options: {
    namespace: SandboxContainerNamespace
    sessionId?: string
    image?: string
    authToken?: string
    maxOutputBytes?: number
    maxResponseBytes?: number
  }) {
    this.namespace = options.namespace
    this.sessionId = options.sessionId?.trim() || 'default'
    this.image = options.image?.trim() || DEFAULT_SANDBOX_IMAGE
    this.authToken = options.authToken?.trim() || undefined
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_SANDBOX_MAX_OUTPUT_BYTES
    this.maxResponseBytes = options.maxResponseBytes
  }

  async exec(command: SandboxCommand, policy?: SandboxExecutionPolicy): Promise<SandboxResult> {
    const stub = this.namespace.get(this.namespace.idFromName(this.sessionId))
    const delegate = new HttpSandboxExecutor({
      endpoint: 'http://sandbox.internal/exec',
      fetcher: stub,
      authToken: this.authToken,
      image: this.image,
      maxOutputBytes: this.maxOutputBytes,
      maxResponseBytes: this.maxResponseBytes,
    })
    return delegate.exec(command, policy)
  }
}

export function createSandboxExecutor(env: SandboxEnv = {}): SandboxExecutor {
  const image = env.SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE
  if (env.OFFICIAL_DEMO === 'true' || env.DEMO_MODE === 'true' || !env.SANDBOX_CONTAINER) {
    return new DryRunSandboxExecutor(image)
  }
  return new CloudflareContainerSandboxExecutor({
    namespace: env.SANDBOX_CONTAINER,
    sessionId: env.SANDBOX_SESSION_ID,
    image,
    authToken: env.SANDBOX_RUNNER_TOKEN,
  })
}
