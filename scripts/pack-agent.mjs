import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { isBuiltin } from 'node:module'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import tar from 'tar-stream'
import ts from 'typescript'
import { root, digestFiles, filesUnder, run, verifyBackend } from './lib/build-support.mjs'

const backend = path.join(root, 'dist/backend')
const runtimeEntries = ['bootstrap/standaloneAgent.js', 'modules/platform/infrastructure/admin/backendArtifactGuard.js', 'modules/content/infrastructure/agentExcelWorker.js', 'modules/content/infrastructure/agentFileTextChild.js']
const exports = {
  '.': 'core/index.js',
  './qq': 'adapters/oneBotConnection.js',
  './redis': 'modules/runtime/infrastructure/agentRedis.js',
  './logging': 'modules/runtime/infrastructure/agentOperationJournal.js',
  './web': 'modules/tools/infrastructure/agentWebTools.js',
  './memory': 'modules/memory/infrastructure/agentMemoryModels.js',
  './interactions': 'modules/tools/infrastructure/agentInteractions.js',
  './images': 'modules/tools/infrastructure/agentImageTools.js',
  './image-search': 'modules/content/infrastructure/agentImageSearchTools.js',
  './delta-force': 'modules/games/infrastructure/agentDeltaForceTools.js',
  './turtle-soup': 'modules/games/infrastructure/agentTurtleSoup.js',
  './uma-race': 'modules/games/infrastructure/agentUmaRace.js',
  './local-emoji': 'modules/emoji/infrastructure/agentLocalEmojiRuntime.js',
  './life-threads': 'modules/simulation/infrastructure/agentLifeThreadProvider.js',
  './mcp': 'modules/tools/infrastructure/agentMcpTools.js',
  './repositories': 'modules/tools/infrastructure/agentRepositoryTools.js',
  './modrinth': 'modules/tools/infrastructure/agentModrinthTools.js',
  './modrinth-cards': 'modules/media/infrastructure/agentModrinthCardRenderer.js',
  './excel': 'modules/content/infrastructure/agentExcelTool.js',
  './files': 'modules/content/infrastructure/agentFileTextTool.js',
  './voice': 'modules/media/infrastructure/agentVoiceTool.js',
  './music': 'modules/media/infrastructure/agentMusicTool.js',
  './music-extraction': 'modules/media/infrastructure/agentMusicExtractionProvider.js',
  './media-relay': 'modules/media/infrastructure/agentMediaRelay.js',
  './pixiv': 'modules/media/infrastructure/agentPixiv.js',
  './video-search': 'modules/media/infrastructure/agentVideoSearch.js',
  './bilibili-quality': 'modules/media/infrastructure/agentBilibiliQuality.js',
  './console': 'bootstrap/standaloneAgentConsole.js',
  './console-auth': 'bootstrap/standaloneAgentConsoleAuth.js',
  './console-services': 'bootstrap/standaloneAgentConsoleServices.js',
  './console-management': 'bootstrap/standaloneAgentConsoleManagement.js',
  './console-workspace': 'bootstrap/standaloneAgentWorkspace.js',
  './console-jarvis': 'bootstrap/standaloneAgentConsoleJarvis.js',
  './console-jarvis-phase4': 'bootstrap/standaloneAgentConsolePhase4.js',
  './jarvis-runtime': 'bootstrap/standaloneJarvisRuntime.js',
  './server-ops-node': 'modules/devices/infrastructure/serverOpsNode.js',
  './pc-desktop-node': 'modules/devices/infrastructure/pcDesktopNode.js',
  './ws-device-server': 'modules/devices/infrastructure/wsDeviceServer.js',
  './unified-sqlite': 'modules/storage/infrastructure/sqliteUnifiedStorage.js',
  './video-analysis': 'modules/media/infrastructure/agentVideoAnalysis.js',
  './group-logs': 'modules/dice/infrastructure/agentGroupLog.js',
  './torrent': 'modules/media/infrastructure/agentTorrent.js',
  './rendering': 'modules/tools/infrastructure/agentRenderingTools.js',
  './text-images': 'modules/media/infrastructure/agentTextImageRenderer.js',
  './mindmaps': 'modules/media/infrastructure/agentMindMapRenderer.js',
}
const runtimeFiles = new Set([...runtimeEntries, ...Object.values(exports)])
runtimeFiles.add('bootstrap/standaloneStandardHost.js')
runtimeFiles.add('plugins/channel-qq/adapter/gatewayAdapter.js')
const platformScripts = [
  'scripts/start-standard.mjs', 'scripts/shiloh-workflow.mjs', 'scripts/qq-gateway.mjs',
  'scripts/probe-host-cli.mjs', 'scripts/recover-platform.mjs', 'scripts/migrate-platform.mjs',
  'scripts/migrate-legacy-to-standard.mjs', 'scripts/lib/platform-recovery.mjs',
  ...['config','backend','memory','offline'].map(name => 'scripts/lib/legacy-' + name + '.mjs'),
]
const declarations = new Set(Object.values(exports).map(name => name.replace(/\.js$/, '.d.ts')))
const dependencies = new Set(['@modelcontextprotocol/sdk'])

function isRuntimeImport(expression, requireAliases) {
  if (expression.kind === ts.SyntaxKind.ImportKeyword) return true
  if (ts.isIdentifier(expression)) return requireAliases.has(expression.text)
  return ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'createRequire'
}

function collectImports(file, text, isDeclaration, add) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const requireAliases = new Set(['require'])
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const {name, initializer} of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer && ts.isCallExpression(initializer) &&
          ts.isIdentifier(initializer.expression) && initializer.expression.text === 'createRequire') requireAliases.add(name.text)
    }
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      add(node.moduleSpecifier.text)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      add(node.argument.literal.text)
    } else if (!isDeclaration && ts.isCallExpression(node) && (isRuntimeImport(node.expression, requireAliases) ||
        ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'resolve' && isRuntimeImport(node.expression.expression, requireAliases))) {
      if (!node.arguments[0] || !ts.isStringLiteral(node.arguments[0])) throw new Error(`Unsupported runtime import in ${file}`)
      add(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

const manifest = await verifyBackend(backend, { source: true })
if (!/^[a-f0-9]{40}$/.test(manifest.commit)) throw new Error('Agent release requires a backend build from a Git checkout')
const withCodingSource = process.argv.includes('--with-coding-source')
const codingSourceFiles = ['packages/core', 'packages/plugin-sdk', 'apps/server', 'plugins', 'tsconfig.backend.json', 'package.json', 'package-lock.json']
if (withCodingSource) {
  run('git', ['diff', '--quiet', manifest.commit, '--', ...codingSourceFiles])
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard', '--', ...codingSourceFiles], { encoding: 'utf8', stdio: 'pipe' })
  if (untracked.stdout.trim()) throw new Error('Coding snapshot requires committed source and lockfiles')
}
for (const [files, isDeclaration] of [[runtimeFiles, false], [declarations, true]]) {
  for (const file of files) {
    if (!Object.hasOwn(manifest.files, file)) throw new Error(`Missing Agent dependency ${file}`)
    collectImports(file, await fs.readFile(path.join(backend, file), 'utf8'), isDeclaration, specifier => {
      if (specifier.startsWith('.')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
        files.add(isDeclaration ? target.replace(/\.js$/, '.d.ts') : target)
      } else if (!isBuiltin(specifier)) {
        dependencies.add(specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/'))
      }
    })
  }
}

const [project, projectLock] = await Promise.all(['package.json', 'package-lock.json']
  .map(async name => JSON.parse(await fs.readFile(path.join(root, name), 'utf8'))))
const packageJson = {
  name: 'shiloh-agent', version: project.version, private: true, type: 'module', license: project.license, engines: project.engines,
  bin: project.bin,
  scripts: { start: 'node scripts/start-agent.mjs', recovery: 'node scripts/core-recovery.mjs', 'standard:start': project.scripts['standard:start'] },
  files: ['dist/backend', 'console/frontend/dist', 'console/README.md', 'docs', 'node-release', 'scripts/start-agent.mjs', 'scripts/shiloh-agent.service', 'scripts/start-sandboxed-chromium.mjs', 'scripts/migrate-agent-emoji.mjs', 'scripts/migrate-to-unified-sqlite.mjs', 'scripts/core-recovery.mjs', 'scripts/host-agent.mjs', 'scripts/run-server-ops-node.mjs', 'scripts/run-pc-desktop-node.mjs', 'scripts/run-smarthome-bridge.mjs', 'scripts/install-local-ops-node.mjs', 'scripts/pack-node.mjs', 'scripts/import-legacy-console-resources.py', 'scripts/import-legacy-token-usage.py', 'scripts/archive-legacy-data.py', 'database_default/knowledge-base.txt', 'utils/backendArtifactGuard.js', 'release-manifest.json', 'npm-shrinkwrap.json'],
  exports: Object.fromEntries(Object.entries(exports).map(([key, name]) => [key, {
    types: `./dist/backend/${name.replace(/\.js$/, '.d.ts')}`, import: `./dist/backend/${name}`,
  }])),
  dependencies: Object.fromEntries([...dependencies].sort().map(name => {
    const locked = projectLock.packages[`node_modules/${name}`]
    if (!Object.hasOwn(project.dependencies, name) || !locked?.version || !locked.integrity) {
      throw new Error(`Agent dependency ${name} must be a locked production dependency`)
    }
    return [name, locked.version]
  })),
}

packageJson.files.push(...platformScripts)
const releaseRoot = path.join(root, '.release')
await fs.mkdir(releaseRoot, { recursive: true })
const output = await fs.mkdtemp(path.join(releaseRoot, 'agent-'))
const archivePath = output + '.tar.gz'
const chromiumLauncherName = 'scripts/start-sandboxed-chromium.mjs'
async function copy(source, relative) {
  const target = path.join(output, relative)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.copyFile(source, target)
}
const writeJson = (relative, data) => fs.writeFile(path.join(output, relative), JSON.stringify(data, null, 2) + '\n')

async function archiveRelease() {
  const files = await filesUnder(output)
  const archive = tar.pack()
  const file = await fs.open(archivePath, 'wx', 0o600)
  const writing = pipeline(archive, createGzip(), file.createWriteStream())
  const append = async () => {
    for (const filename of files) {
      const name = path.relative(output, filename).replaceAll('\\', '/')
      const stat = await fs.stat(filename)
      // Win32 chmod cannot set the Unix execute bit. Set it in the tar header.
      const mode = name === chromiumLauncherName || name === project.bin.shiloh || (stat.mode & 0o111) !== 0 ? 0o755 : 0o644
      await pipeline(createReadStream(filename), archive.entry({ name, mode, size: stat.size, mtime: stat.mtime }))
    }
    archive.finalize()
  }
  try { await Promise.all([append(), writing]) }
  catch (error) {
    archive.destroy()
    await writing.catch(() => {})
    await fs.rm(archivePath, { force: true })
    throw error
  }
}

try {
  const frontend = path.join(root, 'packages/console'), frontendOutput = path.join(root, 'console/frontend/dist')
  const frontendManifest = JSON.parse(await fs.readFile(path.join(frontendOutput, 'build-manifest.json'), 'utf8'))
  const frontendSources = await digestFiles(frontend, [
    ...await filesUnder(path.join(frontend, 'src')),
    ...await filesUnder(path.join(frontend, 'public')),
    ...['index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json'].map(name => path.join(frontend, name)),
  ])
  const frontendFiles = await filesUnder(frontendOutput)
  const frontendHashes = await digestFiles(frontendOutput, frontendFiles.filter(file => path.basename(file) !== 'build-manifest.json'))
  if (frontendManifest.schema !== 1 || JSON.stringify(frontendManifest.sources) !== JSON.stringify(frontendSources) ||
      JSON.stringify(frontendManifest.files) !== JSON.stringify(frontendHashes) || !frontendHashes['index.html']) {
    throw new Error('Console output differs from sources or manifest; run npm run console:build')
  }
  for (const name of frontendFiles) await copy(name, path.posix.join('console/frontend/dist', path.relative(frontendOutput, name)))
  const files = Object.fromEntries([...new Set([...runtimeFiles, ...declarations])].sort().map(file => [file, manifest.files[file]]))
  for (const name of Object.keys(files)) await copy(path.join(backend, name), `dist/backend/${name}`)
  for (const name of platformScripts) await copy(path.join(root, name), name)
  for (const name of ['scripts/start-agent.mjs', 'scripts/shiloh-agent.service', 'scripts/start-sandboxed-chromium.mjs', 'scripts/migrate-agent-emoji.mjs', 'scripts/migrate-to-unified-sqlite.mjs', 'scripts/core-recovery.mjs', 'scripts/host-agent.mjs', 'scripts/run-server-ops-node.mjs', 'scripts/run-pc-desktop-node.mjs', 'scripts/run-smarthome-bridge.mjs', 'scripts/install-local-ops-node.mjs', 'scripts/pack-node.mjs', 'scripts/import-legacy-console-resources.py', 'scripts/import-legacy-token-usage.py', 'scripts/archive-legacy-data.py', 'database_default/knowledge-base.txt', 'utils/backendArtifactGuard.js', 'LICENSE']) await copy(path.join(root, name), name)
  // Keep stdout to one path. CI assigns the output directly to its candidate directory.
  run(process.execPath, [path.join(root, 'scripts/pack-node.mjs'), '--out-dir', path.join(output, 'node-release')], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
  })
  // Linux must execute this shebang even when the package is built from a Windows checkout.
  const chromiumLauncher = path.join(output, chromiumLauncherName)
  const launcherSource = await fs.readFile(chromiumLauncher, 'utf8')
  await fs.writeFile(chromiumLauncher, launcherSource.replaceAll('\r\n', '\n'))
  await fs.chmod(chromiumLauncher, 0o755)
  for (const name of ['docs/project-status.md', 'docs/delivery/RECOVERY.md', 'docs/architecture/agent-bindings.md', 'docs/architecture/agent-bindings-history.md',
    'docs/architecture/core-scheduling-and-actions-v1.md',
    'docs/architecture/message-pipeline.md', 'docs/architecture/legacy-core-migration.md', 'docs/architecture/ai-brain-construction-2026-11-17.md', 'docs/legacy-v1-audit.md', 'console/README.md']) await copy(path.join(root, name), name)
  const agentReadme = await fs.readFile(path.join(root, 'docs/architecture/agent-bindings.md'), 'utf8')
  await fs.writeFile(path.join(output, 'README.md'), agentReadme
    .replaceAll('](../project-status.md', '](docs/project-status.md')
    .replaceAll('](agent-bindings-history.md', '](docs/architecture/agent-bindings-history.md')
    .replaceAll('](core-scheduling-and-actions-v1.md', '](docs/architecture/core-scheduling-and-actions-v1.md')
    .replaceAll('](../../console/README.md', '](console/README.md'))
  await writeJson('package.json', packageJson)
  await copy(path.join(root, 'package-lock.json'), 'package-lock.json')
  run('npm', ['install', '--package-lock-only', '--omit=dev', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--silent'], { cwd: output })
  run('npm', ['shrinkwrap', '--ignore-scripts', '--silent'], { cwd: output })
  await writeJson('dist/backend/manifest.json', { ...manifest, files })
  await verifyBackend(path.join(output, 'dist/backend'))
  await writeJson('release-manifest.json', {
    schema: 1, commit: manifest.commit, node: manifest.node, compiler: manifest.compiler, files: await digestFiles(output, await filesUnder(output)),
  })
  // Verify the staged files before installing their production dependencies.
  run(process.execPath, ['--input-type=module', '-e', `
    import { ensureBackendArtifacts } from './utils/backendArtifactGuard.js'
    await ensureBackendArtifacts()
  `], { cwd: output })
  if (withCodingSource) run('git', ['archive', '--format=tar.gz', '--output=' + output + '.coding-source.tar.gz',
    manifest.commit, ...codingSourceFiles])
  await archiveRelease()
  console.log(output)
} catch (error) {
  await fs.rm(output, { recursive: true, force: true })
  if (withCodingSource) await fs.rm(output + '.coding-source.tar.gz', { force: true })
  throw error
}
