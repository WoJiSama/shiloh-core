import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hash = data => createHash('sha256').update(data).digest('hex')

async function filesUnder(dir) {
  const result = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...await filesUnder(full))
    else if (entry.isFile()) result.push(full)
  }
  return result.sort()
}

async function digestFiles(base, files) {
  const entries = await Promise.all(files.map(async file => [
    path.relative(base, file).replaceAll('\\', '/'),
    hash(await readFile(file)),
  ]))
  return Object.fromEntries(entries.sort((a, b) => a[0].localeCompare(b[0])))
}

async function resolveCommit() {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (/^[0-9a-f]{40}$/iu.test(sha)) return sha
  } catch { /* Installed release directories are not Git checkouts. */ }
  try {
    const manifest = JSON.parse(await readFile(path.join(root, 'release-manifest.json'), 'utf8'))
    if (typeof manifest.commit === 'string' && manifest.commit.trim()) return manifest.commit.trim()
  } catch { /* Fallback to unknown when no release manifest exists. */ }
  return undefined
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function localImportSpecifiers(source) {
  const specifiers = new Set()
  const pattern = /(?:\bimport\s+(?:[^'";]*?\s+from\s+)?|\bexport\s+[^'";]*?\s+from\s+|\bimport\s*\()\s*['"](\.[^'"]+)['"]/gu
  for (const match of source.matchAll(pattern)) specifiers.add(match[1])
  return [...specifiers]
}

async function resolveLocalModule(importer, specifier) {
  const candidate = path.resolve(path.dirname(importer), specifier)
  const candidates = path.extname(candidate) ? [candidate] : [candidate, `${candidate}.js`, path.join(candidate, 'index.js')]
  for (const file of candidates) {
    try {
      if ((await stat(file)).isFile() && path.extname(file) === '.js') return file
    } catch { /* The next ESM resolution candidate may exist. */ }
  }
  return undefined
}

export async function traceLocalEsmImports({ backendRoot, entryFiles }) {
  const rootDir = path.resolve(backendRoot)
  const pending = entryFiles.map(file => path.resolve(file))
  const visited = new Set()
  const bundled = new Set()
  while (pending.length) {
    const importer = pending.pop()
    if (!importer || visited.has(importer)) continue
    visited.add(importer)
    const source = await readFile(importer, 'utf8')
    for (const specifier of localImportSpecifiers(source)) {
      const resolved = await resolveLocalModule(importer, specifier)
      if (!resolved) {
        const candidate = path.resolve(path.dirname(importer), specifier)
        if (isWithin(rootDir, candidate)) throw new Error(`Could not resolve local ESM import ${specifier} from ${importer}`)
        continue
      }
      if (!isWithin(rootDir, resolved)) continue
      if (!bundled.has(resolved)) {
        bundled.add(resolved)
        pending.push(resolved)
      }
    }
  }
  return [...bundled].sort()
}

export function stampedNodeVersion(baseVersion, commit, explicitVersion) {
  if (explicitVersion !== undefined) return explicitVersion
  return commit ? `${baseVersion}+${commit.slice(0, 12)}` : baseVersion
}

const runners = [
  'scripts/run-server-ops-node.mjs',
  'scripts/run-pc-desktop-node.mjs',
  'scripts/run-smarthome-bridge.mjs',
  'scripts/install-local-ops-node.mjs',
  'scripts/install-windows-pc-node.mjs',
]
const compiledDirs = ['dist/backend/contracts', 'dist/backend/modules/devices']
const smartHomeRuntime = [
  'dist/backend/modules/smarthome/domain/smartHomePolicy.js',
  'dist/backend/modules/smarthome/infrastructure/homeAssistantAdapter.js',
  'dist/backend/modules/smarthome/infrastructure/smartHomeBridgeNode.js',
]

async function main(args) {
  const { values } = parseArgs({ args, options: { 'out-dir': { type: 'string' }, version: { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('Usage\n  node scripts/pack-node.mjs [--out-dir <dir>] [--version <version>]')
    return
  }

  const outDir = path.resolve(values['out-dir'] ?? path.join(root, '.release/shiloh-node'))
  const { version: baseVersion } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const commit = await resolveCommit()
  const manifestCommit = commit ?? '0000000000000000000000000000000000000000'
  const version = stampedNodeVersion(baseVersion, commit, values.version)
  const createdAt = Date.now()
  const releaseId = `${manifestCommit.slice(0, 12)}-${createdAt}`
  const tarballFile = `shiloh-node-${releaseId}.tar.gz`
  const manifestFile = 'node-release-manifest.json'
  const compiledFiles = (await Promise.all(compiledDirs.map(dir => filesUnder(path.join(root, dir))))).flat()
  const tracedFiles = await traceLocalEsmImports({
    backendRoot: path.join(root, 'dist/backend'),
    entryFiles: [
      ...runners.map(file => path.join(root, file)),
      ...compiledFiles,
      ...smartHomeRuntime.map(file => path.join(root, file)),
    ],
  })
  const sourceSet = new Set([
    ...runners,
    ...smartHomeRuntime,
    ...compiledFiles.map(file => path.relative(root, file)),
    ...tracedFiles.map(file => path.relative(root, file)),
  ])
  const sources = [...sourceSet].sort()

  await mkdir(outDir, { recursive: true })
  const workspace = await mkdtemp(path.join(outDir, '.pack-node-'))
  try {
    const staging = path.join(workspace, 'node')
    for (const file of sources) {
      const target = path.join(staging, file)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(path.join(root, file), target)
    }
    await writeFile(path.join(staging, 'package.json'), JSON.stringify({ name: 'shiloh-node', version, type: 'module', private: true }, null, 2) + '\n')
    const files = await digestFiles(staging, await filesUnder(staging))

    const tarball = path.join(workspace, tarballFile)
    execFileSync('tar', ['-czf', tarball, '-C', staging, 'package.json', 'scripts', 'dist'], { shell: false })
    const archive = await readFile(tarball)
    const manifest = {
      schema: 1, releaseId, version, commit: manifestCommit, createdAt, tarballFile,
      sha256: hash(archive), sizeBytes: archive.byteLength, files,
    }
    await writeFile(path.join(workspace, manifestFile), JSON.stringify(manifest, null, 2) + '\n')
    await rename(tarball, path.join(outDir, tarballFile))
    await rename(path.join(workspace, manifestFile), path.join(outDir, manifestFile))
    console.log(path.join(outDir, manifestFile))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)) }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Node packaging failed.')
    process.exitCode = 1
  }
}
