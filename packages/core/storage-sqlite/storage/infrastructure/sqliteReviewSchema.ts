export const REVIEW_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_review_snapshots (
  scope TEXT NOT NULL,
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS workspace_review_snapshots_subject
  ON workspace_review_snapshots (tenant_id, owner_id, agent_id);
CREATE TABLE IF NOT EXISTS workspace_review_threads (
  scope TEXT NOT NULL,
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (scope, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS workspace_review_threads_subject
  ON workspace_review_threads (tenant_id, owner_id, agent_id);
`
