import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(new URL('../packages/console/package.json', import.meta.url))
const ts = require('typescript')
const dictionaries = join(root, 'packages/console/src/shared-ui/messages')

export function checkMessagePair(zh, en, source = 'messages') {
  const problems = []
  const parameters = (text) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]))].sort().join(',')
  for (const key of new Set([...Object.keys(zh), ...Object.keys(en)])) {
    if (typeof zh[key] !== 'string' || !zh[key].trim()) problems.push(`${source}: missing or empty zh-CN ${key}`)
    if (typeof en[key] !== 'string' || !en[key].trim()) problems.push(`${source}: missing or empty en-US ${key}`)
    if (typeof zh[key] === 'string' && typeof en[key] === 'string' && parameters(zh[key]) !== parameters(en[key])) {
      problems.push(`${source}: parameter mismatch for ${key}`)
    }
  }
  return problems
}

function readStaticDictionaries(name, text) {
  const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const pair = { zhCN: Object.create(null), enUS: Object.create(null) }
  const found = new Set()
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      const language = declaration.name.getText(ast)
      if (!Object.hasOwn(pair, language)) continue
      let object = declaration.initializer
      while (object && (ts.isAsExpression(object) || ts.isSatisfiesExpression(object))) object = object.expression
      if (!object || !ts.isObjectLiteralExpression(object)) throw new Error(`${name}: expected a static ${language} dictionary`)
      found.add(language)
      for (const property of object.properties) {
        if (!ts.isPropertyAssignment(property) ||
            !(ts.isStringLiteral(property.name) || ts.isIdentifier(property.name)) ||
            !ts.isStringLiteralLike(property.initializer)) throw new Error(`${name}: expected literal translation entries`)
        const key = property.name.text
        if (Object.hasOwn(pair[language], key)) throw new Error(`${name}: duplicate ${language} key ${key}`)
        pair[language][key] = property.initializer.text
      }
    }
  }
  if (found.size !== 2) throw new Error(`${name}: expected both dictionaries`)
  return pair
}

async function validate() {
  const problems = []
  const keys = new Set()
  const files = (await readdir(dictionaries)).filter((name) => name.endsWith('.ts'))
  for (const name of files) {
    const pair = readStaticDictionaries(name, await readFile(join(dictionaries, name), 'utf8'))
    problems.push(...checkMessagePair(pair.zhCN, pair.enUS, name))
    for (const key of Object.keys(pair.zhCN)) {
      if (keys.has(key)) problems.push(`${name}: duplicate message key ${key}`)
      keys.add(key)
    }
  }
  const contract = await readFile(join(root, 'packages/core/contracts/agentConsole.ts'), 'utf8')
  const declarations = contract.match(/export type (?:AgentConsoleErrorCode|PublicReasonCode) = [^;]+?(?=\r?\n\r?\n)/g)
  if (declarations?.length !== 2) throw new Error('Public message catalog missing')
  const contractPath = join(root, 'packages/core/contracts/agentConsole.ts')
  const ast = ts.createSourceFile(contractPath, await readFile(contractPath, 'utf8'), ts.ScriptTarget.Latest, true)
  const requiredCodes = ['unknown', 'status']
  for (const type of ['AgentConsoleErrorCode', 'PublicReasonCode']) {
    const declaration = ast.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === type)
    if (!declaration || !ts.isUnionTypeNode(declaration.type)) throw new Error('Missing public code declaration: ' + type)
    for (const member of declaration.type.types) {
      if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) throw new Error('Expected literal public codes: ' + type)
      requiredCodes.push(member.literal.text)
    }
  }
  for (const code of requiredCodes) {
    if (!keys.has(`public.${code}`)) problems.push(`missing public message ${code}`)
  }
  const plugins = await readdir(join(root, 'plugins'), { withFileTypes: true })
  for (const plugin of plugins.filter((entry) => entry.isDirectory())) {
    const folder = join(root, 'plugins', plugin.name, 'locales')
    let names
    try {
      names = await readdir(folder)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!names.includes('zh-CN.json') || !names.includes('en-US.json')) {
      problems.push(`${plugin.name}: expected zh-CN.json and en-US.json`)
      continue
    }
    const [zh, en] = await Promise.all(['zh-CN', 'en-US'].map(async (locale) =>
      JSON.parse(await readFile(join(folder, `${locale}.json`), 'utf8')),
    ))
    problems.push(...checkMessagePair(zh, en, plugin.name))
  }
  if (problems.length) throw new Error(problems.join('\n'))
  console.log(`Checked ${keys.size} bilingual message keys in ${files.length} dictionaries.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await validate().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
