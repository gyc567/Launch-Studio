import type { AcceptanceQuote, Evidence } from './acceptance'
import type { AccountContext, D1, MediaAsset, MediaBookends, MediaBrand, MediaInput, MediaStatus, MediaTtsModel } from './contracts'

export interface Stage {
  name: string
  state: 'sending' | 'polling'
  providerId?: string
  callback?: string
  since: number
}

export interface Work {
  input: MediaInput
  ttsModel?: MediaTtsModel
  brand?: MediaBrand
  bookends?: MediaBookends
  account?: AccountContext
  step: number
  total: number
  files: Partial<Record<MediaAsset, string>>
  source: Record<string, string>
  script?: { copy: string; scene: string; lines: string[] }
  stage?: Stage
  acceptance?: AcceptanceQuote
  audit?: Evidence[]
  issue?: string
  final?: 'failed' | 'canceled'
  storageFailures?: number
  pendingKeys?: string[]
  stagedKeys?: string[]
  compensation?: {
    taskId: string
    units: number
    missingAssets: string[]
    recordedAt: number
  }
}

export interface Job {
  id: string
  taskId: string | null
  accountId: string
  taskKey: string
  inputHash: string
  status: MediaStatus
  units: number
  revision: number
  nextAt: number
  createdAt: number
  details: Work
}

type Row = Omit<Job, 'details'> & { details: string }
const select = 'SELECT id, task_id AS taskId, account_id AS accountId, task_key AS taskKey, input_hash AS inputHash, status, units, details, revision, next_at AS nextAt, created_at AS createdAt FROM starter_media_jobs'

function decode(row: Row | null): Job | null {
  return row && { ...row, details: JSON.parse(row.details) as Work }
}

export class MediaStore {
  constructor(private db: D1) {}

  async create(job: Job, serialize = false) {
    await this.db.prepare(`INSERT INTO starter_media_jobs
      (id, account_id, task_key, input_hash, status, units, details, next_at, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ? = 0 OR NOT EXISTS (
        SELECT 1 FROM starter_media_jobs WHERE account_id = ? AND status NOT IN ('succeeded', 'failed', 'canceled')
      ) ON CONFLICT(account_id, task_key) DO NOTHING`)
      .bind(job.id, job.accountId, job.taskKey, job.inputHash, job.status, job.units,
        JSON.stringify(job.details), job.nextAt, job.createdAt, Number(serialize), job.accountId).run()
  }

  async get(id: string) {
    return decode(await this.db.prepare(select + ' WHERE id = ?').bind(id).first<Row>())
  }

  async task(taskId: string) {
    return decode(await this.db.prepare(select + ' WHERE task_id = ?').bind(taskId).first<Row>())
  }

  async key(accountId: string, taskKey: string) {
    return decode(await this.db.prepare(select + ' WHERE account_id = ? AND task_key = ?').bind(accountId, taskKey).first<Row>())
  }

  async update(job: Job, patch: Partial<Pick<Job, 'taskId' | 'status' | 'details' | 'nextAt'>>) {
    const updated = { ...job, ...patch }
    const result = await this.db.prepare(`UPDATE starter_media_jobs SET task_id = ?, status = ?,
      details = ?, revision = revision + 1, next_at = ? WHERE id = ? AND revision = ?`)
      .bind(updated.taskId, updated.status, JSON.stringify(updated.details), updated.nextAt, job.id, job.revision).run()
    return result.meta.changes === 1 ? { ...updated, revision: job.revision + 1 } : null
  }

  async history(accountId: string) {
    const { results } = await this.db.prepare(select + ' WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 30')
      .bind(accountId).all<Row>()
    return results.map(row => decode(row)!)
  }

  async usage(accountId: string) {
    const row = await this.db.prepare(`SELECT
      COALESCE(SUM(CASE
        WHEN status = 'succeeded'
          OR (status = 'needs_review' AND (json_extract(details, '$.compensation') IS NOT NULL OR json_extract(details, '$.issue') = 'spent_deliverable_missing'))
        THEN units ELSE 0 END), 0) AS settledUnits,
      COALESCE(SUM(CASE
        WHEN task_id IS NOT NULL AND (
          status IN ('queued', 'processing', 'settling', 'releasing')
          OR (status = 'needs_review' AND json_extract(details, '$.compensation') IS NULL AND COALESCE(json_extract(details, '$.issue'), '') <> 'spent_deliverable_missing')
        )
        THEN units ELSE 0 END), 0) AS reservedUnits
      FROM starter_media_jobs WHERE account_id = ?`).bind(accountId).first<{ settledUnits: number; reservedUnits: number }>()
    return { settledUnits: row?.settledUnits ?? 0, reservedUnits: row?.reservedUnits ?? 0 }
  }

  async due(now: number) {
    // needs_review is a stable manual-intervention state and must never be lease-reclaimed by background sweeps.
    const { results } = await this.db.prepare(select + ` WHERE status IN
      ('reserving', 'queued', 'processing', 'settling', 'releasing')
      AND next_at <= ? ORDER BY next_at LIMIT 20`).bind(now).all<Row>()
    return results.map(row => decode(row)!)
  }

  async pendingPurgeJobs(limit = 20) {
    const { results } = await this.db.prepare(select + ` WHERE json_array_length(details, '$.pendingKeys') > 0
        OR json_array_length(details, '$.stagedKeys') > 0
      ORDER BY created_at ASC LIMIT ?`).bind(limit).all<Row>()
    return results.map(row => decode(row)!)
  }

  async appendPendingKeys(jobId: string, keys: string[]) {
    const unique = [...new Set(keys.filter(Boolean))]
    if (!unique.length) return
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.get(jobId)
      if (!current) return
      const merged = [...new Set([...(current.details.pendingKeys ?? []), ...unique])]
      if (merged.length === (current.details.pendingKeys?.length ?? 0)) return
      const updated = await this.update(current, {
        details: { ...current.details, pendingKeys: merged },
      })
      if (updated) return
    }
  }

  async clearPendingKeys(jobId: string, removedKeys: string[]) {
    const removed = new Set(removedKeys)
    if (!removed.size) return
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.get(jobId)
      if (!current) return
      const hasPending = Boolean(current.details.pendingKeys?.length)
      const hasStaged = Boolean(current.details.stagedKeys?.length)
      if (!hasPending && !hasStaged) return
      const remainingPending = (current.details.pendingKeys ?? []).filter(key => !removed.has(key))
      const remainingStaged = (current.details.stagedKeys ?? []).filter(key => !removed.has(key))
      const updated = await this.update(current, {
        details: {
          ...current.details,
          pendingKeys: remainingPending.length ? remainingPending : undefined,
          stagedKeys: remainingStaged.length ? remainingStaged : undefined,
        },
      })
      if (updated) return
    }
  }
}
