import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { digestFiles, filesUnder, hash, root } from './lib/build-support.mjs'

const runners = [
  'scripts/run-server-ops-node.mjs',
  'scripts/run-pc-desktop-node.mjs',
  'scripts/run-smarthome-bridge.mjs',
  'scripts/install-local-ops-node.mjs',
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
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, shell: false, encoding: 'utf8' }).trim()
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
  console.error(error.code === 'ENOENT' ? 'Node build output is missing. Run npm run backend:build.' : error.message)
  process.exitCode = 1
}
