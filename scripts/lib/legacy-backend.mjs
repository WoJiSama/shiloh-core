import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../dist/backend/', import.meta.url))
export async function legacyBackend(directory = root) {
  const load = file => import(pathToFileURL(path.join(directory, file)).href)
  const [database, migrations, authority, memory, pool, domain, credentials, config, hostConfig, poolSchema] = await Promise.all([
    load('modules/sql/infrastructure/database.js'),
    load('modules/sql/infrastructure/migrations.js'),
    load('modules/sql/infrastructure/identity.js'),
    load('modules/memory/infrastructure/memory.js'),
    load('modules/accounts/infrastructure/accountPool.js'),
    load('modules/storage/domain/unifiedStorageDomain.js'),
    load('bootstrap/standaloneModelCredentials.js'),
    load('bootstrap/standaloneAgentConfigDatabase.js'),
    load('bootstrap/standaloneStandardHost.js'),
    load('modules/accounts/infrastructure/accountSchema.js'),
  ])
  return { database, migrations, authority, memory, pool, domain, credentials, config, hostConfig, poolSchema }
}
export const digest = value => createHash('sha256').update(value).digest('hex')
