import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { verifyBackend } from './lib/build-support.mjs'
import { runPlatformRecovery } from './recover-platform.mjs'
import { openDatabase } from '../dist/backend/modules/sql/infrastructure/database.js'
import { migrate } from '../dist/backend/modules/sql/infrastructure/schema.js'
import { migratePlatform, platformMigrations } from '../dist/backend/modules/sql/infrastructure/migrations.js'

await verifyBackend(undefined, { source: true })
const root = mkdtempSync(join(process.cwd(), '.build-35-'))
const legacyChecksums = [
  'a2f289614d7ac451b525805b5d8e166b16b28142b606f1548d05ddb421c1502e',
  '6bbaf9427f7039f3ef4c24076c8e1ebeb5f9fbf2a485b850dc59fdfd2ad7c394',
  '837f099225825743be5c9cf15e5941cca513a45e8a7a35203f304270283ecadb',
  '5263f08f6f95f95a5ab489e2c1f03ba8780d14fe814839cf6c1c5482044856b7',
]
// Run the actual dialect descriptor, identifier, index-width and version checks.
// This read-only executor represents an empty ledger. It never talks to a server
// or claims that the database engine has executed the generated DDL.
const planned = ['postgres', 'mysql']
async function checkPlan(dialect) {
  const tx = {
    dialect,
    async one(sql, params) {
      if (dialect === 'mysql' && sql.startsWith('SELECT GET_LOCK(')) return { acquired: 1 }
      assert.match(sql, /^SELECT 1 FROM information_schema[.]tables /)
      assert.deepEqual(params, ['shiloh_schema_versions'])
      return undefined
    },
    async query(sql) {
      assert.match(sql, dialect === 'mysql' ? /^SELECT RELEASE_LOCK/ : /^SELECT pg_advisory_xact_lock/)
      return []
    }
  }
  const db = {dialect, exclusive: async (work, options) => {
    assert.equal(options.mode, 'read')
    return work(tx)
  }}
  for (const end of [30,31,32,33,34,35]) {
    const versions = platformMigrations.slice(0,end-26)
    const plan = await migrate(db, 'plan', versions)
    assert.equal(plan.latest, end)
    assert.deepEqual(plan.pending, versions.map(item => item.version))
  }
}
const filename = join(root, 'source.sqlite')
const snapshot = join(root, 'archive.json')
const old = join(root, 'v30.json')
const recovery = args => runPlatformRecovery(args, { env: {} })
const ledger = 'SELECT schema_no,digest_hex FROM shiloh_schema_versions ORDER BY schema_no'
const scope = ['tenant','owner','owner']
try {
  for (const dialect of planned) await checkPlan(dialect)
  const db = await openDatabase(filename)
  try {
    const v30 = platformMigrations.slice(0,4)
    await migrate(db,'apply',v30)
    assert.deepEqual((await db.query(ledger)).map(r => r.digest_hex),legacyChecksums)
    const data = v30.flatMap(item => item.tables).map(({name}) => ({name,rows:[]}))
    assert.equal(data.length,47)
    const row = [...scope,'中文🍀','kind',1,'{}',1]
    await db.execute('INSERT INTO platform_documents VALUES (?,?,?,?,?,?,?,?)',row)
    data.find(t=>t.name==='platform_documents').rows.push(row)
    const payload = {format:1,schemaVersion:30,data}
    writeFileSync(old,JSON.stringify({payload,checksum:createHash('sha256').update(JSON.stringify(payload)).digest('hex')}))
    assert.deepEqual((await migratePlatform(db,'plan')).pending,[31,32,33,34,35])
    for (const version of [31,32,33,34,35]) {
      const versions = platformMigrations.slice(0,version-26)
      assert.deepEqual((await migrate(db,'apply',versions)).pending,[version])
      assert.deepEqual((await migrate(db,'verify',versions)).pending,[])
      if (version >= 34) assert.equal(versions.flatMap(item => item.tables).length, version === 34 ? 65 : 74)
    }
    assert.deepEqual((await migratePlatform(db,'apply')).pending,[])
    assert.deepEqual((await db.query(ledger)).slice(0,4).map(r=>r.digest_hex),legacyChecksums)
    assert.equal((await db.one('SELECT document_kind FROM platform_documents')).document_kind,row[3])
    for (const table of ['execution_policies','workflow_plans','project_slots','coordinator_children']) {
      await db.execute('INSERT INTO '+table+' VALUES (?,?,?,?,?,?,?,?)',[...scope,'a',table==='coordinator_children'?'RUNNING':'active',1,1,'{}'])
    }
    await assert.rejects(migrate(db,'verify',v30),/Unknown schema/)
  } finally { await db.close() }
  const backup = await recovery(['backup','--offline','--snapshot',snapshot,'--file',filename])
  assert.equal(backup.tables,74)
  for (const archive of [snapshot,old]) {
    await recovery(['verify','--snapshot',archive])
    const target = archive+'.sqlite'
    const report = await recovery(['restore','--offline','--snapshot',archive,'--file',target])
    assert.equal(report.schemaVersion,35)
    const restored = await openDatabase(target)
    try {
      await migratePlatform(restored,'verify')
      assert.equal((await restored.one('SELECT document_kind FROM platform_documents')).document_kind,'中文🍀')
      if (archive===snapshot) {
        for (const [table,state] of Object.entries({execution_policies:'revoked',workflow_plans:'frozen',project_slots:'quarantined',coordinator_children:'UNKNOWN'})) {
          assert.equal((await restored.one('SELECT state_code FROM '+table)).state_code,state)
        }
      }
    } finally { await restored.close() }
  }
  console.log(JSON.stringify({ok:true,dialect:'sqlite',versions:[30,31,32,33,34,35],legacyChecksums:4,archives:2,tables:74,offlinePlans:planned}))
} finally { rmSync(root,{recursive:true,force:true}) }
