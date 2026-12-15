export interface WaitlistD1Statement {
  bind(...params: (string | number | null)[]): WaitlistD1Statement
  first<T>(): Promise<T | null>
  run(): Promise<{ meta?: { changes?: number } }>
}

export interface WaitlistD1 {
  prepare(sql: string): WaitlistD1Statement
}

export interface WaitlistEntry {
  email: string
  emailHash: string
  source: string
  locale: string
  createdAt: number
}

export interface WaitlistStoreResult {
  status: 'subscribed' | 'already_subscribed'
}

export interface WaitlistStore {
  subscribe(entry: WaitlistEntry): Promise<WaitlistStoreResult>
  has(emailHash: string): Promise<boolean>
  count(): Promise<number>
}

export class MemoryWaitlistStore implements WaitlistStore {
  private readonly records = new Map<string, WaitlistEntry>()

  async subscribe(entry: WaitlistEntry): Promise<WaitlistStoreResult> {
    if (this.records.has(entry.emailHash)) {
      return { status: 'already_subscribed' }
    }
    this.records.set(entry.emailHash, entry)
    return { status: 'subscribed' }
  }

  async has(emailHash: string): Promise<boolean> {
    return this.records.has(emailHash)
  }

  async count(): Promise<number> {
    return this.records.size
  }

  clear() {
    this.records.clear()
  }
}

export class D1WaitlistStore implements WaitlistStore {
  private readonly db: WaitlistD1

  constructor(db: WaitlistD1) {
    this.db = db
  }

  async subscribe(entry: WaitlistEntry): Promise<WaitlistStoreResult> {
    const result = await this.db
      .prepare(
        `INSERT INTO starter_marketing_waitlist (email_hash, email, source, locale, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(email_hash) DO NOTHING`,
      )
      .bind(entry.emailHash, entry.email, entry.source, entry.locale, entry.createdAt)
      .run()
    return { status: result.meta?.changes === 1 ? 'subscribed' : 'already_subscribed' }
  }

  async has(emailHash: string): Promise<boolean> {
    const row = await this.db
      .prepare('SELECT 1 AS found FROM starter_marketing_waitlist WHERE email_hash = ? LIMIT 1')
      .bind(emailHash)
      .first<{ found: number }>()
    return Boolean(row)
  }

  async count(): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS total FROM starter_marketing_waitlist')
      .first<{ total: number }>()
    return Number(row?.total ?? 0)
  }
}

export const defaultMemoryWaitlistStore = new MemoryWaitlistStore()
