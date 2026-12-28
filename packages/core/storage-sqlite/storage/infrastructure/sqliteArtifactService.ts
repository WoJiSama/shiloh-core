import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import {
  ARTIFACT_MAX_PAGE_CHARACTERS,
  type ArtifactAuthorization, type ArtifactBinding, type ArtifactMetadata, type ArtifactService,
} from '../../../contracts/artifact.js'
import type { ExecutionRecord } from '../../../contracts/execution.js'
import { detectInternalStatusLeaks } from '../../../../plugin-sdk/modules/conversation/domain/internalStatusLeak.js'
import { parseUnifiedScopeKey, serializeUnifiedScopeKey } from '../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { runSqliteTransaction } from './sqliteDatabase.js'
import { createExecutionStore } from './sqliteExecutionStore.js'

export const ARTIFACT_SCHEMA_SQL = `
  CREATE TABLE execution_artifacts (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('device', 'tool', 'manual', 'read_only')),
    content_text TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    revoked_at INTEGER,
    backup_policy TEXT NOT NULL DEFAULT 'exclude' CHECK (backup_policy IN ('exclude', 'include')),
    PRIMARY KEY (tenant_id, owner_user_id, artifact_id),
    FOREIGN KEY (tenant_id, owner_user_id, task_id) REFERENCES execution_tasks (tenant_id, owner_user_id, task_id),
    FOREIGN KEY (tenant_id, owner_user_id, execution_id) REFERENCES executions (tenant_id, owner_user_id, execution_id)
  ) STRICT;

  CREATE INDEX execution_artifacts_execution ON execution_artifacts (tenant_id, owner_user_id, execution_id);
  CREATE INDEX execution_artifacts_subject ON execution_artifacts (agent_id, owner_user_id, scope_key);
`

const bindingSql = `tenant_id = ? AND owner_user_id = ? AND agent_id = ? AND principal_id = ?
  AND task_id = ? AND execution_id = ? AND scope_key = ? AND artifact_id = ?`
const metadataSql = `tenant_id AS tenantId, owner_user_id AS ownerUserId, agent_id AS agentId,
  principal_id AS principalId, task_id AS taskId, execution_id AS executionId, scope_key AS scopeKey,
  artifact_id AS artifactId, source, content_sha256 AS contentSha256, created_at AS createdAt,
  expires_at AS expiresAt, revoked_at AS revokedAt, backup_policy AS backupPolicy`
const maxArtifactBytes = 64 * 1024
const redacted = '[REDACTED]'

export interface SqliteArtifactServiceOptions {
  readonly authorize?: (request: ArtifactAuthorization) => boolean
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}

function validId(value: string): boolean {
  return typeof value === 'string' && /^[^\p{Cc}\p{Cf}]{1,160}$/u.test(value) && value.trim() === value
}

function bindings(input: ArtifactBinding): string[] {
  return [
    input.tenantId, input.ownerUserId, input.agentId, input.principalId,
    input.taskId, input.executionId, input.scopeKey, input.artifactId,
  ]
}

function redactCredentialSpans(text: string): string {
  const credentialSpans = detectInternalStatusLeaks(text).filter(span => span.kinds.includes('credential'))
  let cursor = 0
  let output = ''
  for (const span of credentialSpans) {
    output += text.slice(cursor, span.start) + redacted
    cursor = span.end
  }
  return output + text.slice(cursor)
}

function hostAllows(text: string, allowsText: SqliteArtifactServiceOptions['allowsText']): boolean {
  try {
    return allowsText === undefined || allowsText(text) === true
  } catch {
    return false
  }
}

function screenedArtifactText(text: string, allowsText: SqliteArtifactServiceOptions['allowsText']): string {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxArtifactBytes) {
    throw new Error('Artifact text exceeds the supported size')
  }
  const clean = redactCredentialSpans(Buffer.from(text, 'utf8').toString('utf8')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, redacted)
    .replace(/\bAuthorization\s*:\s*[^\n]+/giu, redacted))
  if (Buffer.byteLength(clean, 'utf8') > maxArtifactBytes) throw new Error('Artifact text exceeds the supported size')
  return hostAllows(text, allowsText) && hostAllows(clean, allowsText) ? clean : redacted
}

function validBinding(input: ArtifactBinding): boolean {
  if (![input.tenantId, input.ownerUserId, input.agentId, input.principalId,
    input.taskId, input.executionId, input.artifactId].every(validId) ||
      typeof input.scopeKey !== 'string' || input.scopeKey.length > 6000) return false
  try {
    const scope = parseUnifiedScopeKey(input.scopeKey)
    return serializeUnifiedScopeKey(scope) === input.scopeKey && scope.trustDomain === 'owner' &&
      scope.agentId === input.agentId && (scope.ownerUserId === undefined || scope.ownerUserId === input.ownerUserId)
  } catch {
    return false
  }
}

export function createSqliteArtifactService(db: DatabaseSync, options: SqliteArtifactServiceOptions = {}): ArtifactService {
  const executionStore = createExecutionStore(db)
  const now = options.now ?? Date.now

  function executionFor(input: ArtifactBinding): ExecutionRecord | null {
    if (!validBinding(input)) return null
    const current = executionStore.getExecution(input)
    if (!current || current.agentId !== input.agentId || current.principalId !== input.principalId ||
        current.taskId !== input.taskId || current.status === 'queued' || current.status === 'cancelled') return null
    return current
  }

  function authorize(artifact: ArtifactMetadata, execution: ExecutionRecord, dimension: ArtifactAuthorization['dimension']): boolean {
    try {
      return options.authorize?.({ artifact: Object.freeze({ ...artifact }), execution: Object.freeze({ ...execution }), dimension }) === true
    } catch {
      return false
    }
  }

  function checkedTime(): number {
    const time = now()
    if (!Number.isSafeInteger(time) || time < 0) throw new Error('Invalid artifact clock')
    return time
  }

  return {
    put(input) {
      return runSqliteTransaction(db, () => {
        const execution = executionFor(input)
        const task = execution && executionStore.getTask(execution)
        if (!execution || !task || task.cancelledAt !== null) throw new Error('Artifact access denied')
        const time = checkedTime()
        const backupPolicy = input.backupPolicy ?? 'exclude'
        if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= time ||
            !['device', 'tool', 'manual', 'read_only'].includes(input.source) ||
            !['exclude', 'include'].includes(backupPolicy) || redactCredentialSpans(input.artifactId) !== input.artifactId ||
            !hostAllows(input.artifactId, options.allowsText)) throw new Error('Invalid artifact metadata')
        const content = screenedArtifactText(input.text, options.allowsText)
        const artifact: ArtifactMetadata = {
          tenantId: input.tenantId, ownerUserId: input.ownerUserId, agentId: input.agentId, principalId: input.principalId,
          taskId: input.taskId, executionId: input.executionId, scopeKey: input.scopeKey, artifactId: input.artifactId,
          source: input.source, contentSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
          backupPolicy, createdAt: time, expiresAt: input.expiresAt, revokedAt: null,
        }
        if (!authorize(artifact, execution, 'write') ||
            (backupPolicy === 'include' && !authorize(artifact, execution, 'backup'))) throw new Error('Artifact access denied')
        db.prepare(`INSERT INTO execution_artifacts (
          tenant_id, owner_user_id, agent_id, principal_id, task_id, execution_id, scope_key, artifact_id,
          source, content_text, content_sha256, created_at, expires_at, backup_policy
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(...bindings(artifact), artifact.source, content, artifact.contentSha256, time, artifact.expiresAt, backupPolicy)
        return artifact
      })
    },

    read(input) {
      if (input.purpose !== 'read' && input.purpose !== 'send_to_model') return null
      const offset = input.offset ?? 0
      const limit = input.limit ?? 512
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) ||
          limit < 1 || limit > ARTIFACT_MAX_PAGE_CHARACTERS) return null
      return runSqliteTransaction(db, () => {
        const execution = executionFor(input)
        const task = execution && executionStore.getTask(execution)
        if (!execution || !task || task.cancelledAt !== null) return null
        const time = checkedTime()
        const artifact = db.prepare(`SELECT ${metadataSql} FROM execution_artifacts
          WHERE ${bindingSql} AND revoked_at IS NULL AND created_at <= ? AND expires_at > ?`)
          .get(...bindings(input), time, time) as ArtifactMetadata | undefined
        if (!artifact || !authorize(artifact, execution, 'read') ||
            (input.purpose === 'send_to_model' && !authorize(artifact, execution, 'send_to_model'))) return null
        const content = db.prepare(`SELECT content_text AS text FROM execution_artifacts WHERE ${bindingSql}`)
          .get(...bindings(input))?.text
        if (typeof content !== 'string' || !hostAllows(content, options.allowsText) ||
            !hostAllows(artifact.artifactId, options.allowsText)) return null
        const characters = Array.from(content)
        if (offset > characters.length) return null
        const end = offset + limit
        return {
          artifact, trust: 'untrusted', text: characters.slice(offset, end).join(''),
          nextOffset: end < characters.length ? end : null,
        }
      }, 'deferred')
    },

    revoke(input) {
      return runSqliteTransaction(db, () => {
        const execution = executionFor(input)
        if (!execution) return false
        const artifact = db.prepare(`SELECT ${metadataSql} FROM execution_artifacts
          WHERE ${bindingSql} AND revoked_at IS NULL`).get(...bindings(input)) as ArtifactMetadata | undefined
        if (!artifact || !authorize(artifact, execution, 'revoke')) return false
        return Boolean(db.prepare(`UPDATE execution_artifacts SET revoked_at = ?, content_text = ''
          WHERE ${bindingSql} AND revoked_at IS NULL`).run(checkedTime(), ...bindings(input)).changes)
      })
    },
  }
}
