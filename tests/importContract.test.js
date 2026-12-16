import ts from "typescript"
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = fileURLToPath(new URL("../", import.meta.url))
const remainingDirectories = ["apps", "utils", "core", "domains", "functions", "model", "models", "custom_tools", "console/lib", "scripts"]

function walk(dir) {
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.name === "node_modules") continue
    if (entry.isDirectory()) files.push(...walk(full))
    else if (entry.isFile() && /\.m?js$/u.test(entry.name)) files.push(full)
  }
  return files
}

function collectBindingNames(binding, names) {
  if (ts.isIdentifier(binding)) names.add(binding.text)
  else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const element of binding.elements) {
      if (ts.isBindingElement(element)) collectBindingNames(element.name, names)
    }
  }
}

function parseModule(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest)
  const exports = new Set()
  const references = []
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const { name, namedBindings } = node.importClause ?? {}
      const names = name ? ["default"] : []
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        names.push(...namedBindings.elements.map(element => (element.propertyName ?? element.name).text))
      }
      references.push({ specifier: node.moduleSpecifier.text, names })
    } else if (ts.isExportDeclaration(node)) {
      const names = []
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          exports.add(element.name.text)
          names.push((element.propertyName ?? element.name).text)
        }
      } else if (node.exportClause && ts.isNamespaceExport(node.exportClause)) {
        exports.add(node.exportClause.name.text)
      }
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        references.push({ specifier: node.moduleSpecifier.text, names, star: !node.exportClause })
      }
    } else if (ts.isExportAssignment(node) || node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      exports.add("default")
    } else if (node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) collectBindingNames(declaration.name, exports)
      } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
        exports.add(node.name.text)
      }
    }
  }
  return { exports, references }
}

function repositoryTarget(file, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return
  const target = fileURLToPath(new URL(specifier, pathToFileURL(file)))
  const relative = path.relative(repoRoot, target)
  // 旧 Yunzai 跨插件引用由部署环境提供。
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) return target
}

function exportsName(file, name, moduleInfo, visited = new Set()) {
  if (visited.has(file)) return false
  if (file.endsWith(".json")) return name === "default"
  visited.add(file)
  const { exports, references } = moduleInfo(file)
  if (exports.has(name)) return true
  if (name === "default") return false
  return references.some(({ specifier, star }) => {
    if (!star) return false
    const target = repositoryTarget(file, specifier)
    return target && fs.statSync(target, { throwIfNoEntry: false })?.isFile() && exportsName(target, name, moduleInfo, visited)
  })
}

test("编译后端和仓库 JS 入口的相对导入与导出契约", () => {
  const backend = path.join(repoRoot, "dist/backend")
  assert.ok(fs.existsSync(backend), "请先运行 npm run backend:build")
  const compiled = walk(backend)
  assert.ok(compiled.length > 100, `后端编译产物扫描范围异常，找到 ${compiled.length} 个文件`)
  const remaining = remainingDirectories.flatMap(dir => {
    const full = path.join(repoRoot, dir)
    return fs.existsSync(full) ? walk(full) : []
  })
  const files = [...compiled, ...remaining, path.join(repoRoot, "console/server.js")]
  const modules = new Map()
  const moduleInfo = file => {
    if (!modules.has(file)) modules.set(file, parseModule(file))
    return modules.get(file)
  }

  const problems = []
  for (const file of files) {
    for (const { specifier, names } of moduleInfo(file).references) {
      const target = repositoryTarget(file, specifier)
      if (!target) continue
      if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
        problems.push(`${path.relative(repoRoot, file)} -> ${specifier} 文件不存在`)
        continue
      }
      for (const name of names) {
        if (!exportsName(target, name, moduleInfo)) {
          problems.push(`${path.relative(repoRoot, file)} 引用的 ${specifier} 未导出「${name}」`)
        }
      }
    }
  }
  assert.deepEqual(problems, [], `发现 ${problems.length} 处导入和导出契约违约\n${problems.slice(0, 20).join("\n")}`)
})
