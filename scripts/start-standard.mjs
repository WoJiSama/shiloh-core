import path from 'node:path'
import { parseArgs } from 'node:util'
import { ensureBackendArtifacts } from '../utils/backendArtifactGuard.js'

export async function useStandardStartup(args, env = process.env) {
  if (env.DATABASE_URL || env.SQL_DSN || env.SHILOH_STANDARD_SQL === '1') return true
  // Legacy maintenance commands and channel assemblies keep their own loader.
  let file
  try {
    const { values } = parseArgs({ args, options: { config: { type: 'string' }, check: { type: 'boolean' } } })
    file = values.config ?? 'config/agent-config.sqlite'
  } catch { return false }
  const { isStandardStartup } = await import('../dist/backend/bootstrap/standaloneStandardHost.js')
  return isStandardStartup(file)
}

export async function startStandard(args) {
  const { values } = parseArgs({ args, options:{
    config:{type:'string',default:'config/agent-config.sqlite'}, check:{type:'boolean'},
    'init-standard':{type:'boolean'}, container:{type:'boolean'},
  } })
  const file = path.resolve(values.config)
  const { initializeStandardHost, readStandardConfig, openStandardHost } =
    await import('../dist/backend/bootstrap/standaloneStandardHost.js')
  if (values['init-standard']) {
    if (values.check) throw new Error('Separate initialization and validation')
    initializeStandardHost(file, {container:values.container})
    return
  }
  const config = readStandardConfig(file)
  if (values.check) {
    const {databaseUrl, poolSettings} = await import('../dist/backend/modules/sql/infrastructure/database.js')
    databaseUrl(process.env)
    poolSettings(process.env)
    console.log('Standard configuration checked')
    return
  }
  if (!config.console.enabled) throw new Error('Console listener is required')
  const stop = new AbortController()
  const shutdown = () => stop.abort()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  const host = await openStandardHost(config, {hostMode:'standard',signal:stop.signal,onLost:()=>{
    process.exitCode=1
    shutdown()
  }})
  try {
    console.log('Standard host listening on port ' + host.address.port)
    if (!stop.signal.aborted) await new Promise(resolve=>stop.signal.addEventListener('abort',resolve,{once:true}))
  } finally {
    await host.close()
    process.off('SIGTERM',shutdown)
    process.off('SIGINT',shutdown)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === (await import('node:url')).fileURLToPath(import.meta.url)) {
  try {
    await ensureBackendArtifacts()
    await startStandard(process.argv.slice(2))
  } catch {
    console.error('Standard host failed. Check configuration, credentials, database and lease status.')
    process.exitCode = 1
  }
}
