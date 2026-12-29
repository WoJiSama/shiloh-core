import { parseArgs } from 'node:util'
import { databaseUrl, openDatabase, poolSettings } from '../dist/backend/modules/sql/infrastructure/database.js'
import { migratePlatform, migrateLog } from '../dist/backend/modules/sql/infrastructure/migrations.js'

const { values } = parseArgs({ options: { plan:{type:'boolean'}, apply:{type:'boolean'}, verify:{type:'boolean'}, file:{type:'string'} } })
const modes = ['plan','apply','verify'].filter(m => values[m])
if (modes.length !== 1) throw new Error('Specify exactly one of --plan, --apply or --verify')
const env = process.env
const url = databaseUrl(env)
const settings = poolSettings(env)
if (!url && !values.file) throw new Error('Specify --file for the SQLite platform database')
async function run(url, migration) {
  const db = await openDatabase(values.file, url, settings)
  try { return await migration(db, modes[0]) } finally { await db.close() }
}
try {
  const primary = await run(url, migratePlatform)
  const log = env.LOG_DATABASE_URL && env.LOG_DATABASE_URL !== url ? await run(env.LOG_DATABASE_URL, migrateLog) : undefined
  console.log(JSON.stringify({ primary, log }))
} catch { console.error('SQL migration failed. Check the server version, permissions, character set, schema and checksums.'); process.exitCode = 1 }
