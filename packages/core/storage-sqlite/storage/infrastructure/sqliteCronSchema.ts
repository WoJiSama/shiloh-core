export const CRON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS automation_cron_state (
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  schedule_key TEXT NOT NULL,
  cursor_minute INTEGER NOT NULL,
  pending_at INTEGER,
  queued_at INTEGER,
  active_task_id TEXT,
  CHECK (pending_at IS NULL OR active_task_id IS NULL),
  PRIMARY KEY (tenant_id, owner_user_id, rule_id)
) STRICT;
`
