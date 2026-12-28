export const CLI_NODE_SQL = `
CREATE TABLE IF NOT EXISTS subscription_cli_execution (
  execution_id TEXT PRIMARY KEY,
  request_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'unknown')),
  evidence_sha256 TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
) STRICT;
`;
