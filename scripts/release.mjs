import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { root, run, hash, filesUnder, digestFiles, verifyBackend, verifyConsole } from './lib/build-support.mjs'

const protectedRoots = new Set(['.git', 'node_modules', 'config', 'data', 'database', 'logs', 'backups', 'custom_tools'])
const generatedFolders = ['dist/backend', 'console/frontend/dist']
const workspaceManifest = /^(?:(?:packages|plugins|clients)\/[^/]+|apps\/server)\/package\.json$/u
const commitPattern = /^[a-f0-9]{40}$/u
const sha256Pattern = /^[a-f0-9]{64}$/u
const runtimeEntries = new Set([
  'LICENSE', 'package.json', 'package-lock.json',
  'console/server.js', 'utils/backendArtifactGuard.js',
  'scripts/start-agent.mjs', 'scripts/start-sandboxed-chromium.mjs',
  'scripts/release.mjs', 'scripts/lib/build-support.mjs', 'scripts/lib/workspace-layout.mjs',
  'scripts/core-recovery.mjs', 'scripts/host-agent.mjs', 'scripts/shiloh-agent.service',
  'scripts/start-standard.mjs', 'scripts/shiloh-workflow.mjs', 'scripts/qq-gateway.mjs',
  'scripts/probe-host-cli.mjs', 'scripts/recover-platform.mjs', 'scripts/migrate-platform.mjs',
  'scripts/migrate-legacy-to-standard.mjs', 'scripts/lib/platform-recovery.mjs',
  ...['config','backend','memory','offline'].map(name => 'scripts/lib/legacy-' + name + '.mjs'),
])
const runtimeDirectories = [
  /^assets\/images\/.+\.(?:jpe?g|png|gif|svg|webp)$/iu,
  /^config_default\/[^/]+\.ya?ml$/u,
  /^database_default\/[^/]+\.txt$/u,
  /^docs\/dice-rules\/.+\.(?:md|ya?ml|[cm]?js)$/u,
  /^resources\/html\/.+\.(?:html|css)$/u,
  /^console\/lib\/.+\.[cm]?js$/u,
]

export function selectRuntimeFiles(tracked) {
  return tracked.filter(name =>
    runtimeEntries.has(name) || workspaceManifest.test(name) ||
    (!name.split('/').some(part => part.startsWith('.')) && runtimeDirectories.some(pattern => pattern.test(name))))
}
export function safePath(base, relative) {
  if (typeof relative !== 'string' || /[\\:<>|"\u0000-\u001f?*]/u.test(relative) ||
      relative.split('/').some(part => !part || /[. ]$/u.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part)) ||
      path.isAbsolute(relative) || protectedRoots.has(relative.split('/')[0].toLowerCase())) {
    throw new Error(`Unsafe release path: ${relative}`)
  }
  return path.join(base, relative)
}
export async function verifyRelease(directory, { allowLocal = false } = {}) {
  const manifestFile = await checkedDestination(directory, 'release-manifest.json')
  const manifest = JSON.parse(await fs.readFile(manifestFile.destination, 'utf8'))
  if (manifest.schema !== 1 || !commitPattern.test(manifest.commit ?? '') || !manifest.files ||
      typeof manifest.files !== 'object' || Array.isArray(manifest.files)) throw new Error('Invalid release manifest')
  if (Object.hasOwn(manifest, 'workingTree')) {
    if (!allowLocal) throw new Error('Local working-tree fixtures cannot be published or installed')
    if (!sha256Pattern.test(manifest.workingTree ?? '')) throw new Error('Invalid working tree fingerprint')
    const runtime = Object.keys(manifest.files).filter(name => !generatedFolders.some(folder => name.startsWith(folder + '/')))
    if (selectRuntimeFiles(runtime).length !== runtime.length) throw new Error('Unexpected file in local release fixture')
  }
  for (const name of Object.keys(manifest.files)) safePath(directory, name)
  const contentFiles = []
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'release-manifest.json') continue
    const file = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error('Symlinks are not allowed in release contents')
    if (entry.isDirectory()) contentFiles.push(...await filesUnder(file))
    else contentFiles.push(file)
  }
  const actual = await digestFiles(directory, contentFiles)
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) throw new Error('Release contents differ from manifest')
  await verifyBackend(path.join(directory, 'dist/backend'))
  for (const file of ['scripts/start-agent.mjs', 'utils/backendArtifactGuard.js', 'console/server.js', 'console/frontend/dist/index.html', 'package-lock.json']) {
    if (!manifest.files[file]) throw new Error(`Missing release entry: ${file}`)
  }
  if (manifest.files['package.json']) {
    const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'))
    if (Array.isArray(pkg.workspaces)) {
      const lock = JSON.parse(await fs.readFile(path.join(directory, 'package-lock.json'), 'utf8'))
      for (const { resolved } of Object.values(lock.packages ?? {}).filter(entry => entry.link)) {
        if (workspaceManifest.test(resolved + '/package.json') && !manifest.files[resolved + '/package.json']) {
          throw new Error(`Missing workspace manifest: ${resolved}/package.json`)
        }
      }
      const workspaceSources = Object.keys(actual).filter(name => /^(?:packages|apps|plugins|clients)\//u.test(name))
      if (workspaceSources.some(name => !workspaceManifest.test(name))) throw new Error('Release contains workspace sources')
      await verifyConsole(path.join(directory, 'console/frontend/dist'))
    }
  }
  return manifest
}
async function checkedDestination(target, name) {
  const destination = safePath(target, name)
  let current = target
  for (const part of ['', ...name.split('/').slice(0, -1)]) {
    if (part) current = path.join(current, part)
    const stat = await fs.lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`Unsafe install parent: ${current}`)
  }
  const stat = await fs.lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
  if (stat && !stat.isFile()) throw new Error(`Install target must be a regular file: ${name}`)
  return { destination, stat }
}
export async function installRelease(source, target, backup) {
  source = path.resolve(source); target = path.resolve(target); backup = path.resolve(backup)
  if (overlap(source, target) || overlap(backup, target) || overlap(backup, source)) throw new Error('Release, install target and backup must be separate directories')
  const manifest = await verifyRelease(source)
  let previous = { files: {} }
  const previousManifest = await checkedDestination(target, 'release-manifest.json')
  if (previousManifest.stat) previous = JSON.parse(await fs.readFile(previousManifest.destination, 'utf8'))
  const generated = []
  for (const folder of generatedFolders) {
    const directory = path.join(target, folder)
    const stat = await fs.lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
    if (stat) {
      await checkedDestination(target, folder + '/manifest-placeholder')
      generated.push(...(await filesUnder(directory)).map(file => path.relative(target, file).replaceAll('\\', '/')))
    }
  }
  const names = [...new Set([...Object.keys(previous.files), ...Object.keys(manifest.files), ...generated, 'release-manifest.json'])].sort()
  const destinations = await Promise.all(names.map(name => checkedDestination(target, name)))
  await fs.mkdir(backup, { recursive: false })
  const journal = []
  try {
    for (const [index, name] of names.entries()) {
      const { destination, stat } = destinations[index]
      const saved = path.join(backup, name)
      if (stat) { await fs.mkdir(path.dirname(saved), { recursive: true }); await fs.copyFile(destination, saved) }
      journal.push({ name, existed: Boolean(stat) })
      const from = path.join(source, name)
      if (name === 'release-manifest.json' || manifest.files[name]) {
        await fs.mkdir(path.dirname(destination), { recursive: true })
        await fs.copyFile(from, destination)
      } else await fs.rm(destination, { force: true })
    }
    await fs.writeFile(path.join(backup, 'rollback-journal.json'), JSON.stringify(journal, null, 2))
  } catch (error) {
    await restoreJournal(target, backup, journal)
    throw error
  }
  return manifest
}
async function restoreJournal(target, backup, journal) {
  for (const { name, existed } of [...journal].reverse()) {
    const { destination } = await checkedDestination(target, name)
    if (existed) await fs.copyFile(path.join(backup, name), destination)
    else await fs.rm(destination, { force: true })
  }
}
export async function rollbackRelease(target, backup) {
  target = path.resolve(target); backup = path.resolve(backup)
  if (overlap(target, backup)) throw new Error('Rollback backup must be separate from the install target')
  const { destination } = await checkedDestination(backup, 'rollback-journal.json')
  const journal = JSON.parse(await fs.readFile(destination, 'utf8'))
  if (!Array.isArray(journal) || journal.some(entry => !entry || typeof entry.name !== 'string' || typeof entry.existed !== 'boolean') ||
      new Set(journal.map(entry => entry.name)).size !== journal.length) throw new Error('Invalid rollback journal')
  for (const { name, existed } of journal) {
    await checkedDestination(target, name)
    if (existed && !(await checkedDestination(backup, name)).stat) throw new Error(`Missing rollback backup: ${name}`)
  }
  await restoreJournal(target, backup, journal)
}

function overlap(first, second) {
  const includes = (base, candidate) => {
    const relative = path.relative(base, candidate)
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  }
  return includes(first, second) || includes(second, first)
}

function git(args) {
  const result = spawnSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Git could not determine release checkout state: ${args[0]}`)
  return result.stdout
}
const dirty = () => Boolean(git(['status', '--porcelain', '--untracked-files=normal']).trim())
const head = () => git(['rev-parse', '--verify', 'HEAD']).trim()
const checkoutFiles = ({ untracked = false } = {}) => [...new Set(
  git(['ls-files', '-z', '--cached', ...(untracked ? ['--others', '--exclude-standard'] : [])]).split('\0').filter(Boolean),
)]

async function workingTreeSnapshot() {
  const files = []
  const realRoot = await fs.realpath(root)
  for (const name of checkoutFiles({ untracked: true })) {
    const file = path.join(root, name)
    const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
    if (!stat) continue
    if (!stat.isFile() || path.relative(realRoot, await fs.realpath(file)) !== path.relative(root, file)) {
      throw new Error(`Unsupported working-tree input: ${name}`)
    }
    files.push(file)
  }
  return digestFiles(root, files)
}

async function stageRelease(output, commit, files, workingTree) {
  for (const name of selectRuntimeFiles(files)) {
    const { destination: from, stat } = await checkedDestination(root, name)
    const to = safePath(output, name)
    if (!stat) throw new Error(`Missing release input: ${name}`)
    await fs.mkdir(path.dirname(to), { recursive: true })
    await fs.copyFile(from, to)
  }
  for (const name of generatedFolders) {
    await checkedDestination(root, name + '/manifest-placeholder')
    await fs.cp(path.join(root, name), path.join(output, name), { recursive: true })
  }
  const backend = await verifyBackend(path.join(output, 'dist/backend'))
  if (backend.commit !== commit) throw new Error('Backend artifact does not match HEAD')
  const manifest = { schema: 1, commit, node: process.version, compiler: backend.compiler,
    ...(workingTree && { workingTree }), files: await digestFiles(output, await filesUnder(output)) }
  await fs.writeFile(path.join(output, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return verifyRelease(output, { allowLocal: Boolean(workingTree) })
}

async function pack() {
  if (dirty()) throw new Error('Release requires a clean checkout; commit source first or use an isolated checkout')
  const commit = head()
  if (!commitPattern.test(commit)) throw new Error('Invalid checkout HEAD')
  run('npm', ['run', 'backend:build'])
  run('npm', ['run', 'console:build'])
  await verifyBackend(undefined, { source: true })
  await verifyConsole(undefined, { source: true })
  const parent = path.join(root, '.release')
  const output = path.join(parent, commit)
  await fs.mkdir(parent, { recursive: true })
  const staging = await fs.mkdtemp(path.join(parent, '.pack-'))
  try {
    await stageRelease(staging, commit, checkoutFiles())
    await verifyBackend(path.join(staging, 'dist/backend'), { source: true })
    await verifyConsole(path.join(staging, 'console/frontend/dist'), { source: true })
    if (head() !== commit || dirty()) throw new Error('Checkout changed during release packing')
    await fs.rm(output, { recursive: true, force: true })
    await fs.rename(staging, output)
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
  console.log(output)
  return output
}

export async function verifyLocalRelease() {
  const commit = head()
  if (!commitPattern.test(commit)) throw new Error('Invalid checkout HEAD')
  if (!dirty()) {
    const existing = path.join(root, '.release', commit)
    const artifact = await fs.lstat(existing).then(() => existing, error => { if (error.code !== 'ENOENT') throw error })
    const output = artifact ?? await pack()
    const manifest = await verifyRelease(output)
    const backend = await verifyBackend(path.join(output, 'dist/backend'))
    if (manifest.commit !== commit || backend.commit !== commit || head() !== commit || dirty()) {
      throw new Error('Release does not match the current clean HEAD')
    }
    return manifest
  }
  const before = await workingTreeSnapshot()
  const backend = await verifyBackend(undefined, { source: true })
  const console = await verifyConsole(undefined, { source: true })
  const workingTree = hash(JSON.stringify(before))
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'shiloh-working-release-'))
  try {
    const manifest = await stageRelease(output, commit, Object.keys(before), workingTree)
    const stagedBackend = await verifyBackend(path.join(output, 'dist/backend'))
    const stagedConsole = await verifyConsole(path.join(output, 'console/frontend/dist'))
    if (JSON.stringify(stagedBackend) !== JSON.stringify(backend) || JSON.stringify(stagedConsole) !== JSON.stringify(console) ||
        selectRuntimeFiles(Object.keys(before)).some(name => manifest.files[name] !== before[name]) ||
        head() !== commit || hash(JSON.stringify(await workingTreeSnapshot())) !== workingTree) {
      throw new Error('Checkout or build output changed during release verification')
    }
    return manifest
  } finally {
    await fs.rm(output, { recursive: true, force: true })
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [command, first, second, third] = process.argv.slice(2)
  if (command === 'pack') await pack()
  else if (command === 'verify' && first) { await verifyRelease(path.resolve(first)); console.log('Release verified') }
  else if (command === 'verify') {
    const manifest = await verifyLocalRelease()
    console.log(manifest.workingTree ? 'Local working-tree release fixture verified' : 'Release verified')
  }
  else if (command === 'install' && first && second && third) { await installRelease(first, second, third); console.log('Installed; service health must be verified before acceptance') }
  else if (command === 'rollback' && first && second) { await rollbackRelease(first, second); console.log('Rolled back runtime files') }
  else throw new Error('Usage: release.mjs pack | verify [artifact] | install <artifact> <stopped-target> <backup> | rollback <stopped-target> <backup>')
}
