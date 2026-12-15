import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { readAcceptanceQuote, verifyNextStage } from './acceptance'
import { configuration, configuredBookends, configuredBrand, configuredTtsModel, mediaDatabase, mediaOrigin, ownerEnvironment } from './config'
import { digest, mediaAssets, MediaError, normalized, object, validKey, type AccountContext,
  type D1, type MediaAsset, type MediaEnv, type MediaView, type Commerce } from './contracts'
import {
  enabledModalitiesFor,
  fileFormat,
  imageExtension,
  ProviderError,
  providerId,
  Providers,
  requiredDeliverablesFor,
  steps,
  type ProvidersOptions,
} from './providers'
import { MediaStore, type Job, type Work } from './store'

const retryDelay = 20
const leaseMs = 150_000
const timeoutMs = 35 * 60_000
const maxStorageRetries = 3
const terminal = (status: Job['status']) => ['succeeded', 'failed', 'canceled'].includes(status)
const format = (asset: MediaAsset, key: string) => fileFormat(asset, key) ?? mediaAssets[asset]
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }

export async function sweepCommerceFilePurges(
  db: D1 | undefined,
  bucket: MediaEnv['MEDIA_BUCKET'],
  limit = 50,
): Promise<number> {
  if (!db || !bucket) return 0
  // I6: Proactively sweep any personal-space media job owned by a deleted user that still
  // carries R2 references or staged/pending keys (strictly isolating team workspaces).
  try {
    const stray = await db.prepare(
      `SELECT j.id, j.task_id AS taskId, j.account_id AS accountId, j.details
         FROM starter_media_jobs j
         JOIN starter_accounts a ON a.id = j.account_id
         LEFT JOIN starter_users u ON u.id = a.personal_user
         LEFT JOIN starter_user_status st ON st.user_id = a.personal_user
        WHERE a.kind = 'personal'
          AND (st.deleted_at IS NOT NULL OR u.id IS NULL OR u.login_hash LIKE 'deleted:%')
          AND (
            json_type(j.details, '$.files') = 'object'
            OR json_type(j.details, '$.source') = 'object'
            OR json_array_length(j.details, '$.pendingKeys') > 0
            OR json_array_length(j.details, '$.stagedKeys') > 0
          )
        LIMIT ?`,
    ).bind(limit).all<{ id: string; taskId: string | null; accountId: string; details: string }>()
    for (const job of stray.results) {
      const parsed = JSON.parse(job.details) as Partial<Work>
      const entries: [string, string][] = [
        ...Object.entries(parsed.files ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1])),
        ...Object.entries(parsed.source ?? {})
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1]))
          .map(([k, v]): [string, string] => [`src:${k}`, v]),
        ...(parsed.pendingKeys ?? []).filter(Boolean).map((v, i): [string, string] => [`pending:${i}`, v]),
        ...(parsed.stagedKeys ?? []).filter(Boolean).map((v, i): [string, string] => [`staged:${i}`, v]),
      ]
      const taskRef = job.taskId ?? job.id
      for (const [asset, objectKey] of entries) {
        await db.prepare(
          `INSERT OR IGNORE INTO starter_file_purges(account_id, task_id, asset, object_key)
           VALUES (?, ?, ?, ?)`,
        ).bind(job.accountId, taskRef, asset, objectKey).run()
      }
      await db.prepare(
        `UPDATE starter_media_jobs
            SET details = json_remove(details, '$.files', '$.source', '$.pendingKeys', '$.stagedKeys'),
                revision = revision + 1
          WHERE id = ?`,
      ).bind(job.id).run()
    }
  } catch (error) {
    if (!(error instanceof Error && /no such table: (main\.)?(starter_media_jobs|starter_accounts|starter_users|starter_user_status|starter_file_purges)\b/.test(error.message))) {
      throw error
    }
  }

  let rows: { accountId: string; taskId: string; asset: string; objectKey: string }[] = []
  try {
    const result = await db.prepare(
      `SELECT account_id AS accountId, task_id AS taskId, asset, object_key AS objectKey
         FROM starter_file_purges LIMIT ?`,
    ).bind(limit).all<{ accountId: string; taskId: string; asset: string; objectKey: string }>()
    rows = result.results
  } catch (error) {
    if (error instanceof Error && /no such table: (main\.)?starter_file_purges\b/.test(error.message)) {
      return 0
    }
    throw error
  }
  if (!rows.length) return 0
  await bucket.delete(rows.map(row => row.objectKey))
  let purged = 0
  for (const row of rows) {
    const removed = await db.prepare(
      `DELETE FROM starter_file_purges
        WHERE account_id = ? AND task_id = ? AND asset = ? AND object_key = ?`,
    ).bind(row.accountId, row.taskId, row.asset, row.objectKey).run()
    purged += removed.meta.changes
  }
  return purged
}

export class MediaService {
  readonly store: MediaStore
  readonly config
  readonly rateLimitEnv: MediaEnv
  private providers: Providers
  private db: D1

  constructor(private env: MediaEnv, private commerce: Commerce, installed: (kind: string) => boolean,
    fetcher: typeof fetch = fetch, private now = Date.now, providerOptions?: ProvidersOptions) {
    this.config = configuration(env, commerce, installed, providerOptions)
    this.rateLimitEnv = env
    this.db = mediaDatabase(env)!
    this.store = new MediaStore(this.db)
    const modalities = providerOptions?.modalities ?? enabledModalitiesFor(installed)
    this.providers = new Providers(env, fetcher, { ...providerOptions, modalities })
  }

  async account(request: Request, external: boolean) {
    if (external && !this.config.external) throw new MediaError('not_found', 404)
    if (!this.config.accountReady) throw new MediaError('media_unavailable', 503)
    if (new URL(request.url).origin !== mediaOrigin(this.env)) throw new MediaError('forbidden', 403)
    if (!await ownerEnvironment(this.env)) throw new MediaError('media_unavailable', 503)
    if (external && !/^Bearer \S+$/i.test(request.headers.get('Authorization') ?? '')) {
      throw new MediaError('sign_in_required', 401)
    }
    let context: AccountContext | null = null
    try { context = await this.commerce.resolveAccount(request, this.env) }
    catch (error) {
      const status = object(error)?.status
      if (status === 401 || status === 403) throw new MediaError('sign_in_required', status)
      throw error
    }
    if (!context) throw new MediaError('sign_in_required', 401)
    return context
  }

  async usage(context: AccountContext) {
    const ledgerSummary = await this.commerce.creditUsageSummary?.(this.db, context)
    if (ledgerSummary) return ledgerSummary
    const usage = await this.store.usage(context.accountId)
    const availableUnits = await this.commerce.availableCredits?.(this.db, context)
    return { ...usage, availableUnits }
  }

  view(job: Job, base: string): MediaView {
    const assets = job.status === 'succeeded' ? Object.entries(job.details.files ?? {}).map(([asset, key]) => ({
      asset: asset as MediaAsset, file: format(asset as MediaAsset, key).name,
      path: base + '/tasks/' + job.taskId + '/assets/' + asset,
    })) : []
    return { taskId: job.taskId, taskKey: job.taskKey, mode: 'live', kind: job.details.input.kind,
      status: job.status, completedSteps: job.details.step, totalSteps: job.details.total, units: job.units,
      assets, issue: job.details.issue }
  }

  async submit(context: AccountContext, body: unknown) {
    const { taskKey, input, confirmUnits, confirmOwnerSpend } = normalized(body)
    const acceptance = await this.acceptance(context, taskKey, input.kind === 'launch-assistant' && input.music)
    const inputHash = await digest(JSON.stringify(input))
    let job = await this.store.key(context.accountId, taskKey)
    if (!job) {
      if (acceptance && this.now() >= acceptance.validUntil) {
        throw new MediaError('acceptance_window_closed', 403)
      }
      const units = this.config.units[input.kind]
      if (!units || (input.music && !this.config.services.music)) throw new MediaError('media_unavailable', 503)
      if (this.config.ownerFirstRun ? !confirmOwnerSpend : confirmUnits !== units) throw new MediaError('confirm_current_units', 409)
      const now = this.now()
      await this.store.create({
        id: crypto.randomUUID(), taskId: null, accountId: context.accountId, taskKey, inputHash,
        status: 'reserving', units, revision: 0, nextAt: now, createdAt: now,
        details: { input, account: context, acceptance, ttsModel: configuredTtsModel(this.env),
          brand: configuredBrand(this.env.MEDIA_BRAND) ?? undefined,
          bookends: this.config.ownerFirstRun ? 'clip' : configuredBookends(this.env),
          step: 0, total: steps[input.kind].length, source: {}, files: {} },
      }, this.config.ownerFirstRun)
      job = await this.store.key(context.accountId, taskKey)
    }
    if (!job) {
      if (this.config.ownerFirstRun) throw new MediaError('owner_task_pending', 409)
      throw new MediaError('media_unavailable', 503)
    }
    if (job.inputHash !== inputHash) throw new MediaError('task_key_conflict', 409)
    if (job.status === 'reserving') {
      await this.reserve(job)
      job = (await this.store.get(job.id)) ?? job
    }
    if (job.status === 'failed' && !job.taskId) {
      const issue = job.details.issue ?? 'reservation_rejected'
      throw new MediaError(issue, issue === 'insufficient_units' ? 402 : issue === 'authorization_revoked' ? 403 : 409)
    }
    if (job.status === 'needs_review' && job.taskId && job.details.stage?.providerId && !job.details.compensation) {
      const resumed = await this.store.update(job, { status: 'processing', nextAt: this.now() })
      if (resumed) {
        await this.enqueue(job.taskId)
        return resumed
      }
    }
    return job
  }

  async find(context: AccountContext, selector: { taskId?: unknown; taskKey?: unknown }) {
    const job = validKey(selector.taskId) ? await this.store.task(selector.taskId)
      : validKey(selector.taskKey) ? await this.store.key(context.accountId, selector.taskKey) : null
    if (!job || job.accountId !== context.accountId ||
        (job.taskId && !await this.commerce.canReadTask(this.db, job.taskId, context))) {
      throw new MediaError('not_found', 404)
    }
    return job
  }

  async cancel(job: Job) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (terminal(job.status) || job.status === 'settling' || job.status === 'releasing' ||
          (job.status === 'needs_review' && Boolean(job.details.compensation))) return job
      const updated = await this.store.update(job, {
        status: job.taskId ? 'releasing' : 'reserving', nextAt: this.now(),
        details: { ...job.details, final: 'canceled', issue: undefined },
      })
      if (updated) {
        if (updated.taskId) await this.enqueue(updated.taskId)
        return updated
      }
      job = (await this.store.get(job.id)) ?? job
    }
    throw new MediaError('task_busy', 409)
  }

  async asset(job: Job, asset: string, request: Request, account: AccountContext) {
    if (job.status !== 'succeeded' || !Object.hasOwn(mediaAssets, asset)) throw new MediaError('not_found', 404)
    const key = job.details.files?.[asset as MediaAsset]
    const info = key && await this.env.MEDIA_BUCKET!.head(key)
    if (!info) throw new MediaError('not_found', 404)
    const file = format(asset as MediaAsset, key)
    const mediaHeaders = new Headers({ ...headers, 'Accept-Ranges': 'bytes', 'Content-Type': file.type,
      'Content-Disposition': `${new URL(request.url).searchParams.has('download') ? 'attachment' : 'inline'}; filename="${file.name}"`,
      'Content-Length': String(info.size),
    })
    let range: { offset: number; length: number } | undefined
    const rangeHeader = request.method === 'GET' ? request.headers.get('Range') : null
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader)
      const from = match?.[1]
      const to = match?.[2]
      const start = from ? Number(from) : Math.max(0, info.size - Number(to))
      const end = from && to ? Math.min(info.size - 1, Number(to)) : info.size - 1
      if (!match || (!from && !to) || start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
        return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + info.size } })
      }
      range = { offset: start, length: end - start + 1 }
      mediaHeaders.set('Content-Range', `bytes ${start}-${end}/${info.size}`)
      mediaHeaders.set('Content-Length', String(range.length))
    }
    const data = request.method === 'HEAD' ? null : await this.env.MEDIA_BUCKET!.get(key, range ? { range } : undefined)
    // Purges remove the reference before touching R2. Recheck scope and the
    // reference after object I/O, including requests for an old Range URL.
    const current = await this.find(account, { taskId: job.taskId })
    if (current.details.files?.[asset as MediaAsset] !== key || (!data && request.method !== 'HEAD')) {
      throw new MediaError('not_found', 404)
    }
    return new Response(data?.body ?? null, { status: range ? 206 : 200, headers: mediaHeaders })
  }

  async callback(jobId: string, token: string, candidate: unknown) {
    if (!this.config.accountReady || !await ownerEnvironment(this.env)) return false
    const job = await this.store.get(jobId)
    const stage = job?.details.stage
    if (!job?.taskId || !stage || stage.callback !== token ||
        (job.status !== 'processing' && job.status !== 'needs_review')) return false
    if (!providerId(candidate) || (stage.providerId && stage.providerId !== candidate)) return false
    // The callback is a recovery hint. Poll the authenticated provider endpoint
    // before accepting status, files, or billing as confirmed.
    if (job.status === 'processing' && stage.providerId === candidate) return true
    const updated = await this.store.update(job, { status: 'processing', nextAt: this.now(),
      details: { ...job.details, issue: undefined, stage: { ...stage, state: 'polling', providerId: candidate } } })
    if (updated?.taskId) await this.enqueue(updated.taskId)
    return updated !== null
  }

  async sweep() {
    if (!this.config.accountReady || !await ownerEnvironment(this.env)) return
    for (const job of await this.store.due(this.now())) {
      if (job.status === 'reserving') await this.reserve(job)
      else if (job.taskId) await this.enqueue(job.taskId)
    }
    await this.sweepPendingOrphans()
    await sweepCommerceFilePurges(this.db, this.env.MEDIA_BUCKET).catch(() => {})
  }

  async sweepPendingOrphans() {
    if (!this.env.MEDIA_BUCKET) return
    for (const job of await this.store.pendingPurgeJobs()) {
      const pending = job.details.pendingKeys ?? []
      const staged = job.details.stagedKeys ?? []
      // Only reclaim stagedKeys when the job is not in an active upload lease.
      const canSweepStaged = terminal(job.status) || job.status === 'settling' || job.status === 'releasing' || job.nextAt <= this.now()
      const candidates = [...new Set([...pending, ...(canSweepStaged ? staged : [])])]
      if (!candidates.length) continue
      const referenced = this.referencedKeys(job.details)
      const safeToDelete = candidates.filter(key => !referenced.has(key))
      const stillReferenced = candidates.filter(key => referenced.has(key))
      if (stillReferenced.length) {
        await this.store.clearPendingKeys(job.id, stillReferenced)
      }
      if (!safeToDelete.length) continue
      try {
        await this.env.MEDIA_BUCKET.delete(safeToDelete)
        await this.store.clearPendingKeys(job.id, safeToDelete)
      } catch {
        // Keep keys persisted in details.pendingKeys / details.stagedKeys for the next sweep retry.
      }
    }
  }

  async process(taskId: string) {
    if (!this.config.accountReady || !await ownerEnvironment(this.env)) return
    const job = await this.store.task(taskId)
    // needs_review is a stable manual-intervention state: never lease-reclaim or transition it to releasing/authorization_revoked.
    if (!job || job.nextAt > this.now() || terminal(job.status) || job.status === 'needs_review') return
    const claimed = await this.store.update(job, {
      status: job.status === 'queued' ? 'processing' : job.status, nextAt: this.now() + leaseMs,
    })
    if (!claimed) return
    if (claimed.status === 'settling' || claimed.status === 'releasing') {
      await this.complete(claimed, taskId)
      return
    }
    let current = claimed
    try {
      const owner = await this.commerce.taskOwner(this.db, taskId, claimed.details.account!)
      if (!owner?.authorized || owner.accountId !== claimed.accountId || owner.state !== 'held') {
        await this.fail(claimed, 'authorization_revoked')
        return
      }
      const name = steps[claimed.details.input.kind][claimed.details.step]
      if (name === 'probe') {
        await this.providers.checkRenderer(`${claimed.accountId}:${claimed.taskId ?? claimed.id}`)
        await this.advance(claimed, claimed.details)
        return
      }
      if (name === 'render') {
        if (await this.blockIfOverBudget(claimed, name)) return
        await this.render(claimed, updated => { current = updated })
        return
      }
      const stage = claimed.details.stage
      if (stage?.state === 'sending') {
        await this.review(claimed, 'submission_unconfirmed')
        return
      }
      if (stage?.state === 'polling' && stage.providerId) {
        const result = await this.providers.poll(claimed.details, name, stage.providerId)
        if (result) await this.saveResult(claimed, name, result.bytes, result.cost, result.currency, updated => { current = updated })
        else if (this.now() - stage.since > timeoutMs) await this.review(claimed, 'provider_still_running')
        else await this.schedule(claimed, claimed.details, retryDelay)
        return
      }
      if (await this.blockIfOverBudget(claimed, name)) return
      const sent = await this.store.update(claimed, { details: { ...claimed.details,
        stage: { name, state: 'sending', callback: name === 'copy' ? undefined : crypto.randomUUID(), since: this.now() } } })
      if (!sent) return
      current = sent
      const key = await digest(sent.id + '/' + name)
      if (name === 'copy') {
        const { script, cost } = await this.providers.copy(sent.details, key)
        const bytes = new TextEncoder().encode(script.copy)
        const staged = await this.stageCandidateKeys(sent, [{ name: 'copy', ext: '.txt' }])
        if (!staged) return
        current = staged.job
        const asset = staged.keys.copy
        const writtenKeys: string[] = []
        try {
          await this.env.MEDIA_BUCKET!.put(asset, bytes)
          writtenKeys.push(asset)
        } catch (error) {
          await this.reclaimOrphanKeys(staged.job.id, staged.list, writtenKeys)
          throw error
        }
        await this.commitOutputs(staged.job, {
          ...staged.job.details,
          script,
          audit: this.evidence(staged.job, 'copy', bytes, cost, 'USD'),
          files: { ...staged.job.details.files, copy: asset },
        }, staged.list, writtenKeys)
        return
      }
      const id = await this.providers.submit(sent.details, name, key,
        `/api/media-hooks/${sent.id}/${sent.details.stage!.callback}`)
      await this.schedule(sent, { ...sent.details,
        stage: { ...sent.details.stage!, state: 'polling', providerId: id } }, retryDelay)
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        await this.handleStorageFailure(current, error)
        return
      }
      if (error.outcome === 'unknown') await this.review(current, 'submission_unconfirmed')
      else if (error.outcome === 'failed') await this.fail(current, error.issue)
      else if (this.now() - (current.details.stage?.since ?? current.createdAt) <= timeoutMs) {
        await this.schedule(current, current.details, retryDelay)
      } else if (error.issue === 'result_expired') await this.fail(current, error.issue)
      else if (current.details.stage) await this.review(current, 'provider_status_unconfirmed')
      else await this.fail(current, error.issue)
    }
  }

  private async reserve(job: Job) {
    if (!job.details.account || job.nextAt > this.now()) return
    const claimed = await this.store.update(job, { nextAt: this.now() + leaseMs })
    if (!claimed) return
    const request = { taskKey: job.taskKey, inputHash: job.inputHash, units: job.units }
    const db = this.db
    let reservation: { taskId: string } | null | undefined
    let revoked = false
    try {
      reservation = await this.commerce.reserveTask(db, job.details.account, request)
    } catch (error) {
      const code = object(error)?.code
      if (code === 'authorization_revoked' && claimed.revision > 1) {
        reservation = await this.commerce.recoverTaskReservation(db, job.details.account, request)
        revoked = true
      }
      if (!reservation) {
        if (['insufficient_units', 'authorization_revoked', 'task_key_conflict', 'owner_task_pending'].includes(String(code))) {
          await this.store.update(claimed, {
            status: job.details.final ?? 'failed', details: this.finished(job.details, String(code), {}),
          })
        }
        return
      }
    }
    if (!validKey(reservation?.taskId)) return
    // If a cancellation recorded intent during the reserve, the next pass
    // recovers this reservation by the same key before releasing it.
    const updated = await this.store.update(claimed, {
      status: (job.details.final || revoked) ? 'releasing' : 'queued',
      taskId: reservation.taskId, nextAt: this.now(),
      details: revoked && !job.details.final ? { ...job.details, final: 'failed', issue: 'authorization_revoked' } : job.details,
    })
    if (updated) await this.enqueue(reservation.taskId)
  }

  private async enqueueDeletedPurge(job: Job, taskId: string, keys: string[]) {
    const unique = [...new Set(keys.filter(Boolean))]
    for (let index = 0; index < unique.length; index++) {
      try {
        await this.db.prepare(
          `INSERT OR IGNORE INTO starter_file_purges(account_id, task_id, asset, object_key)
           VALUES (?, ?, ?, ?)`,
        ).bind(job.accountId, taskId, `deleted:${index}`, unique[index]).run()
      } catch (error) {
        if (!(error instanceof Error && /no such table: (main\.)?starter_file_purges\b/.test(error.message))) {
          throw error
        }
        break
      }
    }
  }

  private async verifyDeliverables(input: Work['input'], files: Work['files']): Promise<{ ok: boolean; missingAssets: string[] }> {
    const manifest = files ?? {}
    const required = requiredDeliverablesFor(input)
    const missingSet = new Set<string>()
    for (const asset of required) {
      if (!manifest[asset]) {
        missingSet.add(asset)
      }
    }
    const entries = Object.entries(manifest).filter((entry): entry is [string, string] => Boolean(entry[1]))
    if (!entries.length && !missingSet.size) return { ok: false, missingAssets: ['deliverables'] }
    for (const [asset, key] of entries) {
      let info: { size: number } | null
      try {
        info = await this.env.MEDIA_BUCKET!.head(key)
      } catch {
        throw new MediaError('storage_unavailable', 503)
      }
      if (!info || info.size <= 0) {
        missingSet.add(asset)
      }
    }
    return { ok: missingSet.size === 0, missingAssets: [...missingSet] }
  }

  private async recordSpentMissingAudit(job: Job, taskId: string, missingAssets: string[]) {
    try {
      await this.db.prepare(
        `INSERT OR IGNORE INTO starter_admin_audit(id, actor, action, target_type, target_id, detail, created)
         VALUES (?, 'system:media-recovery', 'spent_deliverable_missing', 'task', ?, ?, unixepoch())`,
      ).bind(
        `media-missing-${taskId}`,
        taskId,
        JSON.stringify({ accountId: job.accountId, units: job.units, missingAssets }),
      ).run()
    } catch {
      // Optional audit table may not exist in standalone media unit fixtures.
    }
  }

  private async complete(job: Job, taskId: string) {
    const owner = await this.commerce.taskOwner(this.db, taskId, job.details.account!)
    if (!owner || owner.accountId !== job.accountId) throw new MediaError('reservation_unavailable', 503)

    let accountDeleted = Boolean(owner.accountDeleted)
    const allJobKeys = () => [
      ...new Set([
        ...Object.values(job.details.source ?? {}),
        ...Object.values(job.details.files ?? {}),
        ...(job.details.pendingKeys ?? []),
        ...(job.details.stagedKeys ?? []),
      ].filter((key): key is string => Boolean(key))),
    ]

    // Branch A (NB1): Ledger is ALREADY 'spent' (lost settle ack recovery).
    // NEVER check whether the original submission session is still active!
    if (owner.state === 'spent') {
      if (!accountDeleted && this.commerce.isAccountDeleted) {
        accountDeleted = await this.commerce.isAccountDeleted(this.db, taskId)
      }
      if (accountDeleted) {
        const purgeKeys = allJobKeys()
        await this.enqueueDeletedPurge(job, taskId, purgeKeys)
        const updated = await this.store.update(job, {
          status: 'failed',
          details: this.finished(job.details, 'account_deleted', {}, purgeKeys),
        })
        if (!updated) return
        if (purgeKeys.length) {
          try {
            await this.env.MEDIA_BUCKET!.delete(purgeKeys)
            await this.store.clearPendingKeys(updated.id, purgeKeys)
            await sweepCommerceFilePurges(this.db, this.env.MEDIA_BUCKET).catch(() => {})
          } catch {
            // Kept durable in starter_file_purges & details.pendingKeys.
          }
        }
        return
      }

      const check = await this.verifyDeliverables(job.details.input, job.details.files ?? {})
      if (!check.ok) {
        // Never silently delete remaining deliverables or swallow spent credits: preserve files and record auditable anomaly.
        const compensation = {
          taskId,
          units: job.units,
          missingAssets: check.missingAssets,
          recordedAt: this.now(),
        }
        await this.recordSpentMissingAudit(job, taskId, check.missingAssets)
        await this.store.update(job, {
          status: 'needs_review',
          nextAt: this.now() + 300_000,
          details: { ...job.details, issue: 'spent_deliverable_missing', compensation },
        })
        return
      }

      // Final I6 re-verification right before publishing succeeded.
      if (this.commerce.isAccountDeleted && await this.commerce.isAccountDeleted(this.db, taskId)) {
        const purgeKeys = allJobKeys()
        await this.enqueueDeletedPurge(job, taskId, purgeKeys)
        await this.store.update(job, {
          status: 'failed',
          details: this.finished(job.details, 'account_deleted', {}, purgeKeys),
        })
        await sweepCommerceFilePurges(this.db, this.env.MEDIA_BUCKET).catch(() => {})
        return
      }

      const files = job.details.files ?? {}
      const keptSet = new Set(Object.values(files).filter((key): key is string => Boolean(key)))
      const unused = allJobKeys().filter(key => !keptSet.has(key))
      const updated = await this.store.update(job, {
        status: 'succeeded',
        details: this.finished(job.details, undefined, files, unused),
      })
      if (!updated) return
      if (unused.length) {
        try {
          await this.env.MEDIA_BUCKET!.delete(unused)
          await this.store.clearPendingKeys(updated.id, unused)
        } catch {
          // Keep unused keys durable in updated.details.pendingKeys for subsequent sweep retries.
        }
      }
      return
    }

    // Branch B: Ledger is still 'held' (first settlement or release).
    let canSettle = job.status === 'settling' && !job.details.final && !accountDeleted && owner.authorized
    let deliverableMissing = false
    if (canSettle && owner.state === 'held') {
      const check = await this.verifyDeliverables(job.details.input, job.details.files ?? {})
      if (!check.ok) {
        canSettle = false
        deliverableMissing = true
      }
    }
    const rawState = owner.state === 'held'
      ? await (canSettle ? this.commerce.settleTask : this.commerce.releaseTask)(this.db, taskId)
      : owner.state
    if (!rawState || rawState === 'held') throw new MediaError('reservation_unavailable', 503)

    if (rawState === 'account_deleted') {
      accountDeleted = true
    } else if (rawState === 'spent' && this.commerce.isAccountDeleted) {
      // I6: Re-verify personal account was not deleted concurrently right before publishing succeeded.
      accountDeleted = await this.commerce.isAccountDeleted(this.db, taskId)
    }

    const success = job.status === 'settling' && canSettle && rawState === 'spent' && !accountDeleted
    const files = success ? (job.details.files ?? {}) : {}
    const issue = accountDeleted
      ? 'account_deleted'
      : deliverableMissing
        ? 'deliverable_missing'
        : job.details.issue ?? (success || job.details.final ? undefined : 'authorization_revoked')
    const keptSet = new Set(Object.values(files).filter((key): key is string => Boolean(key)))
    const unused = allJobKeys().filter(key => !keptSet.has(key))
    if (accountDeleted) {
      await this.enqueueDeletedPurge(job, taskId, unused)
    }
    const updated = await this.store.update(job, {
      status: success ? 'succeeded' : job.details.final ?? 'failed',
      details: this.finished(job.details, issue, files, unused),
    })
    if (!updated) return
    if (unused.length) {
      try {
        await this.env.MEDIA_BUCKET!.delete(unused)
        await this.store.clearPendingKeys(updated.id, unused)
        if (accountDeleted) {
          await sweepCommerceFilePurges(this.db, this.env.MEDIA_BUCKET).catch(() => {})
        }
      } catch {
        // Keep unused keys durable in updated.details.pendingKeys (and starter_file_purges if deleted) for sweep retries.
      }
    }
  }

  private finished(details: Work, issue: string | undefined, files: Work['files'], pendingKeys?: string[]): Work {
    const keptSet = new Set(Object.values(files ?? {}).filter((key): key is string => Boolean(key)))
    const keepPending = pendingKeys !== undefined
      ? [...new Set(pendingKeys.filter(key => Boolean(key) && !keptSet.has(key)))]
      : [...new Set((details.pendingKeys ?? []).filter(key => Boolean(key) && !keptSet.has(key)))]
    return {
      input: { ...details.input, intro: '' },
      step: details.step,
      total: details.total,
      files,
      source: {},
      audit: details.audit,
      issue,
      ...(keepPending.length ? { pendingKeys: keepPending } : {}),
    }
  }

  private async fail(job: Job, issue: string) {
    const updated = await this.store.update(job, { status: 'releasing', nextAt: this.now(),
      details: { ...job.details, final: 'failed', issue } })
    if (updated?.taskId) await this.enqueue(updated.taskId)
  }

  private async review(job: Job, issue: string) {
    await this.store.update(job, { status: 'needs_review', nextAt: this.now() + 300_000,
      details: { ...job.details, issue } })
  }

  private async schedule(job: Job, details: Work, delay: number) {
    const updated = await this.store.update(job, { details, nextAt: this.now() + delay * 1000 })
    if (updated?.taskId) await this.enqueue(updated.taskId, delay)
    return updated
  }

  private async advance(job: Job, details: Work) {
    const step = details.step + 1
    const updated = await this.store.update(job, {
      status: step === details.total ? 'settling' : 'processing',
      nextAt: this.now(),
      details: { ...details, step, stage: undefined, issue: undefined, storageFailures: undefined },
    })
    if (updated?.taskId) await this.enqueue(updated.taskId)
    return updated
  }

  private async handleStorageFailure(job: Job, error: unknown) {
    let target = job
    try {
      const latest = await this.store.get(job.id)
      if (latest) {
        if (terminal(latest.status) || latest.status === 'settling' || latest.status === 'releasing' ||
            latest.details.step > job.details.step) {
          return
        }
        target = latest
      }
    } catch {
      // Fall back to the claimed snapshot when DB readback is also unavailable.
    }
    const attempts = (target.details.storageFailures ?? 0) + 1
    const exceeded = attempts >= maxStorageRetries || this.now() - (target.details.stage?.since ?? target.createdAt) > timeoutMs
    try {
      if (exceeded) {
        if (target.details.stage) {
          await this.review({ ...target, details: { ...target.details, storageFailures: attempts } }, 'storage_unavailable')
        } else {
          await this.fail({ ...target, details: { ...target.details, storageFailures: attempts } }, 'storage_unavailable')
        }
        return
      }
      await this.schedule(target, { ...target.details, storageFailures: attempts }, retryDelay)
    } catch {
      throw error
    }
  }

  private async saveResult(
    job: Job,
    name: string,
    bytes: Uint8Array,
    cost: number | undefined,
    currency: 'USD' | 'credits',
    onStage?: (updated: Job) => void,
  ) {
    const full = job.details.input.kind === 'launch-assistant'
    const ext = name === 'image' ? imageExtension(bytes) : name === 'video' ? '.mp4' : '.mp3'
    const staged = await this.stageCandidateKeys(job, [{ name, ext }])
    if (!staged) return
    onStage?.(staged.job)
    const path = staged.keys[name]
    const writtenKeys: string[] = []
    try {
      await this.env.MEDIA_BUCKET!.put(path, bytes)
      writtenKeys.push(path)
    } catch (error) {
      await this.reclaimOrphanKeys(staged.job.id, staged.list, writtenKeys)
      throw error
    }
    const work = staged.job.details
    const source = { ...(work.source ?? {}) }
    const files = { ...(work.files ?? {}) }
    if (name === 'image') files.image = path
    else if (name === 'video') files[full ? 'clip' : 'film'] = path
    else if (!full) files.voice = path
    if (full) source[name] = path
    await this.commitOutputs(
      staged.job,
      { ...work, source, files, audit: this.evidence(staged.job, name, bytes, cost, currency) },
      staged.list,
      writtenKeys,
    )
  }

  private async acceptance(context: AccountContext, taskKey: string, fullWithMusic: boolean) {
    if (this.env.MEDIA_ACCEPTANCE_ONLY !== 'true') return
    const hash = await digest(JSON.stringify([context.userId, context.accountId]))
    const quote = readAcceptanceQuote(this.env.MEDIA_ACCEPTANCE_QUOTE)
    if (!fullWithMusic || taskKey !== this.env.MEDIA_ACCEPTANCE_TASK_KEY || hash !== this.env.MEDIA_ACCEPTANCE_SUBJECT_HASH ||
        !quote ||
        (this.env.BF16_MODEL && this.env.BF16_MODEL !== 'deepseek/deepseek-v4.1-flash-uncensored') ||
        this.env.BF16_BASE_URL || this.env.EVOLINK_BASE_URL) {
      throw new MediaError('acceptance_scope_required', 403)
    }
    return quote
  }

  private async blockIfOverBudget(job: Job, next: string) {
    if (!job.details.acceptance) return false
    const issue = verifyNextStage(job.details.acceptance, job.details.audit ?? [], next, this.now())
    if (!issue) return false
    await this.fail(job, issue)
    return true
  }

  private evidence(job: Job, name: string, value: Uint8Array, cost: number | undefined, currency: 'USD' | 'credits') {
    const quote = job.details.acceptance
    if (!quote) return job.details.audit
    const usdNanos = cost === undefined ? undefined : Math.ceil(cost * (currency === 'USD' ? 1e9 : quote.usdNanosPerCredit))
    return [...(job.details.audit ?? []), { step: name, bytes: value.byteLength,
      sha256: createHash('sha256').update(value).digest('hex'),
      ...(cost === undefined ? {} : { providerCost: cost, currency, usdNanos }) }]
  }

  private async render(job: Job, onStage?: (updated: Job) => void) {
    const source: Record<string, string> = {}
    let total = 0
    for (const [name, path] of Object.entries(job.details.source ?? {})) {
      const found = await this.env.MEDIA_BUCKET!.get(path)
      if (!found) throw new ProviderError('retry', 'asset_unavailable')
      total += found.size
      if (total > 12 * 1024 * 1024) throw new ProviderError('failed', 'invalid_asset')
      source[name] = Buffer.from(await found.arrayBuffer()).toString('base64')
    }
    const results = await this.providers.render(job.details, source, `${job.accountId}:${job.taskId ?? job.id}`)
    const staged = await this.stageCandidateKeys(job, results.map(([asset]) => ({ name: asset, ext: '' })))
    if (!staged) return
    onStage?.(staged.job)
    const files = { ...(staged.job.details.files ?? {}) }
    const writtenKeys: string[] = []
    try {
      for (const [asset, bytes] of results) {
        const key = staged.keys[asset]
        await this.env.MEDIA_BUCKET!.put(key, bytes)
        writtenKeys.push(key)
        files[asset] = key
      }
    } catch (error) {
      await this.reclaimOrphanKeys(staged.job.id, staged.list, writtenKeys)
      throw error
    }
    await this.commitOutputs(staged.job, { ...staged.job.details, files }, staged.list, writtenKeys)
  }

  private referencedKeys(details: Work): Set<string> {
    return new Set([
      ...Object.values(details.files ?? {}),
      ...Object.values(details.source ?? {}),
    ].filter((key): key is string => Boolean(key)))
  }

  /**
   * Write-Ahead Object Manifest (I11): persist all candidate R2 object keys into
   * details.stagedKeys BEFORE calling bucket.put(), so even a put that writes bytes
   * before throwing or a rolled-back commit with a failed readback leaves zero orphans.
   */
  private async stageCandidateKeys(
    job: Job,
    planned: { name: string; ext: string }[],
  ): Promise<{ job: Job; keys: Record<string, string>; list: string[] } | null> {
    const account = await digest(job.accountId)
    const attempt = job.revision + 1
    const keys: Record<string, string> = {}
    const list: string[] = []
    for (const item of planned) {
      const key = `media/${account}/${job.id}/${attempt}/${item.name}${item.ext}`
      keys[item.name] = key
      list.push(key)
    }
    const mergedStaged = [...new Set([...(job.details.stagedKeys ?? []), ...list])]
    const updated = await this.store.update(job, {
      details: { ...job.details, stagedKeys: mergedStaged },
    })
    if (!updated) return null
    return { job: updated, keys, list }
  }

  /**
   * Commit newly uploaded R2 outputs to DB safely (NB1 & I11):
   * - Explicit optimistic-lock conflict (`advance` returns null): reclaims unreferenced keys.
   * - Unknown DB write exception (possible lost commit ack): NEVER blindly deletes R2 objects.
   *   Reads back DB first: if any uploaded key is already referenced, preserves deliverables and
   *   re-enqueues; if readback itself fails, preserves objects (and keeps candidate keys persisted in
   *   details.stagedKeys so subsequent retry / sweep reclaims any superseded attempt with zero orphans).
   */
  private async commitOutputs(
    job: Job,
    nextDetails: Work,
    candidateKeys: string[],
    writtenKeys: string[],
  ): Promise<boolean> {
    const nextReferenced = this.referencedKeys(nextDetails)
    const priorUnreferencedStaged = (nextDetails.stagedKeys ?? []).filter(key => !nextReferenced.has(key))
    const cleanedNextDetails: Work = {
      ...nextDetails,
      stagedKeys: priorUnreferencedStaged.length ? priorUnreferencedStaged : undefined,
    }
    try {
      const advanced = await this.advance(job, cleanedNextDetails)
      if (advanced) {
        if (priorUnreferencedStaged.length) {
          await this.reclaimOrphanKeys(advanced.id, priorUnreferencedStaged, [])
        }
        return true
      }
      // Definite optimistic-lock conflict (changes === 0): verify unreferenced then reclaim.
      const latest = await this.store.get(job.id).catch(() => null)
      if (!latest) return false
      const referenced = this.referencedKeys(latest.details)
      const unreferencedCandidates = candidateKeys.filter(key => !referenced.has(key))
      const unreferencedWritten = writtenKeys.filter(key => !referenced.has(key))
      await this.reclaimOrphanKeys(latest.id, unreferencedCandidates, unreferencedWritten)
      return false
    } catch (error) {
      const latest = await this.store.get(job.id).catch(() => null)
      if (!latest) {
        // Readback failed — commit outcome is genuinely unknown; preserve R2 objects safely.
        // Candidate keys remain durable in details.stagedKeys for next retry / sweep reconciliation.
        throw error
      }
      const referenced = this.referencedKeys(latest.details)
      const committedAny = candidateKeys.some(key => referenced.has(key))
      if (committedAny) {
        // DB commit actually succeeded despite the lost acknowledgement! Preserve all referenced deliverables.
        const unreferencedCandidates = [...new Set([...candidateKeys, ...(latest.details.stagedKeys ?? [])])]
          .filter(key => !referenced.has(key))
        if (unreferencedCandidates.length) await this.reclaimOrphanKeys(latest.id, unreferencedCandidates, [])
        if (latest.taskId) await this.enqueue(latest.taskId)
        return true
      }
      // Readback confirmed none of the uploaded keys were persisted (true rollback / cancel / overwrite).
      await this.reclaimOrphanKeys(latest.id, candidateKeys, writtenKeys)
      throw error
    }
  }

  private async reclaimOrphanKeys(jobId: string | null, candidateKeys: string[], writtenKeys: string[] = candidateKeys) {
    const uniqueCandidates = [...new Set(candidateKeys.filter(Boolean))]
    if (!uniqueCandidates.length) return
    try {
      await this.env.MEDIA_BUCKET!.delete(uniqueCandidates)
      if (jobId) {
        await this.store.clearPendingKeys(jobId, uniqueCandidates).catch(() => {})
      }
    } catch {
      const fallbackPending = [...new Set(writtenKeys.filter(Boolean))]
      if (jobId && fallbackPending.length) {
        await this.store.appendPendingKeys(jobId, fallbackPending).catch(() => {})
      }
      // Even if appendPendingKeys also fails, uniqueCandidates are already durably persisted in details.stagedKeys!
    }
  }

  private async enqueue(taskId: string, delaySeconds = 0) {
    // The scheduled sweep recovers queue send failures and expired claims.
    await this.env.MEDIA_QUEUE!.send(taskId, { delaySeconds }).catch(() => {})
  }
}
