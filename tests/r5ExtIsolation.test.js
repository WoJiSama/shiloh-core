import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

test('eight simultaneous backend files own private, disjoint configuration roots', t => {
  const root = fs.mkdtempSync(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT || process.cwd(), '.build-parallel-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const files = Array.from({length:8}, (_, index) => {
    const file = path.join(root, index + '.test.mjs')
    fs.writeFileSync(file, `
      import fs from 'node:fs'
      import path from 'node:path'
      const slot=process.env.SHILOH_TEST_PRIVATE_ROOT
      fs.mkdirSync(path.join(slot,'private-config'),{mode:0o700})
      fs.writeFileSync(path.join(process.env.RESULT_DIRECTORY,'slot-${index}'), slot)
    `)
    return file
  })
  const env={...process.env,SHILOH_TEST_PRIVATE_ROOT:root,RESULT_DIRECTORY:root}
  delete env.NODE_TEST_CONTEXT
  const driver=path.join(root,'driver.mjs')
  const module=new URL('../scripts/lib/backend-test-process.mjs',import.meta.url)
  fs.writeFileSync(driver,'import {runBackendTestFiles} from '+JSON.stringify(module.href)+';await runBackendTestFiles('+JSON.stringify(files)+',{concurrency:8})')
  const result=spawnSync(process.execPath,[driver],{env,timeout:45000,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr+result.stdout)
  assert.ok(fs.existsSync(path.join(root,'slot-0')),result.stderr+result.stdout)
  const slots=files.map((_,i)=>fs.readFileSync(path.join(root,'slot-'+i),'utf8'))
  assert.equal(new Set(slots).size,8)
  assert.equal(new Set(slots.map(s=>path.dirname(s))).size,1)
  assert.ok(slots.every(s=>!fs.existsSync(s)))
})
