export const DEFAULT_SANDBOX_IMAGE = 'docker.io/cloudflare/sandbox:latest'
export const DEFAULT_SANDBOX_TIMEOUT_MS = 15_000
export const MAX_SANDBOX_TIMEOUT_MS = 60_000
export const DEFAULT_SANDBOX_MAX_OUTPUT_BYTES = 65_536
export const MIN_SANDBOX_MAX_OUTPUT_BYTES = 256
export const MAX_SANDBOX_OUTPUT_BYTES = 1_048_576
export const MAX_SANDBOX_RESPONSE_BYTES = 2_097_152
export const MAX_SANDBOX_ARGS = 64
export const MAX_SANDBOX_ARG_LENGTH = 4096

export interface SandboxCommand {
  /** Explicit executable + arguments array. Raw shell command strings are forbidden. */
  readonly argv: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

export type SandboxRunInput = SandboxCommand

export interface SandboxExecutionPolicy {
  readonly allowedEnvKeys?: readonly string[]
  readonly maxTimeoutMs?: number
  readonly maxOutputBytes?: number
  readonly defaultCwd?: string
}

export interface SandboxResult {
  readonly ok: boolean
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
  readonly timedOut?: boolean
  readonly durationMs: number
  readonly mode: 'dry-run' | 'cloudflare-container'
  readonly image: string
}

export type SandboxRunResult = SandboxResult

export interface SandboxExecutor {
  readonly mode: 'dry-run' | 'cloudflare-container'
  exec(command: SandboxCommand, policy?: SandboxExecutionPolicy): Promise<SandboxResult>
}

export class SandboxPolicyError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SandboxPolicyError'
    this.code = code
  }
}

const FORBIDDEN_SECRET_KEY_PATTERN =
  /(?:^|_)(?:API_KEY|SECRET|SECRET_KEY|TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|SESSION)(?:$|_)|^(?:CF_|CLOUDFLARE_|STRIPE_|DODO_|WAFFO_|BF16_|EVOLINK_|TURNSTILE_|A7S_STATS_|COMMERCE_AUTH_|DATABASE_URL|AWS_)/i

const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting a
 * multi-byte UTF-8 sequence or surrogate pair.
 */
export function truncateUtf8Bytes(
  input: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  const encoded = utf8Encoder.encode(input)
  if (encoded.byteLength <= maxBytes) {
    return { value: input, truncated: false }
  }
  let end = Math.max(0, maxBytes)
  // Step back over UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) {
    end -= 1
  }
  return {
    value: utf8Decoder.decode(encoded.subarray(0, end)),
    truncated: true,
  }
}

export function validateSandboxCommand(
  command: SandboxCommand,
  policy?: SandboxExecutionPolicy,
): {
  argv: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  maxOutputBytes: number
} {
  if (!command || !Array.isArray(command.argv) || command.argv.length === 0) {
    throw new SandboxPolicyError(
      'sandbox_argv_required',
      'Sandbox execution requires a non-empty explicit argv array.',
    )
  }
  if (command.argv.length > MAX_SANDBOX_ARGS) {
    throw new SandboxPolicyError(
      'sandbox_argv_too_many',
      `Sandbox argv exceeds maximum length (${MAX_SANDBOX_ARGS}).`,
    )
  }
  const argv: string[] = []
  for (const item of command.argv) {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_SANDBOX_ARG_LENGTH) {
      throw new SandboxPolicyError(
        'sandbox_argv_invalid',
        'Every sandbox argv entry must be a non-empty string within length limits.',
      )
    }
    if (CONTROL_CHAR_PATTERN.test(item)) {
      throw new SandboxPolicyError(
        'sandbox_argv_control_char',
        'Sandbox argv must not contain raw control characters.',
      )
    }
    argv.push(item)
  }
  if (/\s/.test(argv[0])) {
    throw new SandboxPolicyError(
      'sandbox_executable_invalid',
      'Pass executable and arguments as separate argv entries instead of a shell string.',
    )
  }

  const cwd = (command.cwd ?? policy?.defaultCwd ?? '/workspace').trim()
  if (!cwd.startsWith('/') || cwd.includes('..') || CONTROL_CHAR_PATTERN.test(cwd)) {
    throw new SandboxPolicyError(
      'sandbox_cwd_invalid',
      'Sandbox cwd must be a clean absolute path without parent traversal.',
    )
  }

  const maxTimeout = Math.min(
    Math.max(1_000, policy?.maxTimeoutMs ?? MAX_SANDBOX_TIMEOUT_MS),
    MAX_SANDBOX_TIMEOUT_MS,
  )
  const rawTimeout = command.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS
  if (!Number.isSafeInteger(rawTimeout) || rawTimeout < 100 || rawTimeout > maxTimeout) {
    throw new SandboxPolicyError(
      'sandbox_timeout_invalid',
      `Sandbox timeoutMs must be an integer between 100 and ${maxTimeout}.`,
    )
  }

  const policyMaxBytes = Math.min(
    Math.max(MIN_SANDBOX_MAX_OUTPUT_BYTES, policy?.maxOutputBytes ?? MAX_SANDBOX_OUTPUT_BYTES),
    MAX_SANDBOX_OUTPUT_BYTES,
  )
  const rawMaxBytes = command.maxOutputBytes ?? policy?.maxOutputBytes ?? DEFAULT_SANDBOX_MAX_OUTPUT_BYTES
  if (
    !Number.isSafeInteger(rawMaxBytes) ||
    rawMaxBytes < MIN_SANDBOX_MAX_OUTPUT_BYTES ||
    rawMaxBytes > policyMaxBytes
  ) {
    throw new SandboxPolicyError(
      'sandbox_max_output_invalid',
      `Sandbox maxOutputBytes must be an integer between ${MIN_SANDBOX_MAX_OUTPUT_BYTES} and ${policyMaxBytes}.`,
    )
  }

  const env = filterSandboxEnv(command.env ?? {}, policy?.allowedEnvKeys)
  return { argv, cwd, env, timeoutMs: rawTimeout, maxOutputBytes: rawMaxBytes }
}

/**
 * Strips host Worker secrets and untrusted env keys before forwarding variables
 * into an isolated Cloudflare Container / Sandbox process.
 */
export function filterSandboxEnv(
  input: Readonly<Record<string, string | undefined>>,
  allowedKeys?: readonly string[],
): Record<string, string> {
  const allowSet = allowedKeys ? new Set(allowedKeys.map(key => key.trim())) : null
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string') continue
    if (!ENV_KEY_PATTERN.test(key)) continue
    if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) continue
    if (allowSet && !allowSet.has(key)) continue
    if (CONTROL_CHAR_PATTERN.test(value)) continue
    safe[key] = value
  }
  return safe
}
