export const NOTIFICATIONS_SQL = `
  CREATE TABLE notification_preferences (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
    alerts INTEGER NOT NULL CHECK(alerts IN (0,1)), morning INTEGER NOT NULL CHECK(morning IN (0,1)),
    morning_time TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id)
  ) STRICT;
  CREATE TABLE notification_deliveries (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('approval','failure','service','switch','morning')),
    at INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (tenant_id,owner_user_id,delivery_id)
  ) STRICT;
  CREATE INDEX notification_recent ON notification_deliveries(tenant_id,owner_user_id,at);
  CREATE TRIGGER notification_policy_version AFTER UPDATE OF settings ON account_pool_settings
  WHEN json_extract(OLD.settings,'$.accountSwitch') IS NOT json_extract(NEW.settings,'$.accountSwitch')
  BEGIN
    UPDATE notification_preferences SET revision=revision+1 WHERE tenant_id=NEW.tenant_id AND owner_user_id=NEW.owner_user_id;
  END;
`
