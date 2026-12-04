import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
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
  return '0000000000000000000000000000000000000000'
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
  const { values } = parseArgs({ args, options: { 'out-dir': { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('Usage\n  node scripts/pack-node.mjs [--out-dir <dir>]')
    return
  }

  const outDir = path.resolve(values['out-dir'] ?? path.join(root, '.release/shiloh-node'))
  const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const commit = await resolveCommit()
  const createdAt = Date.now()
  const releaseId = `${commit.slice(0, 12)}-${createdAt}`
  const tarballFile = `shiloh-node-${releaseId}.tar.gz`
  const manifestFile = 'node-release-manifest.json'
  const compiledFiles = (await Promise.all(compiledDirs.map(dir => filesUnder(path.join(root, dir))))).flat()
  const sources = [...runners, ...smartHomeRuntime, ...compiledFiles.map(file => path.relative(root, file))]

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
      schema: 1, releaseId, version, commit, createdAt, tarballFile,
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

try { await main(process.argv.slice(2)) }
catch (error) {
  console.error(error instanceof Error ? error.message : 'Node packaging failed.')
  process.exitCode = 1
}
