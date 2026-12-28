export const ACCOUNT_POOL_SQL = `
  CREATE TABLE account_pool_entries (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, id TEXT NOT NULL,
    track TEXT NOT NULL CHECK (track IN ('cli','api')),
    label TEXT NOT NULL, provider TEXT NOT NULL, subject_id TEXT NOT NULL,
    position INTEGER NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    local_cooldown INTEGER, config TEXT NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id,id)
  ) STRICT;
  CREATE TABLE account_pool_settings (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, settings TEXT NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id)
  ) STRICT;
`
