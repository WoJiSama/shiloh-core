import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const desktop = new URL('../clients/desktop-tauri/', import.meta.url)
const read = file => readFileSync(new URL(file, desktop), 'utf8')

test('clipboard sync is an allowlisted native command with an enrolled HTTPS transport', () => {
  const native = read('src-tauri/src/clipboard_sync.rs')
  assert.match(native, /const PATH: &str = "\/device\/v2\/clipboard"/)
  assert.match(native, /url\.scheme\(\) != "https"/)
  assert.match(native, /\.post\(endpoint_for\(&identity\.hub, enrollment::allows_http\(identity\)\)\?\)/)
  assert.match(native, /url\.scheme\(\) == "http" && allow_http/)
  assert.match(native, /identity\.epoch\(\)\.as_deref\(\) != Some\(enrollment_epoch\.as_str\(\)\)/)
  assert.match(native, /enrollment\.active_epoch\(\)\.as_deref\(\) != Some\(enrollment_epoch\.as_str\(\)\)/)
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
  assert.match(component, /clipboard-use-file-transfer/)
  assert.doesNotMatch(component.replaceAll('clipboard-use-file-transfer',''), /fetch\(|Bearer|write_clipboard|transfer|assistant|direct_send/i)
})

test('desktop direct transfer binds the native IPC, wire format and publication guards', () => {
  const native = read('src-tauri/src/direct.rs')
  const wire = read('src-tauri/src/direct_wire.rs')
  const tls = read('src-tauri/src/direct_tls.rs')
  const permissions = JSON.parse(read('src-tauri/capabilities/default.json')).permissions
  for (const name of ['direct_state', 'direct_configure', 'direct_send', 'direct_send_text', 'direct_open_received']) {
    assert.ok(read('src-tauri/src/main.rs').includes('direct::' + name))
    assert.ok(read('src-tauri/build.rs').includes('"' + name + '"'))
    assert.ok(permissions.includes('allow-' + name.replaceAll('_', '-')))
  }
  for (const name of ['send_gate', 'config_gate', 'commit_gate']) {
    assert.ok(native.includes(name + ': AsyncMutex::new(())'))
  }
  assert.match(native, /RACE_BUDGET: Duration = Duration::from_millis\(1800\)/)
  assert.match(native, /hub\.ack\(json!\(\{"action":"seal"[\s\S]*?fs::hard_link\(&part, &final_path\)[\s\S]*?"action":"receipt"/)
  assert.match(native, /if \(!public && \(!private_ip\(ip\) \|\| !private_ip\(canonical\(local\.ip\(\)\)\)\)\)/)
  assert.match(wire, /HEADER_LIMIT: usize = 2048/)
  assert.match(wire, /CHUNK_BYTES: usize = 65_536/)
  assert.match(wire, /Sha256::digest\(&chunk\[\.\.length\]\)/)
  assert.match(tls, /fingerprint\(cert\) != self.pin/)
  assert.equal(tls.match(/with_protocol_versions\(&\[&TLS13\]\)/g)?.length, 2)
  assert.match(tls, /keyring::Entry::new/)
  for (const module of [native, wire, tls]) assert.match(module, /#\[cfg\(test\)\]/)
})
