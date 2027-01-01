import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareDesktopRelease } from '../scripts/desktop-release-assets.mjs'

const installers = [
  'shiloh-desktop-linux-x86_64.deb',
  'shiloh-desktop-macos-aarch64.app.tar.gz',
  'shiloh-desktop-macos-aarch64.dmg',
  'shiloh-desktop-macos-x86_64.app.tar.gz',
  'shiloh-desktop-macos-x86_64.dmg',
  'shiloh-desktop-windows-x86_64.exe',
]
const updater = {
  'linux-x86_64': 'shiloh-desktop-linux-x86_64.AppImage',
  'darwin-aarch64': installers[1],
  'darwin-x86_64': installers[3],
  'windows-x86_64': installers[5],
}
const encode = value => Buffer.from(value).toString('base64')
// The release staging script validates minisign envelopes and key IDs.
function envelope(signature, key = 1) {
  const body = Buffer.alloc(signature ? 74 : 42, key)
  body.set(Buffer.from('Ed'))
  return encode('untrusted comment: fixture\n' + encode(body) + (signature
    ? '\ntrusted comment: fixture\n' + encode(Buffer.alloc(64)) + '\n'
    : '\n'))
}
const options = { version: '1.2.3', repository: 'hespera/desktop', tag: 'desktop-v1.2.3',
  publishedAt: '2026-01-01T00:00:00Z', pubkey: envelope(false) }

async function fixture(t, signed = false) {
  const directory = await mkdtemp(join(tmpdir(), 'hespera-release-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all([...new Set([...installers, ...(signed ? Object.values(updater) : [])])].map(name =>
    writeFile(join(directory, name), name)))
  if (signed) await Promise.all(Object.values(updater).map(name => writeFile(join(directory, name + '.sig'), envelope(true))))
  return directory
}

test('unsigned desktop installers produce checksums without an updater manifest', async t => {
  const directory = await fixture(t)
  await prepareDesktopRelease(directory, options)
  assert.deepEqual((await readdir(directory)).sort(), [...installers, 'SHA256SUMS.txt'].sort())
})

test('a complete signed desktop matrix produces the expected updater links and manifest checksum', async t => {
  const directory = await fixture(t, true)
  await prepareDesktopRelease(directory, options)
  const raw = await readFile(join(directory, 'latest.json'), 'utf8')
  const { version, pub_date, platforms } = JSON.parse(raw)
  assert.equal(version, options.version)
  assert.equal(pub_date, options.publishedAt)
  assert.deepEqual(platforms, Object.fromEntries(Object.entries(updater).map(([platform, name]) => [platform, {
    signature: envelope(true),
    url: 'https://github.com/' + options.repository + '/releases/download/' + options.tag + '/' + name,
  }])))
  const digest = createHash('sha256').update(raw).digest('hex')
  assert.ok((await readFile(join(directory, 'SHA256SUMS.txt'), 'utf8')).includes(digest + '  latest.json\n'))
})

test('incomplete, mismatched, or unexpected release assets cannot produce an updater manifest', async t => {
  const unsigned = await fixture(t)
  await writeFile(join(unsigned, updater['darwin-aarch64'] + '.sig'), envelope(true))
  await assert.rejects(prepareDesktopRelease(unsigned, options), /Missing or empty/)
  assert.ok(!(await readdir(unsigned)).includes('latest.json'))

  const signed = await fixture(t, true)
  const signature = join(signed, updater['darwin-aarch64'] + '.sig')
  await writeFile(signature, envelope(true, 2))
  await assert.rejects(prepareDesktopRelease(signed, options), /Wrong Tauri signing key/)
  assert.ok(!(await readdir(signed)).includes('latest.json'))

  await writeFile(signature, envelope(true))
  await writeFile(join(signed, 'unexpected.zip'), 'fixture')
  await assert.rejects(prepareDesktopRelease(signed, options), /Unexpected desktop release assets/)
  assert.ok(!(await readdir(signed)).includes('latest.json'))
})

test('an installer-only build cannot promote a leftover updater manifest', async t => {
  const directory = await fixture(t)
  await writeFile(join(directory, 'latest.json'), '{"version":"old"}')
  await assert.rejects(prepareDesktopRelease(directory, options), /Unexpected desktop release assets latest\.json/u)
  assert.equal((await readdir(directory)).includes('SHA256SUMS.txt'), false)
})
