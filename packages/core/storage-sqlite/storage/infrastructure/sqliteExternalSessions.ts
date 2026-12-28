import type { DatabaseSync } from 'node:sqlite'

import type {
  ExternalSessionConsent, ExternalSessionDisplay, ExternalSessionKey, ExternalSessionMessage,
  ExternalSessionProjection, ExternalSessionWorkspace,
} from '../../../contracts/externalSession.js'
import { externalSessionObject, parseExternalSessionMessage } from '../../../contracts/externalSession.js'

export const EXTERNAL_SESSION_SQL = `
  CREATE TABLE external_session_consent (
    authority TEXT NOT NULL,
    workspace TEXT NOT NULL,
    generation INTEGER NOT NULL,
    content INTEGER NOT NULL CHECK (content IN (0, 1)),
    model INTEGER NOT NULL CHECK (model IN (0, 1) AND model <= content),
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (authority, workspace)
  ) STRICT;

  CREATE TABLE external_sessions (
    authority TEXT NOT NULL,
    workspace TEXT NOT NULL,
    identity TEXT NOT NULL,
    count INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    briefing INTEGER NOT NULL DEFAULT 0 CHECK (briefing IN (0, 1)),
    PRIMARY KEY (authority, workspace, identity)
  ) STRICT;

  CREATE TABLE external_session_cursors (
    authority TEXT NOT NULL,
    workspace TEXT NOT NULL,
    identity TEXT NOT NULL,
    body INTEGER NOT NULL CHECK (body IN (0, 1)),
    epoch INTEGER NOT NULL,
    cursor INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (authority, workspace, identity, body),
    FOREIGN KEY (authority, workspace, identity)
      REFERENCES external_sessions (authority, workspace, identity) ON DELETE CASCADE
  ) STRICT;

  CREATE TABLE external_session_windows (
    authority TEXT NOT NULL,
    workspace TEXT NOT NULL,
    identity TEXT NOT NULL,
    body INTEGER NOT NULL CHECK (body IN (0, 1)),
    epoch INTEGER NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL,
    count INTEGER NOT NULL,
    messages TEXT,
    PRIMARY KEY (authority, workspace, identity, body, epoch, start),
    FOREIGN KEY (authority, workspace, identity)
      REFERENCES external_sessions (authority, workspace, identity) ON DELETE CASCADE
  ) STRICT;
`

type Scope = { tenantId: string, ownerUserId: string, principalId: string }
type Consent = { generation: number, content: number, model: number, expires_at: number }
type CursorRow = { epoch: number, cursor: number, count: number }
type WindowRow = { end: number, count: number, messages: string | null }

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\u0000-\u001f]/u.test(value)) {
    throw new Error('Invalid external session identifier')
  }
  return value
}

function workspaceKey(key: ExternalSessionWorkspace): string {
  return JSON.stringify([identifier(key.workspaceId), identifier(key.deviceId), identifier(key.profileId)])
}

function sessionKey(key: ExternalSessionKey): string {
  if (!['codex', 'claude', 'agy', 'ide'].includes(key.provider)) throw new Error('Invalid external session provider')
  return JSON.stringify([identifier(key.sessionId), key.provider])
}

function decodeWindow(wire: string, body: boolean) {
  if (typeof wire !== 'string' || Buffer.byteLength(wire) > 132 * 1024) throw new Error('Invalid external session window')
  let row: Record<string, unknown> | undefined
  try {
    row = externalSessionObject(JSON.parse(wire))
  } catch {
    throw new Error('Invalid external session window')
  }
  const fields = body ? ['epoch', 'start', 'end', 'count', 'messages'] : ['epoch', 'start', 'end', 'count']
  if (!row || Object.keys(row).length !== fields.length || !fields.every(field => Object.hasOwn(row, field))) {
    throw new Error('Invalid external session window schema')
  }
  const { epoch, start, end, count, messages } = row
  if (!nonnegative(epoch) || !nonnegative(start) || !nonnegative(end) || !nonnegative(count)
    || end < start || end - start > 128 * 1024 || count > 32
    || (count === 0 && end !== start) || (count > 0 && end - start < count)) {
    throw new Error('Invalid external session window range')
  }
  if (body && (!Array.isArray(messages) || messages.length > count)) throw new Error('Invalid external session messages')
  const visible = Array.isArray(messages) ? messages.flatMap(value => {
    const message = parseExternalSessionMessage(value)
    return message ? [message] : []
  }) : []
  return { epoch, start, end, count, messages: visible.length ? JSON.stringify(visible) : null }
}

export function createExternalSessions(db: DatabaseSync, scope: Scope, now: () => number) {
  const authority = JSON.stringify([identifier(scope.tenantId), identifier(scope.ownerUserId), identifier(scope.principalId)])
  const getConsent = db.prepare('SELECT generation, content, model, expires_at FROM external_session_consent WHERE authority = ? AND workspace = ?')
  const putConsent = db.prepare(`
    INSERT INTO external_session_consent (authority, workspace, generation, content, model, expires_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (authority, workspace) DO UPDATE SET generation = excluded.generation,
      content = excluded.content, model = excluded.model, expires_at = excluded.expires_at
  `)
  const eraseWorkspaceContent = db.prepare('UPDATE external_session_windows SET messages = NULL WHERE authority = ? AND workspace = ? AND messages IS NOT NULL')
  const putSession = db.prepare(`
    INSERT INTO external_sessions (authority, workspace, identity, count, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (authority, workspace, identity) DO UPDATE SET count = MAX(count, excluded.count),
      updated_at = excluded.updated_at
  `)
  const getCursor = db.prepare('SELECT epoch, cursor, count FROM external_session_cursors WHERE authority = ? AND workspace = ? AND identity = ? AND body = ?')
  const putCursor = db.prepare(`
    INSERT INTO external_session_cursors (authority, workspace, identity, body, epoch, cursor, count) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (authority, workspace, identity, body) DO UPDATE SET epoch = excluded.epoch,
      cursor = excluded.cursor, count = excluded.count
  `)
  const getWindow = db.prepare('SELECT end, count, messages FROM external_session_windows WHERE authority = ? AND workspace = ? AND identity = ? AND body = ? AND epoch = ? AND start = ?')
  const putWindow = db.prepare('INSERT INTO external_session_windows (authority, workspace, identity, body, epoch, start, end, count, messages) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const getMessages = db.prepare(`
    SELECT w.messages FROM external_session_windows AS w
    JOIN external_session_consent AS c ON c.authority = w.authority AND c.workspace = w.workspace
    WHERE w.authority = ? AND w.workspace = ? AND w.identity = ? AND w.messages IS NOT NULL
      AND c.content = 1 AND c.expires_at > ? AND c.model >= ?
    ORDER BY w.epoch, w.start
  `)
  const listSessions = db.prepare(`
    SELECT s.workspace, s.identity, s.updated_at, s.count, s.archived, s.briefing,
      CASE WHEN c.content = 1 AND c.expires_at > ? THEN (
       SELECT w.messages FROM external_session_windows AS w
       WHERE w.authority = s.authority AND w.workspace = s.workspace AND w.identity = s.identity
         AND w.messages IS NOT NULL ORDER BY w.epoch DESC, w.start DESC LIMIT 1) END AS messages
    FROM external_sessions AS s
    LEFT JOIN external_session_consent AS c ON c.authority = s.authority AND c.workspace = s.workspace
    WHERE s.authority = ?
    ORDER BY s.updated_at DESC, s.workspace, s.identity
  `)
  const removeWindows = db.prepare('DELETE FROM external_session_windows WHERE authority = ? AND workspace = ? AND identity = ?')
  const removeCursors = db.prepare('DELETE FROM external_session_cursors WHERE authority = ? AND workspace = ? AND identity = ?')
  const removeSession = db.prepare('DELETE FROM external_sessions WHERE authority = ? AND workspace = ? AND identity = ?')
  const updateDisplay = db.prepare('UPDATE external_sessions SET archived = ?, briefing = ? WHERE authority = ? AND workspace = ? AND identity = ?')

  function transaction<T>(callback: () => T): T {
    db.exec('SAVEPOINT external_session_projection')
    try {
      const result = callback()
      db.exec('RELEASE external_session_projection')
      return result
    } catch (error) {
      db.exec('ROLLBACK TO external_session_projection')
      db.exec('RELEASE external_session_projection')
      throw error
    }
  }

  function consent(workspace: string): Consent | undefined {
    return getConsent.get(authority, workspace) as Consent | undefined
  }

  function allowsContent(current: Consent | undefined, at: number): current is Consent {
    return current !== undefined && current.content === 1 && current.expires_at > at
  }

  function nextGeneration(current: Consent | undefined): number {
    const next = (current?.generation ?? 0) + 1
    if (!nonnegative(next)) throw new Error('External session generation exhausted')
    return next
  }

  function changeConsent(key: ExternalSessionConsent): number {
    const workspace = workspaceKey(key)
    return transaction(() => {
      const current = consent(workspace)
      const next = nextGeneration(current)
      if (!key.content || !allowsContent(current, now())) eraseWorkspaceContent.run(authority, workspace)
      putConsent.run(authority, workspace, next, Number(key.content), Number(key.model), key.expiresAt)
      return next
    })
  }

  return {
    generation(key: ExternalSessionWorkspace): number {
      return consent(workspaceKey(key))?.generation ?? 0
    },

    modelGrantedUntil(key: ExternalSessionWorkspace) {
      const current = consent(workspaceKey(key))
      return current && allowsContent(current, now()) && current.model === 1 ? current.expires_at : undefined
    },
    hasGrant(key: ExternalSessionWorkspace, purpose: 'console' | 'model'): boolean {
      const current = consent(workspaceKey(key))
      return allowsContent(current, now()) && (purpose === 'console' || (purpose === 'model' && current.model === 1))
    },

    grant(key: ExternalSessionConsent): number {
      if (typeof key.content !== 'boolean' || typeof key.model !== 'boolean' || (key.model && !key.content)
        || !nonnegative(key.expiresAt) || key.expiresAt <= now()) throw new Error('Invalid external session consent')
      return changeConsent(key)
    },

    revoke(key: ExternalSessionWorkspace): number {
      return changeConsent({ ...key, content: false, model: false, expiresAt: 0 })
    },

    delete(key: ExternalSessionKey): number {
      const workspace = workspaceKey(key)
      const identity = sessionKey(key)
      return transaction(() => {
        const current = consent(workspace)
        const next = nextGeneration(current)
        putConsent.run(authority, workspace, next, current?.content ?? 0, current?.model ?? 0, current?.expires_at ?? 0)
        removeWindows.run(authority, workspace, identity)
        removeCursors.run(authority, workspace, identity)
        removeSession.run(authority, workspace, identity)
        return next
      })
    },

    ingest(key: ExternalSessionKey, wire: string, body: boolean, generation: number): void {
      const workspace = workspaceKey(key)
      const identity = sessionKey(key)
      transaction(() => {
        const current = consent(workspace)
        const at = now()
        if (typeof body !== 'boolean' || generation !== (current?.generation ?? 0) || (body && !allowsContent(current, at))) {
          throw new Error('External session consent denied or changed')
        }
        const window = decodeWindow(wire, body)
        const { epoch, start, end, count, messages } = window
        const stream = Number(body)
        const prior = getWindow.get(authority, workspace, identity, stream, epoch, start) as WindowRow | undefined
        if (prior) {
          if (count === 0 && start === end) return
          if (prior.end !== end || prior.count !== count || (prior.messages !== null && prior.messages !== messages)) {
            throw new Error('Conflicting external session window')
          }
          return
        }

        const cursor = getCursor.get(authority, workspace, identity, stream) as CursorRow | undefined
        const contiguous = cursor
          ? (epoch === cursor.epoch && start === cursor.cursor) || (epoch === cursor.epoch + 1 && start === 0)
          : start === 0
        if (!contiguous) throw new Error('Invalid external session cursor')
        if (!count && cursor?.epoch === epoch) return
        const total = (cursor?.count ?? 0) + count
        if (!nonnegative(total)) throw new Error('External session count exhausted')

        // Index and body streams read the same source independently. Use the
        // furthest observed count instead of summing both observations.
        putSession.run(authority, workspace, identity, total, at)
        putCursor.run(authority, workspace, identity, stream, epoch, end, total)
        if (count) putWindow.run(authority, workspace, identity, stream, epoch, start, end, count, messages)
      })
    },

    list(): ExternalSessionProjection[] {
      const at = now()
      return listSessions.all(at, authority).map(row => {
        const workspace = String(row.workspace)
        const [workspaceId, deviceId, profileId] = JSON.parse(workspace) as [string, string, string]
        const [sessionId, provider] = JSON.parse(String(row.identity)) as [string, ExternalSessionKey['provider']]
        const content = typeof row.messages === 'string'
        const item: ExternalSessionProjection = {
          workspaceId, deviceId, profileId, sessionId, provider,
          updatedAt: Number(row.updated_at), count: Number(row.count),
          archived: row.archived === 1, briefing: row.briefing === 1, content,
        }
        const summary = content ? (JSON.parse(String(row.messages)) as ExternalSessionMessage[]).at(-1)?.summary : undefined
        if (summary !== undefined) item.summary = summary
        return item
      })
    },

    read(key: ExternalSessionKey, purpose: 'console' | 'model'): ExternalSessionMessage[] {
      const workspace = workspaceKey(key)
      const identity = sessionKey(key)
      if (purpose !== 'console' && purpose !== 'model') return []
      return getMessages.all(authority, workspace, identity, now(), Number(purpose === 'model'))
        .flatMap(row => JSON.parse(String(row.messages)) as ExternalSessionMessage[])
    },

    setDisplay(key: ExternalSessionKey, display: ExternalSessionDisplay): void {
      if (typeof display.archived !== 'boolean' || typeof display.briefing !== 'boolean') throw new Error('Invalid external session display')
      if (!updateDisplay.run(Number(display.archived), Number(display.briefing), authority, workspaceKey(key), sessionKey(key)).changes) {
        throw new Error('Unknown external session')
      }
    },
  }
}
