import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'

const directory = process.env.SHILOH_STATE_DIR ?? '/var/lib/shiloh'
const ticketFile = path.join(directory,'setup-ticket.json')
const config = path.join(directory,'agent-config.sqlite')
const users = path.join(directory,'data/shiloh/console/users.json')
const arguments_ = process.argv.slice(2)

try {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw new Error('Invalid container state directory')
  mkdirSync(directory,{recursive:true,mode:0o700})
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('Invalid private state directory')
  if (arguments_[0] === 'create-setup-ticket' && (arguments_.length === 1 || arguments_.length === 2 && arguments_[1]==='--replace')) {
    if (existsSync(users)) throw new Error('An account already exists')
    const replacement = arguments_.length === 2 ? ticketFile+'.'+randomBytes(8).toString('hex') : ticketFile
    writeFileSync(replacement,JSON.stringify({
      token:randomBytes(32).toString('base64url'),expiresAt:Date.now()+30*60_000,
    })+'\n',{flag:'wx',mode:0o600})
    if (replacement !== ticketFile) renameSync(replacement,ticketFile)
    console.log('Setup ticket file created. Inspect the private file directly and restart the Hub.')
  } else {
    if (arguments_.length) throw new Error('Unknown container command')
    const {ensureBackendArtifacts} = await import('../utils/backendArtifactGuard.js')
    await ensureBackendArtifacts()
    if (!existsSync(config)) {
      const {initializeStandardHost} = await import('../dist/backend/bootstrap/standaloneStandardHost.js')
      initializeStandardHost(config,{container:true})
    }
    const {startStandard, useStandardStartup} = await import('./start-standard.mjs')
    const args = ['--config',config]
    if (await useStandardStartup(args)) await startStandard(args)
    else {
      const {main} = await import('../dist/backend/bootstrap/standaloneAgent.js')
      await main(args,{restartOnConfigSave:true})
    }
  }
} catch {
  console.error('The container command could not complete. Check the private state directory and release files.')
  process.exitCode = 1
}
