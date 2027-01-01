import { spawn } from 'node:child_process'
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { safePath, verifyRelease } from './release.mjs'

const maxArchive = 128 * 1024 * 1024
const maxContents = 512 * 1024 * 1024
const versionPattern = /^[a-f0-9]{64}-[a-f0-9-]{36}$/u
const help = `Hespera installer (Node.js 24+)
  --prefix PATH (--offline-package FILE | --mirror HTTPS_URL --version RELEASE)
      --public-key PEM [--checksum FILE] [--signature FILE]
      [--npm-cache PATH | --npm-registry HTTPS_URL | --artifact-only] [--dry-run]
  --prefix PATH --current
  --prefix PATH --rollback [--dry-run]

The mirror serves VERSION/shiloh-release.tar.gz and its .sha256 and .sha256.sig sidecars.
Local sources default to PACKAGE.sha256 and PACKAGE.sha256.sig.
The signature is base64 Ed25519 over the exact checksum-file bytes.
Use an independently trusted public key. An offline install needs a populated npm cache.
The active release is selected atomically under PREFIX. Keep the agent config and data
outside the release directory and pass --config to scripts/start-agent.mjs.
`

function httpsAddress(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected an HTTPS URL without credentials, query, or fragment')
  }
  return url
}

function plan(args) {
  const options = Object.fromEntries([
    ...['prefix','offline-package','mirror','version','public-key','checksum','signature','npm-cache','npm-registry']
      .map(key => [key, { type: 'string' }]),
    ...['artifact-only','rollback','current','dry-run','help'].map(key => [key, { type: 'boolean' }]),
  ])
  const { values } = parseArgs({ args, options })
  if (values.help) return { help: true }
  if (!values.prefix || path.resolve(values.prefix) === path.parse(path.resolve(values.prefix)).root) {
    throw new Error('Provide --prefix with a dedicated install directory')
  }
  const prefix = path.resolve(values.prefix)
  const dryRun = Boolean(values['dry-run'])
  if (values.current || values.rollback) {
    const allowed = new Set(['prefix','dry-run',values.rollback?'rollback':'current'])
    if (Object.keys(values).some(key=>!allowed.has(key))) throw new Error('Unexpected option with --current or --rollback')
    return { prefix, dryRun, current: Boolean(values.current), rollback: Boolean(values.rollback) }
  }
  if (Boolean(values['offline-package']) === Boolean(values.mirror) || !values['public-key']) {
    throw new Error('Select exactly one package source and provide --public-key')
  }
  const offline = Boolean(values['offline-package'])
  if (offline && (values.version || values['npm-registry'])) {
    throw new Error('--version and --npm-registry require --mirror')
  }
  if (Number(Boolean(values['npm-cache'])) + Number(Boolean(values['npm-registry'])) + Number(Boolean(values['artifact-only'])) > 1) {
    throw new Error('Choose one dependency option')
  }
  if (offline && !values['npm-cache'] && !values['artifact-only']) {
    throw new Error('An offline install requires --npm-cache or --artifact-only')
  }
  let source
  if (offline) source = { file: path.resolve(values['offline-package']) }
  else {
    if (!values.version || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u.test(values.version)) {
      throw new Error('A mirror requires a valid --version')
    }
    const mirror = httpsAddress(values.mirror)
    mirror.pathname = mirror.pathname.replace(/\/$/u, '') + '/' + values.version + '/shiloh-release.tar.gz'
    source = { url: mirror.href }
  }
  const sidecar = (key, suffix) => values[key] ? { file: path.resolve(values[key]) } :
    source.file ? { file: source.file + suffix } : { url: source.url + suffix }
  return { prefix, dryRun, source, publicKey: path.resolve(values['public-key']),
    checksum: sidecar('checksum','.sha256'), signature: sidecar('signature','.sha256.sig'),
    artifactOnly: Boolean(values['artifact-only']), cache: values['npm-cache'] && path.resolve(values['npm-cache']),
    registry: values['npm-registry'] && httpsAddress(values['npm-registry']).href }
}

async function obtain(source, limit) {
  if (source.file) {
    const handle = await fs.open(source.file, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > limit) throw new Error('Invalid local install file')
      const buffer = Buffer.alloc(stat.size + 1)
      let total = 0
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
        if (!bytesRead) break
        total += bytesRead
      }
      if (total !== stat.size) throw new Error('Local install file changed while reading')
      return buffer.subarray(0,total)
    } finally { await handle.close() }
  }
  const response = await fetch(source.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Mirror download failed')
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks,size)
      size += value.byteLength
      if (size > limit) throw new Error('Mirror response exceeds the size limit')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(()=>{}) }
}

function verifiedDigest(checksum, signature, publicKey) {
  const key = createPublicKey(publicKey)
  const encoded = signature.toString('ascii').trim()
  const proof = Buffer.from(encoded,'base64')
  if (key.asymmetricKeyType !== 'ed25519' || proof.length !== 64 || proof.toString('base64') !== encoded ||
      !verify(null,checksum,key,proof)) throw new Error('Invalid release signature')
  const result = /^([a-f0-9]{64})(?:[ \t]+\*?[a-zA-Z0-9_.-]+)?\r?\n?$/u.exec(checksum.toString('utf8'))
  if (!result) throw new Error('Invalid signed checksum file')
  return result[1]
}

function field(header, offset, length) {
  return header.subarray(offset,offset+length).toString('utf8').split('\0',1)[0].trimEnd()
}
function octal(header, offset, length) {
  const value = field(header,offset,length).trim()
  if (!/^[0-7]+$/u.test(value)) throw new Error('Invalid release archive header')
  return Number.parseInt(value,8)
}
async function unpack(archive, directory) {
  const tar = gunzipSync(archive,{maxOutputLength:maxContents})
  const seen = new Set()
  let offset = 0
  while (offset+512 <= tar.length) {
    const header = tar.subarray(offset,offset+512)
    if (header.every(byte=>byte===0)) {
      if (tar.length-offset < 1024 || !tar.subarray(offset).every(byte=>byte===0)) throw new Error('Invalid archive ending')
      return
    }
    const checksum = header.reduce((sum,byte,index)=>sum+(index>=148 && index<156?32:byte),0)
    if (field(header,257,6)!=='ustar' || octal(header,148,8)!==checksum) throw new Error('Expected a valid USTAR archive')
    const kind = header[156]
    const prefix = field(header,345,155)
    const name = field(header,0,100)
    const relative = (prefix?prefix+'/'+name:name).replace(/^\.\//u,'').replace(/\/$/u,'')
    const size = octal(header,124,12)
    offset += 512
    if (!Number.isSafeInteger(size) || offset+Math.ceil(size/512)*512>tar.length ||
        (kind!==0 && kind!==48 && kind!==53) || (kind===53 && size!==0)) {
      throw new Error('Release archives may contain only directories and regular files')
    }
    if (!relative && kind===53) continue
    const target = safePath(directory,relative)
    const key = relative.toLowerCase()
    if (seen.has(key)) throw new Error('Duplicate archive entry')
    seen.add(key)
    if (kind===53) await fs.mkdir(target,{recursive:true})
    else {
      await fs.mkdir(path.dirname(target),{recursive:true})
      await fs.writeFile(target,tar.subarray(offset,offset+size),{flag:'wx',mode:0o644})
    }
    offset += Math.ceil(size/512)*512
  }
  throw new Error('Truncated release archive')
}

async function regular(target) {
  return fs.lstat(target).catch(error=>{ if (error.code!=='ENOENT') throw error })
}
async function directory(target) {
  const stat = await regular(target)
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Install directory is unsafe')
}
async function selection(prefix) {
  const marker = path.join(prefix,'current.json')
  const stat = await regular(marker)
  if (!stat) return null
  if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid install selection')
  const value = JSON.parse(await fs.readFile(marker,'utf8'))
  if (!versionPattern.test(value?.current) || (value.previous!==null && !versionPattern.test(value.previous))) {
    throw new Error('Invalid install selection')
  }
  return value
}
async function activate(prefix, value) {
  const temporary = path.join(prefix,'.current-'+randomUUID())
  const handle = await fs.open(temporary,'wx',0o600)
  try {
    try { await handle.writeFile(JSON.stringify(value)+'\n'); await handle.sync() }
    finally { await handle.close() }
    await fs.rename(temporary,path.join(prefix,'current.json'))
  } finally { await fs.rm(temporary,{force:true}) }
}
function installDependencies(target,{cache,registry}) {
  const args = ['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund',
    ...(cache?['--offline','--cache',cache]:[]),...(registry?['--registry',registry]:[])]
  const npm = process.platform==='win32' ?
    { command:process.execPath, args:[path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),...args] } :
    { command:'npm',args }
  return new Promise((resolve,reject)=>{
    const child=spawn(npm.command,npm.args,{cwd:target,stdio:'inherit',windowsHide:true})
    child.once('error',reject)
    child.once('exit',code=>code===0?resolve():reject(new Error('Dependency installation failed')))
  })
}

async function install(config) {
  const {prefix}=config
  const releases = path.join(prefix,'releases')
  if (config.dryRun) {
    console.log(JSON.stringify({action:config.rollback?'rollback':config.current?'current':'install',prefix,
      source:config.source?.file ?? config.source?.url, dryRun:true}))
    return
  }
  if (config.current) {
    await directory(prefix)
    await directory(releases)
    const current=(await selection(prefix))?.current
    if (!current) throw new Error('No installed release')
    const active=path.join(releases,current)
    await directory(active)
    console.log(active)
    return
  }
  if (!config.rollback) await fs.mkdir(prefix,{recursive:true})
  await directory(prefix)
  const lock=path.join(prefix,'.install-lock')
  await fs.mkdir(lock)
  try {
    if (!config.rollback) await fs.mkdir(releases,{recursive:true})
    await directory(releases)
    const current=await selection(prefix)
    if (config.rollback) {
      if (!current?.previous) throw new Error('No previous release to restore')
      const previous=path.join(releases,current.previous)
      await directory(previous)
      await verifyRelease(previous)
      await activate(prefix,{current:current.previous,previous:current.current})
      console.log(previous)
      return
    }
    const [checksum,signature,key]=await Promise.all([
      obtain(config.checksum,4096),obtain(config.signature,4096),obtain({file:config.publicKey},16384),
    ])
    const digest=verifiedDigest(checksum,signature,key)
    const archive=await obtain(config.source,maxArchive)
    if (createHash('sha256').update(archive).digest('hex')!==digest) throw new Error('Release checksum differs')
    const staging=await fs.mkdtemp(path.join(releases,'.stage-'))
    try {
      await unpack(archive,staging)
      await verifyRelease(staging)
      await fs.access(path.join(staging,'scripts','start-agent.mjs'),constants.R_OK)
      if (!config.artifactOnly) await installDependencies(staging,config)
      const id=digest+'-'+randomUUID()
      const target=path.join(releases,id)
      await fs.rename(staging,target)
      await activate(prefix,{current:id,previous:current?.current??null})
      console.log(target)
    } finally { await fs.rm(staging,{recursive:true,force:true}) }
  } finally { await fs.rmdir(lock) }
}

try {
  const config=plan(process.argv.slice(2))
  if (config.help) console.log(help)
  else await install(config)
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Install failed')
  process.exitCode=1
}
