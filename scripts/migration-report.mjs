import ts from 'typescript';
import { backendOutput } from './lib/workspace-layout.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTree } from './check-boundaries.mjs';

export const baselineCommit = 'a93265cd94e2307504dad11d26351cf954cfc071';
export const baselinePath = 'docs/architecture/migrations/source-baseline.json';
export const migrations = [
  { legacy: 'scripts/import-knowledge.js', implementation: 'apps/server/scripts/importKnowledge.ts', kind: 'composition', reviewedSha256: 'f2ca3715699d58225b2d0270652e5835a3a899d44786b01f7e4f5dc3d3219852' },
  { legacy: 'scripts/wipe-legacy-memory.js', implementation: 'apps/server/scripts/wipeLegacyMemory.ts' },
  { legacy: 'scripts/backfillBilibiliRecords.mjs', implementation: 'apps/server/scripts/backfillBilibiliRecords.ts', kind: 'composition', reviewedSha256: 'dcb5ccb961ff0f5636cb54f79e1652ed1f0c5fd00a0a5bdd54a58d016da5b5ac' },
  { legacy: 'scripts/enableExcelWorkbookTool.mjs', implementation: 'apps/server/scripts/enableExcelWorkbookTool.ts', kind: 'composition', reviewedSha256: 'cb00b602303e4d73eba3ea0a9bfc90a67dba8d7c47cfab8dc448c9bf2a7f15ba' },
  { legacy: 'scripts/turn-trace-report.mjs', implementation: 'apps/server/scripts/turnTraceReport.ts', kind: 'composition', reviewedSha256: '05f9162c9022ebd16c881ccef8b87dabcea45a526f165aaae05066a3ddef7e14' },
  {"legacy": "console/lib/frontendStatic.js", "implementation": "apps/server/modules/platform/infrastructure/console/frontendStatic.ts", "kind": "composition", "reviewedSha256": "e19a94ad28815bdd157e667dec8d1299fa5793adee90eae85a816b07a0635f9d"},
  {"legacy": "console/lib/redisClient.js", "implementation": "apps/server/modules/platform/infrastructure/console/redisClient.ts", "kind": "composition", "reviewedSha256": "20c0b28b75c83c35a2cca3de0154ebaa2c8a51a8dfbe3c749ba185df43474804"},
  {"legacy": "console/server.js", "implementation": "apps/server/modules/platform/infrastructure/console/consoleServer.ts", "kind": "composition", "reviewedSha256": "d7627a4b858433d9020195b467ee81ffdcb7e4054da9397432583c6cde03be23"},
  {"legacy": "utils/backendArtifactGuard.js", "implementation": "apps/server/modules/platform/infrastructure/admin/backendArtifactGuard.ts", "kind": "composition", "reviewedSha256": "11d149fcad5907b551152e705f1a13900be5a661022675f7c3a34069a035b632"},
  // Reviewed composition only: capability injection belongs to adapters, business to application TS.
  // A changed shim must be reviewed and registered again; a matching filename is not sufficient.
  { legacy: 'console/lib/schemaConfig.js', implementation: 'apps/server/adapters/config/schemaConfig.ts' },
  { legacy: 'console/lib/providerCredentials.js', implementation: 'apps/server/adapters/config/providerCredentials.ts' },
  { legacy: 'console/lib/pipelineJobs.js', implementation: 'apps/server/modules/messaging/application/pipelineJobs.ts' },
];
export const bootstrapEntries = [
  // Phase 3 review against 6a2f9499: the two fixed imports follow the artifact guard.
  // Explicit SQL configuration dispatches to start-standard without loading legacy transports.
  // Both paths retain the fixed startup diagnostics and never print the connection string.
  { legacy: 'scripts/start-agent.mjs', kind: 'composition', reason: 'Artifact-verified standalone entry with standard SQLite or remote host selection, local migration safeguards and sanitized diagnostics', reviewedSha256: '5987395239bb08a7fb1a9212e9e21b51009594651f88103074059b6c26853381' },
];
// Paths added after the source baseline, verified against archive/legacy-yunzai-final.
const phase1ArchiveAdditions = [
  'apps/Simulation.js',
  'apps/lib/finalReply.js',
  'apps/lib/memoryReplies.js',
  'core/config/configStore.js',
  'domains/games/turtlesoup/app.js',
  'domains/group-admin/groupAdminPage.js',
  'functions/functions_tools/CommitmentTool.js',
  'functions/functions_tools/DelegateMemoryTool.js',
  'models/configSchemas/dice.js',
  'models/configSchemas/groupGuard.js',
  'models/configSchemas/groupNotice.js',
  'models/configSchemas/memory.js',
  'models/configSchemas/messagePipeline.js',
  'models/configSchemas/persona.js',
  'models/configSchemas/riskControl.js',
  'models/configSchemas/tracking.js',
  'standalone/bl-games-plugin/apps/TurtleSoupPlugin.js',
  'standalone/bl-group-admin-plugin/apps/GroupAdminPageMessage.js',
  'utils/pluginUpdateBuild.js',
  'utils/simulationRuntime.js',
  'utils/tokenLedger.js',
  'utils/xiaohongshuBrowserResolver.js',
  'utils/xiaohongshuMediaRelay.js',
  'utils/xiaohongshuMessage.js',
];
export const retiredModules = [
  { legacy: 'functions/functions_tools/WaitTool.js', reason: 'Legacy wait tool shim removed before Phase 1 in commit 4cc1bf1', evidence: 'docs/architecture/agent-bindings-history.md' },
  { legacy: 'standalone/bl-dice-plugin/guoba.support.js', reason: 'Standalone dice settings moved to the same native console; duplicate Guoba entry removed', evidence: 'docs/console-policy-config-2026-10-16.md' },
  { legacy: 'models/Guoba/schemas/memory.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/tracking.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/dice.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/basic.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/permission.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/reasoning.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/persona.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/messagePipeline.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/riskControl.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/groupGuard.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/groupNotice.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/aiModels.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/api/feed.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/api/homefeed.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/api/sub_comment.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/config/config.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/sign/X-S-Common.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/sign/X-S.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
];
const phase1LegacyPath = /^(?:index\.js$|guoba\.support\.js$|(?:apps|core|dependence|domains|functions|model|models|standalone)\/|utils\/(?:messagePipeline\/|providers\/)?[^/]+\.js$)/;
const phase1Reason = "Retired legacy Yunzai plugin shell in Phase 1; archived at git tag archive/legacy-yunzai-final";
const phase1Evidence = "docs/roadmap/jarvis-evolution-roadmap.md";

function isBaselineJavaScript(file) {
  return file.language === 'js' && ['business', 'entry'].includes(file.category);
}

function phase1Retirements(baselineFiles) {
  const alreadyRetired = new Set(retiredModules.map(item => item.legacy));
  const baselinePaths = baselineFiles.filter(file => isBaselineJavaScript(file) && phase1LegacyPath.test(file.path) &&
    file.path !== 'utils/backendArtifactGuard.js' && !alreadyRetired.has(file.path)).map(file => file.path);
  return [...baselinePaths, ...phase1ArchiveAdditions].sort().map(legacy => ({ legacy, reason: phase1Reason, evidence: phase1Evidence }));
}
export function verifyRetirements(registry, currentPaths, baselineFiles) {
  const present = new Set(currentPaths);
  const known = new Set([...baselineFiles.filter(isBaselineJavaScript).map(file => file.path), ...phase1ArchiveAdditions]);
  return registry.map(item => ({ ...item, verifiedAbsent: !present.has(item.legacy) && known.has(item.legacy) && Boolean(item.reason?.trim()) && Boolean(item.evidence?.trim()) }));
}
export function classify(path) {
  if (/^(?:docs\/replays|reports)\//.test(path)) return 'vendor-generated-data';
  if (/(?:^|\/)(?:node_modules|vendor|dist|coverage|data)(?:\/|$)/.test(path)) return 'vendor-generated-data';
  if (/\.d\.(?:ts|mts|cts)$/.test(path)) return 'type-declaration';
  if (/(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|\.(?:test|spec)\./.test(path)) return 'tests';
  if (/(?:^|\/)(?:examples?|samples?)(?:\/|$)/.test(path)) return 'examples';
  if (path.startsWith('console/frontend/') || path.startsWith('packages/console/')) return 'frontend';
  if (/^(?:scripts\/|.*\.config\.)/.test(path)) return 'tooling';
  if (/^(?:index\.js|guoba\.support\.js|standalone\/)/.test(path)) return 'entry';
  return 'business';
}
// Count lines touched by non-comment tokens, including code inside multiline literals.
export function codeLines(text) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const starts = ts.computeLineStarts(text);
  const lineAt = (position) => { let lo = 0, hi = starts.length; while (lo + 1 < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] <= position) lo = mid; else hi = mid; } return lo; };
  const lines = new Set();
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    for (let line = lineAt(scanner.getTokenPos()); line <= lineAt(Math.max(scanner.getTokenPos(), scanner.getTextPos() - 1)); line++) lines.add(line);
  }
  return lines.size;
}
function entry(path, text) {
  const source = path.endsWith('.vue') ? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n') : text;
  return { path, category: classify(path), language: /\.(?:ts|mts|cts)$/.test(path) ? 'ts' : path.endsWith('.vue') ? 'vue-script' : 'js', codeLines: codeLines(source), bytes: Buffer.byteLength(text) };
}
function paths(args) { return execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(path => /\.(?:[cm]?[jt]s|vue)$/.test(path)); }
function structure(files) {
  const hostMembers = new Set(); let hostReferences = 0, globalAccesses = 0, bridgeReferences = 0;
  for (const item of files.filter(item => item.category === 'business')) {
    const text = readFileSync(item.path, 'utf8');
    const file = ts.createSourceFile(item.path, text, ts.ScriptTarget.Latest, true);
    const visit = node => {
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isIdentifier(node.expression) && node.expression.text === 'host') { hostReferences++; hostMembers.add(node.name.text); }
        if (ts.isIdentifier(node.expression) && ['global', 'globalThis', 'Bot', 'redis'].includes(node.expression.text)) globalAccesses++;
        if (ts.isIdentifier(node.expression) && node.expression.text === 'pluginBridge') bridgeReferences++;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { hostMemberCount: hostMembers.size, hostReferences, globalPropertyAccesses: globalAccesses, pluginBridgePropertyReferences: bridgeReferences, method: 'AST direct named receiver references; alias and computed accesses are not inferred' };
}
export function verifyCompatibility(item, source) {
  if (item.kind === 'composition') return createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex') === item.reviewedSha256;
  const file = ts.createSourceFile(item.legacy, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const emitted = [item.implementation, ...(item.additionalImplementations || [])].map(path => resolve('dist/backend', backendOutput(path)));
  return file.parseDiagnostics.length === 0 && file.statements.length > 0 && file.statements.every(statement =>
    ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) &&
    emitted.includes(resolve(item.legacy, '..', statement.moduleSpecifier.text)));
}
export function discoveredDebt(baselineFiles, currentFiles) {
  const known = new Set(baselineFiles.map(file => file.path));
  const discovered = currentFiles.filter(file => file.category === 'business' && file.language === 'js' && !known.has(file.path));
  return { modules: discovered.length, codeLines: discovered.reduce((sum, file) => sum + file.codeLines, 0), paths: discovered.map(file => file.path) };
}
export function report() {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const files = [...new Set(paths(['ls-files', '-z', '--cached', '--others', '--exclude-standard']))].filter(path => existsSync(path)).sort().map(path => entry(path, readFileSync(path, 'utf8')));
  const registered = migrations.map(item => ({ ...item, owner: 'shiloh-core maintainers', present: [item.implementation, ...(item.additionalImplementations || []), ...(item.adapter ? [item.adapter] : [])].every(path => files.some(file => file.path === path)), thinWrapper: existsSync(item.legacy) && verifyCompatibility(item, readFileSync(item.legacy, 'utf8')) }));
  const completed = new Set(registered.filter(item => item.present && item.thinWrapper).map(item => item.legacy));
  const classifiedFiles = files.map(file => completed.has(file.path) ? { ...file, category: 'compatibility' } : file);
  const summarize = list => list.reduce((result, item) => { const key = `${item.category}:${item.language}`; const value = result[key] ??= { files: 0, codeLines: 0, bytes: 0 }; value.files++; value.codeLines += item.codeLines; value.bytes += item.bytes; return result; }, {});
  const business = files.filter(file => file.category === 'business' && !completed.has(file.path));
  const js = business.filter(file => file.language === 'js').reduce((sum, file) => sum + file.codeLines, 0);
  const tsLines = business.filter(file => file.language === 'ts').reduce((sum, file) => sum + file.codeLines, 0);
  const retired = verifyRetirements([...retiredModules, ...phase1Retirements(baseline.files)], files.map(file => file.path), baseline.files).map(item => ({ ...item, evidencePresent: existsSync(item.evidence), verifiedAbsent: item.verifiedAbsent && !existsSync(item.legacy) && existsSync(item.evidence) }));
  const retiredPaths = new Set(retired.filter(item => item.verifiedAbsent).map(item => item.legacy));
  const remaining = baseline.files.filter(file => isBaselineJavaScript(file) && !completed.has(file.path) && !retiredPaths.has(file.path));
  return { baselineCommit: baseline.commit, metricVersion: baseline.metricVersion, current: summarize(classifiedFiles), compatibilityEntries: classifiedFiles.filter(file => file.category === 'compatibility'), discoveredBusinessJsDebt: discoveredDebt(baseline.files, classifiedFiles), businessJsCodeLinePercent: 100 * js / (js + tsLines), baselineRemaining: { modules: remaining.length, codeLines: remaining.reduce((sum, file) => sum + file.codeLines, 0), paths: remaining.map(file => file.path) }, registeredMigrations: registered, registeredBootstrapEntries: bootstrapEntries.map(item => ({ ...item, owner: 'shiloh-core maintainers', present: existsSync(item.legacy), reviewed: existsSync(item.legacy) && verifyCompatibility(item, readFileSync(item.legacy, 'utf8')) })), toolingJsEntries: classifiedFiles.filter(file => file.category === 'tooling' && file.language === 'js'), retiredModules: retired, unregisteredMissingBaseline: remaining.filter(file => !existsSync(file.path)).map(file => file.path), structure: { ...structure(files), sourceBoundaryViolations: checkTree().length }, limitations: 'Registered re-export wrappers are AST-validated; composition shims require exact reviewed SHA256 and both adapter/application TS sources. Explicit retirements require a registered reason/evidence and verified absence from the current tree and an inventoried baseline or archived path; arbitrary deletion still counts as remaining debt. Newly discovered JS debt is separate from the immutable baseline; typecheck, behavior tests and runtime wiring are separate required gates. Vue measures script blocks only. Git language percentage is not this metric.' };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write-baseline')) {
    const files = paths(['ls-tree', '-r', '--name-only', '-z', baselineCommit]).sort().map(path => entry(path, execFileSync('git', ['show', `${baselineCommit}:${path}`], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })));
    writeFileSync(baselinePath, JSON.stringify({ metricVersion: 1, commit: baselineCommit, method: 'TypeScript scanner non-comment token lines; Vue script blocks only; fixed Git source inventory including JS/MJS/CJS/TS/Vue', files }, null, 2) + '\n');
  } else console.log(JSON.stringify(report(), null, 2));
}
