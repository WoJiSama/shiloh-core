use std::{
    fs::File,
    io::{BufReader, Read},
    path::Path,
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;
use url::Url;

use crate::enrollment;

const OFFICIAL_UPDATER_ENDPOINT: &str =
    "https://github.com/WoJiSama/shiloh-core/releases/latest/download/latest.json";

pub struct UpdaterState {
    busy: tokio::sync::Mutex<()>,
    tray_result: std::sync::Mutex<Option<UpdateCheckResult>>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            busy: tokio::sync::Mutex::new(()),
            tray_result: std::sync::Mutex::new(None),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateCheckResult {
    Available { info: UpdateInfo },
    Current { info: UpdateInfo },
    Error { code: String },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    downloaded: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<u64>,
    stage: &'static str,
}

fn build_endpoints(paired_hub: Option<&str>, override_endpoint: Option<&str>) -> Vec<Url> {
    let mut urls = Vec::new();
    if let Some(hub) = paired_hub {
        if let Ok(url) = enrollment::endpoint_for(hub, "/downloads/latest.json", false) {
            if url.scheme() == "https" {
                urls.push(url);
            }
        }
    }
    for raw in override_endpoint.into_iter().chain([OFFICIAL_UPDATER_ENDPOINT]) {
        if let Ok(url) = Url::parse(raw) {
            if url.scheme() == "https" && url.host().is_some() && url.username().is_empty()
                && url.password().is_none() && url.fragment().is_none() && !urls.contains(&url)
            {
                urls.push(url);
            }
        }
    }
    urls
}

async fn resolve_endpoints() -> Vec<Url> {
    let hub = tokio::task::spawn_blocking(|| {
        enrollment::load().ok().flatten().map(|identity| identity.hub.clone())
    })
    .await
    .ok()
    .flatten();
    let override_endpoint = std::env::var("SHILOH_UPDATE_ENDPOINT").ok();
    build_endpoints(hub.as_deref(), override_endpoint.as_deref())
}

fn emit_update(app: &AppHandle, info: &UpdateInfo) {
    let _ = app.emit_to("main", "update-available", info.clone());
    let _ = app.emit_to("pet", "update-available", info.clone());
}

fn emit_progress(app: &AppHandle, progress: UpdateProgress) {
    let _ = app.emit_to("main", "update-progress", progress.clone());
    let _ = app.emit_to("pet", "update-progress", progress);
}

#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

pub async fn check_inner(app: &AppHandle) -> Result<UpdateInfo, String> {
    let endpoints = resolve_endpoints().await;
    let updater = app
        .updater_builder()
        .endpoints(endpoints)
        .map_err(|_| "update-endpoint-invalid".to_owned())?
        .build()
        .map_err(|_| "update-unavailable".to_owned())?;
    let current_version = env!("CARGO_PKG_VERSION").to_owned();
    let update = tokio::time::timeout(Duration::from_secs(25), updater.check())
        .await.map_err(|_| "update-check-timeout".to_owned())?
        .map_err(|_| "update-check-failed".to_owned())?;
    match update {
        Some(update) => {
            let info = UpdateInfo {
                available: true,
                current_version,
                version: Some(update.version),
                notes: update.body,
                date: update.date.map(|value| value.to_string()),
            };
            emit_update(app, &info);
            Ok(info)
        }
        None => Ok(UpdateInfo {
            available: false,
            current_version,
            version: None,
            notes: None,
            date: None,
        }),
    }
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<UpdateInfo, String> {
    check_inner(&app).await
}

pub async fn check_from_tray(app: AppHandle) {
    let result = match check_inner(&app).await {
        Ok(info) if info.available => UpdateCheckResult::Available { info },
        Ok(info) => UpdateCheckResult::Current { info },
        Err(code) => UpdateCheckResult::Error { code },
    };
    if let Ok(mut pending) = app.state::<UpdaterState>().tray_result.lock() {
        *pending = Some(result.clone());
    }
    let _ = app.emit_to("main", "update-check-result", result);
}

#[tauri::command]
pub fn take_update_check_result(state: tauri::State<'_, UpdaterState>) -> Option<UpdateCheckResult> {
    state.tray_result.lock().ok()?.take()
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let state = app.state::<UpdaterState>();
    let _guard = state.busy.try_lock().map_err(|_| "update-in-progress".to_owned())?;
    let endpoints = resolve_endpoints().await;
    let updater = app
        .updater_builder()
        .endpoints(endpoints)
        .map_err(|_| "update-endpoint-invalid".to_owned())?
        .build()
        .map_err(|_| "update-unavailable".to_owned())?;
    let Some(update) = updater.check().await.map_err(|_| "update-check-failed".to_owned())? else {
        return Err("no-update-available".into());
    };
    emit_progress(&app, UpdateProgress {
        downloaded: 0,
        total: None,
        stage: "downloading",
    });
    let app_for_progress = app.clone();
    let app_for_finish = app.clone();
    let mut downloaded: u64 = 0;
    update
        .download_and_install(
            move |chunk_length, content_length| {
                downloaded = downloaded.saturating_add(chunk_length as u64);
                emit_progress(&app_for_progress, UpdateProgress {
                    downloaded,
                    total: content_length,
                    stage: "downloading",
                });
            },
            move || {
                emit_progress(&app_for_finish, UpdateProgress {
                    downloaded: 0,
                    total: None,
                    stage: "installing",
                });
            },
        )
        .await
        .map_err(|_| "update-install-failed".to_owned())?;
    emit_progress(&app, UpdateProgress {
        downloaded: 0,
        total: None,
        stage: "restarting",
    });
    let app_restart = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        app_restart.restart();
    });
    Ok(())
}

pub async fn supervise_checks(app: AppHandle) {
    tokio::time::sleep(Duration::from_secs(20)).await;
    loop {
        let _ = check_inner(&app).await;
        tokio::time::sleep(Duration::from_secs(6 * 3600)).await;
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: u8,
    version: String,
    channel: String,
    platform: String,
    artifact: String,
    size: u64,
    sha256: String,
    source: String,
    commit: String,
    run: String,
}

fn fixed_base64<const N: usize>(value: &str) -> Result<[u8; N], String> {
    if value.len() != N.div_ceil(3) * 4 {
        return Err("Invalid release key or signature length".into());
    }
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "Invalid release key or signature encoding")?;
    if STANDARD.encode(&decoded) != value {
        return Err("Noncanonical release key or signature encoding".into());
    }
    decoded.try_into().map_err(|_| "Invalid release key or signature length".into())
}

fn decimal(component: &str, max_len: usize) -> bool {
    !component.is_empty()
        && component.len() <= max_len
        && component.bytes().all(|b| b.is_ascii_digit())
        && (component.len() == 1 || !component.starts_with('0'))
}

fn version(value: &str) -> Result<[u32; 3], String> {
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 3 || !parts.iter().all(|part| decimal(part, 9)) {
        return Err("Invalid release version".into());
    }
    Ok([parts[0].parse::<u32>().unwrap(), parts[1].parse::<u32>().unwrap(), parts[2].parse::<u32>().unwrap()])
}

fn lower_hex(value: &str, bytes: usize) -> bool {
    value.len() == bytes * 2 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn source_name(value: &str, repo: bool) -> bool {
    !value.is_empty()
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || (repo && (b == b'.' || b == b'_')))
}

fn valid_provenance(data: &Manifest) -> bool {
    let Some((owner, repository)) = data.source.split_once('/') else { return false };
    let Some((run, attempt)) = data.run.split_once('.') else { return false };
    source_name(owner, false)
        && source_name(repository, true)
        && lower_hex(&data.commit, 20)
        && decimal(run, 20)
        && !run.starts_with('0')
        && decimal(attempt, 10)
        && !attempt.starts_with('0')
}

pub fn verify(manifest: &str, signature: &str, artifact: &Path, channel: &str) -> Result<String, String> {
    verify_for(
        manifest,
        signature,
        artifact,
        channel,
        option_env!("SHILOH_RELEASE_PUBLIC_KEY").ok_or("This build has no trusted release signing key")?,
        option_env!("SHILOH_RELEASE_SOURCE").ok_or("This build has no trusted release source")?,
    )
}

fn verify_for(
    manifest: &str,
    signature: &str,
    artifact: &Path,
    channel: &str,
    key: &str,
    source: &str,
) -> Result<String, String> {
    if manifest.len() > 16 * 1024 {
        return Err("Release manifest exceeds size limit".into());
    }
    let key = VerifyingKey::from_bytes(&fixed_base64::<32>(key)?)
        .map_err(|_| "Invalid release signing key")?;
    let signature = Signature::from_bytes(&fixed_base64::<64>(signature)?);
    key.verify_strict(manifest.as_bytes(), &signature)
        .map_err(|_| "Invalid release manifest signature")?;

    let data: Manifest = serde_json::from_str(manifest).map_err(|_| "Invalid release manifest")?;
    if data.format != 1 || serde_json::to_string(&data).map_err(|_| "Invalid release manifest")? != manifest {
        return Err("Noncanonical release manifest".into());
    }
    let (expected_channel, extension) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => ("stable", ".exe"),
        ("macos", "x86_64" | "aarch64") => ("preview", ".dmg"),
        ("linux", "x86_64") => ("preview", ".deb"),
        _ => return Err("Updates are unavailable for this target".into()),
    };
    let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    if data.channel != expected_channel || data.channel != channel || data.platform != platform {
        return Err("Wrong release channel or platform".into());
    }
    if version(&data.version)? <= version(env!("CARGO_PKG_VERSION"))? {
        return Err("Release version must be newer than the installed version".into());
    }
    if !valid_provenance(&data) || data.source != source {
        return Err("Invalid release source provenance".into());
    }
    if data.artifact.len() > 200
        || !data.artifact.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !data.artifact.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !data.artifact.ends_with(extension)
        || artifact.file_name().and_then(|name| name.to_str()) != Some(data.artifact.as_str())
    {
        return Err("Wrong release artifact filename".into());
    }
    if data.size == 0 || data.size > 9_007_199_254_740_991 || !lower_hex(&data.sha256, 32) {
        return Err("Invalid release artifact metadata".into());
    }

    let metadata = artifact.symlink_metadata().map_err(|_| "Cannot inspect release artifact")?;
    if !metadata.is_file() || metadata.len() != data.size {
        return Err("Artifact hash or size mismatch".into());
    }
    let file = File::open(artifact).map_err(|_| "Cannot open release artifact")?;
    let mut reader = BufReader::new(file).take(data.size + 1);
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut size = 0;
    loop {
        let len = reader.read(&mut buffer).map_err(|_| "Cannot read release artifact")?;
        if len == 0 {
            break;
        }
        hash.update(&buffer[..len]);
        size += len as u64;
    }
    if size != data.size || hex::encode(hash.finalize()) != data.sha256 {
        return Err("Artifact hash or size mismatch".into());
    }
    Ok(data.version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn accepts_valid_release_and_rejects_tampering_and_replay() {
        let (channel, artifact_name) = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("windows", "x86_64") => ("stable", "shiloh-windows-x86_64.exe"),
            ("macos", "aarch64" | "x86_64") => ("preview", "shiloh-preview.dmg"),
            ("linux", "x86_64") => ("preview", "shiloh-preview.deb"),
            _ => return,
        };
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let artifact = dir.join(artifact_name);
        let bytes = b"synthetic installer";
        std::fs::write(&artifact, bytes).unwrap();
        let signing_key = SigningKey::from_bytes(&[7; 32]);
        let key = STANDARD.encode(signing_key.verifying_key().to_bytes());
        let source = "example/shiloh";
        let mut installed = version(env!("CARGO_PKG_VERSION")).unwrap();
        installed[2] += 1;
        let mut data = Manifest {
            format: 1,
            version: format!("{}.{}.{}", installed[0], installed[1], installed[2]),
            channel: channel.into(),
            platform: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
            artifact: artifact_name.into(),
            size: bytes.len() as u64,
            sha256: hex::encode(Sha256::digest(bytes)),
            source: source.into(),
            commit: "a".repeat(40),
            run: "123456.1".into(),
        };
        let manifest = serde_json::to_string(&data).unwrap();
        let sig = STANDARD.encode(signing_key.sign(manifest.as_bytes()).to_bytes());
        let accepted = verify_for(&manifest, &sig, &artifact, channel, &key, source);
        let tampered_manifest = verify_for(&format!("{manifest} "), &sig, &artifact, channel, &key, source);
        let wrong_source = verify_for(&manifest, &sig, &artifact, channel, &key, "other/shiloh");
        data.version = env!("CARGO_PKG_VERSION").into();
        let old_manifest = serde_json::to_string(&data).unwrap();
        let old_sig = STANDARD.encode(signing_key.sign(old_manifest.as_bytes()).to_bytes());
        let replay = verify_for(&old_manifest, &old_sig, &artifact, channel, &key, source);
        std::fs::write(&artifact, b"tampered! installer").unwrap();
        let tampered_artifact = verify_for(&manifest, &sig, &artifact, channel, &key, source);
        std::fs::remove_file(&artifact).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        assert_eq!(accepted.unwrap(), format!("{}.{}.{}", installed[0], installed[1], installed[2]));
        assert!(tampered_manifest.unwrap_err().contains("signature"));
        assert!(wrong_source.unwrap_err().contains("provenance"));
        assert!(replay.unwrap_err().contains("newer"));
        assert!(tampered_artifact.unwrap_err().contains("hash"));
    }

    #[test]
    fn updater_endpoints_prefer_paired_https_hub_and_deduplicate() {
        let custom = build_endpoints(Some("https://hub.example:9443"), Some("https://mirror.example/update.json"));
        assert_eq!(custom[0].as_str(), "https://hub.example:9443/downloads/latest.json");
        assert_eq!(custom[1].as_str(), "https://mirror.example/update.json");
        assert_eq!(custom[2].as_str(), OFFICIAL_UPDATER_ENDPOINT);
        assert_eq!(custom.len(), 3);

        let same_as_default = build_endpoints(None, Some(OFFICIAL_UPDATER_ENDPOINT));
        assert_eq!(same_as_default.len(), 1);

        let insecure_ignored = build_endpoints(Some("http://hub.example"), Some("http://mirror.example"));
        assert_eq!(insecure_ignored[0].as_str(), OFFICIAL_UPDATER_ENDPOINT);
        assert_eq!(insecure_ignored.len(), 1);
    }
}
