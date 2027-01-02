import fs from 'node:fs/promises'
import path from 'node:path'
import { isBuiltin } from 'node:module'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'
import { filesUnder, root, run, verifyBackend } from './lib/build-support.mjs'
import { backendRoots, backendOutput } from './lib/workspace-layout.mjs'

// Map emitted names back to physical source. The emitter intentionally flattens plugin paths.
const output = path.join(root, 'dist/backend')
await verifyBackend(output,{source:true})
const physical = new Map()
for (const folder of backendRoots) {
  for (const name of await filesUnder(path.join(root,folder))) {
    if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue
    const source = path.relative(root,name).replaceAll('\\','/')
    physical.set(backendOutput(source),source)
  }
}
const pkg = JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'))
const closure = new Map([['bootstrap/standaloneStandardHost.js',[]]])
for (const [filename,parents] of closure) {
  const source = physical.get(filename)
  if (!source || source.startsWith('plugins/channel-qq/')) {
    throw new Error('Unexpected dependency: '+[...parents,source || filename].join(' -> '))
  }
  const file = ts.createSourceFile(filename,await fs.readFile(path.join(output,filename),'utf8'),ts.ScriptTarget.Latest,true)
  const aliases = new Set(['require'])
  function follow(specifier) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) throw new Error('Dynamic module name in '+source)
    const id = specifier.text
    if (isBuiltin(id)) return
    if (!id.startsWith('.')) {
      const name = id.split('/').slice(0,id.startsWith('@')?2:1).join('/')
      if (!Object.hasOwn(pkg.dependencies,name)) throw new Error('Unapproved external dependency '+name)
      return
    }
    const target = path.posix.join(path.posix.dirname(filename),id)
    if (!closure.has(target)) closure.set(target,[...parents,source])
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node)||ts.isExportDeclaration(node)) && node.moduleSpecifier) follow(node.moduleSpecifier)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isCallExpression(node.initializer) && node.initializer.expression.getText()==='createRequire') aliases.add(node.name.text)
    if (ts.isCallExpression(node) && (node.expression.kind===ts.SyntaxKind.ImportKeyword ||
      aliases.has(node.expression.getText()) || node.expression.getText().startsWith('createRequire('))) follow(node.arguments[0])
    ts.forEachChild(node,visit)
  }
  visit(file)
}

// Exercise the emitted production modules, not a second compilation of the
// host. Only the tests are transpiled here. Redirect their relative imports
// to the isolated tree using the same output mapping as the backend emitter.
async function testIsolatedCore(directory) {
  const tests = path.join(root,'tests/typescript')
  await fs.mkdir(path.join(directory,'protocol/v2'),{recursive:true})
  await fs.copyFile(path.join(root,'protocol/v2/samples.json'),path.join(directory,'protocol/v2/samples.json'))
  const files = []
  for (const file of (await fs.readdir(tests)).sort()) {
    if (!/^p3(?:5)?[A-Z]\w*\.test\.ts$/u.test(file)) continue
    // These suites explicitly instantiate the external QQ reference adapter.
    // They run with the plugin present in the full Phase 3 suite.
    if (['p3ChannelGateway.test.ts','p3ChannelRegistry.test.ts'].includes(file)) continue
    const {outputText} = ts.transpileModule(await fs.readFile(path.join(tests,file),'utf8'),{
      fileName:file,compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022},
    })
    const parsed = ts.createSourceFile(file,outputText,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS)
    let content = outputText
    for (const statement of [...parsed.statements].reverse()) {
      if (!ts.isImportDeclaration(statement)) continue
      const specifier = statement.moduleSpecifier
      if (!specifier.text.startsWith('.')) continue
      const target = backendOutput(path.posix.join('tests/typescript',specifier.text))
      if (!closure.has(target)) {
        // The legacy synchronous transaction guard is a test dependency only.
        if (file !== 'p3Sql.test.ts' || target !== 'modules/storage/infrastructure/sqliteDatabase.js') {
          throw new Error('Dependency outside the standard host in ' + file + ': ' + target)
        }
        await fs.mkdir(path.dirname(path.join(directory,target)),{recursive:true})
        await fs.copyFile(path.join(output,target),path.join(directory,target))
      }
      content = content.slice(0,specifier.getStart()) + JSON.stringify('./'+target) + content.slice(specifier.end)
    }
    const entry = file.replace(/\.ts$/u,'.js')
    await fs.writeFile(path.join(directory,entry),content)
    files.push(entry)
  }
  if (!files.length) throw new Error('Missing isolated core tests')
  // Avoid concurrent fixture churn under a pinned NTFS configuration root.
  const isolatedWindows=process.platform==='win32' && !process.env.CI && process.env.SHILOH_TEST_ISOLATED_WINDOWS==='1'
  // In this opt-in mode the Windows Git and filesystem checks alone can take over five minutes in series.
  const result = spawnSync(process.execPath,['--test','--test-reporter=tap','--test-concurrency='+ (isolatedWindows ? 1 : 2),...files],{
    cwd:directory,timeout:isolatedWindows ? 900000 : 300000,encoding:'utf8',stdio:['ignore','pipe','inherit'],windowsHide:true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(result.stdout.split(/\r?\n/u).filter(line=>/^not ok |^# (?:Error|SyntaxError|TypeError)/u.test(line)).join('\n'))
    throw new Error('Isolated core suite failed')
  }
  const count = key => Number(result.stdout.match(new RegExp('^# '+key+' (\\d+)\\r?$','mu'))?.[1])
  const passed = count('pass')
  if (!passed || count('tests') !== passed || ['skipped','fail','cancelled','todo'].some(key=>count(key)!==0)) {
    throw new Error('Isolated core tests must run without failures or skips')
  }
  return {files:files.length,passed}
}

const isolated = await fs.mkdtemp(path.join(root,'.build-standard-'))
try {
  for (const name of closure.keys()) {
    const target = path.join(isolated,name)
    await fs.mkdir(path.dirname(target),{recursive:true})
    await fs.copyFile(path.join(output,name),target)
  }
  await fs.copyFile(path.join(root,'tests/helpers/p3StandardSmoke.mjs'),path.join(isolated,'smoke.mjs'))
  await fs.copyFile(path.join(root,'scripts/shiloh-workflow.mjs'),path.join(isolated,'shiloh-workflow.mjs'))
  run(process.execPath,['smoke.mjs'],{cwd:isolated,timeout:30000})
  const isolatedCore = await testIsolatedCore(isolated)
  console.log(JSON.stringify({entry:'standaloneStandardHost',modules:closure.size,channelQq:0,isolated:true,isolatedCore}))
} finally { await fs.rm(isolated,{recursive:true,force:true,maxRetries:4}) }
