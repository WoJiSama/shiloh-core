import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'

// Only the selected test file owns a slot. A helper fork inherits its parent's.
const root = new URL(import.meta.url).searchParams.get('root')
if (root && process.argv[1]) {
  const slot = createHash('sha256').update(path.resolve(process.argv[1])).digest('hex').slice(0, 20)
  const directory = path.join(root, slot)
  if (existsSync(directory)) process.env.SHILOH_TEST_PRIVATE_ROOT = directory
}
