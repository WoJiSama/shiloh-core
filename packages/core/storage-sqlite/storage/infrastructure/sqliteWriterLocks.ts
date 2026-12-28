import type { DatabaseSync } from 'node:sqlite'
import type { ExecutionScope } from '../../../contracts/execution.js'

export type WriterDomain = 'session' | 'worktree' | 'refs'
export function createWriterLocks(db: DatabaseSync, scope: ExecutionScope, now: () => number) {
  const args = [scope.tenantId,scope.ownerUserId] as const
  const locked = db.prepare('SELECT execution_id FROM writer_locks WHERE tenant_id=? AND owner_user_id=? AND domain=? AND resource=?')
  const claim = db.prepare('INSERT INTO writer_locks VALUES (?,?,?,?,?,?)')
  const unlock = db.prepare('DELETE FROM writer_locks WHERE tenant_id=? AND owner_user_id=? AND domain=? AND resource=? AND execution_id=?')
  return {
    owner(domain: WriterDomain, resource: string) {
      return locked.get(...args,domain,resource)?.execution_id as string | undefined
    },
    acquire(domain: WriterDomain, resource: string, executionId: string) {
      if (!executionId || !resource) throw new Error('Missing writer identity')
      claim.run(...args,domain,resource,executionId,now())
    },
    release(domain: WriterDomain, resource: string, executionId: string) {
      return unlock.run(...args,domain,resource,executionId).changes === 1
    },
  }
}
