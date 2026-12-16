import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { stageStandaloneAgentArchiveMigration } = await load('bootstrap/standaloneAgentArchiveMigration.js')

test('symlink archive sources abort without mutating parent staging', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'archive-migration-link-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = { account: { platform: 'qq', namespace: 'global', id: '19007717' }, kind: 'group', id: '3107717' }
  const binding = { source: 'configured', id: 'archive-binding', revision: 'destination', agentId: 'daily', personaId: 'default', connectionId: 'main', target }
  const sourceArchiveDir = path.join(directory, 'custom-originals')
  const groupDir = path.join(sourceArchiveDir, target.kind, target.id)
  await mkdir(groupDir, { recursive: true })
  const outside = path.join(directory, 'outside.ndjson')
  await writeFile(outside, '{"message_id":"7717"}\n')
  await symlink(outside, path.join(groupDir, '2026-11-17.ndjson'), 'file')
  const checks = new Map()

  await assert.rejects(stageStandaloneAgentArchiveMigration({
    redis: { async get() { return null } },
    prefix: 'shiloh-agent:archive-symlink:',
    binding,
    sourceBinding: { ...binding, revision: 'source' },
    sourceArchiveDir,
    history: { enabled: true },
    now: Date.parse('2026-11-17T10:00:00+08:00'),
    checks,
    isCurrent: () => true,
    allowsText: () => true,
  }), /符号链接/u)
  assert.equal(checks.size, 0)
})
