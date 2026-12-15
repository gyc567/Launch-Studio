import { scopeGuard, type AccountContext } from './accounts.ts'
import { CommerceError, digest, now, sql, token, type Database } from './db.ts'

interface PrivateBucket {
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>
  delete(keys: string[]): Promise<void>
}
export interface ResourcesEnv { MEDIA_BUCKET?: PrivateBucket; COMMERCE_AGENT?: string }
type Json = (data: unknown, status?: number) => Response
const pageSize = 20

// Only settled outputs, never the input map, render stages, or user-supplied paths.
const formats = {
  copy: ['launch-copy.txt', 'text/plain; charset=utf-8'],
  image: ['poster.png', 'image/png'],
  voice: ['voiceover.mp3', 'audio/mpeg'],
  captions: ['captions.vtt', 'text/vtt; charset=utf-8'],
  film: ['launch-film.mp4', 'video/mp4'],
  clean: ['launch-film-no-music.mp4', 'video/mp4'],
  clip: ['source-clip.mp4', 'video/mp4'],
  music: ['music.mp3', 'audio/mpeg'],
  bundle: ['launch-kit.zip', 'application/zip'],
}
type Asset = keyof typeof formats
type FileRow = {
  task: string; job: string; asset: Asset; path: string; created: number; canDelete: number; pending: number; archive: number
}

function format(row: FileRow) {
  return row.asset === 'image' && row.path.endsWith('.jpg') ? ['poster.jpg', 'image/jpeg'] : formats[row.asset]
}

function ownsPath(row: FileRow, prefix: string) {
  if (!Object.hasOwn(formats, row.asset) || !/^[a-f0-9-]{36}$/.test(row.job)) return false
  const directory = prefix + row.job + '/'
  if (!row.path.startsWith(directory)) return false
  const leaf = /^\d+\/([\w.]+)$/.exec(row.path.slice(directory.length))?.[1]
  if (!leaf) return false
  // Standalone voice/video tasks keep their generation-stage filenames.
  if (row.asset === 'voice') return leaf === 'voice' || leaf === 'voice0.mp3'
  if (row.asset === 'film') return leaf === 'film' || leaf === 'video.mp4'
  if (row.asset === 'clip') return leaf === 'video.mp4'
  if (row.asset === 'copy') return leaf === 'copy.txt'
  if (row.asset === 'image') return leaf === 'image.jpg' || leaf === 'image.png'
  return leaf === row.asset
}

async function files(db: Database, context: AccountContext, asset: string, task: string, offset = 0) {
  const guard = scopeGuard(context)
  const { results } = await sql(db, `WITH jobs AS (
    SELECT j.task_id AS task, j.id AS job, j.details, j.created_at AS created,
      (t.actor = ? OR m.role = 'owner') AS canDelete
    FROM starter_media_jobs j
      JOIN starter_tasks t ON t.id = j.task_id AND t.account_id = j.account_id AND t.state = 'spent'
      JOIN starter_members m ON m.account_id = j.account_id AND m.user_id = ?
    WHERE j.account_id = ? AND j.status = 'succeeded' ${task ? 'AND j.task_id = ?' : ''} AND ${guard.condition}
  ), outputs AS (
    SELECT task, job, f.key AS asset, f.value AS path, created, canDelete, 0 AS pending,
      (f.key <> 'bundle' AND json_type(details, '$.files.bundle') = 'text') AS archive
    FROM jobs, json_each(details, '$.files') f WHERE f.type = 'text'
    UNION ALL
    SELECT task, job, p.asset, p.object_key, created, canDelete, 1, 0 FROM jobs
      JOIN starter_file_purges p ON p.task_id = jobs.task AND p.account_id = ? WHERE canDelete
  ) SELECT * FROM outputs WHERE (? = '' OR asset = ?) ORDER BY created DESC, task, asset LIMIT ? OFFSET ?`,
  context.userId, context.userId, context.accountId, ...(task ? [task] : []), ...guard.values, context.accountId,
  asset, asset, pageSize + 1, offset).all<FileRow>()
  const prefix = 'media/' + await digest(context.accountId) + '/'
  return { rows: results.slice(0, pageSize).filter(row => ownsPath(row, prefix)), more: results.length > pageSize }
}

async function remove(db: Database, bucket: PrivateBucket, context: AccountContext, file: FileRow) {
  if (!file.canDelete) throw new CommerceError('forbidden', 403)
  const guard = scopeGuard(context)
  if (!file.pending) {
    // A generated archive may contain a second copy. Invalidate both URLs
    // atomically, including those returned by older REST and MCP clients.
    const path = '$.files.' + file.asset
    const result = await db.batch([
      sql(db, `INSERT INTO starter_file_purges(account_id, task_id, asset, object_key)
        SELECT j.account_id, j.task_id, f.key, f.value FROM starter_media_jobs j
        JOIN starter_tasks t ON t.id = j.task_id AND t.account_id = j.account_id AND t.state = 'spent'
        JOIN starter_members m ON m.account_id = j.account_id AND m.user_id = ?
        JOIN json_each(j.details, '$.files') f ON f.key IN (?, 'bundle') AND f.type = 'text'
        WHERE j.account_id = ? AND j.task_id = ? AND j.status = 'succeeded' AND json_extract(j.details, ?) = ?
          AND (m.role = 'owner' OR t.actor = ?) AND ${guard.condition}`,
      context.userId, file.asset, context.accountId, file.task, path, file.path, context.userId, ...guard.values),
      sql(db, `UPDATE starter_media_jobs SET details = json_remove(details, ?, '$.files.bundle'), revision = revision + 1
        WHERE account_id = ? AND task_id = ? AND json_extract(details, ?) = ?
        AND EXISTS (SELECT 1 FROM starter_file_purges WHERE account_id = ? AND task_id = ? AND asset = ? AND object_key = ?)`,
      path, context.accountId, file.task, path, file.path, context.accountId, file.task, file.asset, file.path),
    ]) as Array<{ meta: { changes: number } }>
    if (!result[1].meta.changes) throw new CommerceError('scope_changed', 409)
  }
  const pending = (await files(db, context, '', file.task)).rows.filter(row => row.pending)
  if (!pending.length) return
  try {
    await bucket.delete(pending.map(row => row.path))
    await db.batch(pending.map(row => sql(db, `DELETE FROM starter_file_purges
      WHERE account_id = ? AND task_id = ? AND asset = ? AND object_key = ?`,
    context.accountId, row.task, row.asset, row.path)))
  } catch { throw new CommerceError('purge_pending', 503) }
}

async function keys(db: Database, context: AccountContext, action: string, offset: number,
  data: Record<string, unknown> | undefined, json: Json) {
  const guard = scopeGuard(context)
  const owner = [context.userId, context.accountId] as const
  if (!data && action === 'keys') {
    const { results } = await sql(db, `SELECT id, label, permission, created, last_used AS lastUsed, expires,
      CASE WHEN revoked IS NOT NULL THEN 'revoked' WHEN expires <= unixepoch() THEN 'expired' ELSE 'active' END AS status
      FROM starter_key_history WHERE user_id = ? AND account_id = ? AND ${guard.condition}
      ORDER BY created DESC, rowid DESC LIMIT ? OFFSET ?`, ...owner, ...guard.values, pageSize + 1, offset).all()
    return json({ items: results.slice(0, pageSize), more: results.length > pageSize })
  }
  if (data && action === 'keys') {
    const label = typeof data.label === 'string' ? data.label.trim() : ''
    const permission = data.permission
    if (!label || label.length > 48 || /[\x00-\x1f\x7f]/.test(label) ||
        (permission !== 'read' && permission !== 'media')) throw new CommerceError('invalid_request')
    const raw = token()
    const hash = await digest(raw)
    const changes = await db.batch([
      sql(db, `INSERT INTO starter_agent_tokens(token_hash, user_id, account_id, expires)
        SELECT ?, ?, ?, ? WHERE ${guard.condition}`, hash, ...owner, now() + 604800, ...guard.values),
      sql(db, 'UPDATE starter_key_history SET label = ?, permission = ? WHERE token_hash = ?', label, permission, hash),
    ]) as Array<{ meta: { changes: number } }>
    if (!changes[1].meta.changes) throw new CommerceError('scope_changed', 409)
    return json({ token: raw }, 201)
  }
  if (data && action === 'keys/revoke' && typeof data.id === 'string') {
    const result = await sql(db, `DELETE FROM starter_agent_tokens WHERE user_id = ? AND account_id = ?
      AND token_hash = (SELECT token_hash FROM starter_key_history WHERE id = ?) AND ${guard.condition}`,
    ...owner, data.id, ...guard.values).run()
    if (!result.meta.changes) throw new CommerceError('not_found', 404)
    return json({ ok: true })
  }
  throw new CommerceError('not_found', 404)
}

export async function resources(db: Database, env: ResourcesEnv, context: AccountContext, action: string, url: URL,
  data: Record<string, unknown> | undefined, json: Json) {
  if (context.source !== 'session') throw new CommerceError('forbidden', 403)
  const page = Number(url.searchParams.get('page') ?? 0)
  if (!Number.isSafeInteger(page) || page < 0 || page > 1_000_000) throw new CommerceError('invalid_request')
  if (action === 'keys' || action === 'keys/revoke') {
    if (env.COMMERCE_AGENT !== 'true') return json({ disabled: true, items: [] }, data ? 403 : 200)
    return keys(db, context, action, page * pageSize, data, json)
  }
  const bucket = env.MEDIA_BUCKET
  if (!bucket) return json({ disabled: true, items: [] }, action === 'files' && !data ? 200 : 404)
  const asset = url.searchParams.get('asset') ?? ''
  if (asset && !Object.hasOwn(formats, asset)) throw new CommerceError('invalid_request')
  if (!data && action === 'files') {
    const { rows, more } = await files(db, context, asset, '', page * pageSize)
    return json({ items: rows.map(row => ({
      task: row.task, asset: row.asset, name: format(row)[0], created: row.created,
      canDelete: !!row.canDelete, pending: !!row.pending, archive: !!row.archive,
    })), more })
  }
  const task = url.searchParams.get('task')
  if (!asset || !task || !/^[\w-]{12,96}$/.test(task)) throw new CommerceError('invalid_request')
  const current = async () => (await files(db, context, asset, task)).rows[0]
  const row = await current()
  if (!row) throw new CommerceError('not_found', 404)
  if (action === 'files/remove' && data) {
    await remove(db, bucket, context, row)
    return json({ ok: true })
  }
  if (action !== 'files/download' || data || row.pending) throw new CommerceError('not_found', 404)
  const object = await bucket.get(row.path)
  const checked = await current()
  if (!object || !checked || checked.pending || checked.path !== row.path) throw new CommerceError('not_found', 404)
  const [name, mime] = format(row)
  return new Response(object.body, { headers: {
    'Content-Disposition': 'attachment; filename="' + name + '"', 'Content-Type': mime,
    'Content-Length': String(object.size), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
  } })
}
