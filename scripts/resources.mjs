import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { uuid } from './deployment.mjs'

async function loadCommercePreflight() {
  for (const candidate of ['../commerce/preflight.mjs', '../../modules/commerce/commerce/preflight.mjs']) {
    try {
      return await import(new URL(candidate, import.meta.url).href)
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
  }
  return null
}

const commercePreflight = await loadCommercePreflight()

function requireCommercePreflight() {
  if (!commercePreflight) {
    throw new Error('Commerce migration preflight module (commerce/preflight.mjs) is missing.')
  }
  return commercePreflight
}

function list(result, key) {
  const items = result?.[key] ?? result
  if (!Array.isArray(items)) throw new Error('Unexpected cf response for ' + key + '. Check CLI version and permissions.')
  return items
}

function exact(items, key, name) {
  const matches = items.filter(item => item[key] === name)
  if (matches.length > 1) throw new Error('Ambiguous resource name. Verify the profile and resource identifiers.')
  return matches[0]
}

export function findDatabase(cf, name, explicitId) {
  if (explicitId) {
    if (!uuid.test(explicitId)) throw new Error('Set the selected database ID to a D1 UUID.')
    const database = cf(['d1', 'get', explicitId])
    if (database.uuid !== explicitId) throw new Error('Explicit D1 database not found in the selected profile.')
    return database.uuid
  }
  const db = exact(list(cf(['d1', 'list', '--name', name, '--per-page', '100']), 'databases'), 'name', name)
  if (db && !uuid.test(db.uuid)) throw new Error('Cannot verify the named D1 database.')
  return db?.uuid
}

export function createDatabase(cf, name) {
  const result = cf(['d1', 'create', '--name', name])
  if (!uuid.test(result.uuid) || findDatabase(cf, name) !== result.uuid) {
    throw new Error('D1 creation is unconfirmed. Check the named database with --remote-check before retrying.')
  }
  return result.uuid
}

function raw(cf, plan, local, sql, params = []) {
  const result = cf(['d1', 'raw', plan.db, ...(local ? ['--local'] : []), '--sql', sql,
    ...params.flatMap(value => ['--params', value])])
  if (!Array.isArray(result) || !result[0]?.success || !Array.isArray(result[0].results?.rows)) {
    throw new Error('D1 query failed. Verify database permissions and the a7S Builder schema.')
  }
  return result[0].results.rows
}

export async function histories(plan) {
  const histories = plan.owner ? [{ dir: 'media/owner-migrations', table: 'starter_owner_migrations' }]
    : [{ dir: 'commerce/migrations', table: 'd1_migrations' }]
  if (plan.resource) histories.push({ dir: 'media/migrations', table: 'starter_media_migrations' })
  for (const history of histories) {
    const files = (await readdir(history.dir)).filter(name => name.endsWith('.sql')).sort()
    if (!files.length || files.some(name => !/^\d{4}_[\w-]+\.sql$/.test(name))) {
      throw new Error('Check numbered migration files in ' + history.dir + '.')
    }
    history.files = files
    history.tables = []
    for (const file of files) {
      const sql = await readFile(join(history.dir, file), 'utf8')
      for (const match of sql.matchAll(/CREATE TABLE IF NOT EXISTS (starter_\w+)\s*\(/gi)) history.tables.push(match[1])
    }
  }
  return histories
}

// Even "cf d1 migrations list" creates a history table. Only SELECT is safe for remote preflight.
export async function databaseStatus(cf, plan, { local = false, initialize = false } = {}) {
  const query = sql => raw(cf, plan, local, sql).flat()
  const names = query("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
  const markerTable = plan.owner ? 'starter_owner_environment' : 'starter_environment'
  if (names.includes(plan.owner ? 'starter_environment' : 'starter_owner_environment')) {
    throw new Error('Keep Commerce and owner mode in separate databases.')
  }
  const marker = names.includes(markerTable) ? query('SELECT origin, mode FROM ' + markerTable + ' WHERE slot = 1') : []
  if (marker.length && (marker[0] !== plan.origin || marker[1] !== plan.mode)) {
    throw new Error('D1 belongs to another origin or mode. Supply its matching configuration or a dedicated empty database.')
  }
  if (!marker.length && !initialize) {
    throw new Error('D1 is unmarked. Select an initialized database or use --init-empty for an empty a7S Builder database.')
  }
  const groups = await histories(plan)
  if (!marker.length) {
    const allowed = new Set(groups.flatMap(group => group.tables))
    if (plan.owner) allowed.add(markerTable)
    for (const name of names) {
      if (groups.some(group => group.table === name)) continue
      if (!allowed.has(name) || query('SELECT 1 FROM ' + name + ' LIMIT 1').length) {
        throw new Error('Refusing to initialize a populated or unrelated database.')
      }
    }
  }
  const pending = []
  let hasApplied0008 = false
  for (const group of groups) {
    const applied = names.includes(group.table) ? query('SELECT name FROM ' + group.table + ' ORDER BY id') : []
    // The independent resource module could be installed before account settings.
    // Preserve its actual ledger order. Only these two migrations may commute.
    const expected = [...group.files]
    if (group.table === 'd1_migrations' && expected[3] === '0004_account_settings.sql' &&
        expected[4] === '0005_resources.sql' && applied[3] === expected[4]) {
      expected.splice(3, 2, group.files[4], group.files[3])
    }
    if (applied.some((file, i) => file !== expected[i])) throw new Error('Unexpected D1 history in ' + group.table + '. Review before changing migrations.')
    if (group.table === 'd1_migrations' && applied.includes('0008_consistency_and_hardening.sql')) {
      hasApplied0008 = true
    }
    if (applied.length < group.files.length) pending.push(group)
    else if (group.tables.some(table => !names.includes(table))) throw new Error('D1 schema is incomplete despite applied migrations. Restore the missing tables before deploying.')
  }
  let schemaCompatible = true
  let missingSchema = []
  let missingTables = []
  let missingColumns = []
  let missingViews = []
  let missingTriggers = []
  if (!plan.owner && hasApplied0008) {
    const report = requireCommercePreflight().inspectRequiredSchemaContract(
      (sqlQuery, params = []) => raw(cf, plan, local, sqlQuery, params),
    )
    schemaCompatible = report.compatible
    missingSchema = report.missing
    missingTables = report.missingTables
    missingColumns = report.missingColumns
    missingViews = report.missingViews ?? []
    missingTriggers = report.missingTriggers
  }
  return {
    pending,
    marked: marker.length > 0,
    schemaCompatible,
    missingSchema,
    missingTables,
    missingColumns,
    missingViews,
    missingTriggers,
  }
}

export function assertNoDuplicateAccountOwners(cf, plan, { local = false } = {}) {
  requireCommercePreflight().assertNoDuplicateAccountOwners((query, params = []) => raw(cf, plan, local, query, params))
}

export function assertCompatiblePaymentEventsSchema(cf, plan, { local = false } = {}) {
  requireCommercePreflight().assertCompatiblePaymentEventsSchema((query, params = []) => raw(cf, plan, local, query, params))
}

export function assertNoOverlappingActiveCharges(cf, plan, { local = false } = {}) {
  requireCommercePreflight().assertNoOverlappingActiveCharges((query, params = []) => raw(cf, plan, local, query, params))
}

export function assertRequiredSchemaContract(cf, plan, { local = false } = {}) {
  return requireCommercePreflight().assertRequiredSchemaContract((query, params = []) => raw(cf, plan, local, query, params))
}

export async function migrate(cf, plan, options) {
  const { pending, marked, schemaCompatible } = await databaseStatus(cf, plan, options)
  if (!schemaCompatible) {
    assertRequiredSchemaContract(cf, plan, { local: options.local })
  }
  if (pending.length || !marked) {
    if (!options.apply) throw new Error('D1 initialization or migrations pending. Review the SQL and opt in with --apply-migrations.')
    if (!plan.owner && pending.some(group => group.table === 'd1_migrations')) {
      assertNoDuplicateAccountOwners(cf, plan, { local: options.local })
      assertCompatiblePaymentEventsSchema(cf, plan, { local: options.local })
      assertNoOverlappingActiveCharges(cf, plan, { local: options.local })
    }
    for (const { dir, table } of pending) {
      const args = ['d1', 'migrations', 'apply', plan.db, '--dir', dir, '--table', table, ...(options.local ? ['--local'] : [])]
      cf(args)
      if (options.local && list(cf(args), 'migrations').length) throw new Error('Local D1 migration replay failed.')
    }
    if (!marked) {
      if (plan.owner) raw(cf, plan, options.local,
        "CREATE TABLE IF NOT EXISTS starter_owner_environment(slot INTEGER PRIMARY KEY CHECK(slot=1),origin TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode='owner'))")
      const markerTable = plan.owner ? 'starter_owner_environment' : 'starter_environment'
      raw(cf, plan, options.local, 'INSERT OR IGNORE INTO ' + markerTable + ' (slot,origin,mode) VALUES (1,?,?)',
        [plan.origin, plan.mode])
    }
  }
  const check = await databaseStatus(cf, plan, { local: options.local })
  if (check.pending.length) throw new Error('D1 migration readback failed. Review the pending migration files.')
  if (!check.schemaCompatible) {
    assertRequiredSchemaContract(cf, plan, { local: options.local })
  }
  console.log('D1 schema, history and origin verified' + (options.local ? ' locally.' : '.'))
}

export function queueByName(cf, name) {
  // cf 1.0 lists queues by page only. Do not retain or print unrelated entries.
  for (let page = 1; page <= 100; page++) {
    const queues = list(cf(['queues', 'list', '--page', String(page), '--per-page', '100']), 'queues')
    const queue = exact(queues, 'queue_name', name)
    if (queue) {
      if (!queue.queue_id) throw new Error('Queue identifier missing from cf response.')
      return cf(['queues', 'get', queue.queue_id])
    }
    if (queues.length < 100) return
  }
  throw new Error('Queue discovery reached the page limit. Confirm the dedicated account.')
}

export function mediaStatus(cf, plan, active = false) {
  const { name, resource, renderer } = plan
  const buckets = list(cf(['r2', 'buckets', 'list', '--name-contains', resource]), 'buckets')
  const bucket = exact(buckets, 'name', resource)
  if (bucket) {
    const managed = cf(['r2', 'buckets', 'domains', 'managed', 'get', resource])
    const custom = cf(['r2', 'buckets', 'domains', 'custom', 'list', '--bucket-name', resource])
    if (managed.enabled !== false || list(custom, 'domains').length) {
      throw new Error('Use a private R2 bucket with r2.dev disabled and no custom domains.')
    }
  }
  const queue = queueByName(cf, resource)
  if (queue) {
    if (queue.queue_name !== resource || queue.settings?.delivery_paused) throw new Error('Check queue name and delivery settings.')
    const consumers = list(cf(['queues', 'consumers', 'list', '--queue-id', queue.queue_id]), 'consumers')
    const foreign = item => (item.script ?? item.script_name) !== name || (item.type && item.type !== 'worker')
    if (consumers.some(foreign) || consumers.length > 1 || (queue.producers ?? []).some(foreign) ||
        queue.producers_total_count > (queue.producers?.length ?? 0)) {
      throw new Error('The media queue is already attached to another producer or consumer. Use a dedicated queue.')
    }
    if (active && consumers.length !== 1) throw new Error('Queue consumer missing. Repair Worker triggers before resuming.')
  }
  const found = renderer ? exact(list(cf(['containers', 'applications', 'list', '--name', resource]), 'applications'), 'name', resource) : undefined
  let app
  if (found) {
    if (!found.id) throw new Error('Container identity unavailable. Check cf permissions.')
    // List responses can lag a rollout. Read the exact application before trusting its image.
    app = cf(['containers', 'applications', 'get', found.id])
    const namespace = app.durable_objects?.namespace_id
    if (!namespace || app.id !== found.id || app.name !== resource ||
        !Number.isSafeInteger(app.max_instances) || app.max_instances < 1 || app.max_instances > 32 ||
        app.scheduling_policy !== 'default') {
      throw new Error('Existing Container settings differ. Check the renderer pool application before reuse.')
    }
    let match
    for (let page = 1; page <= 100; page++) {
      const objects = list(cf(['durable-objects', 'namespaces', 'list', '--page', String(page), '--per-page', '100']), 'namespaces')
      match = objects.find(object => object.id === namespace)
      if (match || objects.length < 100) break
    }
    if (!match || match.script !== name || match.class !== 'MediaRenderer' || !match.use_sqlite) {
      throw new Error('The Container must belong to this Worker and its SQLite MediaRenderer namespace.')
    }
  }
  if (active && (!bucket || !queue || (renderer && !app))) throw new Error('Media binding or Container application missing. Recheck resource provisioning.')
  return { bucket, queue, app }
}

export function ensureMedia(cf, plan, current, create) {
  if (!current.bucket || !current.queue) {
    if (!create) throw new Error('Private bucket or queue missing. Review resource names and use --create-missing.')
    if (!current.bucket) cf(['r2', 'buckets', 'create', '--name', plan.resource])
    if (!current.queue) cf(['queues', 'create', '--queue-name', plan.resource])
    const result = mediaStatus(cf, plan)
    if (!result.bucket || !result.queue) throw new Error('Cloud resources not yet confirmed. Re-run --remote-check.')
  }
}

export function registryImage(cf, plan, account, tag) {
  if (!plan.renderer || !/^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(tag) || !/^[a-f0-9]{32}$/i.test(account)) {
    throw new Error('Use a valid --resume-image-tag for a pending film deployment.')
  }
  const images = list(cf(['containers', 'images', 'list', '--filter', '^' + plan.resource + '$']), 'images')
  const image = exact(images, 'name', plan.resource)
  if (!Array.isArray(image?.tags) || !image.tags.includes(tag)) throw new Error('Image tag absent from the dedicated repository.')
  return 'registry.cloudflare.com/' + account + '/' + plan.resource + ':' + tag
}
