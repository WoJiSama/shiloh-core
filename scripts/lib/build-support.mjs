import fs from 'node:fs/promises'
import path from 'node:path'
import { backendRoots } from './workspace-layout.mjs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export const hash = data => createHash('sha256').update(data).digest('hex')
export async function filesUnder(directory) {
  const files = []
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Symlinks are not allowed in build output: ${file}`)
    if (entry.isDirectory()) files.push(...await filesUnder(file))
    else if (entry.isFile()) files.push(file)
  }
  return files.sort()
}
export function run(command, args, options = {}) {
  if (command === 'npm' && process.platform === 'win32') {
    return run(process.execPath, [process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], options)
  }
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`)
  return result
}
export async function digestFiles(base, files) {
  const result = {}
  for (const file of [...files].sort()) result[path.relative(base, file).replaceAll('\\', '/')] = hash(await fs.readFile(file))
  return result
}
export async function sourceHashes() {
  return digestFiles(root, [
    ...(await Promise.all(backendRoots.map(dir => filesUnder(path.join(root, dir))))).flat(),
    ...['tsconfig.backend.json', 'package.json', 'package-lock.json', 'scripts/backend-build.mjs', 'scripts/lib/build-support.mjs', 'scripts/lib/workspace-layout.mjs', 'scripts/lib/emit-backend.mjs'].map(name => path.join(root, name))
  ])
}
export async function verifyBackend(directory = path.join(root, 'dist/backend'), { source = false } = {}) {
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'))
  if (manifest.schema !== 1) throw new Error('Unsupported backend manifest')
  const actual = await digestFiles(directory, (await filesUnder(directory)).filter(file => file !== path.join(directory, 'manifest.json')))
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) throw new Error('Backend output differs from manifest; rebuild required')
  if (source && JSON.stringify(await sourceHashes()) !== JSON.stringify(manifest.sources)) throw new Error('Backend source differs from compiled output; rebuild required')
  return manifest
}

export async function consoleSourceHashes() {
  const frontend = path.join(root, 'packages/console')
  return digestFiles(frontend, [
    ...await filesUnder(path.join(frontend, 'src')),
    ...await filesUnder(path.join(frontend, 'public')),
    ...['index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json'].map(name => path.join(frontend, name)),
  ])
}

export async function verifyConsole(directory = path.join(root, 'console/frontend/dist'), { source = false } = {}) {
  const manifestFile = path.join(directory, 'build-manifest.json')
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'))
  if (manifest.schema !== 1 || !manifest.files?.['index.html']) throw new Error('Invalid console build manifest')
  const files = (await filesUnder(directory)).filter(file => file !== manifestFile)
  if (JSON.stringify(await digestFiles(directory, files)) !== JSON.stringify(manifest.files)) throw new Error('Console output differs from manifest')
  if (source && JSON.stringify(await consoleSourceHashes()) !== JSON.stringify(manifest.sources)) throw new Error('Console source differs from build manifest')
  return manifest
}
