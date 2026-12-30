import { WORKSPACE_SQL } from './phase2Workspace.js'
import { ACCOUNT_POOL_SQL } from './phase2AccountPool.js'
import { IDLE_QUOTA_SQL } from './phase2IdleQuota.js'
import { EXPERIENCE_SQL } from './phase2Experience.js'
import { NOTIFICATIONS_SQL } from './phase2Notifications.js'
import { CHANNELS_SQL } from './phase2Channels.js'
import type { DatabaseSync } from 'node:sqlite'
import { GIT_SCHEMA_SQL } from './sqliteGitSchema.js'
import { REVIEW_SCHEMA_SQL } from './sqliteReviewSchema.js'
import { DAG_SCHEMA_SQL } from './sqliteDagSchema.js'
import { CONFIG_SYNC_SCHEMA_SQL } from './sqliteConfigSyncSchema.js'
import { CRON_SCHEMA_SQL } from './sqliteCronSchema.js'
import { QUOTA_SQL } from './sqliteQuotaLedger.js'
import { CLI_NODE_SQL } from '../../../contracts/cliNodeSchema.js'
import { EXTERNAL_SESSION_SQL } from './sqliteExternalSessions.js'
import { ARTIFACT_SCHEMA_SQL } from './sqliteArtifactService.js'
import { EVENT_DELIVERY_SCHEMA_SQL } from './sqliteEventDeliveryStore.js'
import { EXECUTION_SCHEMA_SQL } from './sqliteExecutionStore.js'
import { PLUGIN_SCHEMA_SQL } from './sqlitePluginStorage.js'
import { legacyExecutionClass } from '../../../contracts/modules/storage/domain/commitmentRouting.js'
import { runSqliteTransaction } from './sqliteDatabase.js'
import { backfillSqliteLongTermMemoryIndex } from './sqliteLongTermMemoryStore.js'

export interface SqliteSchemaMigration {
  readonly version: number
  readonly name: string
  readonly sql: string
}

/**
 * Standard relational DDL designed for SQLite today and direct translation
 * to PostgreSQL (TEXT/BIGINT/DOUBLE PRECISION/JSONB + pgvector) or MySQL tomorrow.
 */
export const UNIFIED_SQLITE_MIGRATIONS: readonly SqliteSchemaMigration[] = [
  {
    version: 1,
    name: 'init_three_layer_unified_storage',
    sql: `
      -- Layer 1: Working Memory (cross-device unified session stream + rolling summary)
      CREATE TABLE IF NOT EXISTS working_sessions (
        scope_key TEXT PRIMARY KEY,
        trust_domain TEXT NOT NULL CHECK (trust_domain IN ('owner', 'public')),
        agent_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('owner', 'private', 'group', 'channel', 'device')),
        scope_id TEXT NOT NULL,
        active_summary TEXT NOT NULL DEFAULT '',
        summary_through_seq INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_working_sessions_agent
        ON working_sessions (agent_id, trust_domain, updated_at);

      CREATE TABLE IF NOT EXISTS working_messages (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL REFERENCES working_sessions(scope_key) ON DELETE CASCADE,
        trust_domain TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
        text TEXT NOT NULL,
        attachments_json TEXT,
        platform_message_id TEXT,
        reply_to_message_id TEXT,
        created_at INTEGER NOT NULL,
        recalled_at INTEGER,
        expires_at INTEGER,
        UNIQUE (scope_key, seq)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_working_messages_platform_id
        ON working_messages (scope_key, platform_message_id)
        WHERE platform_message_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_working_messages_scope_seq
        ON working_messages (scope_key, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_working_messages_sender
        ON working_messages (agent_id, sender_id, scope_key);

      CREATE INDEX IF NOT EXISTS idx_working_messages_expires
        ON working_messages (expires_at)
        WHERE expires_at IS NOT NULL;

      -- Layer 2: Unified Long-Term Memory (facts, knowledge, episodes, semantic chunks, provenance, redactions)
      CREATE TABLE IF NOT EXISTS long_term_memories (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        trust_domain TEXT NOT NULL CHECK (trust_domain IN ('owner', 'public')),
        agent_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('owner', 'private', 'group', 'channel', 'device')),
        scope_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject_id TEXT,
        content TEXT NOT NULL,
        epistemic TEXT NOT NULL CHECK (epistemic IN ('reported', 'observed', 'inferred', 'confirmed')),
        portable INTEGER NOT NULL DEFAULT 0 CHECK (portable IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived', 'redacted')),
        confidence REAL NOT NULL DEFAULT 0.8,
        importance REAL NOT NULL DEFAULT 0.5,
        provenance_json TEXT NOT NULL,
        supersedes_id TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        embedding_json TEXT,
        embedding_model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER,
        expires_at INTEGER,
        version INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_ltm_agent_scope_status
        ON long_term_memories (agent_id, scope_key, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_ltm_agent_subject
        ON long_term_memories (agent_id, subject_id, status)
        WHERE subject_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_ltm_portable
        ON long_term_memories (agent_id, trust_domain, portable, status)
        WHERE portable = 1;

      CREATE TABLE IF NOT EXISTS memory_redactions (
        agent_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '',
        disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
        erased_before_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, subject_id, scope_key)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_redactions_agent_subject
        ON memory_redactions (agent_id, subject_id);

      -- Layer 3: Unified Commitments & Deferred Tasks (cross-scope, two-phase lease + unknown safety + risk tiers)
      CREATE TABLE IF NOT EXISTS unified_commitments (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        trust_domain TEXT NOT NULL CHECK (trust_domain IN ('owner', 'public')),
        target_scope_key TEXT NOT NULL,
        target_scope_kind TEXT NOT NULL CHECK (target_scope_kind IN ('owner', 'private', 'group', 'channel', 'device')),
        target_scope_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('reminder', 'delegated_note', 'deferred_action', 'recurring_task')),
        risk_tier TEXT NOT NULL CHECK (risk_tier IN ('L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED')),
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT,
        schedule_at INTEGER NOT NULL,
        cron_expr TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'awaiting_approval', 'claimed', 'executing', 'completed', 'failed', 'unknown', 'cancelled')),
        lease_owner TEXT,
        lease_until INTEGER,
        pre_dispatch_proof_sha256 TEXT,
        result_json TEXT,
        failure_reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_commitments_idempotency
        ON unified_commitments (agent_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_commitments_due
        ON unified_commitments (status, schedule_at)
        WHERE status = 'pending';

      CREATE INDEX IF NOT EXISTS idx_commitments_lease
        ON unified_commitments (status, lease_until)
        WHERE status IN ('claimed', 'executing');

      CREATE INDEX IF NOT EXISTS idx_commitments_creator
        ON unified_commitments (agent_id, created_by, target_scope_key);
    `,
  },
  {
    version: 2,
    name: 'phase6b_device_registry_ota_and_tasks',
    sql: `
      CREATE TABLE IF NOT EXISTS device_registry (
        device_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        session_token_hash_hex TEXT NOT NULL,
        version TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_device_registry_owner_revoked
        ON device_registry (owner_user_id, revoked_at);

      CREATE TABLE IF NOT EXISTS device_ota_updates (
        update_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        from_version TEXT NOT NULL,
        target_version TEXT NOT NULL,
        release_id TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_device_ota_updates_owner_updated
        ON device_ota_updates (owner_user_id, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_device_ota_updates_device_updated
        ON device_ota_updates (device_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS cross_device_tasks (
        task_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        source_device_id TEXT NOT NULL,
        target_device_id TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        status TEXT NOT NULL,
        result_summary TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cross_device_tasks_owner_updated
        ON cross_device_tasks (owner_user_id, updated_at DESC);
    `,
  },
  {
    version: 3,
    name: 'long_term_memories_fts5',
    sql: `
      ALTER TABLE long_term_memories ADD COLUMN search_token_count INTEGER;
      CREATE VIRTUAL TABLE IF NOT EXISTS long_term_memories_fts
        USING fts5(entry_id UNINDEXED, tokens, tokenize='unicode61');
    `,
  },
  {
    version: 4,
    name: 'qq_message_processing',
    sql: `
      CREATE TABLE qq_message_processing (
        message_key TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('processing', 'no_reply', 'sent', 'failed', 'unknown')),
        reply_message_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE qq_reply_cooldowns (
        scope_key TEXT NOT NULL,
        account_id TEXT NOT NULL,
        replied_at INTEGER NOT NULL,
        PRIMARY KEY (scope_key, account_id)
      );
      CREATE TABLE qq_legacy_scope_owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT,
        agent_id TEXT
      );
    `,
  },
  {
    version: 5,
    name: 'owner_turn_requests',
    sql: `
      CREATE TABLE owner_turn_requests (
        request_key TEXT PRIMARY KEY,
        input_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('processing', 'completed', 'retryable', 'unknown')),
        user_id TEXT,
        assistant_id TEXT,
        approval_ids_json TEXT,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 6,
    name: 'living_memory_open_loops_journal_vibe',
    sql: `
      CREATE TABLE IF NOT EXISTS vibe_feedback_samples (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        persona_id TEXT NOT NULL DEFAULT 'default',
        scope_kind TEXT NOT NULL DEFAULT 'any' CHECK (scope_kind IN ('any', 'owner', 'private', 'group', 'device')),
        scenario_tag TEXT NOT NULL DEFAULT '',
        bad_example TEXT NOT NULL DEFAULT '',
        preferred_example TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vibe_samples_lookup
        ON vibe_feedback_samples (agent_id, persona_id, enabled, created_at DESC);
    `,
  },
  {
    version: 7,
    name: 'shiloh_inner_state',
    sql: `
      CREATE TABLE IF NOT EXISTS shiloh_inner_state (
        agent_id TEXT PRIMARY KEY NOT NULL,
        current_activity TEXT NOT NULL,
        current_thought TEXT NOT NULL,
        energy REAL NOT NULL CHECK (energy >= 0 AND energy <= 100),
        mood_json TEXT,
        recent_slices_json TEXT NOT NULL,
        last_wake_at INTEGER,
        next_wake_at INTEGER,
        last_outreach_at INTEGER,
        consecutive_unanswered_outreach INTEGER NOT NULL CHECK (consecutive_unanswered_outreach >= 0),
        daily_outreach_day_key TEXT NOT NULL,
        daily_outreach_count INTEGER NOT NULL CHECK (daily_outreach_count >= 0),
        daily_wake_count INTEGER NOT NULL CHECK (daily_wake_count >= 0),
        deferred_thought TEXT,
        updated_at INTEGER NOT NULL
      );
      ALTER TABLE vibe_feedback_samples ADD COLUMN source_message_id TEXT;
    `,
  },
  {
    version: 8,
    name: 'device_task_leases_and_env_snapshots',
    sql: `
      CREATE TABLE device_task_leases (
        id TEXT PRIMARY KEY NOT NULL,
        scope_key TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        task_id TEXT,
        device_id TEXT NOT NULL,
        working_dir TEXT NOT NULL,
        allowed_tool_kinds_json TEXT NOT NULL,
        constraints_json TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
        revoked_at INTEGER
      );
      CREATE INDEX idx_device_task_leases_scope
        ON device_task_leases (owner_user_id, scope_key, task_id, expires_at) WHERE revoked_at IS NULL;
      CREATE INDEX idx_device_task_leases_device
        ON device_task_leases (device_id) WHERE revoked_at IS NULL;

      CREATE TABLE device_env_snapshots (
        device_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        query TEXT NOT NULL,
        candidates_json TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, owner_user_id, agent_id, query)
      );
    `,
  },
  {
    version: 9,
    name: 'commitment_execution_routes_and_lease_fences',
    sql: `
      ALTER TABLE unified_commitments ADD COLUMN execution_class TEXT NOT NULL DEFAULT 'unclassified'
        CHECK (execution_class IN ('reminder','approval_deferred_action','event_deferred_action','device_deferred_action','unclassified'));
      UPDATE unified_commitments SET execution_class = 'reminder' WHERE kind <> 'deferred_action';
      CREATE INDEX idx_commitments_route ON unified_commitments(execution_class, agent_id, schedule_at)
        WHERE status = 'pending';
      CREATE TABLE commitment_reconciliations (
        commitment_id TEXT NOT NULL REFERENCES unified_commitments(id), version INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('manual','receipt')), actor_id TEXT NOT NULL,
        evidence_sha256 TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed')),
        created_at INTEGER NOT NULL, PRIMARY KEY(commitment_id, version)
      );
      ALTER TABLE device_task_leases ADD COLUMN parent_task_id TEXT;
      ALTER TABLE device_task_leases ADD COLUMN execution_subject TEXT;
      ALTER TABLE device_task_leases ADD COLUMN workspace_id TEXT;
      ALTER TABLE device_task_leases ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 1 CHECK (lease_generation >= 1);
      CREATE INDEX idx_lease_parent ON device_task_leases(owner_user_id,scope_key,parent_task_id,task_id,device_id);
    `,
  },
  {
    version: 10,
    name: 'memory_scope_boundaries_and_deletion_generations',
    sql: `
      CREATE TABLE platform_host (
        slot INTEGER PRIMARY KEY CHECK(slot = 1),
        tenant_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        scoped_owner INTEGER NOT NULL CHECK(scoped_owner IN (0,1)),
        lease_id TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE memory_deletion_generations (
        agent_id TEXT PRIMARY KEY NOT NULL,
        deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0)
      );
      CREATE TRIGGER advance_memory_generation_on_rule_insert AFTER INSERT ON memory_redactions
      BEGIN
        INSERT INTO memory_deletion_generations (agent_id, deletion_generation) VALUES (NEW.agent_id, 1)
        ON CONFLICT(agent_id) DO UPDATE SET deletion_generation = deletion_generation + 1;
      END;
      CREATE TRIGGER advance_memory_generation_on_rule_update AFTER UPDATE ON memory_redactions
      BEGIN
        INSERT INTO memory_deletion_generations (agent_id, deletion_generation) VALUES (NEW.agent_id, 1)
        ON CONFLICT(agent_id) DO UPDATE SET deletion_generation = deletion_generation + 1;
      END;
      -- Keep the original scene and remove historic cross-scene eligibility.
      UPDATE long_term_memories SET portable = 0, version = version + 1
      WHERE trust_domain = 'public' AND portable = 1;
    `,
  },
  {
    version: 11,
    name: 'execution_authority_event_delivery_artifact_and_plugin_storage',
    sql: EXECUTION_SCHEMA_SQL + EVENT_DELIVERY_SCHEMA_SQL + ARTIFACT_SCHEMA_SQL + PLUGIN_SCHEMA_SQL,
  },
  {
    version: 12,
    name: 'host_plugin_audit',
    sql: `
      CREATE TABLE plugin_audit (
        seq INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL, phase TEXT NOT NULL, code TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX plugin_audit_host ON plugin_audit(tenant_id, owner_user_id, seq);
    `,
  },
  {
    version: 13,
    name: 'device_enrollment',
    sql: `
      CREATE TABLE hub_self_nodes (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, device_id TEXT NOT NULL UNIQUE,
        environment TEXT NOT NULL CHECK(environment IN ('container','process')), started_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id, owner_user_id)
      ) STRICT;
      CREATE TABLE device_invitations (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        secret_hash TEXT, kind TEXT NOT NULL CHECK(kind IN ('Desktop','HostAgent')),
        preauthorized INTEGER NOT NULL CHECK(preauthorized IN (0,1)), created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, claimed_at INTEGER
      ) STRICT;
      CREATE TABLE enrolled_devices (
        device_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        invitation_id TEXT NOT NULL UNIQUE REFERENCES device_invitations(id), token_hash TEXT UNIQUE,
        platform TEXT NOT NULL, name TEXT NOT NULL, verification_code TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending','approved','revoked','expired','denied')),
        created_at INTEGER NOT NULL, decided_at INTEGER
      ) STRICT;
      CREATE INDEX enrollment_scope ON enrolled_devices(tenant_id,owner_user_id,status);
    `,
  },
  {
    version: 14,
    name: 'external_session_jobs',
    sql: EXTERNAL_SESSION_SQL + CLI_NODE_SQL + `
      CREATE TABLE job_intents (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, task_id TEXT NOT NULL,
        request_json TEXT NOT NULL, generation INTEGER NOT NULL, profile_digest TEXT NOT NULL,
        PRIMARY KEY(tenant_id, owner_user_id, task_id),
        FOREIGN KEY(tenant_id,owner_user_id,task_id) REFERENCES execution_tasks
      ) STRICT;
      CREATE TABLE session_cursors (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, stream TEXT NOT NULL,
        epoch INTEGER NOT NULL, offset INTEGER NOT NULL, fingerprint TEXT NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,stream)
      ) STRICT;
      CREATE TABLE writer_locks (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, domain TEXT NOT NULL CHECK(domain IN ('session','worktree','refs')),
        resource TEXT NOT NULL, execution_id TEXT NOT NULL, acquired_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,domain,resource)
      ) STRICT;
      CREATE TABLE execution_reasons (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, execution_id TEXT NOT NULL, reason TEXT NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,execution_id)
      ) STRICT;
    `,
  },
  {
    version: 15,
    name: 'quota_governance',
    sql: QUOTA_SQL + `
      CREATE TRIGGER quota_execution_transition AFTER UPDATE OF status ON executions
      WHEN NEW.status IN ('failed','succeeded','unknown','cancelled') AND OLD.status <> NEW.status
      BEGIN
        UPDATE quota_executions SET
          state=CASE WHEN NEW.status='cancelled' AND OLD.status='queued' THEN 'released'
                     WHEN NEW.status IN ('unknown','cancelled') THEN 'unknown' ELSE 'estimated' END,
          settled_units=CASE WHEN NEW.status IN ('succeeded','failed') THEN reserved_units ELSE NULL END
        WHERE tenant_id=NEW.tenant_id AND owner_user_id=NEW.owner_user_id AND execution_id=NEW.execution_id
          AND state IN ('reserved','unknown');
      END;
      CREATE TABLE device_profile_reports (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, device_id TEXT NOT NULL,
        version TEXT NOT NULL, process_state TEXT NOT NULL, config_state TEXT NOT NULL, received_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,device_id)
      ) STRICT;
      CREATE TABLE cli_capabilities (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, device_id TEXT NOT NULL, provider TEXT NOT NULL,
        version TEXT NOT NULL, capability TEXT NOT NULL, support TEXT NOT NULL, evidence TEXT NOT NULL, verified_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,device_id,provider,version,capability)
      ) STRICT;
    `,
  },
  {
    version: 16,
    name: 'ephemeral_owner_cleanup',
    sql: `
      CREATE TABLE ephemeral_owner_cleanup (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, agent_id TEXT NOT NULL, principal_id TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0, cleaned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(tenant_id,owner_user_id,agent_id,principal_id)
      ) STRICT;
      CREATE TRIGGER ephemeral_erasure_insert AFTER INSERT ON memory_redactions WHEN NEW.scope_key=''
      BEGIN
        UPDATE ephemeral_owner_cleanup SET generation=generation+1
        WHERE agent_id=NEW.agent_id AND (principal_id=NEW.subject_id OR owner_user_id=NEW.subject_id);
      END;
      CREATE TRIGGER ephemeral_erasure_update AFTER UPDATE ON memory_redactions WHEN NEW.scope_key=''
      BEGIN
        UPDATE ephemeral_owner_cleanup SET generation=generation+1
        WHERE agent_id=NEW.agent_id AND (principal_id=NEW.subject_id OR owner_user_id=NEW.subject_id);
      END;
    `,
  },
  {
    version: 17,
    name: 'task_branches_and_review',
    sql: DAG_SCHEMA_SQL + REVIEW_SCHEMA_SQL + GIT_SCHEMA_SQL + `
      CREATE TABLE review_authority (
        tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, principal_id TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id,owner_id,agent_id)
      ) STRICT;
    `,
  },
  {
    version: 18,
    name: 'automation_authority',
    sql: CRON_SCHEMA_SQL + CONFIG_SYNC_SCHEMA_SQL + `
      CREATE TABLE repair_grants (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, task_id TEXT NOT NULL,
        plan_id TEXT NOT NULL, authority_hash TEXT NOT NULL, approved_by TEXT, closed TEXT,
        PRIMARY KEY (tenant_id,owner_user_id,task_id),
        FOREIGN KEY (tenant_id,owner_user_id,task_id) REFERENCES execution_tasks
      ) STRICT;
      CREATE TABLE repair_attempts (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, execution_id TEXT NOT NULL,
        revision TEXT, failure_digest TEXT, patch_digest TEXT, artifact_id TEXT,
        PRIMARY KEY (tenant_id,owner_user_id,execution_id),
        FOREIGN KEY (tenant_id,owner_user_id,execution_id) REFERENCES executions
      ) STRICT;
      CREATE TABLE gate_observations (
        tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,gate_hash TEXT NOT NULL,
        checked_at INTEGER NOT NULL,verdict TEXT NOT NULL,evidence_sha256 TEXT NOT NULL,
        PRIMARY KEY (tenant_id,owner_user_id,gate_hash)
      ) STRICT;
      CREATE TABLE automation_rules (
        tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,agent_id TEXT NOT NULL,rule_id TEXT NOT NULL,
        version TEXT NOT NULL,approved_at INTEGER NOT NULL,approved_by TEXT NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,agent_id,rule_id)
      ) STRICT;
      CREATE TABLE automation_deliveries (
        tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,rule_id TEXT NOT NULL,
        delivery_hash TEXT NOT NULL,body_hash TEXT NOT NULL,version TEXT NOT NULL,task_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,request TEXT,result TEXT NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,rule_id,delivery_hash),
        UNIQUE(tenant_id,owner_user_id,rule_id,body_hash),
        FOREIGN KEY(tenant_id,owner_user_id,task_id) REFERENCES execution_tasks
      ) STRICT;
      CREATE INDEX automation_task ON automation_deliveries(tenant_id,owner_user_id,task_id);
      CREATE TABLE automation_expected_events (
        tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,repository_id TEXT NOT NULL,target_ref TEXT NOT NULL,
        sha TEXT NOT NULL,task_id TEXT NOT NULL,
        PRIMARY KEY(tenant_id,owner_user_id,repository_id,target_ref,sha),
        FOREIGN KEY(tenant_id,owner_user_id,task_id) REFERENCES execution_tasks
      ) STRICT;
    `,
  },
  {
    version: 19,
    name: 'pinned_ssh_nodes',
    sql: `
      CREATE TABLE ssh_nodes (
        device_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        agent_id TEXT NOT NULL, principal_id TEXT NOT NULL, name TEXT NOT NULL,
        fingerprint TEXT NOT NULL, binding TEXT NOT NULL UNIQUE, invitation_id TEXT UNIQUE,
        state TEXT NOT NULL CHECK (state IN ('active','erasing','retired')), created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE ssh_operations (
        task_id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES ssh_nodes(device_id),
        operation TEXT NOT NULL, approval_id TEXT NOT NULL UNIQUE, path TEXT, digest TEXT, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE ssh_audit (
        device_id TEXT NOT NULL, actor_hash TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 20,
    name: 'direct_transfers',
    sql: `
      CREATE TABLE direct_devices (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, device_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, endpoints TEXT NOT NULL, last_seen INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, owner_user_id, device_id),
        UNIQUE(tenant_id,owner_user_id,fingerprint)
      ) STRICT;
      CREATE TABLE direct_transfers (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, transfer_id TEXT NOT NULL,
        sender TEXT NOT NULL, recipient TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('probe','file')),
        size INTEGER NOT NULL, sha256 TEXT NOT NULL, ticket_hash TEXT, from_pin TEXT, to_pin TEXT,
        status TEXT NOT NULL CHECK(status IN ('issued','streaming','relay','relayed','sealed','delivered','revoked')),
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, object_id TEXT UNIQUE, received_at INTEGER,
        PRIMARY KEY (tenant_id, owner_user_id, transfer_id)
      ) STRICT;
      CREATE INDEX direct_transfer_expiry ON direct_transfers(expires_at);
    `,
  },
  { version: 21, name: 'phase2_workspace', sql: WORKSPACE_SQL },
  { version: 22, name: 'phase2_accountpool', sql: ACCOUNT_POOL_SQL },
  { version: 23, name: 'phase2_idlequota', sql: IDLE_QUOTA_SQL },
  { version: 24, name: 'phase2_experience', sql: EXPERIENCE_SQL },
  { version: 25, name: 'phase2_notifications', sql: NOTIFICATIONS_SQL },
  { version: 26, name: 'phase2_channels', sql: CHANNELS_SQL },
  {
    version: 27,
    name: 'drop_shiloh_journal_entries',
    sql: `
      DROP INDEX IF EXISTS idx_journal_agent_day;
      DROP TABLE IF EXISTS shiloh_journal_entries;
    `,
  },
  {
    version: 28,
    name: 'drop_shiloh_open_loops',
    sql: `
      DROP INDEX IF EXISTS idx_open_loops_due;
      DROP INDEX IF EXISTS idx_open_loops_expires;
      DROP TABLE IF EXISTS open_loops;
    `,
  },
  {
    version: 29,
    name: 'qq_group_governance',
    sql: `
      CREATE TABLE qq_governance_audit (
        id INTEGER PRIMARY KEY, binding_key TEXT NOT NULL, group_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, event_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX qq_audit_group ON qq_governance_audit(binding_key, group_id, occurred_at DESC);
      CREATE INDEX qq_audit_recent ON qq_governance_audit(binding_key, occurred_at DESC);
      CREATE INDEX qq_audit_expiry ON qq_governance_audit(occurred_at);
      CREATE TABLE qq_pending_challenges (
        binding_key TEXT NOT NULL, group_id TEXT NOT NULL, user_id TEXT NOT NULL,
        challenge_id TEXT NOT NULL, expires_at INTEGER NOT NULL, challenge_json TEXT NOT NULL,
        PRIMARY KEY(binding_key, group_id, user_id)
      ) STRICT;
      CREATE INDEX qq_challenge_expiry ON qq_pending_challenges(expires_at);
    `,
  },
  {
    version: 30,
    name: 'reliable_owner_delivery',
    sql: `
      ALTER TABLE unified_commitments ADD COLUMN occurrence_at INTEGER;
      CREATE INDEX commitment_retention ON unified_commitments(status, updated_at);
      CREATE TABLE commitment_retired_keys (
        key_hash TEXT PRIMARY KEY, retired_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE notification_attempts (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
        destination TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('sending','sent','failed','unknown')),
        attempts INTEGER NOT NULL, retry_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, owner_user_id, delivery_id, destination)
      ) STRICT;
      CREATE INDEX notification_attempts_expiry ON notification_attempts(updated_at);
    `,
  },
]

function migrateDeferredActions(db: DatabaseSync, now: number): void {
  const rows = db.prepare(`
    SELECT id, updated_at AS updatedAt, status, kind, title, payload_json AS payloadJson, created_by AS createdBy, result_json AS resultJson,
           risk_tier AS riskTier, trust_domain AS trustDomain, agent_id AS agentId, idempotency_key AS idempotencyKey
    FROM unified_commitments WHERE kind = 'deferred_action'
  `).all() as unknown as (Parameters<typeof legacyExecutionClass>[0] & { id: string; updatedAt: number; status: string; resultJson: string | null })[]
  const update = db.prepare(`
    UPDATE unified_commitments SET execution_class = ?, status = ?, lease_owner = NULL, lease_until = NULL,
      failure_reason = COALESCE(?,failure_reason), version = version + 1, updated_at = ? WHERE id = ?
  `)
  for (const row of rows) {
    const route = legacyExecutionClass(row)
    if (row.status === 'unknown') {
      db.prepare("UPDATE unified_commitments SET execution_class = ?, lease_owner = NULL, lease_until = NULL WHERE id = ?")
        .run(route, row.id)
      continue
    }
    let status = row.status
    if (route === 'unclassified' && status !== 'cancelled' && status !== 'failed') {
      status = 'unknown'
    } else if (status === 'completed' && route === 'approval_deferred_action') {
      // The old scheduler wrote a delivery report, never a successful tool receipt.
      try { if (JSON.parse(row.resultJson ?? 'null')?.status !== 'succeeded') status = 'unknown' }
      catch { status = 'unknown' }
    } else if (!['completed', 'cancelled', 'failed', 'unknown'].includes(status)) {
      if (route === 'unclassified' || status === 'executing') status = 'unknown'
      else if (route === 'approval_deferred_action') status = 'awaiting_approval'
      else if (status === 'claimed') status = 'pending'
    }
    update.run(route, status, status === 'unknown' && row.status !== status ? 'migration_verification_required' : null,
      status === row.status ? row.updatedAt : now, row.id)
  }
}

export function applyUnifiedSqliteMigrations(db: DatabaseSync, now = Date.now()): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `)
  const applied = new Set<number>(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(row => row.version),
  )
  const findMigration = db.prepare('SELECT version FROM schema_migrations WHERE version = ?')
  let currentVersion = applied.size ? Math.max(...applied) : 0
  for (const migration of UNIFIED_SQLITE_MIGRATIONS) {
    if (applied.has(migration.version)) continue
    runSqliteTransaction(db, () => {
      // Another connection may have applied this migration before we acquired the write lock.
      if (findMigration.get(migration.version)) return
      db.exec(migration.sql)
      if (migration.version === 3) backfillSqliteLongTermMemoryIndex(db)
      if (migration.version === 9) migrateDeferredActions(db, now)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        now,
      )
    })
    currentVersion = Math.max(currentVersion, migration.version)
  }
  return currentVersion
}

export function getUnifiedSqliteSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version: number } | undefined
  return Number(row?.version ?? 0)
}
