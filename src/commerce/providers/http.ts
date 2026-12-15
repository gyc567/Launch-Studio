import { CommerceError, bytes, hex, mac, now, same } from '../db.ts'

type ObjectData = Record<string, unknown>
export const obj = (value: unknown): ObjectData => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectData : {}
export const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : []
export const str = (value: unknown): string => typeof value === 'string' ? value : ''
export const num = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) ? value : NaN
export const nested = (value: unknown, key: string) => obj(obj(value)[key])
export const ref = (value: unknown) => str(value) || str(obj(value).id)
const a7sVisitorIdPattern = /^[a-f0-9]{32}$/
export const normalizeA7sVisitorId = (value: unknown): string | undefined =>
  typeof value === 'string' && a7sVisitorIdPattern.test(value) ? value : undefined
export const link = (value: unknown) => ({ id: str(obj(value).starter_order), proof: str(obj(value).starter_proof) })
export const fields = (value: { id: string; proof: string; a7sVisitorId?: string }): Record<string, string> => {
  const visitorId = normalizeA7sVisitorId(value.a7sVisitorId)
  const metadata: Record<string, string> = { starter_order: value.id, starter_proof: value.proof }
  if (visitorId) metadata.a7s_visitor_id = visitorId
  return metadata
}
export const epoch = (value: unknown) => Math.floor(Date.parse(str(value)) / 1000)
export const epochMs = (value: unknown) => Date.parse(str(value))
export const segment = (value: string) => encodeURIComponent(value)
export const retry = () => new CommerceError('provider_retry', 503)
export const invalid = () => new CommerceError('invalid_webhook', 401)

export async function api(base: string, path: string, headers: HeadersInit, init?: RequestInit) {
  try {
    const params = new Headers(headers)
    for (const [key, value] of new Headers(init?.headers).entries()) params.set(key, value)
    const response = await fetch(base + path, { ...init, headers: params, redirect: 'error', signal: AbortSignal.timeout(12000) })
    if (!response.ok) throw retry()
    return obj(await response.json())
  } catch {
    throw retry()
  }
}

function fresh(value: string) {
  return /^\d{10}$/.test(value) && Math.abs(now() - Number(value)) <= 300
}

export async function stripeSignature(secret: string, raw: string, header: string) {
  const pairs = header.split(',')
  const timestamp = pairs.find(pair => pair.startsWith('t='))?.slice(2) ?? ''
  if (!fresh(timestamp)) throw invalid()
  const digest = hex(await mac(bytes(secret), timestamp + '.' + raw))
  if (!pairs.some(pair => pair.startsWith('v1=') && same(pair.slice(3), digest))) throw invalid()
}

export async function standardSignature(secret: string, request: Request, raw: string) {
  const eventId = request.headers.get('webhook-id') ?? ''
  const stamp = request.headers.get('webhook-timestamp') ?? ''
  if (!eventId || !fresh(stamp)) throw invalid()
  try {
    const key = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), character => character.charCodeAt(0))
    if (key.length < 16) throw invalid()
    const signed = await mac(key, [eventId, stamp, raw].join('.'))
    const digest = btoa(String.fromCharCode(...signed))
    const signatures = request.headers.get('webhook-signature')?.split(' ') ?? []
    if (!signatures.some(signature => signature.startsWith('v1,') && same(signature.slice(3), digest))) throw invalid()
    return eventId
  } catch {
    throw invalid()
  }
}

export function envelope(raw: string) {
  try {
    return obj(JSON.parse(raw))
  } catch {
    throw invalid()
  }
}
