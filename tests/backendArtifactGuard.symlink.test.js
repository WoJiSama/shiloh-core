import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ensureBackendArtifacts } from '../utils/backendArtifactGuard.js'
import { fixture } from './helpers/backendArtifactGuardFixture.js'

test('manifest symlink outputs are rejected', async t => {
  const root = await fixture(t)
  await fs.rm(path.join(root, 'dist/backend/module.js'))
  await fs.symlink(path.join(root, 'src/module.ts'), path.join(root, 'dist/backend/module.js'))
  await assert.rejects(ensureBackendArtifacts(root), /symlink/)
})
