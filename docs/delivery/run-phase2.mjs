// Reproduce the offline Windows run in a fresh checkout. No dependency installation.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

assert.equal(process.platform, 'win32', 'This acceptance profile requires Windows')
const head = () => execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim()
const commit = head()
assert.equal(execFileSync('git', ['status', '--porcelain'], {encoding:'utf8'}), '')
const out = resolve('.build-p2')
const chrome = process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
assert.ok(existsSync(chrome), 'Set CHROME_PATH to a local Chrome executable')
const env = {
  ...process.env, CHROME_PATH:chrome, PUPPETEER_EXECUTABLE_PATH:chrome, SHILOH_AGENT_TEST_CHROMIUM:chrome,
  SHILOH_TEST_ISOLATED_WINDOWS:'1', BACKEND_TEST_CONCURRENCY:'6', BACKEND_TEST_TIMEOUT_MS:'150000',
  CONSOLE_SMOKE_OUTPUT:join(out, 'smoke'),
}
const gates = JSON.parse(readFileSync(new URL('./phase2-gates.json', import.meta.url), 'utf8'))
gates.migration = 'npm.cmd --prefix packages/console run test -- --reporter=json --outputFile=../../.build-p2/console-cases.json'
mkdirSync(out, {recursive:true})
for (const file of ['shiloh-phase2-verification.json','evaluation.json','console-cases.json','smoke','dom',
  ...Object.keys(gates).flatMap(name => [name+'.txt',name+'.result'])]) {
  assert.ok(!existsSync(join(out,file)), 'Preserve previous evidence and use a fresh checkout: '+file)
}
for (const [name,command] of Object.entries(gates)) {
  assert.equal(head(), commit)
  const start = new Date()
  const fd = openSync(join(out, name+'.txt'), 'wx')
  let result
  try {
    console.log(start.toISOString(), name, command)
    result = spawnSync(command, {env, shell:true, windowsHide:true, stdio:['ignore',fd,fd]})
  } finally {
    closeSync(fd)
  }
  writeFileSync(join(out,name+'.result'), JSON.stringify({command,start,end:new Date(),exit:result.status,commit}), {flag:'wx'})
  if (result.error) throw result.error
  assert.equal(result.status, 0, name+' failed, inspect '+join(out,name+'.txt'))
}
assert.equal(head(), commit)
console.log('All commands exited 0. Inspect the reported skips and external requirements before recording.')
