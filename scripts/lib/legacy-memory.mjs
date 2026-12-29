import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { block } from './legacy-offline.mjs'

function readOnly(file) {
  if (['-wal', '-shm', '-journal'].some(sidecar => existsSync(file + sidecar))) block('snapshot_has_sqlite_sidecars')
  // Even OPEN_READONLY may create -shm/-wal next to a checkpointed WAL file.
  // Only open the caller's frozen offline copy, never a running database.
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; BEGIN')
    if (Object.values(db.prepare('PRAGMA quick_check').get() ?? {})[0] !== 'ok') block('snapshot_integrity_failed')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
const select = (db, table, order) => db.prepare('SELECT * FROM ' + table + ' ORDER BY ' + order).all()
const jsonOr = (value, fallback) => value == null ? fallback : JSON.parse(value)

export function readLegacyMemory(file, importId, ownerUserId, domain) {
  const db = readOnly(file)
  try {
    const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version)
    if (versions.join(',') !== '1,2,3,4,5,6,7,8') block('unsupported_snapshot_version')
    const targetScopes = new Map()
    function scopeOf(scopeKey, row = {}) {
      const original = domain.parseUnifiedScopeKey(scopeKey)
      if (domain.serializeUnifiedScopeKey(original) !== scopeKey || (original.ownerUserId !== undefined && original.ownerUserId !== ownerUserId)
        || (row.agent_id !== undefined && row.agent_id !== original.agentId)
        || (row.trust_domain !== undefined && row.trust_domain !== original.trustDomain)
        || ((row.scope_kind ?? row.target_scope_kind) !== undefined && (row.scope_kind ?? row.target_scope_kind) !== original.scopeKind)
        || ((row.scope_id ?? row.target_scope_id) !== undefined && (row.scope_id ?? row.target_scope_id) !== original.scopeId)) block('invalid_source_scope')
      const scope = original.trustDomain === 'owner' ? { ...original, ownerUserId } : original
      const targetKey = domain.serializeUnifiedScopeKey(scope)
      if (targetScopes.has(targetKey) && targetScopes.get(targetKey) !== scopeKey) block('scope_mapping_collision')
      targetScopes.set(targetKey, scopeKey)
      return { scope, scopeKey: targetKey }
    }
    const sessions = select(db, 'working_sessions', 'scope_key').map(row => ({
      ...scopeOf(row.scope_key, row), activeSummary: row.active_summary, summaryThroughSeq: row.summary_through_seq,
      lastSeq: row.last_seq, metadataJson: row.metadata_json, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
    }))
    const messages = select(db, 'working_messages', 'scope_key, seq').map(row => ({
      ...scopeOf(row.scope_key, row), id: row.id, seq: row.seq, senderId: row.sender_id, senderName: row.sender_name, role: row.role,
      text: row.text, attachmentsJson: row.attachments_json, platformMessageId: row.platform_message_id, replyToMessageId: row.reply_to_message_id,
      createdAt: row.created_at, recalledAt: row.recalled_at, expiresAt: row.expires_at,
    }))
    const entries = select(db, 'long_term_memories', 'id').map(row => {
      const scoped = scopeOf(row.scope_key, row)
      const provenance = JSON.parse(row.provenance_json)
      const source = scopeOf(provenance.sourceScopeKey, { agent_id: row.agent_id })
      if (source.scopeKey !== scoped.scopeKey) block('cross_scene_provenance')
      return { ...scoped, id: row.id, content: row.content, kind: row.kind, subjectId: row.subject_id, epistemic: row.epistemic,
        portable: row.portable === 1, status: row.status, confidence: row.confidence, importance: row.importance,
        provenance: { ...provenance, sourceScopeKey: source.scopeKey }, supersedesId: row.supersedes_id, tags: JSON.parse(row.tags_json),
        embedding: jsonOr(row.embedding_json, null), embeddingModel: row.embedding_model, createdAt: row.created_at, updatedAt: row.updated_at,
        lastAccessedAt: row.last_accessed_at, expiresAt: row.expires_at, version: row.version }
    })
    const redactions = select(db, 'memory_redactions', 'agent_id, subject_id, scope_key').map(row => ({
      agentId: row.agent_id, subjectId: row.subject_id, scopeKey: row.scope_key === '' ? null : scopeOf(row.scope_key, row).scopeKey,
      disabled: row.disabled === 1, erasedBeforeAt: row.erased_before_at, updatedAt: row.updated_at,
    }))
    let frozenCommitments = 0
    const commitments = select(db, 'unified_commitments', 'id').map(row => {
      const { scope: target, scopeKey: targetScopeKey } = scopeOf(row.target_scope_key, row)
      const unsafe = row.kind === 'deferred_action' || row.risk_tier !== 'L0_READ' || row.status === 'executing'
      const terminal = ['completed', 'failed', 'cancelled', 'unknown'].includes(row.status)
      const freeze = unsafe && !terminal
      if (freeze) frozenCommitments++
      return { id: row.id, agentId: row.agent_id, trustDomain: row.trust_domain, targetScopeKey, target, createdBy: row.created_by,
        executionClass: row.kind === 'deferred_action' ? 'unclassified' : 'reminder', kind: row.kind, riskTier: row.risk_tier,
        title: row.title, payloadJson: row.payload_json, idempotencyKey: row.idempotency_key, scheduleAt: row.schedule_at, cronExpr: row.cron_expr,
        status: freeze ? 'unknown' : row.status, leaseOwner: row.lease_owner, leaseUntil: row.lease_until,
        preDispatchProofSha256: row.pre_dispatch_proof_sha256, resultJson: row.result_json,
        failureReason: freeze ? 'migration_requires_reconciliation' : row.failure_reason,
        attempts: row.attempts, maxAttempts: row.max_attempts, version: row.version + (freeze ? 1 : 0),
        createdAt: row.created_at, updatedAt: row.updated_at }
    })
    const openLoops = select(db, 'open_loops', 'id').map(row => ({
      ...scopeOf(row.scope_key, row), id: row.id, agentId: row.agent_id, trustDomain: row.trust_domain, subjectId: row.subject_id,
      topic: row.topic, contextExcerpt: row.context_excerpt, followUpAfter: row.follow_up_after, expiresAt: row.expires_at, status: row.status,
      sourceMessageId: row.source_message_id, createdAt: row.created_at, updatedAt: row.updated_at,
    }))
    const journals = select(db, 'shiloh_journal_entries', 'agent_id, day_key').map(row => ({
      id: row.id, agentId: row.agent_id, dayKey: row.day_key, entryText: row.entry_text, mood: row.mood,
      sourceSummaryJson: row.source_summary_json, createdAt: row.created_at,
    }))
    const vibes = select(db, 'vibe_feedback_samples', 'id').map(row => ({
      id: row.id, agentId: row.agent_id, personaId: row.persona_id, scopeKind: row.scope_kind, scenarioTag: row.scenario_tag,
      badExample: row.bad_example, preferredExample: row.preferred_example, note: row.note, enabled: row.enabled === 1,
      createdAt: row.created_at, ...(row.source_message_id === null ? {} : { sourceMessageId: row.source_message_id }),
    }))
    const innerStates = select(db, 'shiloh_inner_state', 'agent_id').map(row => ({
      agentId: row.agent_id, currentActivity: row.current_activity, currentThought: row.current_thought, energy: row.energy,
      mood: jsonOr(row.mood_json, null), recentSlices: JSON.parse(row.recent_slices_json), lastWakeAt: row.last_wake_at, nextWakeAt: row.next_wake_at,
      lastOutreachAt: row.last_outreach_at, consecutiveUnansweredOutreach: row.consecutive_unanswered_outreach,
      dailyOutreachDayKey: row.daily_outreach_day_key, dailyOutreachCount: row.daily_outreach_count, dailyWakeCount: row.daily_wake_count,
      deferredThought: row.deferred_thought, updatedAt: row.updated_at,
    }))
    const archive = {
      devices: select(db, 'device_registry', 'device_id').map(({ session_token_hash_hex: _excluded, ...row }) => row),
      ota: select(db, 'device_ota_updates', 'update_id'),
      tasks: select(db, 'cross_device_tasks', 'task_id'),
      leases: select(db, 'device_task_leases', 'id').map(row => ({ ...row, scope_key: scopeOf(row.scope_key).scopeKey })),
      environment: select(db, 'device_env_snapshots', 'device_id, owner_user_id, agent_id, query'),
    }
    for (const rows of Object.values(archive)) {
      if (rows.some(row => row.owner_user_id !== ownerUserId)) block('legacy_device_owner_mismatch')
    }
    const excluded = Object.fromEntries(['qq_message_processing', 'qq_reply_cooldowns', 'qq_legacy_scope_owner', 'owner_turn_requests']
      .map(table => [table, db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count]))
    return {
      snapshot: { importId, sessions, messages, entries, redactions, commitments, openLoops, journals, vibes, innerStates },
      archive, excluded, frozenCommitments, scopeCount: targetScopes.size,
    }
  } finally { db.close() }
}
