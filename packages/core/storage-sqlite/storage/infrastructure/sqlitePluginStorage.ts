import type { DatabaseSync } from 'node:sqlite'
import { types } from 'node:util'

import type { PluginData, PluginStorage } from '../../../../plugin-sdk/contracts/pluginSdk.js'
import { validatePluginId, validatePluginStorageKey, validatePluginSubject, validatePluginTable } from '../../../contracts/modules/storage/domain/pluginNamespace.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

const maxTables = 32
const maxRecordBytes = 64 * 1024
const maxNamespaceBytes = 1024 * 1024
const maxRecords = 1024
const maxDepth = 16

export const PLUGIN_SCHEMA_SQL = `
  CREATE TABLE plugin_records (
    tenant_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    table_name TEXT NOT NULL,
    record_key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    value_json TEXT CHECK (value_json IS NULL OR (json_valid(value_json) AND length(CAST(value_json AS BLOB)) <= ${maxRecordBytes})),
    PRIMARY KEY (tenant_id, owner_user_id, plugin_id, table_name, record_key)
  ) WITHOUT ROWID, STRICT;
`

export interface PluginStorageScope {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly pluginId: string
}

export interface SqlitePluginStorageOptions extends PluginStorageScope {
  readonly tables: readonly string[]
  readonly isCurrent: () => boolean
}

const namespace = 'tenant_id = ? AND owner_user_id = ? AND plugin_id = ?'
const record = namespace + ' AND table_name = ? AND record_key = ?'
const invalidValue = () => new Error('invalid plugin record value')

function namespaceKeys(scope: PluginStorageScope): [string, string, string] {
  return [validatePluginSubject(scope.tenantId), validatePluginSubject(scope.ownerUserId), validatePluginId(scope.pluginId)]
}

function serializePluginValue(input: unknown): { readonly json: string; readonly bytes: number } {
  let bytes = 0
  const pieces: string[] = []
  const ancestors = new Set<object>()

  function append(text: string): void {
    bytes += Buffer.byteLength(text, 'utf8')
    if (bytes > maxRecordBytes) throw new Error('plugin record value exceeds size limit')
    pieces.push(text)
  }

  function dataProperty(value: object, key: string): unknown {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw invalidValue()
    return field.value
  }

  function visit(value: unknown, depth: number): void {
    if (depth > maxDepth) throw new Error('plugin record value exceeds depth limit')
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
      append(JSON.stringify(value))
      return
    }
    if (typeof value === 'string') {
      if (value.length > maxRecordBytes) throw new Error('plugin record value exceeds size limit')
      append(JSON.stringify(value))
      return
    }
    if (!value || typeof value !== 'object' || types.isProxy(value) || ancestors.has(value)) throw invalidValue()
    ancestors.add(value)
    const keys = Reflect.ownKeys(value)
    const prototype = Object.getPrototypeOf(value)
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype || keys.length !== value.length + 1) throw invalidValue()
      append('[')
      for (let index = 0; index < value.length; index++) {
        if (index) append(',')
        visit(dataProperty(value, String(index)), depth + 1)
      }
      append(']')
    } else {
      if (prototype !== Object.prototype && prototype !== null) throw invalidValue()
      append('{')
      for (const [index, key] of keys.entries()) {
        if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)) throw invalidValue()
        if (key.length > maxRecordBytes) throw new Error('plugin record value exceeds size limit')
        if (index) append(',')
        append(JSON.stringify(key))
        append(':')
        visit(dataProperty(value, key), depth + 1)
      }
      append('}')
    }
    ancestors.delete(value)
  }

  visit(input, 0)
  return { json: pieces.join(''), bytes }
}

function declaredTables(tables: readonly string[]): ReadonlySet<string> {
  if (types.isProxy(tables) || !Array.isArray(tables) || tables.length > maxTables || Reflect.ownKeys(tables).length !== tables.length + 1) {
    throw new Error('invalid plugin storage tables')
  }
  const names = new Set<string>()
  for (let index = 0; index < tables.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(tables, String(index))
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid plugin storage tables')
    const table = validatePluginTable(descriptor.value)
    if (names.has(table)) throw new Error('duplicate plugin storage table')
    names.add(table)
  }
  return names
}

type RecordRow = { readonly revision: number; readonly value_json: string | null }

export function createSqlitePluginStorage(db: DatabaseSync, options: SqlitePluginStorageOptions): PluginStorage {
  const scope = namespaceKeys(options)
  const tables = declaredTables(options.tables)
  const { isCurrent } = options
  if (typeof isCurrent !== 'function') throw new Error('invalid plugin storage authority')
  const get = db.prepare(`SELECT revision, value_json FROM plugin_records WHERE ${record}`)
  const usage = db.prepare(`SELECT COUNT(*) AS records, COALESCE(SUM(length(CAST(value_json AS BLOB))), 0) AS bytes
    FROM plugin_records WHERE ${namespace}`)
  const insert = db.prepare(`INSERT INTO plugin_records (tenant_id, owner_user_id, plugin_id, table_name, record_key, revision, value_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const update = db.prepare(`UPDATE plugin_records SET revision = ?, value_json = ? WHERE ${record} AND revision = ?`)

  function ensureCurrent(): void {
    if (isCurrent() !== true) throw new Error('plugin storage authority unavailable')
  }

  function checkedKey(table: string, key: string): [string, string, string, string, string] {
    ensureCurrent()
    if (!tables.has(validatePluginTable(table))) throw new Error('plugin storage table is not declared')
    return [...scope, table, validatePluginStorageKey(key)]
  }

  function lookup(key: ReturnType<typeof checkedKey>): RecordRow | undefined {
    return get.get(...key) as RecordRow | undefined
  }

  function mutate(key: ReturnType<typeof checkedKey>, expectedRevision: number, value: ReturnType<typeof serializePluginValue> | null): number {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('invalid plugin record revision')
    return runSqliteTransaction(db, () => {
      ensureCurrent()
      const current = lookup(key)
      const revision = current?.revision ?? 0
      if (revision !== expectedRevision) throw new Error('plugin record revision conflict')
      if (!value && (!current || current.value_json === null)) return revision
      const next = revision + 1
      if (!Number.isSafeInteger(next)) throw new Error('plugin record revision exhausted')
      if (value) {
        const consumed = usage.get(...scope) as { records: number; bytes: number }
        const previousBytes = current?.value_json == null ? 0 : Buffer.byteLength(current.value_json, 'utf8')
        if ((!current && consumed.records >= maxRecords) || consumed.bytes - previousBytes + value.bytes > maxNamespaceBytes) {
          throw new Error('plugin storage quota exceeded')
        }
      }
      if (current) {
        if (update.run(next, value?.json ?? null, ...key, revision).changes !== 1) throw new Error('plugin record revision conflict')
      } else {
        insert.run(...key, next, value?.json ?? null)
      }
      ensureCurrent()
      return next
    })
  }

  return Object.freeze({
    read(table: string, key: string) {
      const row = lookup(checkedKey(table, key))
      ensureCurrent()
      return row?.value_json == null ? null : { value: JSON.parse(row.value_json) as PluginData, revision: row.revision }
    },
    revision(table: string, key: string) {
      const row = lookup(checkedKey(table, key))
      ensureCurrent()
      return row?.revision ?? 0
    },
    write(table: string, key: string, expectedRevision: number, value: PluginData) {
      return mutate(checkedKey(table, key), expectedRevision, serializePluginValue(value))
    },
    remove(table: string, key: string, expectedRevision: number) {
      mutate(checkedKey(table, key), expectedRevision, null)
    },
  })
}

/** Host-only uninstall operation. The caller revokes all ports for this installation first. */
export function scrubSqlitePluginStorage(db: DatabaseSync, scope: PluginStorageScope): void {
  db.prepare(`DELETE FROM plugin_records WHERE ${namespace}`).run(...namespaceKeys(scope))
}
