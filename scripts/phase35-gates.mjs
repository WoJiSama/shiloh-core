import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { root } from './lib/build-support.mjs'

export const gates = [
  'backend:typecheck','backend:build','test:boundaries','standard-runtime-dependency-check','protocol:check',
  'i18n:check','jargon:check','console:check','console:test','console:build',
  'test:phase3','test:phase3-browser','phase3:evidence','test:platform-security','eval:v2',
  'test:phase35','test:phase35-browser','phase35:workspace','phase35:migration-replay','phase35:desktop',
]
export const logName=name=>'reports/phase35-'+name.replaceAll(':','-')+'.log'
export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex')
export const statusFile=name=>logName(name)+'.json'

// Serial execution protects backend and console build manifests. Keep production
// variables out of this local-only command. No live service mode is selected.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.chdir(root)
  const names=process.argv.slice(2)
  if(names.some(name=>!gates.includes(name))) throw new Error('Unknown gate')
  fs.mkdirSync('reports',{recursive:true})
  for(const name of names.length?names:gates) {
    const env={...process.env,NO_COLOR:'1',npm_config_offline:'true',BACKEND_TEST_CONCURRENCY:'3'}
    for(const key of Object.keys(env)) if(/^(DATABASE_URL|SQL_DSN|LOG_DATABASE_URL|REDIS_URL|SHILOH_(?!TEST_ISOLATED_WINDOWS$))/u.test(key)) delete env[key]
    // Independent host fixtures create and remove sibling directories. NTFS changes
    // the pinned parent timestamp, so serialize those files in the Windows sandbox.
    if (process.platform==='win32' && !env.CI && env.SHILOH_TEST_ISOLATED_WINDOWS==='1') {
      const temp=path.join(root,'reports','phase35-tmp')
      fs.mkdirSync(temp,{recursive:true})
      Object.assign(env,{TEMP:temp,TMP:temp,TMPDIR:temp})
      if (name==='test:phase35') env.BACKEND_TEST_CONCURRENCY='1'
    }
    if(name==='test:phase3-browser'||name==='phase3:evidence') env.SHILOH_BROWSER_EVIDENCE_DIR='reports/phase35-phase3-browser'
    if(name==='test:phase35-browser' && process.env.SHILOH_BROWSER_EVIDENCE_DIR) {
      env.SHILOH_BROWSER_EVIDENCE_DIR=process.env.SHILOH_BROWSER_EVIDENCE_DIR
    }
    const log=logName(name)
    const fd=fs.openSync(log,'w')
    const npm=process.env.npm_execpath || (process.platform==='win32' ? path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js') : undefined)
    let run
    try {run=spawnSync(npm?process.execPath:'npm',npm?[npm,'run',name]:['run',name],{env,windowsHide:true,stdio:['ignore',fd,fd]})}
    finally {fs.closeSync(fd)}
    const bytes=fs.readFileSync(log)
    fs.writeFileSync(statusFile(name),JSON.stringify({name,status:run.status,log,sha256:sha256(bytes),finished:new Date().toISOString()}))
    console.log(name,run.status,log)
    if(run.status!==0) {process.exitCode=1;break}
  }
}
