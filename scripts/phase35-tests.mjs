import { readdir } from 'node:fs/promises'
import { run } from './lib/build-support.mjs'

const workspace = process.argv[2] === 'workspace'
const files = []
for (const dir of ['tests', 'tests/typescript']) {
  for (const name of (await readdir(dir)).sort()) {
    if (/^(?:p35[A-Z]|businessTask)\w*\.test\.(js|ts)$/u.test(name) && (!workspace || name.startsWith('p35Workspace'))) {
      files.push('--file', dir + '/' + name)
    }
  }
}
if (!files.length) throw new Error('Missing phase 3.5 tests')
run(process.execPath, ['scripts/backend-test.mjs', ...files])
