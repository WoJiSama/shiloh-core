import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export function reviewFixture(directory) {
  const root=path.join(directory,'project')
  const worktreeDirectory=path.join(directory,'trees')
  fs.mkdirSync(root)
  fs.mkdirSync(worktreeDirectory)
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null'),...args],{
    cwd:root,windowsHide:true,env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_ALLOW_PROTOCOL:''}
  }).toString().trim()
  git('init','--quiet','--template=')
  git('config','user.email','fixture@example.invalid')
  git('config','user.name','Review Fixture')
  const file=path.join(root,'sample.txt')
  fs.writeFileSync(file,'first line\ninitial\n')
  git('add','--','sample.txt')
  git('commit','-qm','initial fixture')
  fs.writeFileSync(file,'first line\n<b>review</b>\n')
  fs.writeFileSync(path.join(root,'.env'),'LOCAL_TEST=hidden')
  const setting={workspaceId:'local',repositoryId:'sample',root,worktreeDirectory,write:true,modelComments:true}
  const config=JSON.stringify([setting])
  return {root,file,git,setting,config}
}
