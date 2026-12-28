import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const root=fileURLToPath(new URL('..',import.meta.url))
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
function entry(name,bytes,kind='0') {
  const header=Buffer.alloc(512)
  const octal=(value,width)=>value.toString(8).padStart(width-1,'0')+'\0'
  header.write(name,0)
  header.write(octal(bytes.length,12),124)
  header.fill(32,148,156)
  header.write(kind,156)
  header.write('ustar\0',257)
  header.write((header.reduce((a,b)=>a+b,0)).toString(8).padStart(6,'0')+'\0 ',148)
  return [header,Buffer.from(bytes),Buffer.alloc((512-bytes.length%512)%512)]
}
function fixture(commit) {
  const files={
    'package.json':JSON.stringify({name:'shiloh-fixture',version:'1.0.0'}),
    'package-lock.json':JSON.stringify({name:'shiloh-fixture',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'shiloh-fixture',version:'1.0.0'}}}),
    'console/frontend/dist/index.html':'index',
    'console/server.js':'console',
    'utils/backendArtifactGuard.js':'guard',
    'scripts/start-agent.mjs':'start',
    'dist/backend/main.js':commit,
  }
  files['dist/backend/manifest.json']=JSON.stringify({schema:1,files:{'main.js':hash(commit)}})
  files['release-manifest.json']=JSON.stringify({schema:1,commit,
    files:Object.fromEntries(Object.entries(files).sort(([a],[b])=>a.localeCompare(b)).map(([name,data])=>[name,hash(data)]))})
  return gzipSync(Buffer.concat([...Object.entries(files).flatMap(([name,data])=>entry(name,Buffer.from(data))),Buffer.alloc(1024)]))
}
const executables=process.platform==='win32' ? [
  {name:'Git Bash',command:process.env.SHILOH_TEST_BASH??path.join(process.env.ProgramFiles??'C:/Program Files','Git/bin/bash.exe'), args:['./install.sh']},
  {name:'Windows PowerShell',command:'powershell.exe', args:['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File','install.ps1']},
] : [{name:'Bash',command:'bash',args:['./install.sh']}]
const result=(shell,args)=>{
  const command=spawnSync(shell.command,[...shell.args,...args],{cwd:root,encoding:'utf8',windowsHide:true,timeout:20_000})
  if (command.error) throw command.error
  return command
}
function success(result) {
  assert.equal(result.status,0,result.stderr)
  return result.stdout.trim().split(/\r?\n/u).at(-1)
}
for (const shell of executables) test(shell.name+' installer keeps the active release through failed upgrades', async t=>{
  const work=await fs.mkdtemp(path.join(os.tmpdir(),'shiloh-install-'))
  t.after(()=>fs.rm(work,{recursive:true,force:true}))
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const prefix=path.join(work,'install path')
  const archive=path.join(work,'release.tar.gz'), keyFile=path.join(work,'public.pem')
  const args=['--prefix',prefix,'--offline-package',archive,'--public-key',keyFile,'--npm-cache',path.join(work,'empty cache')]
  const use=(...extra)=>result(shell,[...args,...extra])
  const request=(...extra)=>result(shell,['--prefix',prefix,...extra])
  const preview=success(use('--dry-run'))
  assert.equal(JSON.parse(preview).dryRun,true)
  assert.deepEqual(await fs.readdir(work),[])
  assert.equal(JSON.parse(success(request('--mirror','https://invalid.example','--version','v1','--public-key',keyFile,'--dry-run'))).source,
    'https://invalid.example/v1/shiloh-release.tar.gz')
  assert.deepEqual(await fs.readdir(work),[])
  async function publish(bytes,signed=true) {
    const digest=Buffer.from(hash(bytes)+'\n')
    await fs.writeFile(archive,bytes)
    await fs.writeFile(archive+'.sha256',digest)
    await fs.writeFile(archive+'.sha256.sig',signed?sign(null,digest,privateKey).toString('base64'):'invalid')
  }
  await fs.writeFile(keyFile,publicKey.export({type:'spki',format:'pem'}))
  await publish(fixture('a'.repeat(40)))
  const first=success(use())
  assert.equal(success(request('--current')),first)
  await publish(fixture('b'.repeat(40)),false)
  assert.notEqual(use().status,0)
  await publish(fixture('b'.repeat(40)))
  await fs.appendFile(archive,'tampered archive')
  assert.notEqual(use().status,0)
  await publish(gzipSync(Buffer.concat([...entry('../outside',Buffer.from('invalid')),Buffer.alloc(1024)])))
  assert.notEqual(use().status,0)
  assert.equal(success(request('--current')),first)
  await publish(fixture('b'.repeat(40)))
  const second=success(use())
  assert.notEqual(first,second)
  assert.equal(success(request('--current')),second)
  success(request('--rollback','--dry-run'))
  assert.equal(success(request('--current')),second)
  assert.equal(success(request('--rollback')),first)
  assert.equal(success(request('--current')),first)
  assert.equal(await fs.readFile(path.join(first,'dist/backend/main.js'),'utf8'),'a'.repeat(40))
})
