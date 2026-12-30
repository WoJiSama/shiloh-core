import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { createPlatformCli } from '../../apps/server/bootstrap/platformCli.js'
import { createPlatformWorkspaceService } from '../../apps/server/bootstrap/platformWorkspace.js'
import type { AuthorizationContext } from '../../packages/core/contracts/authorization.js'
import type { WorkflowClaim } from '../../packages/core/contracts/workflows.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const exec = promisify(execFile)
const rootOwnerUserId = 'host-owner'
const deviceId = 'native-device'
const signal = new AbortController().signal
const workspace = ['host.workspace']
const scan = [...workspace, 'host.workspace_scan']

function actor(ownerUserId: string, capabilities = workspace, extra: Partial<AuthorizationContext> = {}): AuthorizationContext {
  return { tenantId: 'tenant-a', ownerUserId, actorUserId: ownerUserId, principalId: ownerUserId, agentId: 'agent',
    role: 'member', capabilities, trustDomain: 'owner', source: 'console', policyRevision: 1, grantGeneration: 1, signal, ...extra }
}

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec('git', ['-c', 'user.name=Workspace Test', '-c', 'user.email=workspace@example.invalid',
    '-c', 'core.longpaths=true', ...args], {
    cwd, shell: false, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  })
  return stdout.trim()
}

async function fixture(t: TestContext) {
  const parent = await realpath(process.cwd())
  const root = await mkdtemp(path.join(parent, '.shiloh-workspace-isolation-'))
  const db = await openDatabase(':memory:')
  t.after(async () => {
    await db.close()
    assert.equal(path.dirname(path.resolve(root)), parent)
    await rm(root, { recursive: true, force: true })
  })
  await migratePlatform(db, 'apply')
  const [managed, scans, cache] = ['managed', 'authorized', 'cache'].map(name => path.join(root, name)) as [string, string, string]
  await Promise.all([managed, scans, cache].map(directory => mkdir(directory, { mode: 0o700 })))
  const env = { SHILOH_WORKSPACE_MANAGED_ROOT: managed, SHILOH_WORKSPACE_SCAN_ROOTS: [scans, managed].join(path.delimiter),
    SHILOH_WORKSPACE_REPO_CACHE_ROOT: cache, SHILOH_WORKSPACE_ALLOW_CLONE: '1' }
  const service = (context: AuthorizationContext, settings: NodeJS.ProcessEnv = env) => createPlatformWorkspaceService({
    db, scope: context, env: settings, actor: context, rootOwnerUserId,
  })
  const repo = async (location: string, remote = 'https://git.example.invalid/team/project') => {
    await mkdir(location)
    await git(location, 'init', '-b', 'main')
    await git(location, 'remote', 'add', 'origin', remote)
    await writeFile(path.join(location, 'fixture.txt'), 'fixture\n')
    await git(location, 'add', '.')
    await git(location, 'commit', '-m', 'fixture')
    return { repositoryId: 'api', location, remote, basis: await git(location, 'rev-parse', 'HEAD') }
  }
  return { root, db, managed, scans, cache, env, service, repo }
}

const project = { projectId: 'sample', repositoryIds: ['api'] }
const run = { projectId: project.projectId, runId: 'shared-run' }

function assertRedacted(value: unknown, fixtureRoot: string) {
  const rendered = JSON.stringify(value)
  assert.ok(!rendered.includes(JSON.stringify(fixtureRoot).slice(1, -1)))
  assert.doesNotMatch(rendered, /"(?:root|location|identity|sourceIdentity|sourceKey|archive)":/u)
}

test('member workspaces and archives use private tenant and user directories and independent Git objects', async t => {
  const fx = await fixture(t)
  const repo = await fx.repo(path.join(fx.scans, 'source'))
  const owner = fx.service(actor(rootOwnerUserId, [], { role: 'owner' }))
  await owner.registerRepository(repo)
  await owner.bindRepository({ ...repo, confirmed: true })
  await owner.registerWorkspace(project)
  const ownerSlot = await owner.prepareRun(run)
  assert.equal(ownerSlot.root, path.join(fx.managed, 'sample-shared-run'))

  const ownerCheckout = ownerSlot.repositories[0]!.root
  await git(ownerCheckout, 'commit', '--allow-empty', '-m', 'private owner commit')
  const ownerHead = await git(ownerCheckout, 'rev-parse', 'HEAD')
  const member = fx.service(actor('same-user', scan))
  const otherTenant = fx.service(actor('same-user', scan, { tenantId: 'tenant-b' }))
  const otherUser = fx.service(actor('other-user', scan))
  const allMembers = [member, otherTenant, otherUser]
  const deniedSource = { ...repo, repositoryId: 'owner-only', basis: ownerHead }
  await member.registerRepository(deniedSource)
  await assert.rejects(member.bindRepository({ ...deniedSource, confirmed: true }), /workspace_basis_unavailable/u)

  const slots = []
  for (const service of allMembers) {
    await service.registerRepository(repo)
    const candidate = (await service.scanRepository(repo.repositoryId)).candidates[0]!
    assert.match(candidate, /^candidate-/u)
    assertRedacted(candidate, fx.root)
    assertRedacted(await service.bindRepository({ ...repo, location: candidate, confirmed: true }), fx.root)
    await service.registerWorkspace(project)
    assertRedacted(await service.action({ action: 'prepareRun', ...run }), fx.root)
    const slot = await service.prepareRun(run)
    assert.equal(slot.slotId, ownerSlot.slotId)
    assert.match(path.basename(path.dirname(slot.root)), /^[a-f0-9]{32}$/u)
    assertRedacted(await service.view(), fx.root)
    assertRedacted(await service.getRun(run), fx.root)
    slots.push(slot)
  }
  assert.equal(new Set(slots.map(slot => slot.root)).size, allMembers.length)
  const roots = slots.map(slot => slot.repositories[0]!.root)
  const commons = await Promise.all(roots.map(root => git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')))
  assert.equal(new Set(commons).size, allMembers.length)
  for (const root of roots) {
    await assert.rejects(git(root, 'cat-file', '-e', ownerHead + '^{commit}'))
    assert.equal(await git(root, 'rev-parse', 'HEAD'), repo.basis)
  }
  assert.equal(await git(ownerCheckout, 'rev-parse', 'HEAD'), ownerHead)

  const memberCheckout = roots[0]!
  await writeFile(path.join(memberCheckout, 'member.txt'), 'private member file')
  const preview = await member.previewCleanup(slots[0]!.slotId)
  assert.equal(preview.archiveRequired, true)
  await assert.rejects(otherTenant.applyCleanup({ slotId: preview.slotId, token: preview.token, archive: true }), /workspace_record_missing/u)
  const archived = await member.applyCleanup({ slotId: preview.slotId, token: preview.token, archive: true })
  assert.equal(archived.archiveCreated, true)
  assertRedacted(archived, fx.root)
  const archiveRoot = path.join(path.dirname(slots[0]!.root), '.workspace-archives')
  const [archive] = await readdir(archiveRoot)
  assert.equal(await readFile(path.join(archiveRoot, archive!, 'files', 'api', 'member.txt'), 'utf8'), 'private member file')
  assert.equal(await git(roots[1]!, 'rev-parse', 'HEAD'), repo.basis)

  const memberWithoutScan = fx.service(actor('same-user', workspace, { tenantId: 'tenant-b' }), {
    ...fx.env, get SHILOH_WORKSPACE_SCAN_ROOTS(): string { throw new Error('Scan roots were read') },
  })
  const slot = await memberWithoutScan.prepareRun(run)
  assert.equal(slot.root, slots[1]!.root)
})

test('scanning and binding require a separate capability and exclude the full managed root', async t => {
  const fx = await fixture(t)
  const repo = await fx.repo(path.join(fx.scans, 'source'))
  const hidden = await fx.repo(path.join(fx.managed, 'hidden'), repo.remote)
  const member = fx.service(actor('member'))
  await member.registerRepository(repo)
  await assert.rejects(member.scanRepository(repo.repositoryId), /workspace_scan_forbidden/u)
  await assert.rejects(member.bindRepository({ ...repo, confirmed: true }), /workspace_scan_forbidden/u)
  const unprivileged = fx.service(actor('unprivileged', ['host.workspace_scan']))
  await assert.rejects(unprivileged.view(), /workspace_forbidden/u)
  const rootMember = fx.service(actor(rootOwnerUserId))
  await rootMember.registerRepository(repo)
  await assert.rejects(rootMember.scanRepository(repo.repositoryId), /workspace_scan_forbidden/u)

  const authorized = fx.service(actor('member', scan))
  assert.equal((await authorized.scanRepository(repo.repositoryId)).candidates.length, 1)
  await assert.rejects(authorized.bindRepository({ ...hidden, confirmed: true }), /workspace_roots_overlap/u)
})

test('member clone rejects private destinations and does not read scan roots without the scan grant', async t => {
  const fx = await fixture(t)
  const member = fx.service(actor('member'), { ...fx.env, SHILOH_WORKSPACE_REPO_CACHE_ROOT: path.join(fx.cache, 'missing'),
    get SHILOH_WORKSPACE_SCAN_ROOTS(): string { throw new Error('Scan roots were read') },
  })
  const basis = createHash('sha1').update('fixture').digest('hex')
  for (const [repositoryId, remote] of [
    ['loopback', 'https://127.0.0.1/team/repo'],
    ['alias', 'https://0x7f000001/team/repo'],
    ['internal', 'https://git.internal/team/repo'],
    ['port', 'https://git.example.org:8443/team/repo'],
  ]) {
    await member.registerRepository({ repositoryId, remote, basis })
    await assert.rejects(member.cloneRepository({ repositoryId: repositoryId!, confirmed: true }), /workspace_clone_unavailable/u)
  }
  await member.registerRepository({ repositoryId: 'public', remote: 'https://git.example.org/team/repo', basis })
  await assert.rejects(member.cloneRepository({ repositoryId: 'public', confirmed: true }), { code: 'ENOENT' })
})

test('native CLI requires execute permission and denies members without isolated execution', async t => {
  const fx = await fixture(t)
  const options = { env: { SHILOH_HOST_CLI_CONFIG: path.join(fx.root, 'native.json') }, deviceId,
    rootOwnerUserId, allowsText: () => true, inspectAgySlot: async () => true }
  const book = 'Reviewed instructions.'
  const claim: WorkflowClaim = {
    runId: 'run', stepId: 'step', leaseId: 'lease', leaseUntilMs: Date.now() + 90_000,
    node: { id: 'step', kind: 'cli', label: 'CLI', target: { deviceId, workspaceId: 'api', tool: 'agy', permission: 'read-only' } },
    blackboard: { trigger: { taskBook: { content: book, sha256: createHash('sha256').update(book).digest('hex') } }, input: [], shared: [] },
  }
  const registry = { run: async () => { assert.fail('Restricted CLI reached the native registry') } }
  for (const [context, error] of [
    [actor('member', scan, { deviceAcl: { [deviceId]: ['read'] } }), 'host_cli_device_execute_forbidden'],
    [actor('member', scan, { deviceAcl: { [deviceId]: ['execute'] } }), 'host_cli_isolation_unavailable'],
    [actor(rootOwnerUserId, scan, { deviceAcl: { [deviceId]: ['execute'] } }), 'host_cli_isolation_unavailable'],
    [actor('other-owner', scan, { role: 'owner', deviceAcl: { [deviceId]: ['execute'] } }), 'host_cli_isolation_unavailable'],
  ] as const) {
    const cli = createPlatformCli({ ...options, actor: context }, registry)
    assert.equal(cli.eligible(claim), false)
    assert.equal(await cli.reserveAgySlot(), undefined)
    const result = await cli.execute(claim, signal, assert.fail)
    assert.equal(result.notStarted, true)
    assert.deepEqual(result.output?.errors, [error])
  }

  const allowed = actor('member',workspace,{ deviceAcl:{ [deviceId]:['execute'] } })
  const isolatedRoot=path.join(fx.root,'isolated')
  const compartment=path.join(isolatedRoot,createHash('sha256').update(JSON.stringify([allowed.tenantId,allowed.actorUserId])).digest('hex'))
  for(const directory of [isolatedRoot,compartment,...['home','workspaces','bin'].map(part=>path.join(compartment,part))]) {
    await mkdir(directory,{mode:0o700})
  }
  const root=path.join(compartment,'workspaces','api')
  await mkdir(root,{mode:0o700})
  await git(root,'init','-b','main')
  const executable=path.join(compartment,'bin',process.platform==='win32'?'agy.exe':'agy')
  await writeFile(executable,'fixture',{mode:0o700})
  const profiles={agy:{executable,sha256:createHash('sha256').update('fixture').digest('hex'),version:'fixture',readOnly:true,restrictedMode:'read_only'}}
  const policy=path.join(compartment,'config.json')
  const configure=(root:string)=>writeFile(policy,JSON.stringify({workspaces:[{workspaceId:'api',root,profiles,modelEgress:true}]}),{mode:0o600})
  await configure(root)
  let calls=0
  const isolatedOptions={...options,actor:allowed,env:{...options.env,SHILOH_ISOLATED_CLI_ROOT:isolatedRoot}}
  const delegated=createPlatformCli(isolatedOptions,{async run(request){
    calls++
    assert.equal(request.workspaceRoot,root)
    assert.equal(request.profile.executable,executable)
    assert.ok(await request.profile.authorize({adapter:'agy',workspaceRoot:root,mode:'read_only',allowNativeSubagents:false}))
    return {status:'succeeded',evidenceSha256:'0'.repeat(64),reason:'completed'}
  }})
  assert.equal((await delegated.execute(claim,signal,assert.fail)).status,'success')
  assert.equal(createPlatformCli({...isolatedOptions,hostEnabled:()=>false},registry).eligible(claim),false)
  await configure(fx.root)
  assert.equal((await delegated.execute(claim,signal,assert.fail)).notStarted,true)
  assert.equal(calls,1)
  const legacy = createPlatformCli(options, registry)
  const owner = createPlatformCli({ ...options, actor: actor(rootOwnerUserId, [], { role: 'owner' }) }, registry)
  assert.equal(legacy.eligible(claim), true)
  assert.equal(owner.eligible(claim), true)
  const release = await legacy.reserveAgySlot()
  assert.ok(release)
  try { assert.equal(await owner.reserveAgySlot(), undefined) }
  finally { release() }
  const ownerRelease = await owner.reserveAgySlot()
  assert.ok(ownerRelease)
  ownerRelease()
})
