use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{clipboard::{self, ClipboardText}, enrollment::{self, Enrollment, Phase}};

const PATH: &str = "/device/v2/clipboard";
const MAX_REPLY: usize = 24 * 1024 * 1024;
const MAX_SYNC_TEXT_BYTES: usize = 256 * 1024;
const RETRY_WINDOW: Duration = Duration::from_secs(6 * 24 * 60 * 60);

#[derive(Default)]
pub struct SyncState(Mutex<LocalSync>);

impl SyncState {
    pub(crate) async fn reset(&self) {
        *self.0.lock().await = LocalSync::default();
    }
}

#[derive(Default)]
struct LocalSync {
    epoch: String,
    auto: bool,
    baseline: Option<ClipboardText>,
    publish: Option<Publish>,
}

struct Publish {
    value: ClipboardText,
    mode: Mode,
    id: Uuid,
    started: Instant,
    acknowledged: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode { Manual, Auto }

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    Pull { cursor: u64 },
    SetAuto { enabled: bool },
    Publish { mode: Mode },
    Delete { #[serde(rename = "entryId")] entry_id: Uuid },
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request<'a> {
    Pull { cursor: u64 },
    SetAuto { enabled: bool },
    Publish { entry_id: Uuid, source_app: &'a str, text: &'a str, mode: Mode },
    Delete { entry_id: Uuid },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    entry_id: Uuid,
    device_id: String,
    source_app: String,
    text: String,
    created_at: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Page {
    cursor: u64,
    more: bool,
    auto: bool,
    entries: Vec<Entry>,
    tombstones: Vec<Uuid>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Reply {
    Page(Page),
    Ack { ok: bool },
}

fn safe(value: &ClipboardText, mode: Mode) -> bool {
    value.text.len() <= MAX_SYNC_TEXT_BYTES && safe_text(value, mode == Mode::Auto)
}

pub(crate) fn safe_for_direct(value: &ClipboardText) -> bool {
    value.text.len() <= clipboard::MAX_TEXT_BYTES && safe_text(value, false)
}

fn safe_text(value: &ClipboardText, require_known_source: bool) -> bool {
    if value.origin_id.is_some() || value.text.trim().is_empty()
        || value.source_app.trim().is_empty() || value.source_app.len() > 128
        || (require_known_source && value.source_app == "Unknown") {
        return false;
    }

    let app: String = value.source_app.to_ascii_lowercase().chars()
        .filter(|ch| ch.is_ascii_alphanumeric()).collect();
    if value.source_app != "Hespera Console" && ["1password", "bitwarden", "keepass", "lastpass", "dashlane", "applepasswords",
        "icloudpasswords", "passwordmanager", "enpass", "roboform", "protonpass", "nordpass",
        "keeper", "passwords", "shiloh", "hespera"].iter().any(|name| app.contains(*name)) {
        return false;
    }

    let text = value.text.trim().to_ascii_lowercase();
    if ["private key-----", "password", "passwd", "passphrase", "secret", "api_key", "apikey",
        "access_token", "refresh_token", "authorization:", "bearer ", "ghp_", "github_pat_",
        "sk_live_", "sk-proj-", "akia", "xoxb-", "xoxp-", "otpauth:", "mnemonic"]
        .iter().any(|marker| text.contains(*marker)) {
        return false;
    }
    if text.split_whitespace().any(|part| part.split_once("://")
        .and_then(|(_, rest)| rest.split('/').next()).is_some_and(|authority| authority.contains('@'))) {
        return false;
    }
    let single_word = !text.chars().any(char::is_whitespace);
    let compact_number = text.chars().all(|ch| ch.is_ascii_digit() || ch == '-' || ch == ' ');
    let letters_and_numbers = text.bytes().any(|byte| byte.is_ascii_alphabetic())
        && text.bytes().any(|byte| byte.is_ascii_digit());
    !(compact_number || (single_word && (letters_and_numbers || text.len() >= 20)))
}

fn endpoint_for(hub: &str, allow_http: bool) -> Result<reqwest::Url, String> {
    let url = enrollment::endpoint_for(hub, PATH, allow_http)?;
    if url.scheme() != "https" && !(url.scheme() == "http" && allow_http) {
        return Err("clipboard-https-required".into());
    }
    Ok(url)
}

#[cfg(test)]
fn endpoint(hub: &str) -> Result<reqwest::Url, String> {
    endpoint_for(hub, enrollment::allow_insecure_http_env())
}

async fn post(
    enrollment: &Enrollment,
    identity: &enrollment::Identity,
    device: &str,
    request: Request<'_>,
) -> Result<Reply, String> {
    let is_pull = matches!(request, Request::Pull { .. });
    let mut response = enrollment.client.post(endpoint_for(&identity.hub, enrollment::allows_http(identity))?)
        .bearer_auth(&identity.token)
        .header("x-shiloh-device", device)
        .json(&request)
        .send().await.map_err(|_| "clipboard-offline")?;
    if !response.status().is_success() {
        return Err(format!("clipboard-http-{}", response.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "clipboard-offline")? {
        if body.len() + chunk.len() > MAX_REPLY {
            return Err("clipboard-invalid-reply".into());
        }
        body.extend_from_slice(&chunk);
    }
    if is_pull {
        let mut page: Page = serde_json::from_slice(&body).map_err(|_| "clipboard-invalid-reply")?;
        page.entries.retain(|entry| safe(&ClipboardText {
            source_app: entry.source_app.clone(), text: entry.text.clone(), origin_id: None,
        }, Mode::Manual));
        return Ok(Reply::Page(page));
    }
    #[derive(Deserialize)]
    struct Ack { ok: bool }
    let Ack { ok } = serde_json::from_slice(&body).map_err(|_| "clipboard-invalid-reply")?;
    if !ok { return Err("clipboard-invalid-reply".into()); }
    Ok(Reply::Ack { ok })
}

#[tauri::command]
pub async fn sync_clipboard(app: AppHandle, device_id: String, enrollment_epoch: String, command: Command) -> Result<Reply, String> {
    let enrollment = app.state::<Enrollment>();
    // Serialize identity reads and authenticated requests against native re-enrollment.
    let _guard = enrollment.gate.lock().await;
    if enrollment.phase() != Phase::Approved { return Err("clipboard-unavailable".into()); }
    let identity = tokio::task::spawn_blocking(enrollment::load).await.ok()
        .and_then(Result::ok).flatten().ok_or("clipboard-unavailable")?;
    if identity.device_id.as_deref() != Some(device_id.as_str()) ||
        enrollment.active_epoch().as_deref() != Some(enrollment_epoch.as_str()) ||
        identity.epoch().as_deref() != Some(enrollment_epoch.as_str()) {
        return Err("clipboard-unavailable".into());
    }
    let state = app.state::<SyncState>();
    let mut local = state.0.lock().await;
    if local.epoch != enrollment_epoch {
        *local = LocalSync { epoch: enrollment_epoch, ..LocalSync::default() };
    }
    if matches!(command, Command::SetAuto { enabled: false }) {
        local.auto = false;
        local.baseline = None;
        if local.publish.as_ref().is_some_and(|publish| publish.mode == Mode::Auto) {
            local.publish = None;
        }
    }

    match command {
        Command::Pull { cursor } => {
            let page = post(&enrollment, &identity, &device_id, Request::Pull { cursor }).await?;
            if matches!(&page, Reply::Page(page) if !page.auto) { local.auto = false; }
            Ok(page)
        }
        Command::SetAuto { enabled } => {
            let baseline = if enabled { Some(clipboard::read_clipboard(app.clone()).await?) } else { None };
            let reply = post(&enrollment, &identity, &device_id, Request::SetAuto { enabled }).await?;
            local.auto = enabled;
            local.baseline = baseline;
            Ok(reply)
        }
        Command::Delete { entry_id } => {
            let reply = post(&enrollment, &identity, &device_id, Request::Delete { entry_id }).await?;
            if let Some(publish) = local.publish.as_mut().filter(|publish| publish.id == entry_id) {
                publish.acknowledged = true;
            }
            Ok(reply)
        }
        Command::Publish { mode } => {
            if mode == Mode::Auto && !local.auto { return Err("clipboard-auto-disabled".into()); }
            let value = clipboard::read_clipboard(app.clone()).await?;
            if value.origin_id.is_some() || (mode == Mode::Auto && local.baseline.as_ref().is_some_and(|baseline| baseline.text == value.text)) {
                return Ok(Reply::Ack { ok: true });
            }
            if mode == Mode::Auto { local.baseline = None; }
            if value.text.len() > MAX_SYNC_TEXT_BYTES { return Err("clipboard-use-file-transfer".into()); }
            if !safe(&value, mode) { return Err("clipboard-filtered".into()); }
            let reuse = local.publish.as_ref().is_some_and(|publish| publish.value == value);
            if reuse && local.publish.as_ref().is_some_and(|publish| publish.acknowledged) {
                return Ok(Reply::Ack { ok: true });
            }
            if !reuse {
                local.publish = Some(Publish {
                    value, mode, id: Uuid::new_v4(), started: Instant::now(), acknowledged: false,
                });
            }
            let auto_enabled = local.auto;
            let publish = local.publish.as_mut().ok_or("clipboard-unavailable")?;
            if publish.started.elapsed() >= RETRY_WINDOW {
                return Err("clipboard-publish-expired".into());
            }
            if publish.mode == Mode::Auto && !auto_enabled {
                return Err("clipboard-auto-disabled".into());
            }
            let reply = post(&enrollment, &identity, &device_id, Request::Publish {
                entry_id: publish.id, source_app: &publish.value.source_app, text: &publish.value.text,
                mode: publish.mode,
            }).await?;
            publish.acknowledged = true;
            Ok(reply)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_requires_tls_and_keeps_fixed_path() {
        assert_eq!(endpoint("https://hub.example").unwrap().as_str(), "https://hub.example/device/v2/clipboard");
        assert!(endpoint("http://127.0.0.1:8080").is_err());
    }

    #[test]
    fn filters_secrets_and_replayed_text() {
        let mut text = ClipboardText { source_app: "Editor.exe".into(), text: "ordinary note".into(), origin_id: None };
        assert!(safe(&text, Mode::Auto));
        text.origin_id = Some(Uuid::nil().to_string());
        assert!(!safe(&text, Mode::Manual));
        text.origin_id = None;
        text.source_app = "Bitwarden.exe".into();
        assert!(!safe(&text, Mode::Manual));
        text.source_app = "Editor.exe".into();
        text.text = "https://user:pass@hub.example".into();
        assert!(!safe(&text, Mode::Manual));
    }

    #[test]
    fn direct_send_accepts_large_text_with_the_same_filter() {
        let mut value = ClipboardText {
            source_app: "Editor.exe".into(),
            text: "notes and ideas ".repeat(20_000),
            origin_id: None,
        };
        assert!(!safe(&value, Mode::Manual));
        assert!(safe_for_direct(&value));
        value.origin_id = Some(Uuid::nil().to_string());
        assert!(!safe_for_direct(&value));
        value.origin_id = None;
        value.source_app = "Bitwarden.exe".into();
        assert!(!safe_for_direct(&value));
        value.source_app = "Editor.exe".into();
        value.text.push_str(" access_token ");
        assert!(!safe_for_direct(&value));
    }

    #[test]
    fn serializes_only_the_publish_contract() {
        let request = Request::Publish { entry_id: Uuid::nil(), source_app: "Editor.exe",
            text: "ordinary note", mode: Mode::Manual };
        assert_eq!(serde_json::to_value(request).unwrap(), serde_json::json!({
            "action": "publish", "entryId": Uuid::nil(), "sourceApp": "Editor.exe",
            "text": "ordinary note", "mode": "manual"
        }));
    }
}
