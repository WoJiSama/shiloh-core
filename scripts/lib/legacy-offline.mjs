import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import path from 'node:path'

export class MigrationBlocked extends Error {
  constructor(code, unresolvedCount = 1) {
    super(code)
    this.unresolvedCount = unresolvedCount
  }
}
export function block(code, count) { throw new MigrationBlocked(code, count) }
export function frozenFile(file) {
  const before = lstatSync(file)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) block('invalid_snapshot_file')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) block('snapshot_file_changed')
    return { bytes: readFileSync(fd), stat }
  } finally { closeSync(fd) }
}
export function snapshotPath(root, ...segments) {
  let cursor = root
  if (!lstatSync(cursor).isDirectory() || lstatSync(cursor).isSymbolicLink()) block('invalid_snapshot_root')
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    if (lstatSync(cursor).isSymbolicLink()) block('snapshot_symlink')
  }
  return cursor
}
export function modelKey(directory) {
  const { bytes, stat } = frozenFile(path.join(directory, '.shiloh-model-key'))
  if (bytes.length !== 32 || process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.())) {
    bytes.fill(0)
    block('invalid_model_key_file')
  }
  return bytes
}
