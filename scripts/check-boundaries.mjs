import ts from 'typescript';
import { checkDesktopBundle } from './desktop-bundle.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const legacyCore = /^src\/core\//;
const legacyPlatform = /^src\/(?:adapters\/|bootstrap\/|modules\/(?:host|platform|qqTools)\/)/;
const pureSource = /^(?:src|apps\/server|plugins\/[^/]+|packages\/(?:plugin-sdk|core\/(?:contracts|kernel)))\/(?:contracts\/|modules\/[^/]+\/(?:domain|application)\/)|^packages\/core\/(?:contracts\/(?!modules\/)|kernel\/domain\/|(?:control-plane|butler|storage-sqlite|storage-sql)\/[^/]+\/(?:domain|application)\/)/;
const hostGlobals = new Set(['Bot', 'global', 'globalThis', 'process', 'pluginBridge']);
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx|vue)$/;
const scriptKinds = { js: ts.ScriptKind.JS, jsx: ts.ScriptKind.JSX, ts: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX };
const typescriptExtension = /\.(?:[cm]?ts|tsx)$/;
const ignoredDirectories = new Set(['node_modules', 'dist', 'build', 'coverage', 'tests', '__tests__']);
const sharedUi = 'packages/console/src/shared-ui/';
const desktopUi = 'clients/desktop-tauri/ui/src/';
const workspaceDependencies = {
  'clients/desktop-tauri/ui': ['packages/console'],
  'packages/plugin-sdk': [],
  'packages/core/contracts': ['packages/plugin-sdk'],
  'packages/core/kernel': ['packages/core/contracts', 'packages/plugin-sdk'],
  'packages/core/control-plane': ['packages/core/contracts', 'packages/core/kernel', 'packages/plugin-sdk'],
  'packages/core/butler': ['packages/core/contracts', 'packages/core/kernel', 'packages/plugin-sdk'],
  'packages/core/storage-sqlite': ['packages/core/contracts', 'packages/plugin-sdk'],
  'packages/core/storage-sql': ['packages/core/contracts', 'packages/plugin-sdk'],
  'packages/console': ['packages/core/contracts', 'packages/plugin-sdk'],
  'apps/server': [
    'packages/core/contracts', 'packages/core/kernel', 'packages/core/control-plane',
    'packages/core/butler', 'packages/core/storage-sqlite', 'packages/core/storage-sql', 'packages/plugin-sdk'
  ]
};
const relativePath = (root, path) => relative(root, path).replaceAll('\\', '/');
const outsideRoot = path => path === '..' || path.startsWith('../') || isAbsolute(path);

function workspaceLayer(path) {
  if (path.startsWith(desktopUi)) return 'clients/desktop-tauri/ui';
  const match = /^(packages\/(?:core\/[^/]+|plugin-sdk|console)|apps\/server|plugins\/[^/]+)\//.exec(path);
  return match?.[1];
}

function createResolver(root, errors) {
  const configs = new Map();
  const directoryConfigs = new Map();
  const defaults = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const resolutionHost = { ...ts.sys, getCurrentDirectory: () => root };
  const vueSource = file => file.endsWith('.d.vue.ts') ? file.slice(0, -9) + '.vue' : file;
  const moduleHost = { ...resolutionHost, fileExists: file => existsSync(vueSource(file)) || ts.sys.fileExists(file) };
  const report = diagnostic => errors.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  const workspaces = new Map();
  const packageDirectories = [...Object.keys(workspaceDependencies), 'packages/core'];
  if (existsSync(resolve(root, 'plugins'))) {
    for (const entry of readdirSync(resolve(root, 'plugins'), { withFileTypes: true })) {
      if (entry.isDirectory()) packageDirectories.push('plugins/' + entry.name);
    }
  }
  for (const directory of packageDirectories) {
    const manifest = resolve(root, directory, 'package.json');
    if (!existsSync(manifest)) continue;
    try {
      const { name } = JSON.parse(readFileSync(manifest, 'utf8'));
      if (typeof name === 'string') {
        if (workspaces.has(name)) errors.push('Duplicate workspace package name ' + name);
        workspaces.set(name, directory);
      }
    } catch (error) {
      errors.push(relativePath(root, manifest) + ': ' + error.message);
    }
  }

  function optionsFor(directory) {
    if (directoryConfigs.has(directory)) return directoryConfigs.get(directory);
    const filenames = directory === root ? ['tsconfig.json', 'tsconfig.backend.json'] : ['tsconfig.json'];
    const config = filenames.map(name => resolve(directory, name)).find(existsSync);
    let options = defaults;
    if (config) {
      if (!configs.has(config)) {
        const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
          ...resolutionHost, onUnRecoverableConfigFileDiagnostic: report
        });
        for (const diagnostic of parsed?.errors ?? []) {
          // Reference-only and temporary fixture configs need no input files.
          if (diagnostic.code !== 18002 && diagnostic.code !== 18003) report(diagnostic);
        }
        configs.set(config, parsed?.options ?? defaults);
      }
      options = configs.get(config);
    } else if (directory !== root) {
      options = optionsFor(dirname(directory));
    }
    directoryConfigs.set(directory, options);
    return options;
  }

  return (filename, specifier, mode) => {
    const options = optionsFor(dirname(filename));
    const resource = specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier;
    const local = resource.startsWith('.') || isAbsolute(resource);
    const request = local ? resource.split(/[?#]/, 1)[0] : resource;
    if (local && (request.endsWith('.vue') || request.endsWith('.css')) && existsSync(resolve(dirname(filename), request))) {
      return { target: relativePath(root, realpathSync(resolve(dirname(filename), request))), resolved: true };
    }
    const resolved = ts.resolveModuleName(request, filename, options, moduleHost, undefined, undefined, mode).resolvedModule;
    if (resolved) {
      const result = resolved.resolvedFileName;
      const original = vueSource(result);
      const target = relativePath(root, realpathSync(existsSync(original) ? original : result));
      if (!target.split('/').includes('node_modules')) return { target, resolved: true };
    }

    // Workspace packages may be checked before npm has linked them or built dist.
    const packageName = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    const workspace = workspaces.get(packageName);
    if (workspace) return { target: workspace + '/' + specifier.slice(packageName.length).replace(/^\//, ''), resolved: false, workspace: true };
    if (local) {
      return { target: relativePath(root, resolve(dirname(filename), request)), resolved: false };
    }
    return {};
  };
}

function analyzeScript(path, text, root, getTarget, errors, lineOffset = 0, scriptKind) {
  const filename = resolve(root, path);
  const file = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true, scriptKind);
  const source = relativePath(root, filename);
  const imports = [];
  const computed = [];
  const identifiers = [];
  const line = node => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 + lineOffset;
  const add = (lineNumber, message) => errors.push(source + ':' + lineNumber + ': ' + message);
  const record = (node, specifier, mode = ts.ModuleKind.ESNext) => {
    const local = specifier.startsWith('.');
    if (local && !specifier.split(/[?#]/, 1)[0].endsWith('.js') && !workspaceLayer(source)) {
      add(line(node), 'Relative imports must use an explicit .js extension');
    }
    imports.push({ specifier, line: line(node), raw: specifier.endsWith('?raw'), ...getTarget(filename, specifier, mode) });
  };
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, node.moduleSpecifier.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      record(node, node.argument.literal.text);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const argument = node.moduleReference.expression;
      if (argument && ts.isStringLiteral(argument)) record(node, argument.text, ts.ModuleKind.CommonJS);
    }
    if (ts.isCallExpression(node)) {
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (dynamic || requireCall) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteralLike(argument)) {
          record(node, argument.text, dynamic ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS);
        } else {
          // One reviewed local-only loader supports the legacy owner's installed modules.
          // Any source change, alias or different expression fails closed pending review.
          const approvedLoader = source === 'apps/server/adapters/trustedLocalModule.ts' &&
            dynamic && argument?.getText(file) === 'approved.href' &&
            createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex') === 'e1df53f1c00fbdc5df502c1886d4d8090ee556a2b334e5c7759e827d231cd7ea';
          if (!approvedLoader) computed.push({ line: line(node), kind: dynamic ? 'dynamic imports' : 'require calls' });
        }
      }
    }
    if (ts.isIdentifier(node) && (node.text === 'redis' || hostGlobals.has(node.text))) {
      const parent = node.parent;
      const propertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
        || ((ts.isPropertySignature(parent) || ts.isPropertyAssignment(parent)) && parent.name === node);
      const bindingProperty = ts.isBindingElement(parent) && parent.propertyName === node;
      if (!propertyName && !bindingProperty) identifiers.push({ line: line(node), name: node.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  for (const reference of file.referencedFiles) {
    imports.push({ specifier: reference.fileName, line: file.getLineAndCharacterOfPosition(reference.pos).line + 1 + lineOffset,
      ...getTarget(filename, reference.fileName.startsWith('.') ? reference.fileName : './' + reference.fileName) });
  }
  return { source, imports, computed, identifiers, add };
}

function analyze(path, text, root, getTarget, errors) {
  const restricted = path.startsWith(sharedUi) || path.startsWith(desktopUi);
  if (!path.endsWith('.vue') && !path.endsWith('.css')) return analyzeScript(path, text, root, getTarget, errors);
  const filename = resolve(root, path);
  const file = analyzeScript(path, '', root, getTarget, errors);
  if (restricted) {
    for (const match of text.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'"\s;)]+)/gi)) {
      const specifier = match[1];
      file.imports.push({ specifier, line: text.slice(0, match.index).split('\n').length, ...getTarget(filename, specifier) });
    }
  }
  if (path.endsWith('.css')) return file;
  let parse;
  try {
    ({ parse } = createRequire(filename)('@vue/compiler-sfc'));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    try {
      ({ parse } = createRequire(new URL('../packages/console/package.json', import.meta.url))('@vue/compiler-sfc'));
    } catch (fallbackError) {
      if (fallbackError.code !== 'MODULE_NOT_FOUND') throw fallbackError;
      file.add(1, 'Install the Vue compiler to check this component');
      return file;
    }
  }
  const { descriptor, errors: parseErrors } = parse(text, { filename });
  for (const error of parseErrors) file.add(error.loc?.start.line ?? 1, error.message ?? error);
  if (restricted) for (const block of [...descriptor.styles, descriptor.template]) {
    if (block?.src) file.imports.push({specifier: block.src, line: block.loc.start.line, ...getTarget(filename, block.src)});
  }
  for (const block of [descriptor.script, descriptor.scriptSetup]) {
    if (!block) continue;
    const script = analyzeScript(path, block.content, root, getTarget, errors, block.loc.start.line - 1, scriptKinds[block.lang ?? 'js']);
    if (block.src) file.imports.push({ specifier: block.src, line: block.loc.start.line, ...getTarget(filename, block.src, ts.ModuleKind.ESNext) });
    file.imports.push(...script.imports);
    file.computed.push(...script.computed);
    file.identifiers.push(...script.identifiers);
  }
  return file;
}

function enforce(file, { pure, core, layer, requireResolution }, onDependency) {
  const { imports, computed, identifiers, add } = file;
  for (const dependency of imports) {
    const { line, target, specifier, resolved } = dependency;
    if (/^(?:pg|mysql2)(?:\/|$)/u.test(specifier) &&
        !file.source.startsWith('packages/core/storage-sql/sql/infrastructure/')) {
      add(line, 'SQL drivers must stay inside storage-sql infrastructure');
    }
    if (specifier === 'node:sqlite' && file.source.startsWith('packages/core/storage-sql/') &&
        !file.source.startsWith('packages/core/storage-sql/sql/infrastructure/')) {
      add(line, 'SQLite driver cannot be imported by a portable repository');
    }
    const outside = target && outsideRoot(target);
    if (file.source.startsWith(sharedUi) || file.source.startsWith(desktopUi)) {
      const desktop = file.source.startsWith(desktopUi);
      const local = specifier.startsWith('./') || specifier.startsWith('../');
      const sharedEntry = desktop && (target === sharedUi + 'index.ts' || target === sharedUi + 'tokens.css');
      if (local ? !resolved || !(sharedEntry || target?.startsWith(desktop ? desktopUi : sharedUi)) : specifier !== 'vue' || !!target) {
        add(line, 'Restricted UI may only import vue, local files and the shared UI entry (' + specifier + ')');
      }
    }
    if (pure && (!target || outside || !pureSource.test(target))) {
      add(line, 'Domain/application/contracts may only import internal contracts and domain/application modules (' + specifier + ')');
    }
    if (pure && requireResolution && target && !outside && pureSource.test(target) && !resolved) {
      add(line, 'Domain/application/contracts dependency ' + specifier + ' must resolve to source');
    }
    if (core && (outside || (target && (!target.startsWith('src/') || legacyPlatform.test(target))))) {
      add(line, 'Agent core cannot depend on platform adapters, bootstraps or legacy host modules (' + specifier + ')');
    } else if (core && target && (!resolved || !typescriptExtension.test(target)) && onDependency) {
      add(line, 'Agent core dependency ' + target + ' must resolve to a TypeScript source');
    }
    if (layer) {
      const targetLayer = target && workspaceLayer(target);
      const allowed = layer.startsWith('plugins/') ? ['packages/plugin-sdk'] : workspaceDependencies[layer] ?? [];
      if (!target && (layer === 'packages/plugin-sdk' || layer === 'packages/core/contracts')) {
        add(line, layer + ' cannot depend on external modules (' + specifier + ')');
      } else if (target && targetLayer !== layer && !allowed.includes(targetLayer) && !(layer === 'apps/server' && targetLayer?.startsWith('plugins/'))) {
        add(line, layer + ' cannot depend on ' + (targetLayer ?? target) + ' (' + specifier + ')');
      } else if (target && !resolved && !dependency.workspace) {
        add(line, 'Workspace dependency ' + specifier + ' must resolve to source');
      }
    }
    if (resolved && target && !outside) onDependency?.(target);
  }
  const protectedName = core ? 'the agent core' : pure ? 'domain/application/contracts' : layer;
  if (protectedName) {
    for (const { line, kind } of computed) add(line, 'Computed ' + kind + ' are forbidden in ' + protectedName);
    for (const { line, name } of identifiers) {
      if ((pure && name === 'redis') || ((pure || core || ['packages/plugin-sdk', 'packages/core/contracts', 'packages/core/kernel'].includes(layer)) && hostGlobals.has(name))) {
        add(line, 'Platform/global access ' + name + ' is forbidden in ' + protectedName);
      }
    }
  }
}

export function checkSource(path, text, root = process.cwd(), options = {}) {
  root = resolve(root);
  const errors = [];
  const file = analyze(path, text, root, createResolver(root, errors), errors);
  enforce(file, {
    pure: pureSource.test(file.source),
    core: options.core ?? legacyCore.test(file.source),
    layer: workspaceLayer(file.source)
  });
  if (options.onCoreDependency && (options.core ?? legacyCore.test(file.source))) {
    for (const { target } of file.imports) {
      if (target?.startsWith('src/') && !legacyPlatform.test(target)) options.onCoreDependency(target.slice(4));
    }
  }
  return errors;
}

function reportCycles(files, errors) {
  const active = new Set();
  const done = new Set();
  const stack = [];
  function visit(source) {
    if (done.has(source)) return;
    active.add(source);
    stack.push(source);
    for (const { target, resolved, line, raw } of files.get(source).imports) {
      if (raw && source.startsWith('packages/console/')) continue; // Vite text asset, still checked for forbidden imports.
      if (!resolved || !files.has(target)) continue;
      if (active.has(target)) {
        errors.push(source + ':' + line + ': Dependency cycle: ' + [...stack.slice(stack.indexOf(target)), target].join(' -> '));
      } else {
        visit(target);
      }
    }
    stack.pop();
    active.delete(source);
    done.add(source);
  }
  for (const source of files.keys()) visit(source);
}

export function checkTree(root = process.cwd()) {
  root = resolve(root);
  const errors = [];
  const files = new Map();
  const getTarget = createResolver(root, errors);
  const walk = (dir, extension, ignore = new Set()) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const filename = resolve(dir, entry.name);
      if (entry.isDirectory() && !ignore.has(entry.name) && !entry.name.startsWith('.')) walk(filename, extension, ignore);
      if (entry.isFile() && extension.test(entry.name)) {
        const source = relativePath(root, filename);
        files.set(source, analyze(source, readFileSync(filename, 'utf8'), root, getTarget, errors));
      }
    }
  };
  walk(resolve(root, 'src'), typescriptExtension);
  for (const dir of ['packages/core', 'packages/plugin-sdk', 'packages/console', 'apps/server', 'plugins']) {
    walk(resolve(root, dir), sourceExtension, ignoredDirectories);
  }
  for (const file of files.values()) {
    for (const { target, resolved } of file.imports) {
      if (!resolved || !target || outsideRoot(target) || !sourceExtension.test(target) || files.has(target)) continue;
      if (!pureSource.test(file.source) && !legacyCore.test(file.source) && !workspaceLayer(file.source)) continue;
      files.set(target, analyze(target, readFileSync(resolve(root, target), 'utf8'), root, getTarget, errors));
    }
  }
  for (const dir of [desktopUi, sharedUi]) walk(resolve(root, dir), /\.(?:[cm]?[jt]sx?|vue|css)$/);
  const coreDependencies = new Set([...files.keys()].filter(path => legacyCore.test(path)));
  for (const source of coreDependencies) {
    const file = files.get(source);
    if (!file) continue;
    enforce(file, { pure: pureSource.test(source), core: true, requireResolution: true }, target => {
      if (target.startsWith('src/') && !legacyPlatform.test(target)) coreDependencies.add(target);
    });
  }
  for (const [source, file] of files) {
    if (!coreDependencies.has(source)) {
      enforce(file, { pure: pureSource.test(source), layer: workspaceLayer(source), requireResolution: true });
    }
  }
  reportCycles(files, errors);
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkTree();
  if (process.argv.includes('--desktop')) {
    const dist = new URL('../clients/desktop-tauri/ui/dist/', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('desktop-modules.json', dist), 'utf8'));
    const chunks = readdirSync(new URL('assets/', dist)).filter(file => file.endsWith('.js')).sort().map(name => 'assets/' + name);
    if (!chunks.length || JSON.stringify(chunks) !== JSON.stringify(Object.keys(manifest).sort())) errors.push('Incomplete desktop JS inventory');
    const ids = [];
    for (const name of chunks) {
      const chunk = readFileSync(new URL(name, dist));
      if (createHash('sha256').update(chunk).digest('hex') !== manifest[name]?.sha256) errors.push('Desktop asset differs from build ' + name);
      ids.push(...(manifest[name]?.modules ?? []));
    }
    checkDesktopBundle(ids);
    console.log('Desktop bundle verified: ' + chunks.length + ' JS chunks, one Vue runtime');
  }
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('Backend source boundaries passed');
}
