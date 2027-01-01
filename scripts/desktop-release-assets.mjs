import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const installerNames = [
  'shiloh-desktop-linux-x86_64.deb',
  'shiloh-desktop-macos-aarch64.app.tar.gz',
  'shiloh-desktop-macos-aarch64.dmg',
  'shiloh-desktop-macos-x86_64.app.tar.gz',
  'shiloh-desktop-macos-x86_64.dmg',
  'shiloh-desktop-windows-x86_64.exe',
]

const updaterArtifacts = {
  'windows-x86_64': { target: 'windows-x86_64', folder: 'nsis', extension: '.exe' },
  'macos-aarch64': { target: 'darwin-aarch64', folder: 'macos', extension: '.app.tar.gz' },
  'macos-x86_64': { target: 'darwin-x86_64', folder: 'macos', extension: '.app.tar.gz' },
  'linux-x86_64': { target: 'linux-x86_64', folder: 'appimage', extension: '.AppImage' },
}

function assetName(platform) { return `shiloh-desktop-${platform}${updaterArtifacts[platform].extension}` }

async function requireAsset(directory, name) {
  const path = join(directory, name)
  const file = await lstat(path).catch(() => null)
  if (!file?.isFile() || file.size === 0) throw new Error(`Missing or empty desktop release asset ${name}`)
  return { path, size: file.size }
}

export async function stageUpdaterArtifact(bundleDirectory, directory, platform) {
  const { folder, extension } = updaterArtifacts[platform]
  const source = join(bundleDirectory, folder)
  const candidates = (await readdir(source)).filter(name => name.endsWith(extension + '.sig'))
  if (candidates.length !== 1) throw new Error(`Expected one signed ${platform} updater bundle`)
  const [signature] = candidates
  const artifact = signature.slice(0, -'.sig'.length)
  await copyFile((await requireAsset(source, artifact)).path, join(directory, assetName(platform)))
  await copyFile((await requireAsset(source, signature)).path, join(directory, assetName(platform) + '.sig'))
}

async function checksum(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function minisignKeyId(encoded, label) {
  const signature = label === 'signature'
  const outer = Buffer.from(encoded, 'base64')
  const lines = outer.toString('utf8').trimEnd().split(/\r?\n/u)
  const body = Buffer.from(lines[1] ?? '', 'base64')
  const trustedSignature = Buffer.from(lines[3] ?? '', 'base64')
  if (outer.toString('base64') !== encoded || lines.length !== (signature ? 4 : 2) ||
      !lines[0]?.startsWith('untrusted comment: ') || body.toString('base64') !== lines[1] ||
      body.length !== (signature ? 74 : 42) || body[0] !== 0x45 || ![0x64, 0x44].includes(body[1]) ||
      (signature && (!lines[2]?.startsWith('trusted comment: ') || trustedSignature.length !== 64 || trustedSignature.toString('base64') !== lines[3]))) {
    throw new Error(`Invalid Tauri minisign ${label}`)
  }
  return body.subarray(2, 10)
}

export async function prepareDesktopRelease(directory, { version, repository, tag, pubkey, publishedAt }) {
  if (tag !== `desktop-v${version}` || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version) ||
      !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
    throw new Error('Desktop release tag must match the version in tauri.conf.json')
  }

  const names = await readdir(directory)
  const expected = [...installerNames]
  const actualSignatures = names.filter(name => name.endsWith('.sig'))
  let manifest
  if (actualSignatures.length) {
    const keyId = minisignKeyId(pubkey, 'public key')
    const platforms = {}
    for (const [platform, { target }] of Object.entries(updaterArtifacts)) {
      const artifact = assetName(platform)
      const signatureName = artifact + '.sig'
      const { path, size } = await requireAsset(directory, signatureName)
      if (size > 8192) throw new Error(`Oversized Tauri signature ${signatureName}`)
      const signature = (await readFile(path, 'utf8')).trim()
      if (!keyId.equals(minisignKeyId(signature, 'signature'))) throw new Error(`Wrong Tauri signing key for ${platform}`)
      if (!expected.includes(artifact)) expected.push(artifact)
      expected.push(signatureName)
      platforms[target] = { signature, url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${artifact}` }
    }
    manifest = JSON.stringify({ version, pub_date: publishedAt, platforms }, null, 2) + '\n'
  } else {
    console.log('::notice::No Tauri signing key was configured. This release has installers and checksums and skips the in-app updater manifest.')
  }

  const extras = names.filter(name => !expected.includes(name))
  if (extras.length) throw new Error(`Unexpected desktop release assets ${extras.join(', ')}`)
  const checksums = await Promise.all([...expected, ...(manifest ? ['latest.json'] : [])].sort().map(async name => {
    const hash = name === 'latest.json'
      ? createHash('sha256').update(manifest).digest('hex')
      : await checksum((await requireAsset(directory, name)).path)
    return `${hash}  ${name}`
  }))
  if (manifest) await writeFile(join(directory, 'latest.json'), manifest, { flag: 'wx' })
  await writeFile(join(directory, 'SHA256SUMS.txt'), checksums.join('\n') + '\n', { flag: 'wx' })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, first, second, third] = process.argv
  if (action === 'stage-updater') await stageUpdaterArtifact(first, second, third)
  else if (action === 'prepare') {
    const native = new URL('../clients/desktop-tauri/src-tauri/', import.meta.url)
    const config = JSON.parse(await readFile(new URL('tauri.conf.json', native), 'utf8'))
    const cargo = await readFile(new URL('Cargo.toml', native), 'utf8')
    if (/^version\s*=\s*"([^"]+)"/mu.exec(cargo)?.[1] !== config.version) throw new Error('Desktop Cargo and Tauri versions differ')
    await prepareDesktopRelease(first, { version: config.version, repository: second, tag: third,
      pubkey: config.plugins.updater.pubkey, publishedAt: new Date().toISOString() })
  } else throw new Error('Expected stage-updater or prepare')
}
