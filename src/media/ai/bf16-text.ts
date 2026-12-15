import { ownerMode, secureOrigin } from '../config'
import { digest, object, type MediaEnv } from '../contracts'
import type { Work } from '../store'
import { ProviderError, type TextGenerationResult, type TextProvider } from './contracts'
import { amount, endpoint, readObject, validText, wire } from './http-transport'

export class BF16TextProvider implements TextProvider {
  readonly name = 'bf16'
  private readonly env: MediaEnv
  private readonly fetcher: typeof fetch

  constructor(env: MediaEnv, fetcher: typeof fetch = fetch) {
    this.env = env
    this.fetcher = fetcher
  }

  isReady(env: MediaEnv = this.env): boolean {
    return Boolean(env.BF16_API_KEY && secureOrigin(env.BF16_BASE_URL ?? 'https://api.bf16.ai'))
  }

  async generateCopy(work: Work, idempotencyKey: string): Promise<TextGenerationResult> {
    const launch = work.input.kind === 'launch-assistant'
    const system = launch
      ? 'Write in the language of the description. Output only a JSON object with copy (max 350 characters), scene (max 400 characters, portrait video visual with no text), and lines (exactly two narration lines, each at most 65 characters and spoken under six seconds: first a product introduction, second an action to take). No markup or sound directives in lines.'
      : 'Write concise product launch copy in the language of the description. Return only the copy.'
    const user = await digest(JSON.stringify([work.account?.accountId, work.account?.userId]))
    const acceptance = Boolean(work.acceptance)
    const byok = ownerMode(this.env)
    const response = await wire(
      this.fetcher,
      endpoint(this.env.BF16_BASE_URL, 'https://api.bf16.ai', '/v1/chat/completions'),
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.env.BF16_API_KEY,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
          ...(acceptance || byok ? { 'X-BF16-Include-Cost': 'true', 'X-BF16-Max-Price-Per-M-Output': '1.00' } : {}),
        },
        body: JSON.stringify({
          model: this.env.BF16_MODEL || 'deepseek/deepseek-v4.1-flash-uncensored',
          messages: [{ role: 'system', content: system }, { role: 'user', content: work.input.intro }],
          max_tokens: byok ? 540 : 768,
          ...(byok ? { reasoning_effort: 'none' } : {}),
          user,
          stream: false,
          ...(launch ? { response_format: { type: 'json_object' } } : {}),
        }),
      },
      'submit',
    )
    const payload = await readObject(response)
    if (!payload) throw new ProviderError('unknown', 'upstream_unavailable')
    const choice = Array.isArray(payload.choices) ? object(payload.choices[0]) : null
    const content = validText(object(choice?.message)?.content, 2400)
    const cost = amount(response.headers.get('X-BF16-Cost-USD'))
    if (!launch) return { script: { copy: content, scene: '', lines: [] }, cost }
    let script: Record<string, unknown> | null
    try {
      script = object(JSON.parse(content))
    } catch {
      throw new ProviderError('failed', 'invalid_script')
    }
    if (!Array.isArray(script?.lines) || script.lines.length !== 2) {
      throw new ProviderError('failed', 'invalid_script')
    }
    return {
      script: {
        copy: validText(script.copy, 350),
        scene: validText(script.scene, 400),
        lines: script.lines.map(line => validText(line, 65).replace(/[\r\n\t]+/g, ' ')),
      },
      cost,
    }
  }
}
