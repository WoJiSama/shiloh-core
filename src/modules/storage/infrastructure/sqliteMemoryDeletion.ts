import type { DatabaseSync } from 'node:sqlite'

export function readMemoryDeletionGeneration(db: DatabaseSync, agentId: string): number {
  const row = db.prepare('SELECT deletion_generation FROM memory_deletion_generations WHERE agent_id = ?')
    .get(agentId) as { deletion_generation: number } | undefined
  return row?.deletion_generation ?? 0
}

/** Call in the same write transaction as the deletion. */
export function advanceMemoryDeletionGeneration(db: DatabaseSync, agentId: string): void {
  db.prepare(`
    INSERT INTO memory_deletion_generations (agent_id, deletion_generation) VALUES (?, 1)
    ON CONFLICT(agent_id) DO UPDATE SET deletion_generation = deletion_generation + 1
  `).run(agentId)
}

export function assertMemoryDeletionGeneration(db: DatabaseSync, agentId: string, expected?: number): void {
  if (expected !== undefined && readMemoryDeletionGeneration(db, agentId) !== expected) {
    throw new Error('memory_deletion_generation_conflict')
  }
}
