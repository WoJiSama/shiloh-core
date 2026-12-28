import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const repo = fileURLToPath(new URL('../', import.meta.url));
const manifestLimit = 16 * 1024;
const fields = ['format', 'version', 'channel', 'platform', 'artifact', 'size', 'sha256', 'source', 'commit', 'run'];

function versionParts(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/u.test(version)) {
    throw new Error('Version must have three canonical decimal components of at most nine digits');
  }
  return version.split('.').map(Number);
}

function validate(manifest) {
  if (!manifest || Object.keys(manifest).join(',') !== fields.join(',') || manifest.format !== 1) {
    throw new Error('Invalid release manifest fields');
  }
  versionParts(manifest.version);
  const { platform, channel, artifact, size, sha256, source, commit, run } = manifest;
  const allowed = {
    'windows-x86_64': ['stable', '.exe'],
    'macos-aarch64': ['preview', '.dmg'],
    'macos-x86_64': ['preview', '.dmg'],
    'linux-x86_64': ['preview', '.deb'],
  };
  if (![platform, channel, artifact, sha256, source, commit, run].every((value) => typeof value === 'string')) {
    throw new Error('Invalid release metadata types');
  }
  const policy = Object.hasOwn(allowed, platform) && allowed[platform];
  if (!policy || channel !== policy[0] || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u.test(artifact)
      || !artifact.endsWith(policy[1])) {
    throw new Error('Invalid channel, platform or artifact filename');
  }
  if (!Number.isSafeInteger(size) || size <= 0 || !/^[a-f0-9]{64}$/u.test(sha256)
      || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/u.test(source) || !/^[a-f0-9]{40}$/u.test(commit)
      || !/^[1-9]\d{0,19}\.[1-9]\d{0,9}$/u.test(run)) {
    throw new Error('Invalid artifact metadata or source provenance');
  }
}

function encode(manifest) {
  validate(manifest);
  return Buffer.from(JSON.stringify(manifest));
}

function decodeBase64(value, bytes, label) {
  if (typeof value !== 'string') throw new Error('Missing ' + label);
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== bytes || decoded.toString('base64') !== value) throw new Error('Invalid ' + label);
  return decoded;
}

function publicKey(value) {
  const raw = decodeBase64(value, 32, 'Ed25519 public key');
  return createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: 'der', type: 'spki' });
}

async function artifactDetails(path) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error('Artifact must be a regular file');
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > info.size) throw new Error('Artifact size changed while hashing');
    hash.update(chunk);
  }
  if (info.size !== size) throw new Error('Artifact size changed while hashing');
  return { size, sha256: hash.digest('hex') };
}

async function readSmall(path, limit) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) throw new Error('Invalid release metadata file');
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error('Release metadata exceeds size limit');
    return buffer.subarray(0, size);
  } finally {
    await file.close();
  }
}

export async function verifyRelease({ directory, key, channel, platform, source, commit, currentVersion }) {
  if (!channel || !platform || !source || !commit) throw new Error('Expected release provenance is required');
  const current = versionParts(currentVersion);
  const bytes = await readSmall(join(directory, 'manifest.json'), manifestLimit);
  const signature = decodeBase64((await readSmall(join(directory, 'manifest.sig'), 88)).toString('utf8'), 64, 'manifest signature');
  if (!verify(null, bytes, publicKey(key), signature)) throw new Error('Invalid manifest signature');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (!encode(manifest).equals(bytes)) throw new Error('Noncanonical release manifest');
  if (manifest.channel !== channel || manifest.platform !== platform) throw new Error('Wrong release channel or platform');
  if (manifest.source !== source || manifest.commit !== commit) throw new Error('Wrong release source or commit');
  const version = versionParts(manifest.version);
  const difference = version.map((part, index) => part - current[index]).find((part) => part !== 0);
  if (!(difference > 0)) throw new Error('Release version must be newer than the installed version');
  const details = await artifactDetails(join(directory, manifest.artifact));
  if (details.size !== manifest.size || details.sha256 !== manifest.sha256) throw new Error('Artifact hash or size mismatch');
  return manifest;
}

function git(args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

export async function writeRelease({ artifact, directory, version, key, privateKey, channel, platform, source, commit, run }) {
  const signer = createPrivateKey(privateKey);
  if (signer.asymmetricKeyType !== 'ed25519'
      || !createPublicKey(signer).export({ type: 'spki', format: 'der' }).equals(publicKey(key).export({ type: 'spki', format: 'der' }))) {
    throw new Error('Signing key must match the pinned Ed25519 public key');
  }
  const filename = basename(artifact);
  const manifest = { format: 1, version, channel, platform, artifact: filename, ...await artifactDetails(artifact), source, commit, run };
  const bytes = encode(manifest);
  await mkdir(directory);
  await copyFile(artifact, join(directory, filename), constants.COPYFILE_EXCL);
  const copied = await artifactDetails(join(directory, filename));
  if (copied.sha256 !== manifest.sha256 || copied.size !== manifest.size) throw new Error('Artifact changed during copying');
  await writeFile(join(directory, 'manifest.json'), bytes, { flag: 'wx' });
  await writeFile(join(directory, 'manifest.sig'), sign(null, bytes, signer).toString('base64'), { flag: 'wx' });
  return manifest;
}

async function generate(options) {
  const { commit } = options;
  if (git(['rev-parse', 'HEAD']) !== commit || git(['status', '--porcelain', '--untracked-files=normal'])) {
    throw new Error('Release must use a clean checkout of the claimed commit');
  }
  const config = JSON.parse(await readFile(join(repo, 'clients/desktop-tauri/src-tauri/tauri.conf.json'), 'utf8'));
  const cargo = await readFile(join(repo, 'clients/desktop-tauri/src-tauri/Cargo.toml'), 'utf8');
  const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"\s*$/mu)?.[1];
  if (config.version !== cargoVersion) throw new Error('Tauri and Cargo versions must match');
  return writeRelease({ ...options, version: config.version });
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(['artifact', 'directory', 'channel', 'platform', 'source', 'commit', 'run', 'current-version']
      .map((name) => [name, { type: 'string' }])),
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !values.directory || !['generate', 'verify'].includes(command)) {
    throw new Error('Expected generate or verify and --directory');
  }
  const options = { ...values, key: process.env.SHILOH_RELEASE_PUBLIC_KEY, currentVersion: values['current-version'] };
  const result = command === 'generate'
    ? await generate({ ...options, privateKey: process.env.SHILOH_RELEASE_PRIVATE_KEY })
    : await verifyRelease(options);
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
