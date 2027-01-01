import type { SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowDefinition, WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import { workflowNeedsDispatch } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import type { CommitmentRecord } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { isPlatformReminder } from '../../../packages/core/contracts/modules/storage/domain/commitmentManagement.js'
import { type PlatformAuthority, ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { readPlatformNotificationPolicy } from './platformPreferences.js'
import { automationStatus } from './platformTriggers.js'

// A candidate is never an authorization grant. Owners are re-authorized before
// opening the runtime and the scheduler rechecks the graph at dispatch time.
export async function workOwners(db: SqlDatabase, auth: PlatformAuthority, now: number,
  scheduleMatches: (expression: string, now: Date) => boolean, separateLog: boolean) {
  const { tenantId:tenant, ownerUserId:root } = auth.rootScope
  const active = (source:string) =>
    'EXISTS (SELECT 1 FROM platform_users u LEFT JOIN identity_bindings b ON ' +
    "b.tenant_id=u.tenant_id AND b.owner_user_id=u.owner_user_id AND b.user_id=u.user_id AND b.binding_kind='console' " +
    'WHERE u.tenant_id=? AND u.owner_user_id=? AND u.user_id='+source+".owner_user_id AND u.user_role IN ('owner','member') " +
    'AND (b.disabled_ms=0 OR (b.user_id IS NULL AND u.user_id=u.owner_user_id)))'
  const rows = await db.query<{owner_user_id:string;active:number}>(
    'SELECT candidate.owner_user_id, CASE WHEN '+active('candidate')+' THEN 1 ELSE 0 END AS active FROM (' +
    "SELECT DISTINCT owner_user_id FROM sql_exec_runs WHERE tenant_id=? AND execution_state IN ('queued','running')" +
    (separateLog ? ' UNION SELECT owner_user_id FROM usage_projection_outbox WHERE tenant_id=? AND delivered_flag=0' : '') +
    ') candidate', [tenant,root,tenant,...(separateLog ? [tenant] : [])])
  const owners = new Set<string>()
  const settlement = new Set<string>()
  for (const row of rows) {
    (Number(row.active) ? owners : settlement).add(row.owner_user_id)
  }
  // A member's unaddressable notice or imported reminder cannot wake a runtime.
  const due = await db.query<{owner_user_id:string;payload_json:string}>(
    "SELECT owner_user_id,payload_json FROM p3_memory_commitments c WHERE tenant_id=? AND record_state IN ('pending','claimed','executing') AND event_ms<=? AND " + active('c'),
    [tenant,now,tenant,root])
  for (const row of due) {
    if (owners.has(row.owner_user_id)) continue
    try {
      const record = JSON.parse(row.payload_json) as CommitmentRecord
      if (isPlatformReminder(record,auth.agentId,row.owner_user_id) &&
          (record.status === 'pending' || record.leaseUntil !== null && record.leaseUntil < now)) owners.add(row.owner_user_id)
    } catch { /* malformed records are not dispatchable */ }
  }
  // Bound memory even when a backlog contains many approval-only runs.
  let owner = '', run = ''
  for (;;) {
    const page: {owner_user_id:string; run_id:string; run_json:string}[] = await db.query(
      "SELECT owner_user_id,run_id,run_json FROM workflow_runs w WHERE tenant_id=? AND state_code IN ('RUNNING','PAUSED')" +
      ' AND (owner_user_id>? OR (owner_user_id=? AND run_id>?)) AND '+active('w')+' ORDER BY owner_user_id,run_id LIMIT 64',
      [tenant,owner,owner,run,tenant,root])
    for (const row of page) {
      owner = row.owner_user_id
      run = row.run_id
      if (!owners.has(owner)) {
        try { if (workflowNeedsDispatch(JSON.parse(row.run_json) as WorkflowRun,now)) owners.add(owner) }
        catch { /* isolate a malformed snapshot to its owner */ }
      }
    }
    if (page.length < 64) break
  }
  // Only cron triggers are time-driven for non-root members. Webhooks and
  // quota events enter through the primary integration, never this scan.
  const schedules = await db.query<{owner_user_id:string;graph_hash:string;graph_json:string;state_code:string|null;payload_json:string|null}>(
    'SELECT d.owner_user_id,d.graph_hash,d.graph_json,a.state_code,a.payload_json FROM workflow_definitions d ' +
    'LEFT JOIN automation_rules a ON a.tenant_id=d.tenant_id AND a.owner_user_id=d.owner_user_id AND a.record_id=d.workflow_id ' +
    "WHERE d.tenant_id=? AND d.graph_json LIKE ? AND (a.state_code IS NULL OR a.state_code='enabled') AND "+active('d'),
    [tenant,'%"triggerMode":"schedule"%',tenant,root])
  const clocks = new Map<string,Date>()
  for (const row of schedules) {
    const userId = row.owner_user_id
    if (owners.has(userId)) continue
    try {
      const rule = row.state_code ? {state:row.state_code,value:JSON.parse(row.payload_json!)} : undefined
      if (!automationStatus(rule,row.graph_hash).approved) continue
      const graph = JSON.parse(row.graph_json) as WorkflowDefinition['graph']
      const trigger = graph.nodes.find(n => n.kind === 'trigger')
      if (trigger?.triggerMode !== 'schedule' || !trigger.schedule) continue
      let local = clocks.get(userId)
      if (!local) {
        const clock = await readPlatformNotificationPolicy(new ScopedDocuments(db,auth.forUser(userId).scope),now)
        local = new Date(clock.localDate+'T'+clock.localTime+':00Z')
        clocks.set(userId,local)
      }
      if (scheduleMatches(trigger.schedule,local)) owners.add(userId)
    } catch { /* other users' schedules still run */ }
  }
  return { owners, settlement }
}
