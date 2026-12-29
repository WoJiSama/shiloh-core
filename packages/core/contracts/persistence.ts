import type { SqlDialect } from '../../plugin-sdk/contracts/unifiedScope.js'
export type { SqlDialect }

/** Business tables always carry tenant_id, owner_user_id and actor_user_id. */
export interface TableSpec {
  readonly name: string
  readonly fields: Readonly<Record<string, 'id' | 'text' | 'int' | 'real' | 'bytes'>>
  /** tenant_id, owner_user_id are prepended to every key. */
  readonly key: readonly string[]
  readonly indexes?: readonly (readonly string[])[]
}

export type SqlValue = string | number | bigint | Uint8Array | null
export interface SqlExecutor {
  readonly dialect: SqlDialect
  /** SQL is authored by repositories only. Bind values to unquoted question marks. */
  query<Row extends object = Record<string, unknown>>(text: string, values?: readonly SqlValue[]): Promise<Row[]>
  one<Row extends object = Record<string, unknown>>(text: string, values?: readonly SqlValue[]): Promise<Row | undefined>
  execute(text: string, values?: readonly SqlValue[]): Promise<number>
  readonly forUpdate: string
}
export interface TransactionOptions {
  readonly mode?: 'read' | 'write'
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
}
export interface TransactionRunner {
  transaction<T>(work: (tx: SqlExecutor) => Promise<T>, options?: TransactionOptions): Promise<T>
}
export interface SqlDatabase extends SqlExecutor, TransactionRunner {
  close(): Promise<void>
}
export interface DataScope {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly actorUserId: string
}
