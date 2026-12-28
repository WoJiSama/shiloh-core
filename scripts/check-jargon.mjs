import { readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const jargonPattern = String.raw`\b(?:L[0-2]|D(?:[1-9]|1\d|2[0-2])|E(?:[1-9]|[12]\d|3[0-2])|R[0-9]|Phase\s*\d+[a-z]?|Verify[- ]Repair|ReviewAnchor|WorkDispatcher)\b|自愈|短板桶`

// Pass this function directly to Puppeteer's page.evaluate, with jargonPattern as its argument.
export function scanVisibleDom(pattern, root = document.body) {
  const forbidden = new RegExp(pattern, 'giu')
  const violations = []
  const excluded = '[data-shiloh-raw-content],script,style,template,[hidden],[inert]'
  const visibleAttributes = ['title', 'placeholder', 'aria-label', 'aria-description', 'aria-valuetext', 'alt']
  const inspect = (text, context) => {
    for (const match of text.matchAll(forbidden)) violations.push({ term: match[0], context, text: text.trim() })
  }
  const walker = root.ownerDocument.createTreeWalker(root, 5)
  for (let node = root; node; node = walker.nextNode()) {
    const element = node.nodeType === 1 ? node : node.parentElement
    if (!element || element.closest(excluded)) continue
    const view = element.ownerDocument.defaultView
    if (view) {
      let ancestor = element
      while (ancestor && view.getComputedStyle(ancestor).display !== 'none') ancestor = ancestor.parentElement
      if (ancestor || view.getComputedStyle(element).visibility === 'hidden') continue
    }
    if (node.nodeType === 3) inspect(node.textContent ?? '', element.tagName.toLowerCase())
    else {
      for (const attribute of visibleAttributes) {
        const value = element.getAttribute(attribute)
        if (value) inspect(value, attribute)
      }
    }
  }
  return violations
}

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(new URL('../packages/console/package.json', import.meta.url))
const ts = require('typescript')
const { parse } = require('vue/compiler-sfc')
const { parse: parseTemplate, NodeTypes } = require('@vue/compiler-dom')
const visibleAttributes = new Set(['title', 'label', 'description', 'message', 'placeholder', 'aria-label', 'aria-description', 'aria-valuetext', 'alt', 'text', 'content'])
const visibleCalls = new Set(['success', 'warning', 'error', 'info', 'notify', 'alert', 'confirm', 'prompt'])
const hiddenIdentifiers = /^(?:\/[a-z0-9_-]+\/|https?:\/\/|[\w.-]+\.(?:vue|ts|json)$)/i

function scanScript(filename, text, report, allStrings = false) {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  function inspect(node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (!hiddenIdentifiers.test(node.text)) report(node.text)
    }
    ts.forEachChild(node, inspect)
  }
  function visit(node) {
    if (allStrings && ts.isPropertyAssignment(node)) inspect(node.initializer)
    else if (ts.isPropertyAssignment(node) && visibleAttributes.has(node.name.getText(source).replace(/['"]/g, ''))) inspect(node.initializer)
    else if (ts.isCallExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(source)
      if (visibleCalls.has(name) || name === 'h' || name === 'createTextVNode') {
        const args = name === 'h' ? node.arguments.slice(1) : node.arguments
        for (const argument of args) {
          if (ts.isStringLiteralLike(argument) || ts.isTemplateExpression(argument)) inspect(argument)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

function scanVue(filename, text, report) {
  const { descriptor, errors } = parse(text, { filename })
  if (errors.length) throw new Error(`${filename}: ${errors[0]}`)
  if (descriptor.script) scanScript(filename, descriptor.script.content, report)
  if (descriptor.scriptSetup) scanScript(filename, descriptor.scriptSetup.content, report)
  if (!descriptor.template) return
  function inspectExpression(content) {
    const source = ts.createSourceFile(filename, `(${content})`, ts.ScriptTarget.Latest, true)
    function inspect(node) {
      if (ts.isStringLiteralLike(node) && !hiddenIdentifiers.test(node.text)) report(node.text)
      ts.forEachChild(node, inspect)
    }
    const expression = source.statements[0]
    if (expression && ts.isExpressionStatement(expression)) {
      const inner = expression.expression.expression
      if (inner && !ts.isCallExpression(inner)) inspect(inner)
    }
  }
  function visit(node) {
    if (node.type === NodeTypes.TEXT) report(node.content)
    if (node.type === NodeTypes.INTERPOLATION) inspectExpression(node.content.content)
    for (const prop of node.props ?? []) {
      if (prop.type === NodeTypes.ATTRIBUTE && visibleAttributes.has(prop.name)) report(prop.value?.content ?? '')
      if (prop.type === NodeTypes.DIRECTIVE && (prop.name === 'text' || prop.name === 'html' ||
          (prop.name === 'bind' && visibleAttributes.has(prop.arg?.content)))) inspectExpression(prop.exp?.content ?? '')
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(parseTemplate(descriptor.template.content))
}

function scanRust(text, report) {
  const string = /"(?:[^"\\]|\\.)*"/g
  for (const match of text.matchAll(/MenuItem::(?:with_id|new)\s*\([^;]*?\)\s*\?|\.(?:tooltip|set_tooltip|set_text|set_title|title|body)\s*\([^;\n]*/g)) {
    const strings = [...match[0].matchAll(string)]
    if (match[0].startsWith('MenuItem::with_id')) strings.shift()
    for (const [value] of strings) report(value.slice(1, -1))
  }
}

async function walk(folder) {
  const files = []
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.isSymbolicLink()) continue
    const path = join(folder, entry.name)
    if (entry.isDirectory()) files.push(...await walk(path))
    else if (!/\.test\.|\.spec\./.test(entry.name)) files.push(path)
  }
  return files
}

async function validate() {
  const locations = process.argv.slice(2)
  const files = locations.length ? locations.map((file) => join(root, file)) : (await Promise.all([
    'packages/console/src', 'clients/desktop-tauri/ui/src', 'clients/desktop-tauri/src-tauri/src',
  ].map((folder) => walk(join(root, folder))))).flat()
  const violations = []
  for (const filename of files) {
    const extension = extname(filename)
    if (!['.vue', '.ts', '.rs'].includes(extension)) continue
    const text = await readFile(filename, 'utf8')
    const report = (value) => {
      for (const match of value.matchAll(new RegExp(jargonPattern, 'giu'))) {
        violations.push(`${relative(root, filename)}: ${match[0]} in ${JSON.stringify(value.trim())}`)
      }
    }
    if (extension === '.vue') scanVue(filename, text, report)
    else if (extension === '.rs') scanRust(text, report)
    else scanScript(filename, text, report, /[\\/]messages[\\/]/.test(filename))
  }
  if (violations.length) throw new Error([...new Set(violations)].join('\n'))
  console.log('No internal jargon found in checked public copy.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await validate().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
