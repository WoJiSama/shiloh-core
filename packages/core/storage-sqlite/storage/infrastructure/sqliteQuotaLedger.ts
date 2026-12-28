import type { DatabaseSync } from 'node:sqlite'

export interface QuotaKey {
  readonly provider: string
  readonly quotaSubjectId: string
  readonly modelGroup: string
  readonly windowKind: string
  readonly windowIdentity: string
}

export interface QuotaReport {
  readonly limit?: number
  readonly officialUsed?: number
  readonly upstreamNow?: number
  readonly resetAt?: number
  readonly cooldownUntil?: number
  readonly semantics?: 'cumulative' | 'rolling' | 'unknown'
  readonly corrected?: boolean
  readonly coveredExecutionIds?: readonly string[]
}

export interface QuotaSnapshot {
  readonly limit: number | null
  readonly officialUsed: number | null
  readonly observedUsed: number
  readonly estimatedUsed: number
  readonly inFlight: number
  readonly remaining: number
  readonly resetAt: number | null
  readonly cooldownUntil: number | null
}

const scopeColumns = 'tenant_id, owner_user_id'
const familyColumns = 'provider, quota_subject_id, model_group, window_kind'
const keyColumns = scopeColumns + ', ' + familyColumns + ', window_identity'
const scopeFilter = 'tenant_id = ? AND owner_user_id = ?'
const familyFilter = scopeFilter + ' AND provider = ? AND quota_subject_id = ? AND model_group = ? AND window_kind = ?'
const keyFilter = familyFilter + ' AND window_identity = ?'

export const QUOTA_SQL = `
  CREATE TABLE quota_windows (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    quota_subject_id TEXT NOT NULL,
    model_group TEXT NOT NULL,
    window_kind TEXT NOT NULL,
    window_identity TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    quota_limit INTEGER CHECK (quota_limit >= 0),
    official_used INTEGER CHECK (official_used >= 0),
    upstream_now INTEGER,
    upstream_reset_at INTEGER,
    reset_at INTEGER,
    cooldown_until INTEGER,
    PRIMARY KEY (${keyColumns})
  ) STRICT;

  CREATE UNIQUE INDEX quota_windows_active ON quota_windows (tenant_id, owner_user_id,
    provider, quota_subject_id, model_group, window_kind) WHERE active = 1;

  CREATE TABLE quota_executions (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    reserved_units INTEGER NOT NULL CHECK (reserved_units > 0),
    state TEXT NOT NULL CHECK (state IN ('reserved', 'unknown', 'observed', 'estimated', 'released')),
    settled_units INTEGER CHECK (settled_units >= 0),
    PRIMARY KEY (${scopeColumns}, execution_id)
  ) STRICT;

  CREATE TABLE quota_execution_windows (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    quota_subject_id TEXT NOT NULL,
    model_group TEXT NOT NULL,
    window_kind TEXT NOT NULL,
    window_identity TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    covered INTEGER NOT NULL DEFAULT 0 CHECK (covered IN (0, 1)),
    PRIMARY KEY (${keyColumns}, execution_id),
    FOREIGN KEY (${keyColumns}) REFERENCES quota_windows (${keyColumns}),
    FOREIGN KEY (${scopeColumns}, execution_id) REFERENCES quota_executions (${scopeColumns}, execution_id)
  ) STRICT;

  CREATE INDEX quota_execution_windows_by_execution
    ON quota_execution_windows (tenant_id, owner_user_id, execution_id);
`

type Origin = 'observed' | 'estimated'
type ExecutionState = Origin | 'reserved' | 'unknown' | 'released'
type StoredExecution = { state: ExecutionState; reserved_units: number; settled_units: number | null }
type StoredWindow = {
  active: number
  quota_limit: number | null
  official_used: number | null
  upstream_now: number | null
  upstream_reset_at: number | null
  reset_at: number | null
}

function identity(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.includes('\0')) {
    throw new Error('invalid quota identity')
  }
  return value
}

function integer(value: number, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('invalid quota number')
  return value
}

function windowKeys(key: QuotaKey): string[] {
  return [key.provider, key.quotaSubjectId, key.modelGroup, key.windowKind, key.windowIdentity].map(identity)
}

function normalize(windows: readonly QuotaKey[]): string[][] {
  const keys = windows.map(windowKeys)
  const families = new Set(keys.map(key => JSON.stringify(key.slice(0, -1))))
  if (!keys.length || keys.length !== families.size) throw new Error('quota requires one window per family')
  return keys
}

export function createQuotaLedger(
  db: DatabaseSync,
  scope: { readonly tenantId: string; readonly ownerUserId: string },
  now: () => number = Date.now,
) {
  const scopeKeys = [identity(scope.tenantId), identity(scope.ownerUserId)]

  function transaction<T>(write: boolean, callback: () => T): T {
    db.exec('SAVEPOINT quota_ledger')
    try {
      // Acquire SQLite's writer lock before reading availability. This also nests inside Hub execution writes.
      if (write) db.exec('UPDATE quota_executions SET state = state WHERE 0')
      const result = callback()
      db.exec('RELEASE quota_ledger')
      return result
    } catch (error) {
      db.exec('ROLLBACK TO quota_ledger')
      db.exec('RELEASE quota_ledger')
      throw error
    }
  }

  function readWindow(key: string[]): StoredWindow | undefined {
    return db.prepare(`SELECT * FROM quota_windows WHERE ${keyFilter}`)
      .get(...scopeKeys, ...key) as StoredWindow | undefined
  }

  function snapshot(key: string[], timestamp: number): QuotaSnapshot | undefined {
    const window = readWindow(key)
    if (!window) return undefined
    const familyKeys = [...scopeKeys, ...key.slice(0, -1)]
    const counts = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN state = 'observed' AND covered = 0 AND window_identity = ? THEN settled_units END), 0) AS observedUsed,
        COALESCE(SUM(CASE WHEN state = 'estimated' AND covered = 0 AND window_identity = ? THEN settled_units END), 0) AS estimatedUsed,
        COALESCE(SUM(CASE WHEN state IN ('reserved', 'unknown') THEN reserved_units END), 0) AS inFlight
      FROM quota_execution_windows JOIN quota_executions USING (tenant_id, owner_user_id, execution_id)
      WHERE ${familyFilter}
    `).get(key[4]!, key[4]!, ...familyKeys) as { observedUsed: number; estimatedUsed: number; inFlight: number }
    const { cooldownUntil } = db.prepare(`SELECT MAX(cooldown_until) AS cooldownUntil FROM quota_windows WHERE ${familyFilter}`)
      .get(...familyKeys) as { cooldownUntil: number | null }
    const canUse = window.active === 1 && (window.reset_at === null || timestamp < window.reset_at) &&
      (cooldownUntil === null || timestamp >= cooldownUntil)
    const limit = window.quota_limit
    return {
      limit,
      officialUsed: window.official_used,
      ...counts,
      remaining: canUse && limit !== null
        ? Math.max(0, limit - (window.official_used ?? 0) - counts.observedUsed - counts.estimatedUsed - counts.inFlight)
        : 0,
      resetAt: window.reset_at,
      cooldownUntil,
    }
  }

  function get(key: QuotaKey): QuotaSnapshot | undefined {
    return transaction(false, () => snapshot(windowKeys(key), integer(now())))
  }

  function canReserve(keys: string[][], units: number): boolean {
    const timestamp = integer(now())
    return keys.every(key => (snapshot(key, timestamp)?.remaining ?? 0) >= units)
  }

  function available(windows: readonly QuotaKey[], units: number): boolean {
    const keys = normalize(windows)
    return transaction(false, () => canReserve(keys, integer(units, 1)))
  }

  function execution(executionId: string): StoredExecution | undefined {
    return db.prepare(`SELECT * FROM quota_executions WHERE ${scopeFilter} AND execution_id = ?`)
      .get(...scopeKeys, executionId) as StoredExecution | undefined
  }

  function reserve(executionId: string, windows: readonly QuotaKey[], units: number): boolean {
    const keys = normalize(windows)
    identity(executionId)
    integer(units, 1)
    return transaction(true, () => {
      const existing = execution(executionId)
      if (existing) {
        const storedKeys = db.prepare(`SELECT ${familyColumns}, window_identity FROM quota_execution_windows
          WHERE ${scopeFilter} AND execution_id = ?`).all(...scopeKeys, executionId)
        const signatures = new Set(storedKeys.map(row => JSON.stringify(Object.values(row))))
        if (existing.reserved_units !== units || keys.length !== signatures.size ||
            !keys.every(key => signatures.has(JSON.stringify(key)))) throw new Error('conflicting quota reservation')
        return existing.state !== 'released'
      }
      if (!canReserve(keys, units)) return false
      db.prepare(`INSERT INTO quota_executions (${scopeColumns}, execution_id, reserved_units, state)
        VALUES (?, ?, ?, ?, 'reserved')`).run(...scopeKeys, executionId, units)
      const attach = db.prepare(`INSERT INTO quota_execution_windows (${keyColumns}, execution_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const key of keys) attach.run(...scopeKeys, ...key, executionId)
      return true
    })
  }

  function settle(executionId: string, units: number, origin: Origin): boolean {
    identity(executionId)
    integer(units)
    if (origin !== 'observed' && origin !== 'estimated') throw new Error('invalid quota settlement origin')
    return transaction(true, () => {
      const existing = execution(executionId)
      if (!existing) return false
      if (existing.state !== 'reserved' && existing.state !== 'unknown') {
        if (existing.state === origin && existing.settled_units === units) return true
        throw new Error('conflicting quota settlement')
      }
      db.prepare(`UPDATE quota_executions SET settled_units = ?, state = ?
        WHERE ${scopeFilter} AND execution_id = ?`).run(units, origin, ...scopeKeys, executionId)
      return true
    })
  }

  function updateReservation(executionId: string, state: 'unknown' | 'released'): boolean {
    identity(executionId)
    return transaction(true, () => {
      const existing = execution(executionId)
      if (existing?.state === state) return true
      if (existing?.state !== 'reserved') return false
      db.prepare(`UPDATE quota_executions SET state = ? WHERE ${scopeFilter} AND execution_id = ?`)
        .run(state, ...scopeKeys, executionId)
      return true
    })
  }

  function report(key: QuotaKey, input: QuotaReport): void {
    const keys = windowKeys(key)
    const parameters = [...scopeKeys, ...keys]
    const receivedAt = integer(now())
    const upstreamNow = input.upstreamNow === undefined ? null : integer(input.upstreamNow)
    const official = input.officialUsed === undefined ? null : integer(input.officialUsed)
    const limit = input.limit === undefined ? null : integer(input.limit)
    const reset = input.resetAt === undefined ? null : integer(input.resetAt)
    const cooldown = input.cooldownUntil === undefined ? null : integer(input.cooldownUntil)
    const toHubTime = (timestamp: number | null) => timestamp === null ? null :
      integer(receivedAt + Math.max(0, timestamp - (upstreamNow ?? receivedAt)))
    if ((input.corrected || input.coveredExecutionIds?.length) && official === null) {
      throw new Error('official usage required for quota reconciliation')
    }

    transaction(true, () => {
      const previous = readWindow(keys)
      const stale = previous?.upstream_now != null && upstreamNow != null && upstreamNow < previous.upstream_now
      const priorUse = previous?.official_used ?? 0
      const authoritative = input.corrected || input.semantics === 'rolling'
      // Unknown semantics cannot safely reduce an existing observation.
      const officialUsed = stale || official === null ? null : authoritative ? official : Math.max(priorUse, official)
      const familyKeys = parameters.slice(0, -1)
      const current = db.prepare(`SELECT upstream_reset_at, reset_at FROM quota_windows WHERE ${familyFilter} AND active = 1`)
        .get(...familyKeys) as Pick<StoredWindow, 'upstream_reset_at' | 'reset_at'> | undefined
      // An older report can update its own history without reopening that window.
      const activate = !stale && previous?.active !== 1 && (!current ||
        (current.upstream_reset_at !== null && reset !== null && reset > current.upstream_reset_at) ||
        (!previous && (current.upstream_reset_at === null || reset === null) &&
          (current.reset_at === null || current.reset_at <= receivedAt)))
      if (activate && current) {
        db.prepare(`UPDATE quota_windows SET active = 0 WHERE ${familyFilter} AND active = 1`).run(...familyKeys)
      }
      db.prepare(`INSERT INTO quota_windows (${keyColumns}, active, quota_limit, official_used, upstream_now, upstream_reset_at,
          reset_at, cooldown_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (${keyColumns}) DO UPDATE SET
          active = MAX(excluded.active, active),
          quota_limit = COALESCE(excluded.quota_limit, quota_limit),
          official_used = COALESCE(excluded.official_used, official_used),
          upstream_now = COALESCE(excluded.upstream_now, upstream_now),
          upstream_reset_at = COALESCE(excluded.upstream_reset_at, upstream_reset_at),
          reset_at = COALESCE(excluded.reset_at, reset_at),
          cooldown_until = CASE WHEN excluded.cooldown_until IS NULL THEN cooldown_until
            ELSE MAX(COALESCE(cooldown_until, 0), excluded.cooldown_until) END
      `).run(...parameters, activate ? 1 : 0, stale ? null : limit,
        officialUsed,
        stale ? null : upstreamNow, stale ? null : reset, stale ? null : toHubTime(reset), toHubTime(cooldown))
      if (stale || official === null) return
      const cover = db.prepare(`UPDATE quota_execution_windows SET covered = 1
        WHERE ${keyFilter} AND execution_id = ?
          AND EXISTS (SELECT 1 FROM quota_executions
            WHERE quota_executions.tenant_id = quota_execution_windows.tenant_id
              AND quota_executions.owner_user_id = quota_execution_windows.owner_user_id
              AND quota_executions.execution_id = quota_execution_windows.execution_id
              AND state IN ('observed', 'estimated'))`)
      for (const executionId of input.coveredExecutionIds ?? []) {
        if (!cover.run(...parameters, identity(executionId)).changes) throw new Error('quota coverage requires a settled execution in this window')
      }
      if (input.corrected) {
        db.prepare(`UPDATE quota_execution_windows SET covered = 1 WHERE ${keyFilter}
          AND execution_id IN (SELECT execution_id FROM quota_executions WHERE ${scopeFilter} AND state = 'estimated')`)
          .run(...parameters, ...scopeKeys)
      }
    })
  }

  function list(): (QuotaKey & QuotaSnapshot)[] {
    return transaction(false, () => {
      const timestamp = integer(now())
      const windows = db.prepare(`SELECT provider, quota_subject_id AS quotaSubjectId, model_group AS modelGroup,
        window_kind AS windowKind, window_identity AS windowIdentity FROM quota_windows WHERE ${scopeFilter}
        ORDER BY provider, quota_subject_id, model_group, window_kind, reset_at DESC, window_identity LIMIT 100`)
        .all(...scopeKeys) as unknown as QuotaKey[]
      return windows.map(key => ({ ...key, ...snapshot(windowKeys(key), timestamp)! }))
    })
  }

  function resetCandidates(family: Omit<QuotaKey, 'windowIdentity'>, upstreamResetAt: number): string[] {
    const keys = windowKeys({ ...family, windowIdentity: 'candidate' }).slice(0, -1)
    const reset = integer(upstreamResetAt)
    return db.prepare(`SELECT window_identity FROM quota_windows WHERE ${familyFilter}
      AND ABS(upstream_reset_at - ?) <= 60000 ORDER BY upstream_reset_at, window_identity`)
      .all(...scopeKeys, ...keys, reset).map(row => String(row.window_identity))
  }

  return {
    available, get, list, reserve, settle, report, resetCandidates,
    markUnknown: (executionId: string) => updateReservation(executionId, 'unknown'),
    // The caller must have definitive evidence the provider was never contacted.
    release: (executionId: string) => updateReservation(executionId, 'released'),
  }
}
