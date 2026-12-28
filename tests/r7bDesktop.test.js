import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const desktop = new URL('../clients/desktop-tauri/', import.meta.url)
const read = file => readFileSync(new URL(file, desktop), 'utf8')

test('clipboard sync is an allowlisted native command with an enrolled HTTPS transport', () => {
  const native = read('src-tauri/src/clipboard_sync.rs')
  assert.match(native, /const PATH: &str = "\/device\/v2\/clipboard"/)
  assert.match(native, /url\.scheme\(\) != "https"/)
  assert.match(native, /\.post\(endpoint\(&identity\.hub\)\?\)/)
  assert.match(native, /\.bearer_auth\(&identity\.token\)/)
  assert.match(native, /\.header\("x-shiloh-device", device\)/)
  assert.match(native, /\.json\(&request\)/)
  assert.match(native, /device_id\.as_deref\(\) != Some\(device_id\.as_str\(\)\)/)
  assert.match(native, /publish\.id/)
  assert.match(native, /value\.origin_id\.is_some\(\)/)
  assert.match(native, /#\[cfg\(test\)\]/)
  assert.match(read('src-tauri/src/main.rs'), /clipboard_sync::sync_clipboard/)
  assert.match(read('src-tauri/build.rs'), /"sync_clipboard"/)
  assert.ok(JSON.parse(read('src-tauri/capabilities/default.json')).permissions.includes('allow-sync-clipboard'))
  const component = read('ui/src/ClipboardSync.vue')
  assert.match(component, /invoke<T>\('sync_clipboard'/)
  assert.doesNotMatch(component, /fetch\(|Bearer|write_clipboard|transfer|assistant/i)
})
