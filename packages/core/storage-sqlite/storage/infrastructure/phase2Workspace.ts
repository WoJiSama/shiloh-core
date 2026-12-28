export const WORKSPACE_SQL = `
  CREATE TABLE workspace_roles (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, agent_id TEXT NOT NULL, persona_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 64), created_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id,agent_id,persona_id),
    UNIQUE (tenant_id,owner_user_id,agent_id,name)
  ) STRICT;
  CREATE TABLE workspace_sessions (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, agent_id TEXT NOT NULL, persona_id TEXT NOT NULL,
    session_id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 96),
    focus_device_id TEXT, revision INTEGER NOT NULL CHECK(revision>0), created_at INTEGER NOT NULL,
    FOREIGN KEY (tenant_id,owner_user_id,agent_id,persona_id)
      REFERENCES workspace_roles(tenant_id,owner_user_id,agent_id,persona_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX workspace_by_role ON workspace_sessions(tenant_id,owner_user_id,agent_id,persona_id,created_at);
  CREATE TRIGGER workspace_detach_device AFTER UPDATE OF status ON enrolled_devices WHEN NEW.status <> 'approved'
  BEGIN
    UPDATE workspace_sessions SET focus_device_id=NULL, revision=revision+1
      WHERE tenant_id=NEW.tenant_id AND owner_user_id=NEW.owner_user_id AND focus_device_id=NEW.device_id;
  END;
`
