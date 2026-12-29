import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkTree } from '../scripts/check-boundaries.mjs';
import { scanDomainTerms } from '../scripts/scan-domain-terms.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'shiloh-r2-boundaries-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

const tsconfig = (options, extra = {}) => JSON.stringify({ compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', ...options }, ...extra });

test('resolves inherited wildcard paths and baseUrl without losing the defining config directory', t => {
  const root = fixture(t, {
    'tsconfig.backend.json': tsconfig({}, { extends: './config/tsconfig.shared.json' }),
    'config/tsconfig.shared.json': tsconfig({ baseUrl: '..', paths: { '@app/*': ['missing/*', 'src/*'] } }),
    'src/contracts/id.ts': 'export type Id = string;',
    'src/contracts/base.ts': 'export type { Id } from "@app/contracts/id.js";',
    'src/adapters/onebot.ts': 'export type Secret = string;',
    'src/modules/example/domain/allowed.ts': 'import type { Id } from "@app/contracts/base.js"; export type Allowed = Id;',
    'src/modules/example/domain/aliased.ts': 'import type { Secret } from "@app/adapters/onebot.js"; export type A = Secret;',
    'src/modules/example/domain/typed.ts': 'export type A = import("src/adapters/onebot").Secret;',
    'src/modules/example/domain/reexport.ts': 'export type { Secret } from "@app/adapters/onebot.js";',
    'src/modules/example/domain/dynamic.ts': 'export const bad = import(`@app/adapters/onebot.js`);'
  });
  const diagnostics = checkTree(root);
  assert.equal(diagnostics.length, 4, diagnostics.join('\n'));
  for (const name of ['aliased', 'typed', 'reexport', 'dynamic']) {
    assert.match(diagnostics.join('\n'), new RegExp(name + '\\.ts:1: Domain/application/contracts'));
  }
});

test('rejects a barrel escape for core, a computed import, and a type-only cycle', t => {
  const root = fixture(t, {
    'tsconfig.json': tsconfig({ paths: { '@support': ['./src/modules/shared/barrel.ts'] } }),
    'src/adapters/host.ts': 'export const host = true;',
    'src/core/main.ts': 'export { host } from "@support";',
    'src/modules/shared/barrel.ts': 'export { host } from "./runtime.js";',
    'src/modules/shared/runtime.ts': 'export { host } from "../../adapters/host.js";\nexport const load = (name: string) => import(name);',
    'src/contracts/a.ts': 'export type A = import("./b.js").B;',
    'src/contracts/b.ts': 'export type { A as B } from "./a.js";'
  });
  const diagnostics = checkTree(root).join('\n');
  assert.match(diagnostics, /runtime\.ts:1: Agent core cannot depend on platform adapters/);
  assert.match(diagnostics, /runtime\.ts:2: Computed dynamic imports/);
  assert.match(diagnostics, /Dependency cycle: src\/contracts\/a\.ts -> src\/contracts\/b\.ts -> src\/contracts\/a\.ts/);
});

test('allows the workspace dependency DAG before installing or building the packages', t => {
  const root = fixture(t, {
    'packages/plugin-sdk/package.json': '{"name":"@fixture/sdk"}',
    'packages/plugin-sdk/src/index.ts': 'export type Plugin = { id: string };',
    'packages/core/contracts/package.json': '{"name":"@fixture/contracts"}',
    'packages/core/contracts/src/index.ts': 'export type Id = string;',
    'packages/core/kernel/package.json': '{"name":"@fixture/kernel"}',
    'packages/core/kernel/src/index.ts': 'export type { Id } from "@fixture/contracts"; export type { Plugin } from "@fixture/sdk";',
    'packages/core/butler/src/index.ts': 'export type { Plugin } from "@fixture/kernel";',
    'packages/core/control-plane/src/index.ts': 'export type { Plugin } from "@fixture/sdk";',
    'packages/core/storage-sqlite/src/index.ts': 'export type { Plugin } from "@fixture/sdk";',
    'packages/core/storage-sql/src/index.ts': 'export type { Plugin } from "@fixture/sdk";',
    'packages/console/src/index.ts': 'export type { Id } from "@fixture/contracts";',
    'apps/server/src/index.ts': 'export type { Plugin } from "@fixture/kernel";',
    'plugins/weather/src/index.ts': 'export type { Plugin } from "@fixture/sdk";'
  });
  assert.deepEqual(checkTree(root), []);
});

test('relational drivers stay behind the infrastructure executor', t => {
  const root = fixture(t, {
    'packages/core/storage-sql/sql/infrastructure/database.ts': 'import "mysql2/promise"; import "pg";',
    'packages/core/storage-sql/memory/infrastructure/bad.ts': 'import "node:sqlite";',
    'apps/server/bootstrap/bad.ts': 'import "pg";',
  })
  const errors = checkTree(root)
  assert.equal(errors.filter(s=>String(s).includes('SQL drivers must stay')).length,1)
  assert.equal(errors.filter(s=>String(s).includes('SQLite driver cannot')).length,1)
})

test('rejects forbidden workspace dependencies, computed loading, and a same-layer barrel outside the source walk', t => {
  const root = fixture(t, {
    'packages/plugin-sdk/package.json': '{"name":"@fixture/sdk"}',
    'packages/plugin-sdk/src/index.ts': 'export * from "./tests/barrel.js";',
    'packages/plugin-sdk/src/tests/barrel.ts': 'export type { Id } from "@fixture/contracts";',
    'packages/core/contracts/package.json': '{"name":"@fixture/contracts"}',
    'packages/core/contracts/src/index.ts': 'export type Id = string;',
    'packages/core/kernel/package.json': '{"name":"@fixture/kernel"}',
    'packages/core/kernel/src/index.ts': 'export * from "@fixture/weather";',
    'apps/server/package.json': '{"name":"@fixture/server"}',
    'apps/server/src/index.ts': 'export type Host = string;',
    'packages/console/src/index.ts': 'export type { Host } from "@fixture/server";',
    'plugins/weather/package.json': '{"name":"@fixture/weather"}',
    'plugins/weather/src/index.ts': 'import host = require("@fixture/server");\nexport const load = (name: string) => import(name);'
  });
  const diagnostics = checkTree(root).join('\n');
  assert.match(diagnostics, /packages\/plugin-sdk\/src\/tests\/barrel\.ts:1: packages\/plugin-sdk cannot depend on packages\/core\/contracts/);
  assert.match(diagnostics, /packages\/core\/kernel\/src\/index\.ts:1: packages\/core\/kernel cannot depend on plugins\/weather/);
  assert.match(diagnostics, /packages\/console\/src\/index\.ts:1: packages\/console cannot depend on apps\/server/);
  assert.match(diagnostics, /plugins\/weather\/src\/index\.ts:1: plugins\/weather cannot depend on apps\/server/);
  assert.match(diagnostics, /plugins\/weather\/src\/index\.ts:2: Computed dynamic imports/);
});

test('domain vocabulary findings stay advisory', t => {
  const root = fixture(t, {
    'src/contracts/message.ts': '// Mentions OneBot as an example.',
    'src/adapters/qq.ts': '// OneBot belongs here.'
  });
  assert.deepEqual(checkTree(root), []);
  assert.deepEqual(scanDomainTerms(root), [{ path: 'src/contracts/message.ts', line: 1, terms: ['OneBot'] }]);
});

test('Vue console script and setup imports follow aliases and external script sources', t => {
  const root = fixture(t, {
    'tsconfig.json': tsconfig({ paths: { '@host/*': ['./apps/server/src/*'] } }),
    'apps/server/src/Host.vue': '<template><p>Host</p></template>',
    'apps/server/src/host.ts': 'export type Host = string;',
    'packages/console/src/App.vue': '<script setup lang="ts">\nimport Host from "@host/Host.vue";\nimport type { Host as Name } from "@host/host.js";\n</script>',
    'packages/console/src/External.vue': '<script src="../../../apps/server/src/host.ts"></script>'
  });
  const diagnostics = checkTree(root).join('\n');
  if (diagnostics.includes('Install the Vue compiler')) {
    assert.match(diagnostics, /packages\/console\/src\/App\.vue:1: Install the Vue compiler/);
  } else {
    assert.match(diagnostics, /packages\/console\/src\/App\.vue:2: packages\/console cannot depend on apps\/server/);
    assert.match(diagnostics, /packages\/console\/src\/App\.vue:3: packages\/console cannot depend on apps\/server/);
    assert.match(diagnostics, /packages\/console\/src\/External\.vue:1: packages\/console cannot depend on apps\/server/);
  }
});

import { checkDesktopBundle } from '../scripts/desktop-bundle.mjs';

test('desktop and shared UI cannot borrow libraries through a developer junction', t => {
  const root = fixture(t, {
    'clients/desktop-tauri/ui/src/App.vue': '<script setup>import { ref } from "vue"; import "naive-ui"</script>',
    'clients/desktop-tauri/ui/src/nested/foo.ts': 'const lazy = import("lucide-vue-next");',
    'packages/console/src/shared-ui/foo.ts': 'export type Q = import("vue-router").Route; import "../lib";',
    'packages/console/src/lib.ts': 'export const instance = 1',
    'packages/console/src/shared-ui/theme.css': '@import "naive-ui/reset.css";'
  });
  const errors = checkTree(root).join('\n');
  for (const name of ['naive-ui', 'lucide-vue-next', 'vue-router', '../lib', 'reset.css']) assert.ok(errors.includes(name), errors);
  assert.doesNotMatch(errors, /\(vue\)/);
});

test('desktop bundle verifies rendered modules and runtime identity', () => {
  const vue = 'node_modules/@vue/runtime-core/dist/runtime-core.esm-bundler.js';
  checkDesktopBundle([vue, vue]);
  for (const bad of [[], [vue, 'elsewhere/' + vue], ...['naive-ui','vue-router','lucide-vue-next'].map(p => [vue, 'node_modules/' + p + '/index.js'])])
    assert.throws(() => checkDesktopBundle(bad));
});
