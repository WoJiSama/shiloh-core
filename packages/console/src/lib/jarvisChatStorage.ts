import { WEB_SESSION_ID_PATTERN } from '../../../plugin-sdk/contracts/jarvisWeb'
import type { AuthState } from './api'

type ChatUser = Pick<AuthState, 'identity' | 'username'>
const lastUserKey = 'shiloh-chat-last-user'
const selectionPrefix = 'shiloh-chat-selection:'
const turnPrefix = 'shiloh-chat-turn:'
const turnIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u
const turnLimit = 20
const turnMaxAge = 30 * 60_000

export interface PendingChatTurn {
  sessionId: string
  clientTurnId: string
  createdAt: number
}

export function validChatSessionId(value: unknown): value is string {
  return typeof value === 'string' && WEB_SESSION_ID_PATTERN.test(value)
}

export function jarvisChatUserKey(state: ChatUser | null | undefined): string {
  if (state?.identity) return 'platform:' + JSON.stringify([state.identity.tenantId, state.identity.userId])
  return state?.username ? 'file:' + JSON.stringify(state.username) : ''
}

function keysWithPrefix(storage: Storage, prefix: string) {
  const keys: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key?.startsWith(prefix)) keys.push(key)
  }
  return keys
}

function turnPartition(user: string) {
  return turnPrefix + user + ':'
}

function clearPartition(storage: Storage, user: string) {
  if (!user) return
  storage.removeItem(selectionPrefix + user)
  for (const key of keysWithPrefix(storage, turnPartition(user))) storage.removeItem(key)
}

function clearLegacySelections() {
  try {
    for (const key of keysWithPrefix(sessionStorage, selectionPrefix + 'user:')) sessionStorage.removeItem(key)
  } catch {
    /* Earlier versions used optional session storage. */
  }
}

export function clearJarvisChatUser(state: ChatUser | null | undefined) {
  const user = jarvisChatUserKey(state)
  if (!user) return
  try {
    if (localStorage.getItem(lastUserKey) === user) localStorage.setItem(lastUserKey, '')
    clearPartition(localStorage, user)
  } catch {
    /* Storage can be disabled. */
  }
  try {
    if (sessionStorage.getItem(lastUserKey) === user) sessionStorage.setItem(lastUserKey, '')
  } catch {
    /* The current tab can still clear its address. */
  }
  clearLegacySelections()
}

function reconcileTabUser(user: string): boolean {
  try {
    const previous = sessionStorage.getItem(lastUserKey)
    if (previous !== user) sessionStorage.setItem(lastUserKey, user)
    return previous !== null && previous !== user
  } catch {
    return false
  }
}

/** Reconciles the previous login even when the browser was closed during the change. */
export function reconcileJarvisChatUser(state: ChatUser | null | undefined): boolean {
  const user = jarvisChatUserKey(state)
  const tabChanged = reconcileTabUser(user)
  clearLegacySelections()
  let changed = false
  try {
    const previous = localStorage.getItem(lastUserKey)
    changed = Boolean(previous && previous !== user)
    if (previous !== user) localStorage.setItem(lastUserKey, user)
    if (previous && changed) clearPartition(localStorage, previous)
    if (user) readTurns(localStorage, user)
  } catch {
    /* The console can still use in-memory state. */
  }
  return changed || tabChanged
}

function parseTurn(raw: string | null, now: number): PendingChatTurn | undefined {
  if (!raw || raw.length > 512) return
  try {
    const value = JSON.parse(raw) as Partial<PendingChatTurn> | null
    if (value && Object.keys(value).length === 3 && validChatSessionId(value.sessionId) &&
      typeof value.clientTurnId === 'string' && turnIdPattern.test(value.clientTurnId) &&
      typeof value.createdAt === 'number' && Number.isSafeInteger(value.createdAt) &&
      value.createdAt <= now && value.createdAt > now - turnMaxAge) {
      return { sessionId: value.sessionId, clientTurnId: value.clientTurnId, createdAt: value.createdAt }
    }
  } catch {
    /* A malformed record is discarded by the reader. */
  }
}

function readTurns(storage: Storage, user: string) {
  const prefix = turnPartition(user)
  const now = Date.now()
  const turns: PendingChatTurn[] = []
  for (const key of keysWithPrefix(storage, prefix)) {
    const turn = parseTurn(storage.getItem(key), now)
    if (turn && key === prefix + turn.clientTurnId) turns.push(turn)
    else storage.removeItem(key)
  }
  turns.sort((a, b) => b.createdAt - a.createdAt)
  for (const turn of turns.slice(turnLimit)) storage.removeItem(prefix + turn.clientTurnId)
  return turns.slice(0, turnLimit)
}

export function jarvisChatStorage(user: string) {
  const selectionKey = selectionPrefix + user
  function withStorage<T>(operation: (storage: Storage) => T): T | undefined {
    if (!user) return
    try {
      const current = localStorage.getItem(lastUserKey)
      if (current === null || current === user) return operation(localStorage)
    } catch {
      /* Storage can be disabled. */
    }
  }
  return {
    selection: () => withStorage((storage) => {
      const id = storage.getItem(selectionKey)
      if (validChatSessionId(id)) return id
      if (id !== null) storage.removeItem(selectionKey)
    }),
    saveSelection: (id: string) => withStorage((storage) => {
      if (validChatSessionId(id)) storage.setItem(selectionKey, id)
    }),
    forgetSelection: (id: string) => withStorage((storage) => {
      if (storage.getItem(selectionKey) === id) storage.removeItem(selectionKey)
    }),
    pendingTurns: () => withStorage((storage) => readTurns(storage, user)) ?? [],
    saveTurn: (turn: PendingChatTurn) => withStorage((storage) => {
      const raw = JSON.stringify({ sessionId: turn.sessionId, clientTurnId: turn.clientTurnId, createdAt: turn.createdAt })
      if (!parseTurn(raw, Date.now())) return
      const key = turnPartition(user) + turn.clientTurnId
      const existing = parseTurn(storage.getItem(key), Date.now())
      if (existing?.sessionId !== turn.sessionId) storage.setItem(key, raw)
      readTurns(storage, user)
    }),
    forgetTurn: (clientTurnId: string) => withStorage((storage) => {
      if (turnIdPattern.test(clientTurnId)) storage.removeItem(turnPartition(user) + clientTurnId)
    })
  }
}
