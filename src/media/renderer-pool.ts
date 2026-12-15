import { ProviderError } from './ai/contracts'
import type { MediaEnv } from './contracts'

export const defaultRendererPoolSize = 4
export const maxRendererPoolSize = 32
export const rendererSlotPrefix = 'starter-renderer-'
/**
 * Total probing time budget across all slots/rounds, strictly shorter than
 * MediaService's 150s task lease (`leaseMs`) so probes never overrun a lease.
 */
export const defaultProbeBudgetMs = 45_000
export const defaultSlotProbeTimeoutMs = 15_000
export const defaultRenderTimeoutMs = 90_000

export interface RendererPoolOptions {
  backoffMs?: number
  maxBusyRounds?: number
  probeBudgetMs?: number
  slotProbeTimeoutMs?: number
  renderTimeoutMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export function resolveRendererPoolSize(raw?: string | number): number {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 && raw <= maxRendererPoolSize ? raw : defaultRendererPoolSize
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maxRendererPoolSize) return parsed
  }
  return defaultRendererPoolSize
}

export function consistentRendererSlot(seed: string, poolSize: number): number {
  const size = Math.max(1, poolSize)
  if (size === 1) return 0
  // Deterministic 32-bit FNV-1a hash for stable tenant/task sharding.
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % size
}

export function rendererSlotName(slot: number): string {
  return `${rendererSlotPrefix}${slot}`
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export class RendererPool {
  readonly size: number
  private readonly binding: MediaEnv['MEDIA_RENDERER']
  private readonly backoffMs: number
  private readonly maxBusyRounds: number
  private readonly probeBudgetMs: number
  private readonly slotProbeTimeoutMs: number
  private readonly renderTimeoutMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    binding: MediaEnv['MEDIA_RENDERER'],
    poolSize?: string | number,
    options?: RendererPoolOptions,
  ) {
    this.binding = binding
    this.size = resolveRendererPoolSize(poolSize)
    this.backoffMs = options?.backoffMs ?? 400
    this.maxBusyRounds = Math.max(1, options?.maxBusyRounds ?? 2)
    this.probeBudgetMs = Math.max(100, options?.probeBudgetMs ?? defaultProbeBudgetMs)
    this.slotProbeTimeoutMs = Math.max(50, options?.slotProbeTimeoutMs ?? defaultSlotProbeTimeoutMs)
    this.renderTimeoutMs = Math.max(100, options?.renderTimeoutMs ?? defaultRenderTimeoutMs)
    this.now = options?.now ?? Date.now
    this.sleep = options?.sleep ?? defaultSleep
  }

  orderedSlots(seed: string): number[] {
    const primary = consistentRendererSlot(seed || 'default', this.size)
    return Array.from({ length: this.size }, (_, offset) => (primary + offset) % this.size)
  }

  private stub(slot: number) {
    const name = rendererSlotName(slot)
    const stub = this.binding?.getByName(name)
    if (!stub) throw new ProviderError('retry', 'composition_unavailable')
    return { slot, name, stub }
  }

  private async cancelBodyWithinBudget(response: Response, deadline: number) {
    const body = response.body
    if (!body) return
    const remaining = deadline - this.now()
    if (remaining <= 0) {
      body.cancel().catch(() => {})
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        body.cancel().catch(() => {}),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, remaining)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async checkHealth(seed = 'health'): Promise<{ slot: number; name: string }> {
    if (!this.binding) throw new ProviderError('retry', 'composition_unavailable')
    const slots = this.orderedSlots(seed)
    const deadline = this.now() + this.probeBudgetMs
    let sawHealthyBusy = false

    for (let round = 0; round < this.maxBusyRounds; round++) {
      const remainingBeforeRound = deadline - this.now()
      if (remainingBeforeRound <= 0) {
        throw new ProviderError('retry', 'renderer_probe_timeout')
      }
      if (round > 0 && this.backoffMs > 0) {
        const waitMs = Math.min(this.backoffMs * round, remainingBeforeRound)
        if (waitMs <= 0) throw new ProviderError('retry', 'renderer_probe_timeout')
        await this.sleep(waitMs)
      }
      for (const slot of slots) {
        const remaining = deadline - this.now()
        if (remaining <= 0) {
          throw new ProviderError('retry', 'renderer_probe_timeout')
        }
        const slotTimeout = Math.max(1, Math.min(this.slotProbeTimeoutMs, remaining))
        const { name, stub } = this.stub(slot)
        let response: Response
        try {
          response = await stub.fetch('http://media-renderer/health', {
            headers: { 'X-Renderer-Budget-Ms': String(slotTimeout) },
            redirect: 'error',
            signal: AbortSignal.timeout(slotTimeout),
          })
        } catch {
          if (this.now() >= deadline) {
            throw new ProviderError('retry', 'renderer_probe_timeout')
          }
          continue
        }
        await this.cancelBodyWithinBudget(response, deadline)
        if (response.ok) {
          if (this.now() > deadline) {
            throw new ProviderError('retry', 'renderer_probe_timeout')
          }
          if (response.headers.get('X-Renderer-Busy') === '1' && this.size > 1) {
            sawHealthyBusy = true
            if (this.now() >= deadline) {
              throw new ProviderError('retry', 'renderer_probe_timeout')
            }
            continue
          }
          return { slot, name }
        }
        if (response.status === 422) {
          throw new ProviderError('failed', 'composition_failed')
        }
        if (this.now() >= deadline) {
          throw new ProviderError('retry', 'renderer_probe_timeout')
        }
      }
      if (sawHealthyBusy) {
        if (this.now() > deadline) {
          throw new ProviderError('retry', 'renderer_probe_timeout')
        }
        const primary = slots[0]!
        return { slot: primary, name: rendererSlotName(primary) }
      }
    }

    throw new ProviderError('retry', 'composition_failed')
  }

  async render(seed: string, payload: string): Promise<{ response: Response; slot: number; name: string }> {
    if (!this.binding) throw new ProviderError('retry', 'composition_unavailable')
    const slots = this.orderedSlots(seed)
    const probeDeadline = this.now() + this.probeBudgetMs

    for (let round = 0; round < this.maxBusyRounds; round++) {
      const remainingBeforeRound = probeDeadline - this.now()
      if (remainingBeforeRound <= 0) {
        throw new ProviderError('retry', 'renderer_pool_busy')
      }
      if (round > 0 && this.backoffMs > 0) {
        const waitMs = Math.min(this.backoffMs * round, remainingBeforeRound)
        if (waitMs <= 0) throw new ProviderError('retry', 'renderer_pool_busy')
        await this.sleep(waitMs)
      }
      let allBusy = true

      for (const slot of slots) {
        const remainingProbe = probeDeadline - this.now()
        if (remainingProbe <= 0) {
          throw new ProviderError('retry', 'renderer_pool_busy')
        }
        const readinessBudget = Math.max(1, Math.min(this.slotProbeTimeoutMs, remainingProbe))
        const { name, stub } = this.stub(slot)
        let response: Response
        try {
          response = await stub.fetch('http://media-renderer/render', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Renderer-Budget-Ms': String(readinessBudget),
            },
            body: payload,
            redirect: 'error',
            signal: AbortSignal.timeout(this.renderTimeoutMs),
          })
        } catch {
          throw new ProviderError('retry', 'upstream_unavailable')
        }

        if (response.ok) return { response, slot, name }

        const rendererStatus = response.headers.get('X-Renderer-Status')
        await this.cancelBodyWithinBudget(response, probeDeadline)

        if (response.status === 422) {
          throw new ProviderError('failed', 'composition_failed')
        }
        if (response.status === 503 && rendererStatus === 'busy') {
          if (this.now() >= probeDeadline) {
            throw new ProviderError('retry', 'renderer_pool_busy')
          }
          // This slot rejected the encode before accepting it; probe the next slot.
          continue
        }
        allBusy = false
        throw new ProviderError('retry', 'composition_failed')
      }

      if (!allBusy) break
    }

    throw new ProviderError('retry', 'renderer_pool_busy')
  }
}
