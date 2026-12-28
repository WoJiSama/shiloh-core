import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyRelease, writeRelease } from '../scripts/desktop-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifact = Buffer.from('synthetic installer for offline verification');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const metadata = {
  format: 1,
  version: '0.10.0',
  channel: 'stable',
  platform: 'windows-x86_64',
  artifact: 'shiloh-windows-x86_64.exe',
  size: artifact.length,
  sha256: createHash('sha256').update(artifact).digest('hex'),
  source: 'example/shiloh',
  commit: 'a'.repeat(40),
  run: '123456.1',
};

async function fixture(context, manifest = metadata, encode = JSON.stringify) {
  const directory = await mkdtemp(join(root, '.build-r5-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from(encode(manifest));
  await writeFile(join(directory, 'manifest.json'), bytes);
  await writeFile(join(directory, 'manifest.sig'), sign(null, bytes, privateKey).toString('base64'));
  const artifactPath = join(directory, metadata.artifact);
  await writeFile(artifactPath, artifact);
  return {
    directory, key, artifactPath, channel: 'stable', platform: 'windows-x86_64',
    source: metadata.source, commit: metadata.commit, currentVersion: '0.9.99',
  };
}

test('accepts an Ed25519 signature with a matching bundle and numerically newer version', async (context) => {
  const options = await fixture(context);
  assert.deepEqual(await verifyRelease(options), metadata);
});

test('rejects a forged key and modified manifest bytes', async (context) => {
  const options = await fixture(context);
  const wrong = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  await assert.rejects(verifyRelease({ ...options, key: wrong.subarray(-32).toString('base64') }), /signature/);
  await writeFile(join(options.directory, 'manifest.json'), JSON.stringify({ ...metadata, version: '0.10.1' }));
  await assert.rejects(verifyRelease(options), /signature/);
});

test('rejects tampered installer bytes even when file size is unchanged', async (context) => {
  const options = await fixture(context);
  const altered = Buffer.from(artifact);
  altered[0] ^= 1;
  await writeFile(options.artifactPath, altered);
  await assert.rejects(verifyRelease(options), /hash or size/);
});

test('rejects wrong channel, platform, source, commit and replay or downgrade', async (context) => {
  const options = await fixture(context);
  for (const overrides of [{ channel: 'preview' }, { platform: 'macos-aarch64' }]) {
    await assert.rejects(verifyRelease({ ...options, ...overrides }), /channel or platform/);
  }
  for (const overrides of [{ source: 'other/shiloh' }, { commit: 'b'.repeat(40) }]) {
    await assert.rejects(verifyRelease({ ...options, ...overrides }), /source or commit/);
  }
  for (const currentVersion of ['0.10.0', '0.20.0']) {
    await assert.rejects(verifyRelease({ ...options, currentVersion }), /newer/);
  }
});

test('rejects signed path traversal, foreign format and noncanonical JSON', async (context) => {
  const traversal = await fixture(context, { ...metadata, artifact: '../installer.exe' });
  await assert.rejects(verifyRelease(traversal), /artifact filename/);
  const unknown = await fixture(context, { ...metadata, format: 2 });
  await assert.rejects(verifyRelease(unknown), /manifest fields/);
  const nonCanonical = await fixture(context, metadata, (value) => JSON.stringify(value, null, 2));
  await assert.rejects(verifyRelease(nonCanonical), /Noncanonical/);
});

test('rejects a malformed key, unsupported release channel and untyped signed metadata', async (context) => {
  const options = await fixture(context);
  await assert.rejects(verifyRelease({ ...options, key: key.replace(/=$/, '') }), /public key/);
  const preview = await fixture(context, { ...metadata, channel: 'preview' });
  await assert.rejects(verifyRelease({ ...preview, channel: 'preview' }), /channel/);
  const wrongType = await fixture(context, { ...metadata, run: ['123456.1'] });
  await assert.rejects(verifyRelease(wrongType), /metadata types/);
});

test('generates a matching bundle and refuses to rewrite its release directory', async (context) => {
  const options = await fixture(context);
  const directory = join(options.directory, 'immutable');
  const generation = {
    ...options, directory, artifact: options.artifactPath, version: metadata.version, run: metadata.run,
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
  await assert.rejects(writeRelease({ ...generation, key: Buffer.alloc(32).toString('base64') }), /Signing key/);
  assert.deepEqual(await writeRelease(generation), metadata);
  assert.deepEqual(await verifyRelease({ ...options, directory }), metadata);
  await assert.rejects(writeRelease({ ...generation, version: '0.10.1' }), { code: 'EEXIST' });
  assert.deepEqual(await verifyRelease({ ...options, directory }), metadata);
});
