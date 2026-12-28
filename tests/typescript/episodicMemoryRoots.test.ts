import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { recordEpisode, recallEpisodes, resetEpisodicMemoryForTests } from '../../apps/server/modules/memory/infrastructure/episodicMemory.js'

test('episodic caches isolate equal group ids in different data roots', () => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'episode-contract-'))
 try {
  resetEpisodicMemoryForTests()
  recordEpisode({groupId:'100',summary:'left',baseDir:path.join(dir,'left')})
  recordEpisode({groupId:'100',summary:'right',baseDir:path.join(dir,'right')})
  assert.equal(recallEpisodes({groupId:'100',baseDir:path.join(dir,'left')})[0]?.summary,'left')
  assert.equal(recallEpisodes({groupId:'100',baseDir:path.join(dir,'right')})[0]?.summary,'right')
 } finally {resetEpisodicMemoryForTests();fs.rmSync(dir,{recursive:true,force:true})}
})
