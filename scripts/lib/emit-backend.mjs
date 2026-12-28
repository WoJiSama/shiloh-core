import path from 'node:path'
import ts from 'typescript'
import { backendOutput, moduleSpecifier } from './workspace-layout.mjs'

/**
 * Emit the workspace graph under the stable release paths. Let TypeScript resolve
 * and check physical modules. Rewrite module references only in the emit AST,
 * including generated declaration import types. Never rewrite user text literals.
 */
export function emitBackend(root, outDir) {
  const relative = (base, file) => path.relative(base, file).replaceAll('\\', '/')
  const diagnostics = []
  const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.backend.json'), { outDir }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => diagnostics.push(error),
  })
  function check(errors) {
    if (errors.length) throw new Error(ts.formatDiagnostics(errors, {
      getCanonicalFileName: f => f, getCurrentDirectory: () => root, getNewLine: () => '\n',
    }))
  }
  check([...diagnostics, ...config?.errors ?? []])
  const program = ts.createProgram(config.fileNames, config.options)
  const outputs = new Map()
  const sources = new Map()
  for (const file of config.fileNames) {
    const source = relative(root, file)
    const runtime = backendOutput(source)
    const previous = outputs.get(runtime.toLowerCase())
    if (previous) throw new Error('Duplicate output for ' + previous + ' and ' + source)
    outputs.set(runtime.toLowerCase(), source)
    sources.set(source.replace(/\.ts$/, '.js'), runtime)
  }
  function rewriteImports(input, content, runtime) {
    const source = ts.createSourceFile(runtime, content, ts.ScriptTarget.Latest, true)
    const changes = []
    function visit(node) {
      const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined
      if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
        const key = path.posix.join(path.posix.dirname(input), specifier.text)
        const target = sources.get(key)
        if (!target) throw new Error('Unmapped import ' + input + ' -> ' + specifier.text)
        changes.push([specifier.getStart(source) + 1, specifier.end - 1, moduleSpecifier(runtime, target)])
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    for (const [start, end, text] of changes.reverse()) content = content.slice(0, start) + text + content.slice(end)
    return content
  }
  const write = (name, content, bom) => {
    const source = relative(outDir, name)
    const suffix = source.match(/(?:\.d\.ts|\.js(?:\.map)?)$/)?.[0]
    if (!suffix) throw new Error('Unexpected TypeScript output ' + name)
    const input = source.slice(0, -suffix.length) + '.ts'
    const file = path.join(outDir, backendOutput(input).replace(/\.js$/, suffix))
    if (suffix === '.js.map') {
      const map = JSON.parse(content)
      map.sources = [relative(path.dirname(file), path.join(root, input))]
      content = JSON.stringify(map)
    } else content = rewriteImports(input, content, relative(outDir, file))
    ts.sys.writeFile(file, content, bom)
  }
  const result = program.emit(undefined, write)
  check(result.diagnostics)
  if (result.emitSkipped) throw new Error('TypeScript skipped backend emission')
}
