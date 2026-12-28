const scope = `
  tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  persona_id TEXT NOT NULL, subject_id TEXT NOT NULL, scope_key TEXT NOT NULL
`
const identity = 'tenant_id,owner_user_id,agent_id,persona_id,subject_id,scope_key'
const buckets = "CHECK (bucket IN ('global_pref','env_stack','repo_lesson','cold_archive'))"
const erasure = `
  DELETE FROM experience_entries WHERE agent_id=NEW.agent_id AND (subject_id=NEW.subject_id OR owner_user_id=NEW.subject_id)
    AND (NEW.scope_key='' OR scope_key=NEW.scope_key);
  DELETE FROM experience_drafts WHERE agent_id=NEW.agent_id AND (subject_id=NEW.subject_id OR owner_user_id=NEW.subject_id)
    AND (NEW.scope_key='' OR scope_key=NEW.scope_key);
  DELETE FROM experience_occurrences WHERE agent_id=NEW.agent_id AND (subject_id=NEW.subject_id OR owner_user_id=NEW.subject_id)
    AND (NEW.scope_key='' OR scope_key=NEW.scope_key);
  DELETE FROM experience_encounters WHERE agent_id=NEW.agent_id AND (subject_id=NEW.subject_id OR owner_user_id=NEW.subject_id)
    AND (NEW.scope_key='' OR scope_key=NEW.scope_key);
`

export const EXPERIENCE_SQL = `
  CREATE TABLE experience_entries (
    ${scope}, id TEXT PRIMARY KEY, bucket TEXT NOT NULL ${buckets},
    summary TEXT NOT NULL, normalized TEXT NOT NULL, criteria TEXT NOT NULL, fingerprint TEXT,
    last_used_at INTEGER NOT NULL, unhelpful_streak INTEGER NOT NULL DEFAULT 0,
    UNIQUE (${identity},bucket,normalized)
  ) STRICT;
  CREATE TABLE experience_drafts (
    ${scope}, id TEXT PRIMARY KEY, bucket TEXT NOT NULL ${buckets},
    summary TEXT NOT NULL, normalized TEXT NOT NULL, criteria TEXT NOT NULL, fingerprint TEXT,
    source TEXT NOT NULL CHECK(source IN ('manual','verified_repair','repeated_error')),
    generation INTEGER NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE (${identity},bucket,normalized)
  ) STRICT;
  CREATE TABLE experience_occurrences (
    ${scope}, fingerprint TEXT NOT NULL, execution_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
    PRIMARY KEY (${identity},fingerprint,execution_id)
  ) STRICT;
  CREATE TABLE experience_encounters (
    ${scope}, fingerprint TEXT NOT NULL, execution_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
    PRIMARY KEY (${identity},fingerprint,execution_id)
  ) STRICT;
  CREATE TABLE experience_feedback (
    entry_id TEXT NOT NULL REFERENCES experience_entries(id) ON DELETE CASCADE,
    execution_id TEXT NOT NULL, helpful INTEGER NOT NULL CHECK(helpful IN (0,1)), created_at INTEGER NOT NULL,
    PRIMARY KEY(entry_id,execution_id)
  ) STRICT;
  CREATE TABLE experience_promotions (
    entry_id TEXT NOT NULL REFERENCES experience_entries(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL, receipt_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL,
    PRIMARY KEY(entry_id,device_id)
  ) STRICT;
  CREATE INDEX experience_entries_scope ON experience_entries (${identity},bucket);
  CREATE INDEX experience_drafts_scope ON experience_drafts (${identity},created_at);
  CREATE TRIGGER experience_global_cap_insert BEFORE INSERT ON experience_entries
  WHEN NEW.bucket='global_pref' AND (SELECT COUNT(*) FROM experience_entries
      WHERE tenant_id=NEW.tenant_id AND owner_user_id=NEW.owner_user_id AND bucket='global_pref')>=10
  BEGIN SELECT RAISE(ABORT,'experience_global_limit'); END;
  CREATE TRIGGER experience_global_cap_update BEFORE UPDATE OF bucket,tenant_id,owner_user_id ON experience_entries
  WHEN NEW.bucket='global_pref' AND (OLD.bucket<>'global_pref' OR OLD.tenant_id<>NEW.tenant_id OR OLD.owner_user_id<>NEW.owner_user_id)
    AND (SELECT COUNT(*) FROM experience_entries
      WHERE tenant_id=NEW.tenant_id AND owner_user_id=NEW.owner_user_id AND bucket='global_pref')>=10
  BEGIN SELECT RAISE(ABORT,'experience_global_limit'); END;
  CREATE TRIGGER experience_erase_insert AFTER INSERT ON memory_redactions BEGIN ${erasure} END;
  CREATE TRIGGER experience_erase_update AFTER UPDATE ON memory_redactions BEGIN ${erasure} END;
`
