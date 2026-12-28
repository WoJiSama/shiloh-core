export const IDLE_QUOTA_SQL = `
  CREATE TABLE idle_quota_rules (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    rule_id TEXT NOT NULL, rule_json TEXT NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id,agent_id,rule_id)
  ) STRICT;
  CREATE TRIGGER idle_quota_rule_erasure_insert AFTER INSERT ON memory_redactions WHEN NEW.scope_key=''
  BEGIN DELETE FROM idle_quota_rules WHERE agent_id=NEW.agent_id AND owner_user_id=NEW.subject_id; END;
  CREATE TRIGGER idle_quota_rule_erasure_update AFTER UPDATE ON memory_redactions WHEN NEW.scope_key=''
  BEGIN DELETE FROM idle_quota_rules WHERE agent_id=NEW.agent_id AND owner_user_id=NEW.subject_id; END;
  CREATE TABLE idle_quota_claims (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    rule_id TEXT NOT NULL, window_key TEXT NOT NULL, task_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id,agent_id,rule_id,window_key),
    UNIQUE (tenant_id,owner_user_id,task_id)
  ) STRICT;
`
