import { readdir } from 'node:fs/promises'
import { run, root } from './lib/build-support.mjs'
import path from 'node:path'

const files = []
for (const folder of ['tests', 'tests/typescript']) {
  for (const name of (await readdir(path.join(root, folder))).sort()) {
    if (/^p3[A-Z]\w*\.test\.(js|ts)$/u.test(name)) files.push('--file', folder + '/' + name)
  }
}
if (!files.length) throw new Error('Missing Phase 3 tests')
run(process.execPath, ['scripts/backend-test.mjs', ...files])
run(process.execPath, ['scripts/standard-runtime-dependency-check.mjs'])
run(process.execPath, ['scripts/phase3-services.mjs', '--sqlite'])
run(process.execPath, ['--test', '--test-reporter=tap', 'tests/phase3OfflineRedis.mjs'])
