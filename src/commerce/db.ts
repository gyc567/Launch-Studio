export type SqlValue = string | number | null

export interface Statement {
  bind(...values: SqlValue[]): Statement
  first<T>(): Promise<T | null>
  all<T>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}

export interface Database {
  prepare(sql: string): Statement
  batch(statements: Statement[]): Promise<unknown[]>
}

export function sql(db: Database, query: string, ...values: SqlValue[]) {
  return db.prepare(query).bind(...values)
}

export const now = () => Math.floor(Date.now() / 1000)

export class CommerceError extends Error {
  readonly code: string
  readonly status: number
  readonly retryAfter?: number

  constructor(code: string, status = 400, retryAfter?: number) {
    super(code)
    this.code = code
    this.status = status
    this.retryAfter = retryAfter
  }
}

const utf8 = new TextEncoder()
export const bytes = (text: string) => utf8.encode(text)
export const hex = (buffer: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(buffer), value => value.toString(16).padStart(2, '0')).join('')

export async function digest(text: string) {
  return hex(await crypto.subtle.digest('SHA-256', bytes(text)))
}

export async function mac(key: Uint8Array<ArrayBuffer>, text: string) {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, bytes(text)))
}

export function same(left: string, right: string) {
  if (left.length !== right.length) return false
  let different = 0
  for (let at = 0; at < left.length; at++) different |= left.charCodeAt(at) ^ right.charCodeAt(at)
  return different === 0
}

export const token = () => hex(crypto.getRandomValues(new Uint8Array(32)))
export const validToken = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
