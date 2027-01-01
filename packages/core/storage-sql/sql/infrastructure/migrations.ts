import { workflowTables } from '../../../contracts/workflows.js'
import { businessTaskTables } from '../../../contracts/businessTasks.js'
import type { TableSpec } from '../../../contracts/persistence.js'
import { accountTables, accountLogTables } from '../../accounts/infrastructure/accountSchema.js'
import { executionTables } from '../../execution/infrastructure/execution.js'
import { memoryTables } from '../../memory/infrastructure/shared.js'
import { identityTables, migrate, type Mode, type Migration } from './schema.js'
import type { Database } from './database.js'

export const nodeTables: readonly TableSpec[] = [
  { name: 'channel_nodes', fields: { node_id:'id', policy_json:'text', revision_no:'int', disabled_ms:'int' }, key:['node_id'] },
  { name: 'channel_inbox', fields: { node_id:'id', event_id:'id', expires_ms:'int' }, key:['node_id','event_id'], indexes:[['expires_ms']] },
  { name: 'channel_challenges', fields: { node_id:'id', nonce_hash:'id', conversation_hash:'id', message_id:'id',
    decision_json:'text', expires_ms:'int', claimed_ms:'int' }, key:['node_id','nonce_hash'], indexes:[['expires_ms']] },
  { name: 'platform_notices', fields: { notice_id:'id', notice_kind:'id', payload_json:'text', created_ms:'int', delivered_ms:'int' },
    key:['notice_id'], indexes:[['delivered_ms','created_ms']] },
  { name: 'platform_devices', fields: { device_id:'id', profile_json:'text', revoked_ms:'int', seen_ms:'int' }, key:['device_id'] },
]
// Versioned append-only specifications. Never append to a table list already used by a ledger entry.
function records(names: readonly string[]): TableSpec[] {
  return names.map(name => ({ name, fields: { record_id:'id', state_code:'id', revision_no:'int', updated_ms:'int', payload_json:'text' },
    key:['record_id'], indexes:[['state_code','updated_ms']] }))
}
export const platformMigrations: readonly Migration[] = [
  { version: 27, tables: identityTables },
  { version: 28, tables: [...memoryTables, ...executionTables] },
  { version: 29, tables: accountTables },
  { version: 30, tables: [...workflowTables, ...nodeTables] },
  { version: 31, tables: records(['execution_policies', 'workflow_plans', 'platform_events', 'owner_decisions']) },
  { version: 32, tables: records(['plugin_records', 'node_operations', 'attachment_records', 'butler_records', 'automation_rules', 'evaluation_records']) },
  { version: 33, tables: records(['project_repositories', 'project_workspaces', 'project_slots', 'project_operations']) },
  { version: 34, tables: records(['coordinator_children', 'coordinator_questions', 'coordinator_merges', 'coordinator_reservations']) },
  { version: 35, tables: businessTaskTables },
]
export const migratePlatform = (db: Database, mode: Mode) => migrate(db, mode, platformMigrations)
export const migrateLog = (db: Database, mode: Mode) => migrate(db, mode, [{version:27,tables:accountLogTables}])
