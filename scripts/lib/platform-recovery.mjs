const tablesByVersion = [
  ['platform_users', 'identity_bindings', 'collaborator_grants', 'resource_acl', 'platform_documents'],
  ['p3_memory_sessions', 'p3_memory_messages', 'p3_memory_entries', 'p3_memory_rules', 'p3_memory_generations',
    'p3_memory_commitments', 'p3_memory_reconciliations', 'p3_memory_loops', 'p3_memory_journal', 'p3_memory_vibes',
    'p3_memory_inner', 'p3_memory_imports', 'p3_memory_postings', 'p3_memory_guard', 'sql_platform_host',
    'sql_exec_scope', 'sql_exec_tasks', 'sql_exec_approvals', 'sql_exec_runs', 'sql_exec_leases', 'sql_exec_write_locks',
    'sql_exec_dispatch', 'sql_exec_receipts'],
  ['account_pool_channels', 'account_pool_keys', 'account_pool_alerts', 'account_budgets', 'account_reservations',
    'usage_hourly_rollup', 'usage_projection_outbox', 'account_scope_lock', 'usage_projected_events', 'usage_log_hourly_rollup'],
  ['workflow_revisions', 'workflow_definitions', 'workflow_runs', 'workflow_scope_lock', 'channel_nodes', 'channel_inbox', 'channel_challenges',
    'platform_notices', 'platform_devices'],
  ['execution_policies', 'workflow_plans', 'platform_events', 'owner_decisions'],
  ['plugin_records', 'node_operations', 'attachment_records', 'butler_records', 'automation_rules', 'evaluation_records'],
  ['project_repositories', 'project_workspaces', 'project_slots', 'project_operations'],
  ['coordinator_children', 'coordinator_questions', 'coordinator_merges', 'coordinator_reservations'],
  ['platform_roles', 'platform_user_roles', 'platform_external_clients', 'platform_tasks', 'platform_task_workflow_revisions',
    'platform_task_runs', 'platform_task_run_events', 'platform_task_attachments', 'platform_task_audit_logs'],
]
const ledger = 'shiloh_schema_versions'
const marker = 'shiloh_offline_operation'

export async function offlineDatabaseLock(db, work) {
  if (db.dialect === 'sqlite') return work()
  // This session lease spans DDL and row transactions on a separate connection.
  // The migration library retains its own schema lock for individual DDL operations.
  return db.exclusive(async tx => {
    const mysql = db.dialect === 'mysql'
    const lock = 'shiloh-offline-state-v1'
    const acquired = mysql ? Number((await tx.one('SELECT GET_LOCK(?, 0) AS acquired', [lock]))?.acquired) === 1
      : (await tx.one('SELECT pg_try_advisory_lock(1397246275, 31) AS acquired'))?.acquired === true
    if (!acquired) throw new Error('Another offline operation is active')
    try { return await work(tx) }
    finally {
      if (mysql) await tx.query('SELECT RELEASE_LOCK(?)', [lock])
      else await tx.query('SELECT pg_advisory_unlock(1397246275, 31)')
    }
  }, { deadlineMs: 900_000 })
}

export async function platformTableNames(tx) {
  const statement = tx.dialect === 'sqlite' ? "SELECT name AS table_id FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'"
    : 'SELECT table_name AS table_id FROM information_schema.tables WHERE table_schema = ' +
      (tx.dialect === 'mysql' ? 'DATABASE()' : 'current_schema()')
  return new Set((await tx.query(statement)).map(row => row.table_id))
}

export async function assertPlatformOffline(tx, tables, now = Date.now()) {
  tables ??= await platformTableNames(tx)
  if (tables.has('sql_platform_host') && await tx.one('SELECT host_id FROM sql_platform_host WHERE expires_at > ? LIMIT 1', [now])) {
    throw new Error('Platform host lease is active')
  }
}

export async function claimOfflineTarget(tx, fingerprint, managedTables) {
  const known = await platformTableNames(tx)
  await assertPlatformOffline(tx, known)
  if (known.has(marker)) {
    const row = await tx.one('SELECT digest_hex, completed_flag FROM ' + marker + ' WHERE slot_no = 1')
    if ([...known].some(table => table !== marker && table !== ledger && !managedTables.has(table)) || row?.digest_hex !== fingerprint ||
      ![0, 1].includes(Number(row.completed_flag))) {
      throw new Error('Target belongs to another offline operation')
    }
    return Number(row.completed_flag) === 1
  }
  if (known.size) throw new Error('Recovery target must be empty')
  await tx.execute('CREATE TABLE ' + marker + ' (slot_no INTEGER PRIMARY KEY, digest_hex VARCHAR(64) NOT NULL, completed_flag INTEGER NOT NULL)')
  await tx.execute('INSERT INTO ' + marker + ' (slot_no,digest_hex,completed_flag) VALUES (1,?,0)', [fingerprint])
  return false
}

export async function completeOfflineTarget(tx, fingerprint) {
  if (await tx.execute('UPDATE ' + marker + ' SET completed_flag = 1 WHERE slot_no = 1 AND digest_hex = ? AND completed_flag = 0', [fingerprint]) !== 1) {
    throw new Error('Invalid offline operation completion')
  }
}
export async function matchesOfflineTarget(tx, fingerprint) {
  if (!(await platformTableNames(tx)).has(marker)) return false
  const found = await tx.one('SELECT digest_hex FROM ' + marker + ' WHERE slot_no = 1')
  if (found?.digest_hex !== fingerprint) throw new Error('Target belongs to another offline operation')
  return true
}
export const finishOfflineTarget = tx => tx.execute('DROP TABLE ' + marker)
const changes = {
  platform_external_clients: ['disabled_ms = ?, revision_no = revision_no + 1', 'disabled_ms = 0', true],
  // Preserve the business state and event ledger. An offline copy has no live claimant.
  platform_task_runs: ["claimed_by = '', timeout_ms = 0, cancel_requested = 1, version_no = version_no + 1",
    "status_code IN ('QUEUED','RUNNING','WAITING_APPROVAL') AND (claimed_by <> '' OR timeout_ms <> 0 OR cancel_requested = 0)"],
  execution_policies: ["state_code = 'revoked', revision_no = revision_no + 1", "state_code <> 'revoked'"],
  workflow_plans: ["state_code = 'frozen'", "state_code IN ('active','sealed')"],
  automation_rules: ["state_code = 'disabled', revision_no = revision_no + 1", "state_code IN ('active','enabled')"],
  owner_decisions: ["state_code = 'expired'", "state_code IN ('pending','WAITING_APPROVAL')"],
  attachment_records: ["state_code = 'expired'", "state_code IN ('ready','pet-pending') OR state_code LIKE 'xf:%'"],
  project_slots: ["state_code = 'quarantined', revision_no = revision_no + 1", "state_code <> 'quarantined'"],
  project_operations: ["state_code = 'unknown'", "state_code = 'running'"],
  coordinator_children: ["state_code = 'UNKNOWN'", "state_code IN ('READY', 'RUNNING', 'WAITING_APPROVAL')"],
  coordinator_questions: ["state_code = 'expired'", "state_code IN ('pending','waiting')"],
  coordinator_merges: ["state_code = 'unknown'", "state_code IN ('running','pending','reviewing')"],
  coordinator_reservations: ["state_code = 'frozen'", "state_code IN ('active','RUNNING','UNKNOWN')"],
  node_operations: ["state_code = 'unknown'", "state_code IN ('running','pending')"],
  platform_users: ['policy_revision = policy_revision + 1, grant_generation = grant_generation + 1', '1 = 1'],
  resource_acl: ["permissions_json = '[]', revision_no = revision_no + 1", '1 = 1'],
  platform_documents: ["document_kind = 'frozen_invite', revision_no = revision_no + 1", "document_kind = 'user_invite'"],
  identity_bindings: ['disabled_ms = ?', 'disabled_ms = 0', true],
  collaborator_grants: ['revoked_ms = ?', 'revoked_ms = 0', true],
  sql_platform_host: ["lease_token = '', expires_at = 0, generation_no = generation_no + 1", "lease_token <> '' OR expires_at <> 0"],
  sql_exec_tasks: ['cancelled_at = ?', 'cancelled_at = -1', true],
  sql_exec_approvals: ["approval_state = 'cancelled', decided_at = ?", "approval_state IN ('pending', 'approved')", true],
  sql_exec_runs: ["execution_state = 'unknown', finished_at = ?", "execution_state IN ('queued', 'running')", true],
  sql_exec_leases: ['revoked_at = ?', 'revoked_at = -1', true],
  sql_exec_dispatch: ["dispatch_state = 'frozen'", "dispatch_state IN ('ready', 'started')"],
  account_reservations: ["state_code = 'UNKNOWN', finalized_ms = ?", "state_code IN ('RESERVED', 'DISPATCHED')", true],
  account_pool_keys: ['probe_until_ms = 0, revision_no = revision_no + 1', 'probe_until_ms <> 0'],
  workflow_definitions: ['grant_until_ms = 0, grant_generation = grant_generation + 1', 'grant_until_ms <> 0'],
  channel_nodes: ['disabled_ms = ?, revision_no = revision_no + 1', 'disabled_ms = 0', true],
  channel_challenges: ['claimed_ms = ?, expires_ms = 0', 'claimed_ms = 0', true],
  platform_notices: ['delivered_ms = -1', 'delivered_ms IN (0, -2)'],
  platform_devices: ['revoked_ms = ?', 'revoked_ms = 0', true],
}
const rowKeys = ['tenant_id', 'owner_user_id']
const freezeRow = 'offline_restore_unconfirmed'
const jsonFreezes = {
  p3_memory_commitments: {
    id: 'record_id', state: 'record_state', payload: 'payload_json', active: ['pending', 'awaiting_approval', 'claimed', 'executing'],
    update(value, now) {
      if (value.status === 'unknown') return value
      return { ...value, status: 'unknown', leaseOwner: null, leaseUntil: null, failureReason: freezeRow,
        version: value.version + 1, updatedAt: Math.max(value.updatedAt, now) }
    },
  },
  workflow_runs: {
    id: 'run_id', state: 'state_code', payload: 'run_json', active: ['RUNNING', 'PAUSED'],
    update(value) {
      return { ...value, status: 'STOPPED', steps: value.steps.map(step => {
        const { approved: _approved, ...rest } = step
        const state = step.state === 'RUNNING' ? 'UNKNOWN' :
          ['READY', 'WAITING_APPROVAL'].includes(step.state) ? 'STOPPED' : step.state
        return { ...rest, state }
      }) }
    },
  },
}

function verifyLedger(rows) {
  if (!rows.length || rows.length > tablesByVersion.length || rows.some((row, index) =>
    Number(row.schema_no) !== 27 + index || !/^[a-f0-9]{64}$/u.test(row.digest_hex) ||
    !Number.isSafeInteger(Number(row.applied_ms)) || Number(row.applied_ms) < 0)) throw new Error('Unsupported platform schema ledger')
  return 26 + rows.length
}

export function verifyPlatformState(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(ledger)) {
    if (tablesByVersion.flat().some(table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))) {
      throw new Error('Platform schema ledger is missing')
    }
    return 0
  }
  if (Object.values(db.prepare('PRAGMA quick_check').get() ?? {})[0] !== 'ok') throw new Error('Invalid platform SQLite state')
  const version = verifyLedger(db.prepare('SELECT schema_no, digest_hex, applied_ms FROM ' + ledger + ' ORDER BY schema_no').all())
  const expected = tablesByVersion.slice(0, version - 26).flat()
  const future = tablesByVersion.slice(version - 26).flat()
  if (future.some(table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))) {
    throw new Error('Platform schema has tables beyond the migration ledger')
  }
  for (const table of expected) {
    db.prepare('SELECT tenant_id, owner_user_id, actor_user_id FROM ' + table)
    const rule = changes[table]
    if (rule) db.prepare('EXPLAIN UPDATE ' + table + ' SET ' + rule[0] + ' WHERE ' + rule[1])
    const json = jsonFreezes[table]
    if (json) db.prepare('SELECT ' + [json.id, json.state, json.payload].join(', ') + ' FROM ' + table)
  }
  if (version >= 35 && db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid platform references')
  return version
}

function* freezeOperations(tables, now) {
  for (const table of tables) {
    const rule = changes[table]
    if (rule) yield { table, text: 'UPDATE ' + table + ' SET ' + rule[0] + ' WHERE ' + rule[1], values: rule[2] ? [now] : [] }
    // A restored installation must never accept proof of a login or an unclaimed pairing from the source.
    if (table === 'platform_documents') yield { table, values: [],
      text: "DELETE FROM platform_documents WHERE document_kind IN ('console_session','enrollment_ticket')" }
    if (table === 'node_operations') yield { table, values: [now],
      text: "UPDATE node_operations SET state_code='upgrade_revoked',revision_no=revision_no+1,updated_ms=? WHERE state_code='upgrade_issued'" }
  }
}
function jsonQuery(table, rule) {
  return 'SELECT ' + [...rowKeys, rule.id, rule.state, rule.payload].join(', ') + ' FROM ' + table + ' WHERE ' +
    rule.state + ' IN (' + rule.active.map(() => '?').join(', ') + ')'
}
function jsonUpdate(table, rule, row, now) {
  const original = JSON.parse(row[rule.payload])
  if (original.status !== row[rule.state]) throw new Error('Platform state mismatch')
  const value = rule.update(original, now)
  if (value === original) return undefined
  return ['UPDATE ' + table + ' SET ' + rule.state + ' = ?, ' + rule.payload + ' = ? WHERE ' +
    [...rowKeys, rule.id].map(column => column + ' = ?').join(' AND '),
  [value.status, JSON.stringify(value), ...rowKeys.map(column => row[column]), row[rule.id]]]
}
function time(now) {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid recovery clock')
  return now
}

export function freezePlatformState(db, now = Date.now()) {
  time(now)
  const version = verifyPlatformState(db)
  if (!version) return {}
  const tables = tablesByVersion.slice(0, version - 26).flat()
  const counts = {}
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const { table, text, values } of freezeOperations(tables, now)) {
      counts[table] = (counts[table] ?? 0) + Number(db.prepare(text).run(...values).changes)
    }
    for (const [table, rule] of Object.entries(jsonFreezes)) {
      if (!tables.includes(table)) continue
      counts[table] = 0
      for (const row of db.prepare(jsonQuery(table, rule)).all(...rule.active)) {
        const update = jsonUpdate(table, rule, row, now)
        if (update) counts[table] += Number(db.prepare(update[0]).run(...update[1]).changes)
      }
    }
    db.exec('COMMIT')
    return counts
  } catch (error) { db.exec('ROLLBACK'); throw error }
}

export async function freezePlatformSql(tx, tables, now = Date.now()) {
  time(now)
  const counts = {}
  for (const { table, text, values } of freezeOperations(tables, now)) {
    counts[table] = (counts[table] ?? 0) + await tx.execute(text, values)
  }
  for (const [table, rule] of Object.entries(jsonFreezes)) {
    if (!tables.includes(table)) continue
    counts[table] = 0
    for (const row of await tx.query(jsonQuery(table, rule), rule.active)) {
      const update = jsonUpdate(table, rule, row, now)
      if (update) counts[table] += await tx.execute(...update)
    }
  }
  return counts
}
