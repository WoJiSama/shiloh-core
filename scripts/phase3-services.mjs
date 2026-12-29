import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { runSqlContract } from '../tests/helpers/p3ServiceSql.mjs'
import { runRedisContract } from '../tests/helpers/p3ServiceRedis.mjs'

const permitted = new Set(['127.0.0.1', '[::1]'])
const root = fileURLToPath(new URL('../dist/backend/', import.meta.url))
const runtime = process.env.SHILOH_PHASE3_BACKEND_DIR ? path.resolve(process.env.SHILOH_PHASE3_BACKEND_DIR) : root

function endpoint(value, schemes) {
  if (!value) throw new Error('Service endpoint is required')
  let url
  try { url = new URL(value) } catch { throw new Error('Malformed service endpoint') }
  if (!schemes.includes(url.protocol) || !permitted.has(url.hostname) || url.search || url.hash) {
    throw new Error('Only explicit loopback service endpoints are allowed')
  }
  return url
}

async function main() {
  let values
  try {
    ({ values } = parseArgs({ options: {
      sql: { type: 'boolean' }, sqlite: { type: 'boolean' }, redis: { type: 'boolean' },
    } }))
  } catch { throw new Error('Invalid contract arguments') }
  const selected = ['sql', 'sqlite', 'redis'].filter(flag => values[flag])
  if (selected.length !== 1) throw new Error('Pass exactly one of --sqlite, --sql or --redis')
  const mode = selected[0]
  const load = suffix => import(pathToFileURL(path.join(runtime, suffix)).href)
  let url, alertDatabase
  if (mode === 'sql') {
    if (process.env.SQL_DSN && process.env.SQL_DSN !== process.env.DATABASE_URL) throw new Error('Conflicting SQL endpoints')
    url = endpoint(process.env.DATABASE_URL, ['postgres:', 'postgresql:', 'mysql:'])
    if (!/^\/(?:shiloh_p3|shiloh_phase3_contract(?:_[a-z0-9]+)?)$/u.test(url.pathname)) {
      throw new Error('Use a dedicated Phase 3 contract database')
    }
  } else if (mode === 'redis') {
    url = endpoint(process.env.REDIS_URL, ['redis:'])
    if (process.env.SHILOH_CONTRACT_PG_URL) {
      alertDatabase = endpoint(process.env.SHILOH_CONTRACT_PG_URL, ['postgres:', 'postgresql:'])
      if (alertDatabase.pathname !== '/shiloh_p3') throw new Error('Use the separate Phase 3 contract database for alerts')
    }
  }
  const temporary = await mkdtemp(path.join(tmpdir(), 'shiloh-p3-service-'))
  let stage = 'startup'
  try {
    const report = new Set()
    const check = async (name, work) => {
      stage = name
      await work()
      report.add(name)
    }
    if (mode === 'redis') await runRedisContract({ load, check, temporary, url, alertDatabase })
    else await runSqlContract({ load, check, temporary, url })
    console.log(JSON.stringify({ mode, result: 'passed', checks: [...report] }))
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/u.test(error.code) ? error.code : undefined
    console.error(JSON.stringify({ mode, result: 'failed', stage, code }))
    process.exitCode = 1
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

try { await main() }
catch (error) { console.error('Phase 3 contract could not start: ' + error.message); process.exitCode = 1 }
