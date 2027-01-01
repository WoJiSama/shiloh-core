import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const rust = new URL('../clients/desktop-tauri/src-tauri/src/', import.meta.url)
const read = name => readFileSync(new URL(name, rust), 'utf8')
const main = read('main.rs')
const config = read('cli_config.rs')
const profile = read('profile.rs')

test('CLI configuration is staged through a manually opened Windows tray menu', () => {
  assert.match(main, /#\[cfg\(target_os = "windows"\)\]\s+let sync = MenuItem::with_id\(app, "sync-cli-config", "Review and sync tool settings \/ 查看并同步工具设置"/u)
  assert.match(main, /"sync-cli-config"\s*=>\s*\{\s*tauri::async_runtime::spawn\(cli_config::review\(app.clone\(\)\)\)/u)
  assert.equal([...main.matchAll(/cli_config::review/g)].length, 1)
  assert.match(config, /MB_YESNO \| MB_DEFBUTTON2 \| MB_ICONWARNING\) == IDYES/u)
  assert.doesNotMatch(config, /#\[tauri::command\]|Command::new|tokio::time::interval/u)
})

test('CLI configuration sends version diagnostics through the enrolled HTTPS route', () => {
  assert.match(config, /ROUTE: &str = "\/device\/v2\/cli-config"/u)
  assert.match(config, /url\.scheme\(\) != "https"/u)
  assert.match(config, /bearer_auth\(&identity\.token\)\s*\.header\("x-shiloh-device", device_id\)\.json\(&report\)/u)
  assert.match(config, /struct Report<'a> \{\s*device_id: &'a str,\s*source: &'a str,\s*generation: u64,\s*version: u64,\s*digest: &'a str,\s*state: State,/u)
  assert.match(config, /chunk\.len\(\) > BODY_LIMIT - body\.len\(\)/u)
  assert.match(config, /latest == snapshot/u)
})

test('local policy binds origin, enrollment, Hub source, exact revision, and MCP references', () => {
  assert.match(config, /self\.hub == hub && self\.device_id == device_id/u)
  assert.match(config, /self\.source == source/u)
  assert.match(config, /self\.digest\(\) == self\.digest/u)
  assert.match(config, /snapshot\.revision\(\) == self\.approved/u)
  assert.match(config, /self\.mcp_references\.contains\(reference\)/u)
  assert.match(config, /deny_unknown_fields\)\]\s*enum Item/u)
  assert.match(config, /current\.order\(\) < \(next\.generation, next\.version\)/u)
})

test('CLI snapshots are confined to Shiloh storage and drift prevents writes', () => {
  assert.match(config, /const DIR: &str = "cli-config-v1"/u)
  assert.match(config, /app\.path\(\)\.app_local_data_dir\(\)/u)
  assert.match(config, /Directory::open_path\(root\.join\(DIR\)\)/u)
  assert.match(config, /directory\.lock_entry\(LOCK\)/u)
  assert.match(config, /if state == State::Drifted \{\s*return Err/u)
  assert.match(config, /serde_json::to_vec\(&LocalState \{ receipt, snapshot:[\s\S]+config\.install\(/u)
  assert.equal([...config.matchAll(/\.install\(/gu)].length, 1)
  assert.match(profile, /FILE_ATTRIBUTE_REPARSE_POINT[\s\S]+info\.nNumberOfLinks != 1/u)
  assert.match(profile, /\.create_new\(true\)[\s\S]+staged\.file\.sync_all\(\)/u)
  assert.match(profile, /SetFileInformationByHandle/u)
})
