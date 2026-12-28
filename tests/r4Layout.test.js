import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { backendOutput, backendRoots } from '../scripts/lib/workspace-layout.mjs'
import { filesUnder, root } from '../scripts/lib/build-support.mjs'
import { checkSource, checkTree } from '../scripts/check-boundaries.mjs'

test('all workspace sources have distinct runtime, declaration and source map paths in the installed ABI', async () => {
  const emitted = new Set()
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'dist/backend/manifest.json'), 'utf8'))
  for (const directory of backendRoots) {
    for (const file of await filesUnder(path.join(root, directory))) {
      const relative = path.relative(root, file).replaceAll('\\', '/')
      assert.ok(manifest.sources[relative], relative)
      if (!relative.endsWith('.ts') || relative.endsWith('.d.ts')) continue
      const runtime = backendOutput(relative)
      assert.ok(!emitted.has(runtime), runtime)
      emitted.add(runtime)
      for (const output of [runtime, runtime + '.map', runtime.replace(/\.js$/, '.d.ts')]) {
        assert.ok(manifest.files[output], output)
      }
    }
  }
  assert.equal(emitted.size * 3, Object.keys(manifest.files).length)
  assert.ok(emitted.has('core/index.js'))
  assert.ok(emitted.has('plugins/channel-qq/oneBotConnection.js'))
  assert.ok(emitted.has('modules/storage/infrastructure/sqliteUnifiedStorage.js'))
  assert.ok(emitted.has('modules/kernel/infrastructure/agentKernel.js'))
})

test('no workspace graph bypasses, including a tampered compatibility loader', async t => {
  const target = 'apps/server/adapters/trustedLocalModule.ts'
  const approved = await fs.readFile(path.join(root, target), 'utf8')
  assert.deepEqual(checkSource(target, approved, root), [])
  assert.match(checkSource(target, approved + '\nimport(variable)', root).join('\n'), /Computed dynamic/)
  const tmp = await fs.mkdtemp(path.join(root, '.build-layout-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  for (const [file, text] of Object.entries({
    'packages/core/storage-sqlite/db.ts': 'export type Db = string',
    'packages/core/kernel/kernel.ts': 'export type { Db } from "../storage-sqlite/db.js"',
    'plugins/tool/index.ts': 'export * from "../../packages/core/kernel/kernel.js"',
    'apps/server/main.ts': 'import "../../plugins/tool/index.js"',
  })) {
    await fs.mkdir(path.dirname(path.join(tmp, file)), { recursive: true })
    await fs.writeFile(path.join(tmp, file), text)
  }
  const diagnostics = checkTree(tmp)
  assert.equal(diagnostics.length, 2, diagnostics.join('\n'))
  assert.match(diagnostics.join('\n'), /kernel cannot depend on packages\/core\/storage-sqlite/)
  assert.match(diagnostics.join('\n'), /plugins\/tool cannot depend on packages\/core\/kernel/)
})
