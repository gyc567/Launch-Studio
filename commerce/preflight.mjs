/**
 * Shared read-only Commerce D1 migration preflight checks (SRP).
 * Used identically by both deployment (`scripts/resources.mjs`) and local preview (`commerce/local.mjs`)
 * so no migration entry point can bypass duplicate-owner, schema-compatibility, or overlapping-charge guards.
 */

export function assertNoDuplicateAccountOwners(queryRows) {
  const names = queryRows(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name = 'starter_members'",
  ).flat()
  if (!names.includes('starter_members')) return
  const duplicates = queryRows(
    "SELECT account_id, COUNT(*) AS owner_count FROM starter_members WHERE role = 'owner' GROUP BY account_id HAVING COUNT(*) > 1",
  )
  if (!duplicates.length) return
  const details = duplicates.map(([accountId, ownerCount]) => {
    const owners = queryRows(
      "SELECT user_id FROM starter_members WHERE account_id = ? AND role = 'owner' ORDER BY user_id",
      [String(accountId)],
    ).flat()
    const guidance = owners.map(userId =>
      `  -- Keep one confirmed owner and demote extras, e.g.:\n  UPDATE starter_members SET role = 'member' WHERE account_id = '${String(accountId)}' AND user_id = '${String(userId)}';`)
      .join('\n')
    return `Account ${String(accountId)} has ${String(ownerCount)} owners (${owners.join(', ')}):\n${guidance}`
  }).join('\n')
  throw new Error(
    'Duplicate account owners detected in starter_members. Resolve manually before applying migrations (no owner will be silently demoted):\n' +
    details,
  )
}

export function assertCompatiblePaymentEventsSchema(queryRows) {
  const names = queryRows(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name = 'starter_payment_events'",
  ).flat()
  if (!names.includes('starter_payment_events')) return
  const columns = queryRows('PRAGMA table_info(starter_payment_events)')
    .map(row => String(row[1]))
  if (columns.includes('details') || columns.length > 4) {
    throw new Error(
      `Unsupported intermediate 5-column starter_payment_events schema detected (${columns.join(', ')}). ` +
      'Before applying 0008_consistency_and_hardening.sql, migrate any non-null details into starter_payment_event_details ' +
      'and rebuild starter_payment_events to its canonical 4-column form (provider, environment, event_ref, received):\n' +
      '  CREATE TABLE IF NOT EXISTS starter_payment_event_details (provider TEXT NOT NULL, environment TEXT NOT NULL, event_ref TEXT NOT NULL, details TEXT NOT NULL, recorded_at TEXT NOT NULL, PRIMARY KEY (provider, environment, event_ref));\n' +
      "  INSERT OR IGNORE INTO starter_payment_event_details(provider, environment, event_ref, details, recorded_at) SELECT provider, environment, event_ref, details, datetime(received, 'unixepoch') FROM starter_payment_events WHERE details IS NOT NULL;\n" +
      '  ALTER TABLE starter_payment_events DROP COLUMN details;',
    )
  }
}

export function assertNoOverlappingActiveCharges(queryRows) {
  const tables = queryRows(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('starter_charges', 'starter_orders', 'starter_subscription_periods', 'd1_migrations')",
  ).flat()
  if (!tables.includes('starter_charges') || !tables.includes('starter_orders')) return
  if (tables.includes('d1_migrations')) {
    const applied = queryRows(
      "SELECT name FROM d1_migrations WHERE name = '0008_consistency_and_hardening.sql'",
    ).flat()
    if (applied.includes('0008_consistency_and_hardening.sql')) return
  }
  const hasPeriods = tables.includes('starter_subscription_periods')
  const query = hasPeriods
    ? `WITH active_sub_charges AS (
        SELECT
          c.id,
          c.order_id,
          c.payment_ref,
          COALESCE(c.period_start, p.starts) AS starts_at,
          COALESCE(c.period_end, p.expires) AS expires_at
        FROM starter_charges c
        JOIN starter_orders o ON o.id = c.order_id
        LEFT JOIN starter_subscription_periods p
          ON p.order_id = c.order_id AND p.subscription_ref = c.subscription_ref AND p.cycle_ref = c.cycle_ref
        WHERE o.kind = 'subscription'
          AND c.refunded = 0
          AND COALESCE(c.period_start, p.starts) IS NOT NULL
          AND COALESCE(c.period_end, p.expires) IS NOT NULL
          AND COALESCE(c.period_end, p.expires) > COALESCE(c.period_start, p.starts)
      )
      SELECT
        a.order_id AS order_id,
        a.payment_ref AS pay_a, a.starts_at AS start_a, a.expires_at AS end_a,
        b.payment_ref AS pay_b, b.starts_at AS start_b, b.expires_at AS end_b
      FROM active_sub_charges a
      JOIN active_sub_charges b
        ON a.order_id = b.order_id
       AND a.id < b.id
       AND a.starts_at < b.expires_at
       AND b.starts_at < a.expires_at
      ORDER BY a.order_id, a.starts_at, b.starts_at`
    : `WITH active_sub_charges AS (
        SELECT
          c.id,
          c.order_id,
          c.payment_ref,
          c.period_start AS starts_at,
          c.period_end AS expires_at
        FROM starter_charges c
        JOIN starter_orders o ON o.id = c.order_id
        WHERE o.kind = 'subscription'
          AND c.refunded = 0
          AND c.period_start IS NOT NULL
          AND c.period_end IS NOT NULL
          AND c.period_end > c.period_start
      )
      SELECT
        a.order_id AS order_id,
        a.payment_ref AS pay_a, a.starts_at AS start_a, a.expires_at AS end_a,
        b.payment_ref AS pay_b, b.starts_at AS start_b, b.expires_at AS end_b
      FROM active_sub_charges a
      JOIN active_sub_charges b
        ON a.order_id = b.order_id
       AND a.id < b.id
       AND a.starts_at < b.expires_at
       AND b.starts_at < a.expires_at
      ORDER BY a.order_id, a.starts_at, b.starts_at`
  const overlaps = queryRows(query)
  if (!overlaps.length) return
  const details = overlaps.map(([orderId, payA, startA, endA, payB, startB, endB]) =>
    `  - Order ${String(orderId)}: payment ${String(payA)} [${String(startA)}, ${String(endA)}) overlaps payment ${String(payB)} [${String(startB)}, ${String(endB)})`,
  ).join('\n')
  throw new Error(
    'Overlapping unrefunded subscription charges detected before applying 0008_consistency_and_hardening.sql. ' +
    'Reconcile or refund duplicate charges manually before migrating (historical usage will never be silently reversed):\n' +
    details,
  )
}

const MIGRATION_0001 = '0001_identity.sql'
const MIGRATION_0004 = '0004_account_settings.sql'
const MIGRATION_0005 = '0005_resources.sql'
const MIGRATION_0008 = '0008_consistency_and_hardening.sql'

const REQUIRED_TABLE_SOURCES = {
  starter_payment_event_details: MIGRATION_0008,
  starter_pending_renewals: MIGRATION_0008,
  starter_active_service_windows: MIGRATION_0008,
  starter_early_refunds: MIGRATION_0008,
}

const REQUIRED_COLUMN_SOURCES = {
  'starter_orders.revision': MIGRATION_0008,
  'starter_orders.subscription_checked_event_ref': MIGRATION_0008,
  'starter_pending_renewals.claimed_event_ref': MIGRATION_0008,
  'starter_subscription_periods.observed_at': MIGRATION_0008,
  'starter_subscription_periods.source_event_ref': MIGRATION_0008,
  'starter_subscription_periods.conflict_event_ref': MIGRATION_0008,
  'starter_subscription_periods.conflict_details': MIGRATION_0008,
}

const REQUIRED_VIEW_SOURCES = {
  starter_batch_balance: MIGRATION_0008,
}

const REQUIRED_TRIGGER_SOURCES = {
  // Core identity, session, key-history triggers (last defined in 0001 / 0004 / 0005)
  starter_member_removed: MIGRATION_0001,
  starter_session_created: MIGRATION_0004,
  starter_key_created: MIGRATION_0005,
  starter_key_revoked: MIGRATION_0005,
  // Core ledger triggers (rebuilt in 0008)
  starter_allocate_task: MIGRATION_0008,
  starter_finish_task: MIGRATION_0008,
  starter_grant_batch: MIGRATION_0008,
  starter_reclaim_batch: MIGRATION_0008,
  // Atomic CAS, deletion, active-window, batch-revision, early-refund, and audit-immutability guards (0008)
  starter_guard_order_cas: MIGRATION_0008,
  starter_guard_charge_on_ended_order: MIGRATION_0008,
  starter_guard_activate_unconsumed_pending: MIGRATION_0008,
  starter_guard_active_window_insert: MIGRATION_0008,
  starter_guard_active_window_update: MIGRATION_0008,
  starter_guard_batch_revise_in_use: MIGRATION_0008,
  starter_guard_early_refund_pending_arrived: MIGRATION_0008,
  starter_guard_deleted_pending_renewal: MIGRATION_0008,
  starter_guard_deleted_task_settle: MIGRATION_0008,
  starter_guard_admin_audit_no_update: MIGRATION_0008,
  starter_guard_admin_audit_no_delete: MIGRATION_0008,
  starter_guard_credit_adjust_no_update: MIGRATION_0008,
  starter_guard_credit_adjust_no_delete: MIGRATION_0008,
  starter_guard_user_delete_insert: MIGRATION_0008,
  starter_guard_user_delete_update: MIGRATION_0008,
  starter_guard_deleted_charge: MIGRATION_0008,
  starter_guard_deleted_batch: MIGRATION_0008,
  starter_guard_deleted_order_activation: MIGRATION_0008,
}

export const REQUIRED_0008_SCHEMA_CONTRACT = {
  migration: MIGRATION_0008,
  tables: Object.keys(REQUIRED_TABLE_SOURCES),
  columns: {
    starter_orders: ['revision', 'subscription_checked_event_ref'],
    starter_pending_renewals: ['claimed_event_ref'],
    starter_subscription_periods: ['observed_at', 'source_event_ref', 'conflict_event_ref', 'conflict_details'],
  },
  views: Object.keys(REQUIRED_VIEW_SOURCES),
  triggers: Object.keys(REQUIRED_TRIGGER_SOURCES),
  tableSources: REQUIRED_TABLE_SOURCES,
  columnSources: REQUIRED_COLUMN_SOURCES,
  viewSources: REQUIRED_VIEW_SOURCES,
  triggerSources: REQUIRED_TRIGGER_SOURCES,
}

function groupMissingObjectsByMigration(report) {
  const grouped = new Map()
  const add = (migration, objectName) => {
    const target = migration || MIGRATION_0008
    const list = grouped.get(target)
    if (list) {
      if (!list.includes(objectName)) list.push(objectName)
    } else {
      grouped.set(target, [objectName])
    }
  }
  for (const table of report.missingTables ?? []) {
    add(REQUIRED_TABLE_SOURCES[table], table)
  }
  for (const col of report.missingColumns ?? []) {
    add(REQUIRED_COLUMN_SOURCES[col], col)
  }
  for (const view of report.missingViews ?? []) {
    add(REQUIRED_VIEW_SOURCES[view], view)
  }
  for (const trigger of report.missingTriggers ?? []) {
    add(REQUIRED_TRIGGER_SOURCES[trigger], trigger)
  }
  const sorted = {}
  for (const key of [...grouped.keys()].sort()) {
    sorted[key] = grouped.get(key)
  }
  return sorted
}

/**
 * Pure read-only SELECT verification of the complete Commerce schema contract (tables + columns + views + triggers).
 * Rejects stale/incomplete same-named 0008 databases or corrupted snapshots missing core identity, session,
 * key-history, or ledger triggers (e.g. starter_member_removed, starter_session_created, starter_reclaim_batch)
 * or required views (starter_batch_balance).
 */
export function inspectRequiredSchemaContract(queryRows) {
  const tableSet = new Set(
    queryRows("SELECT name FROM sqlite_schema WHERE type = 'table'").flat().map(String),
  )
  const viewSet = new Set(
    queryRows("SELECT name FROM sqlite_schema WHERE type = 'view'").flat().map(String),
  )
  const triggerSet = new Set(
    queryRows("SELECT name FROM sqlite_schema WHERE type = 'trigger'").flat().map(String),
  )

  const missingTables = REQUIRED_0008_SCHEMA_CONTRACT.tables.filter(name => !tableSet.has(name))
  const missingColumns = []
  for (const [table, requiredCols] of Object.entries(REQUIRED_0008_SCHEMA_CONTRACT.columns)) {
    if (!tableSet.has(table)) {
      for (const col of requiredCols) missingColumns.push(`${table}.${col}`)
      continue
    }
    const colSet = new Set(
      queryRows(`SELECT name FROM pragma_table_info('${table}')`).flat().map(String),
    )
    for (const col of requiredCols) {
      if (!colSet.has(col)) missingColumns.push(`${table}.${col}`)
    }
  }
  const missingViews = REQUIRED_0008_SCHEMA_CONTRACT.views.filter(name => !viewSet.has(name))
  const missingTriggers = REQUIRED_0008_SCHEMA_CONTRACT.triggers.filter(name => !triggerSet.has(name))
  const missing = [...missingTables, ...missingColumns, ...missingViews, ...missingTriggers]
  const missingByMigration = groupMissingObjectsByMigration({
    missingTables,
    missingColumns,
    missingViews,
    missingTriggers,
  })

  return {
    compatible: missing.length === 0,
    missingTables,
    missingColumns,
    missingViews,
    missingTriggers,
    missing,
    missingByMigration,
  }
}

export function formatRequiredSchemaContractError(report) {
  const grouped = report.missingByMigration ?? groupMissingObjectsByMigration(report)
  const sourceMigrations = Object.keys(grouped).sort()
  const includes0008 = sourceMigrations.includes(REQUIRED_0008_SCHEMA_CONTRACT.migration)
  const lines = [
    includes0008
      ? `Incompatible or incomplete ${REQUIRED_0008_SCHEMA_CONTRACT.migration} schema detected in D1 (a stale or corrupted snapshot cannot serve current Commerce webhooks safely).`
      : `Incompatible or incomplete Commerce schema detected in D1 (missing required objects defined in ${sourceMigrations.join(', ')}).`,
  ]
  if (report.missingTables.length) {
    lines.push(`  - Missing tables: ${report.missingTables.join(', ')}`)
  }
  if (report.missingColumns.length) {
    lines.push(`  - Missing columns: ${report.missingColumns.join(', ')}`)
  }
  if (report.missingViews?.length) {
    lines.push(`  - Missing views: ${report.missingViews.join(', ')}`)
  }
  if (report.missingTriggers.length) {
    lines.push(`  - Missing triggers: ${report.missingTriggers.join(', ')}`)
  }
  lines.push(
    'Remediation (preserving all existing rows): back up the database first, then either migrate data into a freshly initialized D1 database with the current migration set or extract and apply ONLY the missing CREATE/ALTER definitions from their authoritative migration file(s) below (never re-run an entire historical migration containing non-idempotent ALTER TABLE statements):',
  )
  for (const migration of sourceMigrations) {
    lines.push(`  - commerce/migrations/${migration}: ${grouped[migration].join(', ')}`)
  }
  return lines.join('\n')
}

export function assertRequiredSchemaContract(queryRows) {
  const report = inspectRequiredSchemaContract(queryRows)
  if (!report.compatible) {
    throw new Error(formatRequiredSchemaContractError(report))
  }
  return report
}

export function runCommerceMigrationPreflight(queryRows) {
  assertNoDuplicateAccountOwners(queryRows)
  assertCompatiblePaymentEventsSchema(queryRows)
  assertNoOverlappingActiveCharges(queryRows)
}
