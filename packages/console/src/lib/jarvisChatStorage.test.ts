import { afterEach, expect, it, vi } from 'vitest'
import { authState, type AuthState } from './api'
import { defaultSession, jarvisChatWorkspace } from './jarvisChatState'
import { clearJarvisChatUser, jarvisChatStorage, jarvisChatUserKey, reconcileJarvisChatUser } from './jarvisChatStorage'

function user(tenantId: string, userId: string, sessionEpoch: string): AuthState {
  return {
    hasUser: true, username: 'shared-display-name', tokenWorks: false,
    identity: { tenantId, userId, sessionEpoch, role: 'member', capabilities: [], policyRevision: 1, grantGeneration: 1 }
  }
}

afterEach(() => {
  authState.value = null
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
})

it('retains the verified selection across epochs while destroying the previous workspace', () => {
  const login = user('tenant-a', 'member-a', 'epoch-1')
  reconcileJarvisChatUser(login)
  authState.value = login
  const storage = jarvisChatStorage(jarvisChatUserKey(login))
  const original = jarvisChatWorkspace()
  original.select('bad/session')
  expect(original.activeSessionId.value).toBe(defaultSession)
  original.select('older-chat')
  expect(storage.selection()).toBeUndefined()
  original.rememberAvailableSession('older-chat')
  expect(storage.selection()).toBe('older-chat')

  const view = original.sessionViews.get('older-chat')!
  const generation = new AbortController()
  view.draft = 'Private draft'
  view.files = [{ file: new File(['secret attachment data'], 'secret.txt') }]
  view.generation = generation
  original.decisions.set('private-approval', { pending: true, action: 'approve' })
  const pending = { sessionId: 'older-chat', clientTurnId: 'known-turn', createdAt: Date.now() }
  original.trackTurn(pending)

  const renewed = user('tenant-a', 'member-a', 'epoch-2')
  authState.value = renewed
  expect(reconcileJarvisChatUser(renewed)).toBe(false)
  const current = jarvisChatWorkspace()
  expect(current).not.toBe(original)
  expect(generation.signal.aborted).toBe(true)
  expect(view.draft).toBe('')
  expect(view.files).toEqual([])
  expect(original.decisions.size).toBe(0)
  expect(current.activeSessionId.value).toBe('older-chat')
  expect(current.sessionViews.get('older-chat')?.draft).toBe('')
  expect(current.pendingTurns()).toEqual([pending])
  expect(original.pendingTurns()).toEqual([])
  original.finishTurn(pending.clientTurnId)
  expect(current.pendingTurns()).toEqual([pending])
})

it('isolates tenants, users and file accounts and clears the old partition on a verified login change', () => {
  const first = user('tenant-a', 'member-a', 'same-epoch')
  const anotherTenant = user('tenant-b', 'member-a', 'same-epoch')
  const anotherMember = user('tenant-a', 'member-b', 'same-epoch')
  const file = { ...first, identity: undefined }
  const keys = [first, anotherTenant, anotherMember, file, { ...file, username: 'other-file' }].map(jarvisChatUserKey)
  expect(new Set(keys).size).toBe(keys.length)
  expect(jarvisChatUserKey({ ...file, username: null })).toBe('')
  reconcileJarvisChatUser(first)
  authState.value = first
  const original = jarvisChatWorkspace()
  original.select('private-chat')
  original.rememberAvailableSession('private-chat')
  original.trackTurn({ sessionId: 'private-chat', clientTurnId: 'private-turn', createdAt: Date.now() })
  expect(reconcileJarvisChatUser(anotherMember)).toBe(true)
  authState.value = anotherMember
  expect(original.signal.aborted).toBe(true)
  expect(jarvisChatWorkspace().activeSessionId.value).toBe(defaultSession)
  const browserEntries = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
  expect(browserEntries.some((key) => key.includes(keys[0]!))).toBe(false)

  const member = jarvisChatWorkspace()
  member.select('new-user-chat')
  member.rememberAvailableSession('new-user-chat')
  clearJarvisChatUser(anotherMember)
  expect(jarvisChatStorage(keys[2]!).selection()).toBeUndefined()
  expect(reconcileJarvisChatUser(null)).toBe(false)
})

it('stores only short-lived validated turn metadata and prunes it at boot', () => {
  vi.useFakeTimers()
  const login = user('tenant-a', 'member-a', 'epoch-1')
  reconcileJarvisChatUser(login)
  const storage = jarvisChatStorage(jarvisChatUserKey(login))
  const turn = { sessionId: 'test-session', clientTurnId: 'test-turn', createdAt: Date.now() }
  const input = { ...turn, text: 'private question', attachments: ['private bytes'] }
  storage.saveTurn(input)
  storage.saveTurn({ ...turn, clientTurnId: 'bad/turn' })
  storage.saveTurn({ ...turn, sessionId: '/bad-session', clientTurnId: 'bad-session' })
  expect(storage.pendingTurns()).toEqual([turn])
  const pendingKey = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
    .find((key) => key.startsWith('shiloh-chat-turn:'))!
  expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual(turn)
  vi.advanceTimersByTime(60 * 60_000)
  expect(reconcileJarvisChatUser(login)).toBe(false)
  expect(localStorage.getItem(pendingKey)).toBeNull()
})

it('detects an old tab address after another tab signs in without clearing the new account data', () => {
  const first = user('tenant-a', 'member-a', 'epoch-1')
  const second = user('tenant-a', 'member-b', 'epoch-2')
  const tabMarker = 'shiloh-chat-last-user'
  reconcileJarvisChatUser(first)
  const firstTab = sessionStorage.getItem(tabMarker)!
  sessionStorage.clear()
  expect(reconcileJarvisChatUser(second)).toBe(true)
  const storage = jarvisChatStorage(jarvisChatUserKey(second))
  storage.saveSelection('new-account-session')
  const pending = { sessionId: 'new-account-session', clientTurnId: 'new-account-turn', createdAt: Date.now() }
  storage.saveTurn(pending)

  sessionStorage.setItem(tabMarker, firstTab)
  expect(reconcileJarvisChatUser(second)).toBe(true)
  expect(storage.selection()).toBe('new-account-session')
  expect(storage.pendingTurns()).toEqual([pending])
  expect(reconcileJarvisChatUser(second)).toBe(false)
})
