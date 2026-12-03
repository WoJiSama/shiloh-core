import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { classify, codeLines, verifyCompatibility, discoveredDebt, verifyRetirements, bootstrapEntries, report } from '../scripts/migration-report.mjs';
import { checkSource, checkTree } from '../scripts/check-boundaries.mjs';

const path = 'src/modules/example/domain/policy.ts';
test('migration metrics exclude comments and blanks without stripping string content', () => {
  assert.equal(codeLines('// ignored\n\nconst url = "https://example.com";\n/* ignored\n ignored */\nconst n = 1;'), 2);
  assert.equal(codeLines('const s = `first\nsecond`;'), 2);
});
test('inventory separates tests, declarations, frontend, tooling and legacy business', () => {
  assert.equal(classify('console/frontend/src/App.vue'), 'frontend');
  assert.equal(classify('console/frontend/src/api.test.ts'), 'tests');
  assert.equal(classify('src/contracts/external.d.ts'), 'type-declaration');
  assert.equal(classify('utils/forwardBatches.js'), 'business');
  assert.equal(classify('scripts/build.mjs'), 'tooling');
  assert.equal(classify('standalone/chat/index.js'), 'entry');
  assert.equal(classify('docs/replays/phase/replay.mjs'), 'vendor-generated-data');
  assert.equal(classify('reports/phase/runner.mjs'), 'vendor-generated-data');
});
test('boundaries reject external, legacy and infrastructure imports in pure layers', () => {
  for (const source of ['import fs from "node:fs";', 'export * from "../../../../utils/legacy.js";', 'import x from "../infrastructure/client.js";', 'type T = import("node:fs").PathLike;', 'import(somePath);']) {
    assert.ok(checkSource(path, source).length, source);
  }
  assert.deepEqual(checkSource(path, 'import type { Id } from "../../../contracts/id.js";'), []);
});
test('boundaries reject platform globals and extensionless imports but ignore comments and text', () => {
  assert.ok(checkSource(path, 'const bot = globalThis.Bot;').length);
  assert.ok(checkSource(path, 'import x from "./policy";').length);
  assert.deepEqual(checkSource(path, '// globalThis.Bot\nconst text = "pluginBridge.instance";'), []);
  assert.deepEqual(checkSource('src/adapters/qq.ts', 'import fs from "node:fs"; const b = globalThis.Bot;'), []);
});

test('the agent core cannot reach a platform adapter through a shared module', t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-core-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'core/agentRuntime.ts': 'export { start } from "../modules/shared/infrastructure/runtime.js";',
    'modules/shared/infrastructure/runtime.ts': 'export { start } from "./runtimeSupport.js";',
    'modules/shared/infrastructure/runtimeSupport.ts': 'export { start } from "../../../adapters/qq.js";',
  };
  for (const [source, content] of Object.entries(files)) {
    const filename = join(root, 'src', source);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  assert.match(checkTree(root).join('\n'), /runtimeSupport\.ts:\d+: Agent core cannot depend on platform adapters/);
  writeFileSync(join(root, 'src/modules/shared/infrastructure/runtimeSupport.ts'), 'export const start = () => {};');
  assert.deepEqual(checkTree(root), []);
});

test('migration wrappers must contain only real re-exports to their registered implementation', () => {
  const item = { legacy: 'utils/example.js', implementation: 'src/modules/example.ts' };
  assert.equal(verifyCompatibility(item, "// shim\nexport { foo } from '../dist/backend/modules/example.js';"), true);
  assert.equal(verifyCompatibility(item, "export { foo } from '../dist/backend/modules/example.js';\nconsole.log('business');"), false);
  assert.equal(verifyCompatibility(item, "export { foo } from '../dist/backend/modules/other.js';"), false);
  assert.equal(verifyCompatibility(item, "// export { foo } from '../dist/backend/modules/example.js';"), false);
  assert.equal(verifyCompatibility(item, "export const logic = 1; export { foo } from '../dist/backend/modules/example.js';"), false);
});
test('composition hashes accept Windows checkout line endings and require reviewed source', () => {
  const source = "import { create } from '../dist/backend/adapters/example.js';\nexport const runtime = create();";
  const item = { kind: 'composition', reviewedSha256: createHash('sha256').update(source).digest('hex') };
  assert.equal(verifyCompatibility(item, source), true);
  assert.equal(verifyCompatibility(item, source.replace(/\n/g, '\r\n')), true);
  assert.equal(verifyCompatibility(item, source + '\nexport const hiddenBusiness = 1;'), false);
  assert.equal(verifyCompatibility({ ...item, reviewedSha256: undefined }, source), false);
});
test('newly discovered JS debt is reported without altering fixed baseline or counting compatibility as debt', () => {
  const baseline = [{ path: 'utils/old.js', category: 'business', language: 'js', codeLines: 10 }];
  const before = JSON.stringify(baseline);
  const current = [...baseline,
    { path: 'core/config/configStore.js', category: 'business', language: 'js', codeLines: 20 },
    { path: 'core/runtime/shim.js', category: 'compatibility', language: 'js', codeLines: 3 },
    { path: 'src/new.ts', category: 'business', language: 'ts', codeLines: 30 },
  ];
  assert.deepEqual(discoveredDebt(baseline, current), { modules: 1, codeLines: 20, paths: ['core/config/configStore.js'] });
  assert.equal(JSON.stringify(baseline), before);
});

test('multi-target wrappers only export audited emitted implementations', () => {
  const item = { legacy: 'utils/example.js', implementation: 'src/modules/example.ts', additionalImplementations: ['src/modules/second.ts'] };
  assert.equal(verifyCompatibility(item, "export { a } from '../dist/backend/modules/example.js'; export { b } from '../dist/backend/modules/second.js';"), true);
  assert.equal(verifyCompatibility(item, "export { b } from '../dist/backend/modules/unaudited.js';"), false);
});
test('explicitly renamed injected capability keys are not ambient globals', () => {
  assert.deepEqual(checkSource(path, 'const { redis: client } = ports; client.get("key");'), []);
  assert.ok(checkSource(path, 'const { redis } = ports; redis.get("key");').length);
});

// Deletion is not migration: only documented baseline retirements may close debt.
test('retirements require absence, a known JavaScript path, and explicit evidence', () => {
  const baseline = [{ path: 'utils/unused.js', category: 'business', language: 'js' }];
  const item = { legacy: 'utils/unused.js', reason: 'No runtime callers', evidence: 'docs/audit.md' };
  assert.equal(verifyRetirements([item], [], baseline)[0].verifiedAbsent, true);
  assert.equal(verifyRetirements([item], [item.legacy], baseline)[0].verifiedAbsent, false);
  assert.equal(verifyRetirements([item], [], [])[0].verifiedAbsent, false);
  assert.equal(verifyRetirements([{ ...item, evidence: '' }], [], baseline)[0].verifiedAbsent, false);
  assert.equal(verifyRetirements([{ ...item, reason: '' }], [], baseline)[0].verifiedAbsent, false);
  const entry = { ...item, legacy: 'index.js' };
  assert.equal(verifyRetirements([entry], [], [{ path: entry.legacy, category: 'entry', language: 'js' }])[0].verifiedAbsent, true);
});

test('the standalone bootstrap retains its reviewed source', () => {
  assert.deepEqual(bootstrapEntries.map(entry => entry.legacy), ['scripts/start-agent.mjs']);
  for (const entry of bootstrapEntries) {
    assert.ok(entry.reason, entry.legacy);
    assert.equal(verifyCompatibility(entry, readFileSync(entry.legacy, 'utf8')), true, entry.legacy);
  }
});

test('Phase 1 retires the archived Yunzai entries and keeps the backend artifact guard verified', () => {
  const state = report();
  const reason = 'Retired legacy Yunzai plugin shell in Phase 1; archived at git tag archive/legacy-yunzai-final';
  const phase1 = state.retiredModules.filter(entry => entry.reason === reason);
  assert.equal(phase1.length, 395);
  assert.equal(new Set(phase1.map(entry => entry.legacy)).size, phase1.length);
  assert.ok(phase1.every(entry => entry.evidence === 'docs/roadmap/jarvis-evolution-roadmap.md' &&
    entry.evidencePresent && entry.verifiedAbsent));
  for (const path of ['index.js', 'guoba.support.js', 'dependence/dependencies.js', 'utils/simulationRuntime.js']) {
    assert.ok(phase1.some(entry => entry.legacy === path), path);
  }
  assert.equal(phase1.filter(entry => /^standalone\/bl-[^/]+-plugin\/index\.js$/.test(entry.legacy)).length, 7);
  assert.ok(state.retiredModules.some(entry => entry.legacy === 'functions/functions_tools/WaitTool.js' && entry.verifiedAbsent));
  const guard = 'utils/backendArtifactGuard.js';
  assert.ok(state.compatibilityEntries.some(entry => entry.path === guard));
  assert.equal(state.retiredModules.some(entry => entry.legacy === guard), false);
  assert.deepEqual(state.registeredMigrations.filter(entry => !entry.thinWrapper || !entry.present), []);
  assert.deepEqual(state.unregisteredMissingBaseline, []);
});
