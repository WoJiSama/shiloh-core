#[cfg(any(target_os = "macos", test))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use keyring::Entry;
use rand::{rngs::OsRng, RngCore};
use reqwest::Client;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use url::{Host, Url};
use uuid::Uuid;
use zeroize::{ZeroizeOnDrop, Zeroizing};

const KEYRING_SERVICE: &str = "app.shiloh.desktop";
const KEYRING_ACCOUNT: &str = "device-v2";
const MAX_VAULT_BYTES: usize = 16 * 1024;
#[cfg(any(target_os = "macos", test))]
const UNPAIRED_VAULT: &str = "{\"unpaired\":true}";
pub const MAX_BUNDLE_BYTES: usize = 4096;

static VAULT_ROOT: OnceLock<PathBuf> = OnceLock::new();

pub fn init_storage(root: PathBuf) {
    let _ = VAULT_ROOT.set(root);
}

#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn vault_dir() -> Option<PathBuf> {
    VAULT_ROOT.get().map(|root| root.join("vault"))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn read_private_vault(path: &Path) -> Result<Option<Zeroizing<String>>, String> {
    use std::io::Read;
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("enroll-vault-unavailable".into()),
    };
    if !metadata.is_file() || metadata.len() > MAX_VAULT_BYTES as u64 {
        return Err("enroll-vault-unavailable".into());
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).map_err(|_| "enroll-vault-unavailable")?;
    let mut content = Zeroizing::new(String::new());
    file.take((MAX_VAULT_BYTES + 1) as u64)
        .read_to_string(&mut content)
        .map_err(|_| "enroll-vault-unavailable")?;
    if content.len() > MAX_VAULT_BYTES {
        return Err("enroll-vault-unavailable".into());
    }
    Ok(Some(content))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn write_private_vault(path: &Path, raw: &str) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("enroll-vault-unavailable")?;
    std::fs::create_dir_all(parent).map_err(|_| "enroll-vault-unavailable")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| "enroll-vault-unavailable")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|_| "enroll-vault-unavailable")?;
    }
    file.write_all(raw.as_bytes()).map_err(|_| "enroll-vault-unavailable")?;
    file.as_file().sync_all().map_err(|_| "enroll-vault-unavailable")?;
    file.persist(path).map_err(|_| "enroll-vault-unavailable")?;
    #[cfg(unix)]
    if let Ok(dir) = std::fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn remove_private_vault(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("enroll-vault-unavailable".into()),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopState {
    pub connected: bool,
    phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enrollment_epoch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verification_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_storage: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hub_protocol: Option<&'static str>,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Unenrolled,
    Enrolling,
    Pending,
    Approved,
    Denied,
    Expired,
    Revoked,
    Error,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Invitation {
    version: u8,
    hub: String,
    invitation_id: Uuid,
    secret: ZeroizingString,
    expires_at: u64,
}

// The invitation secret is cleared when its parsed value leaves scope.
#[derive(Deserialize, ZeroizeOnDrop)]
#[serde(transparent)]
struct ZeroizingString(String);

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Deserialize, Serialize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub hub: String,
    #[zeroize(skip)]
    invitation_id: Uuid,
    pub token: String,
    pub device_id: Option<String>,
    verification_code: Option<String>,
    #[zeroize(skip)]
    #[serde(default, skip_serializing_if = "is_false")]
    pub allow_insecure_http: bool,
    #[zeroize(skip)]
    #[serde(default, skip_serializing_if = "is_false")]
    scoped_storage: bool,
}

impl Identity {
    pub(crate) fn epoch(&self) -> Option<String> {
        let device = self.device_id.as_deref()?;
        let mut digest = Sha256::new();
        digest.update(b"shiloh-desktop-enrollment-v1\0");
        digest.update(self.hub.as_bytes());
        digest.update(b"\0");
        digest.update(device.as_bytes());
        digest.update(self.invitation_id.as_bytes());
        digest.update(self.token.as_bytes());
        Some(hex::encode(digest.finalize()))
    }

    pub(crate) fn storage_partition(&self) -> Option<String> {
        if self.scoped_storage { self.epoch() } else { self.device_id.clone() }
    }
}

pub fn allow_insecure_http_env() -> bool {
    std::env::var("SHILOH_ALLOW_INSECURE_HTTP").ok().as_deref() == Some("1")
}

pub fn allows_http(identity: &Identity) -> bool {
    identity.allow_insecure_http || allow_insecure_http_env()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimResponse {
    device_id: String,
    status: Phase,
    verification_code: String,
}

#[derive(Deserialize)]
struct StatusResponse {
    status: Phase,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimRequest<'a> {
    invitation_id: Uuid,
    secret: &'a str,
    token_sha256: &'a str,
    platform: &'static str,
    name: &'static str,
}

#[derive(Clone, Default)]
pub(crate) struct EnrollmentGeneration {
    number: u64,
    pub(crate) cancelled: CancellationToken,
}

impl EnrollmentGeneration {
    fn advance(&mut self) {
        let number = self.number.checked_add(1).expect("enrollment generation exhausted");
        self.cancelled.cancel();
        *self = Self { number, cancelled: CancellationToken::new() };
    }

    fn matches(&self, previous: &Self) -> bool {
        self.number == previous.number && !previous.cancelled.is_cancelled()
    }
}

pub struct Enrollment {
    pub client: Client,
    generation: Mutex<EnrollmentGeneration>,
    pub gate: AsyncMutex<()>,
    status: Mutex<DesktopState>,
    pub pending_link: Mutex<Option<Zeroizing<String>>>,
}

impl Enrollment {
    pub fn new() -> Result<Self, String> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| "Could not initialize Hub networking")?;
        Ok(Self {
            client,
            generation: Mutex::new(EnrollmentGeneration::default()),
            gate: AsyncMutex::new(()),
            status: Mutex::new(DesktopState {
                connected: false,
                phase: Phase::Unenrolled,
                device_id: None,
                enrollment_epoch: None,
                verification_code: None,
                last_error: None,
                credential_storage: None,
                hub_protocol: None,
            }),
            pending_link: Mutex::new(None),
        })
    }

    fn generation_guard(&self) -> MutexGuard<'_, EnrollmentGeneration> {
        self.generation.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn generation(&self) -> EnrollmentGeneration {
        self.generation_guard().clone()
    }

    pub(crate) fn with_generation<T>(&self, generation: &EnrollmentGeneration, update: impl FnOnce() -> T) -> Option<T> {
        let current = self.generation_guard();
        if !current.matches(generation) { return None; }
        Some(update())
    }

    // The vault gate keeps credential writes serialized with this transition.
    fn begin_transition(&self, app: &AppHandle, phase: Phase) {
        let generation = {
            let mut current = self.generation_guard();
            current.advance();
            self.set(app, phase, None, false);
            crate::pet_link::detach(app);
            current.clone()
        };
        crate::transport::show_indicator(app, &generation, crate::protocol::NotificationIndicator::Quiet);
    }

    fn status(&self) -> MutexGuard<'_, DesktopState> {
        self.status.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn snapshot(&self) -> DesktopState {
        self.status().clone()
    }

    pub fn phase(&self) -> Phase {
        self.status().phase
    }

    pub(crate) fn active_epoch(&self) -> Option<String> {
        let state = self.status();
        if state.phase == Phase::Approved { state.enrollment_epoch.clone() } else { None }
    }

    pub fn report_error(&self, app: &AppHandle, error: String) {
        let state = {
            let mut state = self.status();
            if matches!(state.phase, Phase::Unenrolled | Phase::Enrolling) {
                state.phase = Phase::Error;
            }
            state.last_error = Some(error.clone());
            state.clone()
        };
        let _ = app.emit("desktop-state", state);
        let _ = app.emit("desktop-enrollment-error", error);
    }

    pub fn set(&self, app: &AppHandle, phase: Phase, identity: Option<&Identity>, connected: bool) {
        self.set_with_error(app, phase, identity, connected, None);
    }

    pub fn set_with_error(
        &self,
        app: &AppHandle,
        phase: Phase,
        identity: Option<&Identity>,
        connected: bool,
        last_error: Option<String>,
    ) {
        let state = DesktopState {
            connected,
            phase,
            device_id: identity.and_then(|entry| entry.device_id.clone()),
            enrollment_epoch: identity
                .filter(|_| matches!(phase, Phase::Pending | Phase::Approved | Phase::Error))
                .and_then(Identity::epoch),
            verification_code: identity
                .filter(|_| phase == Phase::Pending)
                .and_then(|entry| entry.verification_code.clone()),
            last_error,
            credential_storage: identity.map(|_| credential_storage()),
            hub_protocol: identity.map(hub_protocol),
        };
        *self.status() = state.clone();
        let _ = app.emit("desktop-state", state);
    }

    pub fn seed_startup_state(&self, load_result: Result<&Option<Identity>, &str>) {
        let next = match load_result {
            Ok(Some(identity)) if identity.device_id.is_some() => DesktopState {
                connected: false,
                phase: Phase::Error,
                device_id: identity.device_id.clone(),
                enrollment_epoch: identity.epoch(),
                verification_code: None,
                last_error: Some("enroll-reconnecting".into()),
                credential_storage: Some(credential_storage()),
                hub_protocol: Some(hub_protocol(identity)),
            },
            Ok(_) => DesktopState {
                connected: false,
                phase: Phase::Unenrolled,
                device_id: None,
                enrollment_epoch: None,
                verification_code: None,
                last_error: None,
                credential_storage: None,
                hub_protocol: None,
            },
            Err(error) => DesktopState {
                connected: false,
                phase: Phase::Error,
                device_id: None,
                enrollment_epoch: None,
                verification_code: None,
                last_error: Some(error.to_owned()),
                credential_storage: None,
                hub_protocol: None,
            },
        };
        *self.status() = next;
    }
}

fn credential_storage() -> &'static str {
    #[cfg(target_os = "macos")]
    if macos_vault_path().is_some_and(|path| path.is_file()) {
        return "privateFile";
    }
    "systemKeyring"
}

fn hub_protocol(identity: &Identity) -> &'static str {
    if Url::parse(&identity.hub).is_ok_and(|url| url.scheme() == "http") { "http" } else { "https" }
}

fn keyring() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|_| "enroll-vault-unavailable".into())
}

fn parse_stored_identity(raw: &str) -> Result<Identity, String> {
    let identity: Identity =
        serde_json::from_str(raw).map_err(|_| "enroll-identity-invalid")?;
    hub_origin_with_policy(&identity.hub, allows_http(&identity))?;
    if !is_token(&identity.token)
        || identity.device_id.as_ref().is_some_and(|id| !valid_device_id(id))
    {
        return Err("enroll-identity-invalid".into());
    }
    Ok(identity)
}

#[cfg(any(target_os = "macos", test))]
enum LegacyReadError {
    NoEntry,
    LockedOrDenied,
}

#[cfg(any(target_os = "macos", test))]
fn load_from_vault_or_legacy<R>(
    vault_path: Option<&Path>,
    read_legacy: R,
) -> Result<Option<Identity>, String>
where
    R: FnOnce() -> Result<Zeroizing<String>, LegacyReadError>,
{
    if let Some(path) = vault_path {
        if let Some(raw) = read_private_vault(path)? {
            if raw.as_str() == UNPAIRED_VAULT { return Ok(None); }
            return parse_stored_identity(raw.as_str()).map(Some);
        }
    }
    // Copy the legacy macOS Keychain entry. Keep it as a backup for recovery.
    // Ad-hoc signed macOS upgrades change CDHash and may be denied by Keychain ACLs;
    // distinguish truly absent (NoEntry) from denied/locked so the UI never silently
    // pretends a paired device was never enrolled.
    let raw = match read_legacy() {
        Ok(raw) => raw,
        Err(LegacyReadError::NoEntry) => return Ok(None),
        Err(LegacyReadError::LockedOrDenied) => return Err("enroll-vault-legacy-locked".into()),
    };
    let identity = parse_stored_identity(raw.as_str())?;
    if let Some(path) = vault_path {
        let _ = write_private_vault(path, raw.as_str());
    }
    Ok(Some(identity))
}

#[cfg(target_os = "macos")]
fn macos_vault_path() -> Option<PathBuf> {
    vault_dir().map(|dir| dir.join("device-v2.json"))
}

pub fn load() -> Result<Option<Identity>, String> {
    #[cfg(target_os = "macos")]
    {
        let path = macos_vault_path();
        let entry = keyring().ok();
        return load_from_vault_or_legacy(
            path.as_deref(),
            || match entry.as_ref() {
                Some(entry) => match entry.get_password() {
                    Ok(raw) => Ok(Zeroizing::new(raw)),
                    Err(keyring::Error::NoEntry) => Err(LegacyReadError::NoEntry),
                    Err(_) => Err(LegacyReadError::LockedOrDenied),
                },
                None => Err(LegacyReadError::LockedOrDenied),
            },
        );
    }

    #[cfg(not(target_os = "macos"))]
    {
        let raw = match keyring()?.get_password() {
            Ok(raw) => Zeroizing::new(raw),
            Err(keyring::Error::NoEntry) => return Ok(None),
            Err(_) => return Err("enroll-vault-unavailable".into()),
        };
        parse_stored_identity(raw.as_str()).map(Some)
    }
}

fn store(identity: &Identity) -> Result<(), String> {
    let raw = Zeroizing::new(
        serde_json::to_string(identity).map_err(|_| "Could not encode device identity")?,
    );
    #[cfg(target_os = "macos")]
    {
        if let Some(path) = macos_vault_path() {
            write_private_vault(&path, raw.as_str())?;
            return Ok(());
        }
    }
    keyring()?
        .set_password(raw.as_str())
        .map_err(|_| "enroll-vault-unavailable".into())
}

pub fn delete_stored() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(path) = macos_vault_path() {
            // Suppress the retained Keychain backup after an explicit unpair.
            return write_private_vault(&path, UNPAIRED_VAULT);
        }
    }

    match keyring()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("enroll-vault-unavailable".into()),
    }
}

pub async fn unpair(app: &AppHandle) -> Result<(), String> {
    let enrollment = app.state::<Enrollment>();
    let _guard = enrollment.gate.lock().await;
    tokio::task::spawn_blocking(delete_stored)
        .await
        .map_err(|_| "enroll-vault-unavailable")??;
    if let Ok(mut pending) = enrollment.pending_link.lock() { *pending = None; }
    enrollment.begin_transition(app, Phase::Unenrolled);
    crate::companion::clear_drop(app);
    crate::screen::clear_preview(app);
    app.state::<crate::clipboard_sync::SyncState>().reset().await;
    crate::clipboard::rebaseline(app.clone()).await;
    Ok(())
}

fn valid_device_id(id: &str) -> bool {
    Uuid::parse_str(id.strip_prefix("node-").unwrap_or(id)).is_ok_and(|uuid| !uuid.is_nil())
}

fn is_token(token: &str) -> bool {
    token.len() == 43
        && URL_SAFE_NO_PAD.decode(token).map(Zeroizing::new).is_ok_and(|bytes| bytes.len() == 32)
}

fn hub_origin_with_policy(raw: &str, allow_http: bool) -> Result<Url, String> {
    let invalid = || "enroll-https-required".to_string();
    if raw.is_empty()
        || raw.len() > 2048
        || raw.bytes().any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control())
        || raw.contains(['\\', '@', '?', '#'])
    {
        return Err(invalid());
    }
    let mut url = Url::parse(raw).map_err(|_| invalid())?;
    if url.path() != "/" || url.host().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err(invalid());
    }
    // Use a literal address for plaintext localhost, so DNS cannot redirect a request.
    if url.scheme() == "http" {
        match url.host() {
            Some(Host::Domain("localhost")) => url.set_host(Some("127.0.0.1")).map_err(|_| invalid())?,
            Some(Host::Ipv4(address)) if address == std::net::Ipv4Addr::LOCALHOST => {}
            Some(Host::Ipv6(address)) if address.is_loopback() => {}
            _ if allow_http => {}
            _ => return Err(invalid()),
        }
    } else if url.scheme() != "https" {
        return Err(invalid());
    }
    Ok(url)
}

#[cfg_attr(not(test), allow(dead_code))]
fn hub_origin(raw: &str) -> Result<Url, String> {
    hub_origin_with_policy(raw, allow_insecure_http_env())
}

pub fn endpoint_for(hub: &str, path: &str, allow_http: bool) -> Result<Url, String> {
    hub_origin_with_policy(hub, allow_http)?.join(path).map_err(|_| "enroll-https-required".into())
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn endpoint(hub: &str, path: &str) -> Result<Url, String> {
    endpoint_for(hub, path, allow_insecure_http_env())
}

fn parse_invite(bundle: &str, now: u64, allow_http: bool) -> Result<(Invitation, Url), String> {
    if bundle.len() > MAX_BUNDLE_BYTES {
        return Err("enroll-invite-size".into());
    }
    let invitation: Invitation = serde_json::from_str(bundle).map_err(|_| "enroll-invite-format")?;
    if invitation.version != 2 || invitation.invitation_id.is_nil() || !is_token(&invitation.secret.0) {
        return Err("enroll-invite-format".into());
    }
    if invitation.expires_at <= now || invitation.expires_at > 9_007_199_254_740_991 {
        return Err("enroll-invite-expired".into());
    }
    let origin = hub_origin_with_policy(&invitation.hub, allow_http)?;
    Ok((invitation, origin))
}

pub fn requires_http_opt_in(bundle: &str) -> bool {
    parse_invite(bundle, crate::now_ms(), true).is_ok_and(|(_, origin)| {
        origin.scheme() == "http" && hub_origin_with_policy(origin.as_str(), false).is_err()
    })
}

pub fn decode_link(raw: &str) -> Result<Zeroizing<String>, String> {
    let invalid = || "enroll-invite-format".to_string();
    let encoded = raw.strip_prefix("shiloh://enroll?bundle=").ok_or_else(invalid)?;
    decode_bundle(encoded)
}

pub fn decode_bundle(encoded: &str) -> Result<Zeroizing<String>, String> {
    let invalid = || "enroll-invite-format".to_string();
    if encoded.is_empty() || encoded.len() > MAX_BUNDLE_BYTES.div_ceil(3) * 4 {
        return Err(invalid());
    }
    let bytes = Zeroizing::new(URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?);
    if bytes.len() > MAX_BUNDLE_BYTES {
        return Err(invalid());
    }
    std::str::from_utf8(bytes.as_slice())
        .map(|bundle| Zeroizing::new(bundle.to_owned()))
        .map_err(|_| invalid())
}

pub fn normalize_input(raw: &str) -> Result<Zeroizing<String>, String> {
    let trimmed = raw.trim().trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err("enroll-invite-format".into());
    }
    if trimmed.starts_with('{') {
        if trimmed.len() > MAX_BUNDLE_BYTES {
            return Err("enroll-invite-size".into());
        }
        return Ok(Zeroizing::new(trimmed.to_owned()));
    }
    if trimmed.starts_with("shiloh://") {
        return decode_link(trimmed);
    }
    decode_bundle(trimmed)
}

async fn response_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, String> {
    let mut response = response.error_for_status().map_err(|_| "enroll-hub-rejected")?;
    let mut output = Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| "enroll-hub-unreachable")? {
        if chunk.len() > 8192 - output.len() {
            return Err("enroll-hub-rejected".into());
        }
        output.extend_from_slice(&chunk);
    }
    serde_json::from_slice(output.as_slice()).map_err(|_| "enroll-hub-rejected".into())
}

pub async fn check_status(client: &Client, identity: &Identity) -> Result<Phase, String> {
    let url = endpoint_for(&identity.hub, "/device/v2/enrollment-status", allows_http(identity))?;
    let response = client
        .post(url)
        .bearer_auth(&identity.token)
        .json(&serde_json::json!({ "deviceId": identity.device_id }))
        .send()
        .await
        .map_err(|_| "enroll-hub-unreachable")?;
    if matches!(response.status(), reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN) {
        return Ok(Phase::Revoked);
    }
    let reply: StatusResponse = response_json(response).await?;
    match reply.status {
        Phase::Pending | Phase::Approved | Phase::Denied | Phase::Expired | Phase::Revoked => Ok(reply.status),
        _ => Err("enroll-hub-rejected".into()),
    }
}

pub async fn enroll_bundle_with_options(app: &AppHandle, bundle: &str, allow_http: bool) -> Result<(), String> {
    let enrollment = app.state::<Enrollment>();
    let generation = enrollment.generation();
    let guard = enrollment.gate.lock().await;
    if generation.cancelled.is_cancelled() { return Err("enroll-cancelled".into()); }
    enroll_bundle_locked(app, bundle, allow_http, &guard).await
}

pub(crate) async fn enroll_bundle_locked(
    app: &AppHandle,
    bundle: &str,
    allow_http: bool,
    _guard: &tokio::sync::MutexGuard<'_, ()>,
) -> Result<(), String> {
    let enrollment = app.state::<Enrollment>();
    let (invitation, origin) = parse_invite(bundle, crate::now_ms(), allow_http)?;
    let prior = match tokio::task::spawn_blocking(load)
        .await
        .map_err(|_| "enroll-vault-unavailable".to_string())?
    {
        Ok(prior) => prior,
        // On macOS upgrades where a legacy Keychain item is locked by a changed ad-hoc CDHash,
        // allow explicit user-initiated re-enrollment to write a fresh private vault file.
        Err(error) if error == "enroll-vault-legacy-locked" => None,
        Err(error) => return Err(error),
    };
    if prior.as_ref().is_some_and(|identity| identity.device_id.is_some())
        && !matches!(enrollment.phase(), Phase::Denied | Phase::Expired | Phase::Revoked)
    {
        return Err("enroll-already-paired".into());
    }

    enrollment.begin_transition(app, Phase::Enrolling);
    crate::companion::clear_drop(app);
    crate::screen::clear_preview(app);
    app.state::<crate::clipboard_sync::SyncState>().reset().await;
    crate::clipboard::rebaseline(app.clone()).await;
    let identity = match claim(&enrollment.client, invitation, origin, prior, allow_http).await {
        Ok(identity) => identity,
        Err(error) => {
            enrollment.set(app, Phase::Error, None, false);
            return Err(error);
        }
    };
    if let Ok(mut pending) = enrollment.pending_link.lock() { *pending = None; }
    enrollment.set(app, Phase::Pending, Some(&identity), false);
    Ok(())
}

async fn claim(
    client: &Client,
    invitation: Invitation,
    origin: Url,
    prior: Option<Identity>,
    allow_http: bool,
) -> Result<Identity, String> {
    let mut identity = match prior {
        Some(mut identity)
            if identity.device_id.is_none()
                && identity.hub == origin.as_str()
                && identity.invitation_id == invitation.invitation_id =>
        {
            identity.allow_insecure_http |= allow_http && origin.scheme() == "http";
            identity.scoped_storage = true;
            identity
        }
        _ => {
            let mut bytes = Zeroizing::new([0u8; 32]);
            OsRng.try_fill_bytes(&mut bytes[..]).map_err(|_| "enroll-vault-unavailable")?;
            Identity {
                hub: origin.to_string(),
                invitation_id: invitation.invitation_id,
                token: URL_SAFE_NO_PAD.encode(&bytes[..]),
                device_id: None,
                verification_code: None,
                allow_insecure_http: allow_http && origin.scheme() == "http",
                scoped_storage: true,
            }
        }
    };
    identity = save(identity).await?;
    let digest = hex::encode(Sha256::digest(identity.token.as_bytes()));
    let response = client
        .post(endpoint_for(&identity.hub, "/device/v2/enroll", allows_http(&identity))?)
        .json(&ClaimRequest {
            invitation_id: invitation.invitation_id,
            secret: &invitation.secret.0,
            token_sha256: &digest,
            platform: std::env::consts::OS,
            name: "Hespera",
        })
        .send()
        .await
        .map_err(|_| "enroll-hub-unreachable")?;
    let reply: ClaimResponse = response_json(response).await?;
    if !matches!(reply.status, Phase::Pending | Phase::Approved)
        || !valid_device_id(&reply.device_id)
        || reply.verification_code.len() != 6
        || !reply.verification_code.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("enroll-hub-rejected".into());
    }
    identity.device_id = Some(reply.device_id);
    identity.verification_code = Some(reply.verification_code);
    save(identity).await
}

async fn save(identity: Identity) -> Result<Identity, String> {
    tokio::task::spawn_blocking(move || {
        store(&identity)?;
        Ok(identity)
    })
    .await
    .map_err(|_| "enroll-vault-unavailable")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_new_generation_cancels_old_work_and_rejects_delayed_updates() {
        let enrollment = Enrollment::new().unwrap();
        let previous = enrollment.generation();
        let mut current = enrollment.generation_guard();
        current.advance();
        let pairing = current.clone();
        current.advance();
        drop(current);
        previous.cancelled.cancelled().await;
        pairing.cancelled.cancelled().await;
        assert_eq!(enrollment.with_generation(&previous, || panic!("stale welcome")), None::<()>);
        assert_eq!(enrollment.with_generation(&pairing, || panic!("stale status")), None::<()>);
        let active = enrollment.generation();
        assert_eq!(enrollment.with_generation(&active, || true), Some(true));
    }

    #[test]
    fn protects_transport_origin() {
        for url in [
            "http://example.org", "https://user@example.org", "https://example.org/foo",
            "https://example.org/?secret=yes", "https://example.org/#secret", "https://example.org\\foo",
        ] {
            assert_eq!(hub_origin(url).unwrap_err(), "enroll-https-required", "{url}");
        }
        assert!(hub_origin("https://example.org:9443").is_ok());
        assert_eq!(hub_origin("http://localhost:8000").unwrap().as_str(), "http://127.0.0.1:8000/");
        assert!(hub_origin("http://[::1]:8000").is_ok());
        assert_eq!(hub_origin_with_policy("http://124.223.95.142:8787", false).unwrap_err(), "enroll-https-required");
        assert!(hub_origin_with_policy("http://124.223.95.142:8787", true).is_ok());
    }

    #[test]
    fn enrollment_link_decodes_exactly_one_bounded_bundle() {
        let bundle = "{\"version\":2}";
        let raw = format!("shiloh://enroll?bundle={}", URL_SAFE_NO_PAD.encode(bundle));
        assert_eq!(decode_link(&raw).unwrap().as_str(), bundle);
        assert_eq!(decode_link(&(raw + "&extra=1")).unwrap_err(), "enroll-invite-format");
    }

    #[test]
    fn invitation_expiry_and_token_length() {
        let bundle = serde_json::json!({
            "version": 2,
            "hub": "https://hub.example",
            "invitationId": Uuid::new_v4(),
            "secret": URL_SAFE_NO_PAD.encode([7; 32]),
            "expiresAt": 1000,
        });
        assert!(parse_invite(&bundle.to_string(), 999, false).is_ok());
        assert_eq!(parse_invite(&bundle.to_string(), 1000, false).err().as_deref(), Some("enroll-invite-expired"));
    }

    #[test]
    fn valid_remote_http_links_can_be_retried_with_local_permission() {
        let now = crate::now_ms();
        let bundle = serde_json::json!({
            "version": 2,
            "hub": "http://hub.example:8787",
            "invitationId": Uuid::new_v4(),
            "secret": URL_SAFE_NO_PAD.encode([7; 32]),
            "expiresAt": now + 60_000,
        }).to_string();
        let link = format!("shiloh://enroll?bundle={}", URL_SAFE_NO_PAD.encode(&bundle));
        let decoded = decode_link(&link).unwrap();
        assert_eq!(parse_invite(decoded.as_str(), now, false).err().as_deref(), Some("enroll-https-required"));
        assert!(requires_http_opt_in(decoded.as_str()));
        assert!(parse_invite(decoded.as_str(), now, true).is_ok());
        assert!(!requires_http_opt_in(&bundle.replace("http://", "https://")));
        assert!(!requires_http_opt_in(&bundle.replace("hub.example", "localhost")));
    }

    #[test]
    fn identity_roundtrip_preserves_http_opt_in_policy() {
        let identity = Identity {
            hub: "http://124.223.95.142:8787/".into(),
            invitation_id: Uuid::new_v4(),
            token: URL_SAFE_NO_PAD.encode([3; 32]),
            device_id: Some(format!("node-{}", Uuid::new_v4())),
            verification_code: None,
            allow_insecure_http: true,
            scoped_storage: false,
        };
        let encoded = serde_json::to_string(&identity).unwrap();
        let decoded: Identity = serde_json::from_str(&encoded).unwrap();
        assert!(allows_http(&decoded));
        assert!(hub_origin_with_policy(&decoded.hub, allows_http(&decoded)).is_ok());
        assert_eq!(decoded.storage_partition(), identity.device_id.clone());
        assert_eq!(decoded.epoch(), identity.epoch());
        let mut replacement = decoded.clone();
        replacement.scoped_storage = true;
        replacement.token = URL_SAFE_NO_PAD.encode([4; 32]);
        assert_ne!(replacement.epoch(), identity.epoch());
        assert_eq!(replacement.storage_partition(), replacement.epoch());
    }

    #[test]
    fn normalizes_json_deep_link_and_encoded_bundle() {
        let json = r#"{"version":2,"hub":"https://hub.example"}"#;
        let encoded = URL_SAFE_NO_PAD.encode(json);
        let deep_link = format!("  shiloh://enroll?bundle={encoded}\n");
        assert_eq!(normalize_input(&format!("\u{feff}  {json}  ")).unwrap().as_str(), json);
        assert_eq!(normalize_input(&deep_link).unwrap().as_str(), json);
        assert_eq!(normalize_input(&format!("\n{encoded}\n")).unwrap().as_str(), json);
        assert_eq!(normalize_input("   ").unwrap_err(), "enroll-invite-format");
        assert_eq!(normalize_input("not-valid-base64!!!").unwrap_err(), "enroll-invite-format");
    }

    #[test]
    fn private_vault_roundtrip_and_remove() {
        let dir = std::env::temp_dir().join(format!("shiloh-vault-{}", Uuid::new_v4()));
        let file = dir.join("vault").join("device-v2.json");
        assert!(read_private_vault(&file).unwrap().is_none());
        let identity = Identity {
            hub: "https://hub.example/".into(),
            invitation_id: Uuid::new_v4(),
            token: URL_SAFE_NO_PAD.encode([9; 32]),
            device_id: Some(format!("node-{}", Uuid::new_v4())),
            verification_code: None,
            allow_insecure_http: false,
            scoped_storage: true,
        };
        let encoded = serde_json::to_string(&identity).unwrap();
        write_private_vault(&file, &encoded).unwrap();
        let loaded = read_private_vault(&file).unwrap().unwrap();
        let parsed = parse_stored_identity(loaded.as_str()).unwrap();
        assert_eq!(parsed.device_id, identity.device_id);
        remove_private_vault(&file).unwrap();
        assert!(read_private_vault(&file).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_identity_without_optional_fields_and_future_fields_load_cleanly() {
        let id = Uuid::new_v4();
        let dev = format!("node-{}", Uuid::new_v4());
        let token = URL_SAFE_NO_PAD.encode([5; 32]);
        let v01 = serde_json::json!({
            "hub": "https://hub.example/",
            "invitationId": id,
            "token": token,
            "deviceId": dev,
            "verificationCode": "123456"
        })
        .to_string();
        let parsed = parse_stored_identity(&v01).unwrap();
        assert_eq!(parsed.device_id.as_deref(), Some(dev.as_str()));
        assert!(!parsed.allow_insecure_http);
        assert!(!parsed.scoped_storage);
        assert_eq!(parsed.storage_partition().as_deref(), Some(dev.as_str()));

        let future = serde_json::json!({
            "hub": "https://hub.example/",
            "invitationId": id,
            "token": token,
            "deviceId": dev,
            "allowInsecureHttp": false,
            "scopedStorage": true,
            "futureVersionField": "kept-forward-compatible"
        })
        .to_string();
        let parsed_future = parse_stored_identity(&future).unwrap();
        assert_eq!(parsed_future.device_id.as_deref(), Some(dev.as_str()));
        assert!(parsed_future.scoped_storage);
        assert_eq!(parsed_future.storage_partition(), parsed_future.epoch());

        assert_eq!(parse_stored_identity("{not-json").err().as_deref(), Some("enroll-identity-invalid"));
    }

    #[test]
    fn macos_vault_migration_distinguishes_absent_locked_and_corrupt_entries() {
        let dir = std::env::temp_dir().join(format!("shiloh-migrate-{}", Uuid::new_v4()));
        let file = dir.join("vault").join("device-v2.json");
        let identity = Identity {
            hub: "https://hub.example/".into(),
            invitation_id: Uuid::new_v4(),
            token: URL_SAFE_NO_PAD.encode([8; 32]),
            device_id: Some(format!("node-{}", Uuid::new_v4())),
            verification_code: None,
            allow_insecure_http: false,
            scoped_storage: true,
        };
        let encoded = serde_json::to_string(&identity).unwrap();

        // Missing vault + NoEntry -> Ok(None)
        assert!(load_from_vault_or_legacy(
            Some(&file),
            || Err(LegacyReadError::NoEntry),
        )
        .unwrap()
        .is_none());

        // Missing vault + ACL/locked Keychain -> explicit error instead of silent Ok(None)
        assert_eq!(
            load_from_vault_or_legacy(
                Some(&file),
                || Err(LegacyReadError::LockedOrDenied),
            )
            .err()
            .as_deref(),
            Some("enroll-vault-legacy-locked")
        );

        // Missing vault + readable legacy entry copies the identity to the private file.
        let migrated = load_from_vault_or_legacy(
            Some(&file),
            || Ok(Zeroizing::new(encoded.clone())),
        )
        .unwrap()
        .unwrap();
        assert_eq!(migrated.device_id, identity.device_id);
        assert!(file.is_file());

        // Existing vault file wins without touching legacy Keychain
        let from_file = load_from_vault_or_legacy(
            Some(&file),
            || panic!("must not touch legacy keychain when vault file exists"),
        )
        .unwrap()
        .unwrap();
        assert_eq!(from_file.device_id, identity.device_id);

        // Corrupt vault file fails with enroll-identity-invalid and preserves the file on disk
        std::fs::write(&file, "{corrupt").unwrap();
        assert_eq!(
            load_from_vault_or_legacy(
                Some(&file),
                || panic!("must not fall back when vault file exists"),
            )
            .err()
            .as_deref(),
            Some("enroll-identity-invalid")
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{corrupt");

        write_private_vault(&file, UNPAIRED_VAULT).unwrap();
        assert!(load_from_vault_or_legacy(Some(&file), || panic!("must not restore an unpaired device"))
            .unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
