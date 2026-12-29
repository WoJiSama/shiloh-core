import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function legacyFixture(root, backend, editHost = () => {}) {
  const dir = path.join(root, 'data', 'production')
  const configDir = path.join(root, 'config')
  mkdirSync(dir, { recursive: true })
  mkdirSync(configDir)
  // The first eight migrations in this tree match the DDL in d2227a53
  // byte-for-byte. Pin the inventory without requiring Git history in CI.
  const fileUrl = new URL('../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.ts', import.meta.url)
  const source = readFileSync(fileUrl, 'utf8').replaceAll('\r\n', '\n')
  const migrations = [...source.matchAll(/version: (\d+),\s*name: '([^']+)',\s*sql: `([\s\S]*?)`/gu)].slice(0, 8)
  assert.equal(migrations.length, 8)
  assert.equal(createHash('sha256').update(JSON.stringify(migrations.map(row => row.slice(1)))).digest('hex'),
    '038b45d4254a241651681d013cad959686b1188d7e782956066e2ec41a43cd78')
  const db = new DatabaseSync(path.join(dir, 'jarvis-unified.sqlite'))
  try {
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)')
    for (const [, version, name, sql] of migrations) {
      db.exec(sql)
      db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(Number(version), name, 10)
    }
    const ownerScene = 'owner:daily:owner:web%3Aowner'
    const publicScene = 'public:daily:group:10001'
    const session = db.prepare('INSERT INTO working_sessions (scope_key,trust_domain,agent_id,scope_kind,scope_id,last_seq,created_at,updated_at) VALUES (?,?,?,?,?,1,10,10)')
    session.run(ownerScene, 'owner', 'daily', 'owner', 'web:owner')
    session.run(publicScene, 'public', 'daily', 'group', '10001')
    const message = db.prepare('INSERT INTO working_messages (id,scope_key,trust_domain,agent_id,scope_kind,scope_id,seq,sender_id,sender_name,role,text,created_at) VALUES (?,?,?,?,?,?,1,?,?,?, ?,10)')
    message.run('owner-message', ownerScene, 'owner', 'daily', 'owner', 'web:owner', 'legacy-owner', 'Owner', 'user', 'owner conversation')
    message.run('public-message', publicScene, 'public', 'daily', 'group', '10001', 'guest', 'Guest', 'user', 'public conversation')
    db.prepare('INSERT INTO long_term_memories (id,scope_key,trust_domain,agent_id,scope_kind,scope_id,kind,subject_id,content,epistemic,provenance_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('memory', publicScene, 'public', 'daily', 'group', '10001', 'episode', 'guest', '北京烤鸭', 'reported',
        JSON.stringify({ sourceScopeKey: publicScene, occurredAt: 10 }), 10, 10)
    db.prepare('INSERT INTO open_loops (id,agent_id,scope_key,trust_domain,subject_id,topic,follow_up_after,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,10,50,10,10)')
      .run('loop', 'daily', publicScene, 'public', 'guest', 'private follow-up')
    db.prepare('INSERT INTO unified_commitments (id,agent_id,trust_domain,target_scope_key,target_scope_kind,target_scope_id,created_by,kind,risk_tier,title,payload_json,schedule_at,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('danger', 'daily', 'owner', ownerScene, 'owner', 'web:owner', 'legacy-owner', 'deferred_action', 'L2_CONFIRM_REQUIRED', 'write', '{}', 10, 'pending', 10, 10)
    db.prepare('INSERT INTO shiloh_journal_entries (id,agent_id,day_key,entry_text,created_at) VALUES (?,?,?,?,10)')
      .run('journal', 'daily', '2026-12-29', 'journal text')
    db.prepare('INSERT INTO qq_message_processing VALUES (?,?,?,?)').run('noise', 'sent', 'public-message', 10)
    db.prepare('INSERT INTO device_registry (device_id,name,platform,owner_user_id,session_token_hash_hex,version,last_seen_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('device', 'phone', 'android', 'legacy-owner', 'legacy-device-credential', '1', 10, 10, 10)
  } finally { db.close() }
  const secrets = []
  function model(slot, variant = 0, suffix = 'v1') {
    const baseUrl = 'https://migration-fixture.example/' + suffix
    const secret = 'synthetic-secret-' + slot + '-' + variant
    secrets.push(secret)
    return { baseUrl, name: 'fixture-' + variant, apiKeySealed: backend.credentials.sealModelKey({
      directory: dir, instance: 'qq-production', slot, baseUrl,
    }, secret) }
  }
  const host = {
    version: 1, instance: 'qq-production', model: { ...model('model'), alternates: [model('model', 1)] },
    connections: [{ id: 'legacy', url: 'ws://127.0.0.1:9911' }],
    vision: model('vision'), developmentModel: model('developmentModel'), midtermSummary: model('midtermSummary'),
    personMemoryExtraction: model('personMemoryExtraction'), groupMemoryExtraction: model('groupMemoryExtraction'),
    semanticMemory: { enabled: false, embedding: model('semanticMemory.embedding', 0, 'embeddings') },
    tools: { search: model('tools.search'), images: { generation: [model('tools.images.generation'), model('tools.images.generation', 1)],
      edit: model('tools.images.edit') } },
  }
  editHost(host)
  const personas = { personas: Array.from({ length: 4 }, (_, index) => ({ id: 'persona-' + index, name: 'Persona ' + index })) }
  const bindings = { version: 1, agents: [{ id: 'daily', personaId: 'default' }], bindings: [],
    connections: [{ id: 'legacy', platform: 'qq', namespace: 'global', accountId: '123456001' }] }
  const file = path.join(configDir, 'agent-config.sqlite')
  backend.config.initializeStandaloneConfigDatabase(file, backend.config.nextStandaloneConfigDatabaseContent({
    format: 'json', host: JSON.stringify(host), personas: JSON.stringify(personas), bindings: JSON.stringify(bindings),
  }))
  return { host, secrets, file, dir, personas }
}

/** Matches the production inventory counts using only deterministic synthetic rows. */
export function legacyVolumeFixture(root, backend) {
  const fixture = legacyFixture(root, backend)
  const db = new DatabaseSync(path.join(fixture.dir, 'jarvis-unified.sqlite'))
  try {
    db.exec(`BEGIN IMMEDIATE;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<26)
      INSERT INTO working_sessions (scope_key,trust_domain,agent_id,scope_kind,scope_id,last_seq,created_at,updated_at)
      SELECT 'public:daily:group:'||(11000+i),'public','daily','group',11000+i,0,10,10 FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<23502),
      scenes AS (SELECT *,row_number() OVER (ORDER BY scope_key)-1 AS scene_no FROM working_sessions)
      INSERT INTO working_messages (id,scope_key,trust_domain,agent_id,scope_kind,scope_id,seq,sender_id,sender_name,role,text,created_at)
      SELECT 'synthetic-message-'||i,scope_key,trust_domain,agent_id,scope_kind,scope_id,(i-1)/28+2,
      'fixture-person','Fixture',CASE WHEN i%2=0 THEN 'assistant' ELSE 'user' END,'Synthetic conversation '||i,10
      FROM n JOIN scenes ON scene_no=(i-1)%28;
      UPDATE working_sessions SET last_seq=(SELECT max(seq) FROM working_messages WHERE working_messages.scope_key=working_sessions.scope_key);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2647)
      INSERT INTO long_term_memories (id,scope_key,trust_domain,agent_id,scope_kind,scope_id,kind,subject_id,content,epistemic,
      provenance_json,tags_json,embedding_json,embedding_model,created_at,updated_at)
      SELECT 'synthetic-memory-'||i,scope_key,trust_domain,agent_id,scope_kind,scope_id,'episode','fixture-person',
      '北京烤鸭和合成会话回忆 '||i,'reported',json_object('sourceScopeKey',scope_key,'occurredAt',10),
      '["回忆","旅行"]','[1,0]','fixture-vector',10,10
      FROM n JOIN working_sessions ON scope_key='public:daily:group:'||(11001+(i-1)%26);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<152)
      INSERT INTO open_loops (id,agent_id,scope_key,trust_domain,subject_id,topic,follow_up_after,expires_at,created_at,updated_at)
      SELECT 'synthetic-loop-'||i,'daily','public:daily:group:10001','public','fixture-person','Synthetic follow-up '||i,10,50,10,10 FROM n;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<27)
      INSERT INTO unified_commitments (id,agent_id,trust_domain,target_scope_key,target_scope_kind,target_scope_id,created_by,kind,risk_tier,title,payload_json,schedule_at,status,created_at,updated_at)
      SELECT 'synthetic-task-'||i,'daily','owner','owner:daily:owner:web%3Aowner','owner','web:owner','legacy-owner',
      CASE WHEN i%3=0 THEN 'deferred_action' ELSE 'reminder' END,
      CASE WHEN i%3=0 THEN 'L2_CONFIRM_REQUIRED' ELSE 'L0_READ' END,'Synthetic commitment '||i,'{}',10,'pending',10,10 FROM n;
      INSERT INTO device_registry (device_id,name,platform,owner_user_id,session_token_hash_hex,version,last_seen_at,created_at,updated_at)
      VALUES ('synthetic-device-2','Second synthetic device','android','legacy-owner','legacy-device-credential','1',10,10,10),
      ('synthetic-device-3','Third synthetic device','android','legacy-owner','legacy-device-credential','1',10,10,10);
      INSERT INTO shiloh_inner_state VALUES ('daily','synthetic activity','synthetic thought',50,NULL,'[]',NULL,NULL,NULL,0,'',0,0,NULL,10);
      INSERT INTO shiloh_journal_entries (id,agent_id,day_key,entry_text,created_at)
      VALUES ('synthetic-journal-2','daily','2026-12-28','Synthetic diary',10),
      ('synthetic-journal-3','daily','2026-12-27','Synthetic diary',10),
      ('synthetic-journal-4','daily','2026-12-26','Synthetic diary',10);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10393)
      INSERT INTO qq_message_processing SELECT 'synthetic-ignored-'||i,'no_reply',NULL,10 FROM n;
      COMMIT;`)
  } finally { db.close() }
  return fixture
}
