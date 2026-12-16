import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

export { fixture, write }

const hash = value => createHash('sha256').update(value).digest('hex')
async function write(root, name, value) {
  const file = path.join(root, name)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, value)
}
async function fixture(t, release = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'backend-guard-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = 'export const value: number = 1\n', output = 'export const value = 1\n'
  const manifest = JSON.stringify({ schema: 1, sources: { 'src/module.ts': hash(source) }, files: { 'module.js': hash(output) } })
  await write(root, 'dist/backend/module.js', output)
  await write(root, 'dist/backend/manifest.json', manifest)
  if (!release) await write(root, 'src/module.ts', source)
  else {
    await write(root, 'index.js', 'runtime')
    await write(root, 'release-manifest.json', JSON.stringify({ schema: 1, commit: 'a'.repeat(40), files: {
      'dist/backend/module.js': hash(output), 'dist/backend/manifest.json': hash(manifest), 'index.js': hash('runtime')
    } }))
  }
  return root
}
