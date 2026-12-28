export const CONFIG_SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cli_config_sync_heads (
  scope TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  policy_digest TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS cli_config_sync_reports (
  scope TEXT NOT NULL,
  device_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  state TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (scope, device_id)
) WITHOUT ROWID;
`
