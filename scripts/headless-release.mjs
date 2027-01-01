import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const wsRoot = join(root, 'node_modules', 'ws')
const clientModules = [
  'buffer-util', 'constants', 'event-target', 'extension', 'limiter',
  'permessage-deflate', 'receiver', 'sender', 'validation', 'websocket',
]
const builtins = ['buffer', 'crypto', 'events', 'http', 'https', 'net', 'stream', 'tls', 'url', 'util', 'zlib']
const optionalAddons = ['bufferutil', 'utf-8-validate']
const artifactLimit = 2 * 1024 * 1024

function readText(path) {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n')
}

export function buildHeadlessArtifact() {
  const installed = JSON.parse(readText(join(wsRoot, 'package.json')))
  const lock = JSON.parse(readText(join(root, 'package-lock.json')))
  if (installed.name !== 'ws' || installed.version !== lock.packages['node_modules/ws'].version) {
    throw new Error('Install the locked ws version before building')
  }

  const imports = builtins.map(name => `import * as ws_${name} from 'node:${name}'`).join('\n')
  const host = readText(join(root, 'scripts', 'host-agent.mjs'))
  const wsImport = "import WebSocket from 'ws'\n"
  if (host.split(wsImport).length !== 2) throw new Error('Unexpected host agent WebSocket import')

  const definitions = clientModules.map(name => {
    const source = readText(join(wsRoot, 'lib', name + '.js'))
    // The bundled loader has no filesystem fallback. Reject changed dependency edges at build time.
    for (const match of source.matchAll(/\brequire\s*\(\s*([^)]*)\)/gu)) {
      const dependency = match[1].match(/^'([^']+)'$/u)?.[1]
      if (!dependency || ![...builtins, ...optionalAddons, ...clientModules.map(item => './' + item)].includes(dependency)) {
        throw new Error('Unexpected dependency in bundled ws client')
      }
    }
    return `  './${name}': (module, exports, require) => {\n${source}\n  },`
  }).join('\n')

  const license = readText(join(wsRoot, 'LICENSE'))
  if (license.includes('*/')) throw new Error('Unexpected ws license format')
  const loader = `
const wsBuiltins = Object.freeze({ ${builtins.map(name => `${name}: ws_${name}.default`).join(', ')} })
const wsModules = Object.freeze({
${definitions}
})
const wsCache = Object.create(null)
function wsRequire(name) {
  if (Object.hasOwn(wsBuiltins, name)) return wsBuiltins[name]
  if (!Object.hasOwn(wsModules, name)) throw new Error('Unavailable bundled ws module')
  if (!Object.hasOwn(wsCache, name)) {
    const module = { exports: {} }
    wsCache[name] = module
    wsModules[name](module, module.exports, wsRequire)
  }
  return wsCache[name].exports
}
const WebSocket = wsRequire('./websocket')
`
  const source = `// Hespera headless daemon, including the ws ${installed.version} client.\n/*\n${license}*/\n` +
    imports + '\n' + host.replace(wsImport, () => loader)
  const artifact = Buffer.from(source)
  if (!artifact.length || artifact.length > artifactLimit) throw new Error('Headless artifact exceeds release limit')
  return artifact
}

export function writeHeadlessRelease({ directory, version, source, commit, privateKey, publicKey }) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?![\s\S])/u.test(version) ||
      typeof source !== 'string' || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+(?![\s\S])/u.test(source) ||
      typeof commit !== 'string' || !/^[a-f0-9]{40}(?![\s\S])/u.test(commit)) {
    throw new Error('Invalid headless release provenance')
  }
  const key = createPrivateKey(privateKey)
  const expectedKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
  if (key.asymmetricKeyType !== 'ed25519' || publicKey !== expectedKey) {
    throw new Error('Headless signing key does not match the pinned Ed25519 public key')
  }

  const artifact = buildHeadlessArtifact()
  const sha256 = createHash('sha256').update(artifact).digest('hex')
  const manifest = {
    format: 1, channel: 'headless-daemon', platform: 'linux', artifact: 'headless.mjs',
    version, source, commit, size: artifact.length, sha256,
  }
  const bytes = Buffer.from(JSON.stringify(manifest))
  const signature = sign(null, bytes, key).toString('base64')
  mkdirSync(directory)
  for (const [name, contents] of [['headless.mjs', artifact], ['manifest.json', bytes], ['manifest.sig', signature]]) {
    writeFileSync(join(directory, name), contents, { flag: 'wx' })
  }
  return manifest
}

function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(['directory', 'version', 'source', 'commit'].map(name => [name, { type: 'string' }])),
  })
  if (!values.directory || !values.source || values.source !== process.env.SHILOH_HEADLESS_RELEASE_SOURCE) {
    throw new Error('An output directory and the pinned headless release repository are required')
  }
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  if (git(['rev-parse', 'HEAD']) !== values.commit || git(['status', '--porcelain', '--untracked-files=normal'])) {
    throw new Error('Headless release requires a clean checkout of the claimed commit')
  }
  writeHeadlessRelease({
    ...values,
    privateKey: process.env.SHILOH_HEADLESS_RELEASE_PRIVATE_KEY,
    publicKey: process.env.SHILOH_HEADLESS_RELEASE_PUBLIC_KEY,
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() }
  catch {
    console.error('Could not build the signed headless release')
    process.exitCode = 1
  }
}
