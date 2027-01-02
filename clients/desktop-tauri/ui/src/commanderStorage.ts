import type { InjectionKey } from 'vue'

export const commanderTabs = ['chat', 'progress', 'devices', 'workflow'] as const
export type CommanderTab = typeof commanderTabs[number]
export const commanderDraftLimit = 3200
const historyLimit = 40

export interface CommanderHistoryEntry {
  role: 'user' | 'assistant'
  text: string
  time: number
}

interface CommanderSnapshot {
  history: CommanderHistoryEntry[]
  draft: string
  tab: CommanderTab
}

export interface EncryptedCommanderSnapshot {
  epoch: string
  key: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  ciphertext: ArrayBuffer
}

export interface CommanderStorageAdapter {
  read(): Promise<EncryptedCommanderSnapshot | undefined>
  write(snapshot: EncryptedCommanderSnapshot): Promise<void>
  clear(): Promise<void>
}

export const commanderStorageAdapter: InjectionKey<CommanderStorageAdapter> = Symbol('commanderStorageAdapter')

function indexedDbAdapter(): CommanderStorageAdapter {
  let connection: Promise<IDBDatabase> | undefined
  const storeName = 'conversation'
  const recordId = 'current'

  function open(): Promise<IDBDatabase> {
    return connection ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('shiloh.desktop.commander', 1)
      request.onupgradeneeded = () => { request.result.createObjectStore(storeName) }
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('Commander storage upgrade is blocked'))
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close()
        resolve(request.result)
      }
    })
  }

  async function access<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await open()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode)
      const request = operation(transaction.objectStore(storeName))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  }

  return {
    read: () => access('readonly', store => store.get(recordId)),
    async write(snapshot) { await access('readwrite', store => store.put(snapshot, recordId)) },
    clear: () => access('readwrite', store => store.delete(recordId)),
  }
}

function textSnapshot(value: Partial<CommanderSnapshot>): CommanderSnapshot {
  const history = (Array.isArray(value.history) ? value.history : []).filter(entry =>
    entry && (entry.role === 'user' || entry.role === 'assistant') && typeof entry.text === 'string'
    && Number.isFinite(entry.time),
  ).slice(-historyLimit).map(({ role, text, time }) => ({ role, text, time }))

  return {
    history,
    draft: typeof value.draft === 'string' ? value.draft.slice(0, commanderDraftLimit) : '',
    tab: value.tab && commanderTabs.includes(value.tab) ? value.tab : 'chat',
  }
}

interface StorageScope {
  epoch: string
  revision: number
  record?: EncryptedCommanderSnapshot
}

export function createCommanderStorage(adapter = indexedDbAdapter()) {
  const cryptography = globalThis.crypto
  let available = Boolean(cryptography?.subtle)
  let scope: StorageScope | undefined
  let pending: Promise<unknown> = Promise.resolve()

  function queue<T>(operation: () => Promise<T>): Promise<T | undefined> {
    const result = pending.then(operation).catch(() => {
      available = false
      return undefined
    })
    pending = result
    return result
  }

  function setEpoch(epoch?: string) {
    const selected = epoch ? { epoch, revision: 0 } as StorageScope : undefined
    scope = selected
    return queue(async () => {
      if (!selected) {
        await adapter.clear()
        return
      }
      const record = await adapter.read()
      if (record?.epoch === selected.epoch) selected.record = record
      else if (record) await adapter.clear()
    })
  }

  function encryptionParams(epoch: string, iv: Uint8Array<ArrayBuffer>): AesGcmParams {
    return {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(`shiloh.desktop.commander.v1\0${epoch}`),
    }
  }

  function load() {
    const selected = scope
    return queue(async () => {
      if (!available || !selected?.record || scope !== selected) return
      const { key, iv, ciphertext } = selected.record
      const decoded = await cryptography.subtle.decrypt(encryptionParams(selected.epoch, iv), key, ciphertext)
      if (scope === selected) return textSnapshot(JSON.parse(new TextDecoder().decode(decoded)))
    })
  }

  function save(value: CommanderSnapshot) {
    const selected = scope
    if (!selected || !available) return
    const revision = ++selected.revision
    const snapshot = textSnapshot(value)
    return queue(async () => {
      if (!available || scope !== selected || revision !== selected.revision) return
      const { epoch } = selected
      const key = selected.record?.key
        ?? await cryptography.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const iv = cryptography.getRandomValues(new Uint8Array(12))
      const bytes = new TextEncoder().encode(JSON.stringify(snapshot))
      const ciphertext = await cryptography.subtle.encrypt(encryptionParams(epoch, iv), key, bytes)
      if (scope !== selected || revision !== selected.revision) return
      const record = { epoch, key, iv, ciphertext }
      await adapter.write(record)
      selected.record = record
    })
  }

  return { setEpoch, load, save }
}
