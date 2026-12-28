export const GIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS controlled_git_worktrees (
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  root TEXT NOT NULL UNIQUE,
  repository TEXT NOT NULL,
  head TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, owner_user_id, workspace_id, worktree_id)
) STRICT;

CREATE TABLE IF NOT EXISTS controlled_git_edits (
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  root TEXT NOT NULL,
  file TEXT NOT NULL,
  file_state TEXT NOT NULL,
  PRIMARY KEY (tenant_id, owner_user_id, workspace_id, task_id, session_id, root, file)
) STRICT;

CREATE TABLE IF NOT EXISTS controlled_git_commits (
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  head TEXT NOT NULL,
  parent TEXT NOT NULL,
  PRIMARY KEY (tenant_id, owner_user_id, repository, head)
) STRICT;
`
