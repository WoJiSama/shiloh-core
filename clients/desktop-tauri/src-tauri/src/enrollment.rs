use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use keyring::Entry;
use rand::{rngs::OsRng, RngCore};
use reqwest::Client;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use url::{Host, Url};
use uuid::Uuid;
use zeroize::{ZeroizeOnDrop, Zeroizing};

const KEYRING_SERVICE: &str = "app.shiloh.desktop";
const KEYRING_ACCOUNT: &str = "device-v2";
pub const MAX_BUNDLE_BYTES: usize = 4096;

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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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

pub struct Enrollment {
    pub client: Client,
    pub changed: Notify,
    pub gate: AsyncMutex<()>,
    status: Mutex<DesktopState>,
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
            changed: Notify::new(),
            gate: AsyncMutex::new(()),
            status: Mutex::new(DesktopState {
                connected: false,
                phase: Phase::Unenrolled,
                device_id: None,
                enrollment_epoch: None,
                verification_code: None,
                last_error: None,
            }),
        })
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
            last_error: None,
        };
        *self.status() = state.clone();
        let _ = app.emit("desktop-state", state);
    }
}

fn keyring() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .map_err(|_| "Could not open the system credential vault".into())
}

pub fn load() -> Result<Option<Identity>, String> {
    let raw = match keyring()?.get_password() {
        Ok(raw) => Zeroizing::new(raw),
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(_) => return Err("Could not read the system credential vault".into()),
    };
    let identity: Identity =
        serde_json::from_str(raw.as_str()).map_err(|_| "Invalid stored device identity")?;
    hub_origin_with_policy(&identity.hub, allows_http(&identity))?;
    if !is_token(&identity.token)
        || identity.device_id.as_ref().is_some_and(|id| !valid_device_id(id))
    {
        return Err("Invalid stored device identity".into());
    }
    Ok(Some(identity))
}

fn store(identity: &Identity) -> Result<(), String> {
    let raw = Zeroizing::new(
        serde_json::to_string(identity).map_err(|_| "Could not encode device identity")?,
    );
    keyring()?
        .set_password(raw.as_str())
        .map_err(|_| "Could not save the device identity in the system credential vault".into())
}

pub fn delete_stored() -> Result<(), String> {
    match keyring()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("Could not remove the device identity from the system credential vault".into()),
    }
}

pub async fn unpair(app: &AppHandle) -> Result<(), String> {
    let enrollment = app.state::<Enrollment>();
    let _guard = enrollment.gate.lock().await;
    tokio::task::spawn_blocking(delete_stored)
        .await
        .map_err(|_| "Could not remove the device identity")??;
    enrollment.set(app, Phase::Unenrolled, None, false);
    crate::companion::clear_drop(app);
    crate::screen::clear_preview(app);
    app.state::<crate::clipboard_sync::SyncState>().reset().await;
    crate::clipboard::rebaseline(app.clone()).await;
    enrollment.changed.notify_one();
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
    let invalid = || "The invitation must specify a verified HTTPS Hub origin".to_string();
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
    hub_origin_with_policy(hub, allow_http)?.join(path).map_err(|_| "Invalid Hub endpoint".into())
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn endpoint(hub: &str, path: &str) -> Result<Url, String> {
    endpoint_for(hub, path, allow_insecure_http_env())
}

fn parse_invite(bundle: &str, now: u64, allow_http: bool) -> Result<(Invitation, Url), String> {
    if bundle.len() > MAX_BUNDLE_BYTES {
        return Err("The invitation exceeds the size limit".into());
    }
    let invitation: Invitation = serde_json::from_str(bundle).map_err(|_| "Invalid invitation JSON")?;
    let origin = hub_origin_with_policy(&invitation.hub, allow_http)?;
    if invitation.version != 2 || invitation.invitation_id.is_nil() || !is_token(&invitation.secret.0) {
        return Err("Invalid V2 invitation".into());
    }
    if invitation.expires_at <= now || invitation.expires_at > 9_007_199_254_740_991 {
        return Err("The invitation has expired or has an invalid expiration".into());
    }
    Ok((invitation, origin))
}

pub fn decode_link(raw: &str) -> Result<Zeroizing<String>, String> {
    let invalid = || "Invalid Shiloh enrollment link".to_string();
    let encoded = raw.strip_prefix("shiloh://enroll?bundle=").ok_or_else(invalid)?;
    decode_bundle(encoded)
}

pub fn decode_bundle(encoded: &str) -> Result<Zeroizing<String>, String> {
    let invalid = || "Invalid encoded Shiloh invitation".to_string();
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
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Invalid invitation JSON".into());
    }
    if trimmed.starts_with('{') {
        if trimmed.len() > MAX_BUNDLE_BYTES {
            return Err("The invitation exceeds the size limit".into());
        }
        return Ok(Zeroizing::new(trimmed.to_owned()));
    }
    if trimmed.starts_with("shiloh://") {
        return decode_link(trimmed);
    }
    decode_bundle(trimmed)
}

async fn response_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, String> {
    let mut response = response.error_for_status().map_err(|_| "The Hub rejected the request")?;
    let mut output = Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| "Could not read the Hub response")? {
        if chunk.len() > 8192 - output.len() {
            return Err("The Hub response exceeds the size limit".into());
        }
        output.extend_from_slice(&chunk);
    }
    serde_json::from_slice(output.as_slice()).map_err(|_| "Invalid Hub response".into())
}

pub async fn check_status(client: &Client, identity: &Identity) -> Result<Phase, String> {
    let url = endpoint_for(&identity.hub, "/device/v2/enrollment-status", allows_http(identity))?;
    let response = client
        .post(url)
        .bearer_auth(&identity.token)
        .json(&serde_json::json!({ "deviceId": identity.device_id }))
        .send()
        .await
        .map_err(|_| "Could not reach the Hub")?;
    if matches!(response.status(), reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN) {
        return Ok(Phase::Revoked);
    }
    let reply: StatusResponse = response_json(response).await?;
    match reply.status {
        Phase::Pending | Phase::Approved | Phase::Denied | Phase::Expired | Phase::Revoked => Ok(reply.status),
        _ => Err("Invalid Hub enrollment status".into()),
    }
}

pub async fn enroll_bundle(app: &AppHandle, bundle: &str) -> Result<(), String> {
    enroll_bundle_with_options(app, bundle, allow_insecure_http_env()).await
}

pub async fn enroll_bundle_with_options(app: &AppHandle, bundle: &str, allow_http: bool) -> Result<(), String> {
    let enrollment = app.state::<Enrollment>();
    let _guard = enrollment.gate.lock().await;
    let (invitation, origin) = parse_invite(bundle, crate::now_ms(), allow_http)?;
    let prior = tokio::task::spawn_blocking(load)
        .await
        .map_err(|_| "Could not read the device identity")??;
    if prior.as_ref().is_some_and(|identity| identity.device_id.is_some())
        && !matches!(enrollment.phase(), Phase::Denied | Phase::Expired | Phase::Revoked)
    {
        return Err("This desktop already has an active device enrollment".into());
    }

    enrollment.set(app, Phase::Enrolling, None, false);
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
    enrollment.set(app, Phase::Pending, Some(&identity), false);
    enrollment.changed.notify_one();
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
            OsRng.try_fill_bytes(&mut bytes[..]).map_err(|_| "Could not generate a device token")?;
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
            name: "Shiloh Desktop",
        })
        .send()
        .await
        .map_err(|_| "Could not reach the Hub")?;
    let reply: ClaimResponse = response_json(response).await?;
    if !matches!(reply.status, Phase::Pending | Phase::Approved)
        || !valid_device_id(&reply.device_id)
        || reply.verification_code.len() != 6
        || !reply.verification_code.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("Invalid Hub enrollment response".into());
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
    .map_err(|_| "Could not save device identity")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protects_transport_origin() {
        for url in [
            "http://example.org", "https://user@example.org", "https://example.org/foo",
            "https://example.org/?secret=yes", "https://example.org/#secret", "https://example.org\\foo",
        ] {
            assert!(hub_origin(url).is_err(), "{url}");
        }
        assert!(hub_origin("https://example.org:9443").is_ok());
        assert_eq!(hub_origin("http://localhost:8000").unwrap().as_str(), "http://127.0.0.1:8000/");
        assert!(hub_origin("http://[::1]:8000").is_ok());
        assert!(hub_origin_with_policy("http://124.223.95.142:8787", false).is_err());
        assert!(hub_origin_with_policy("http://124.223.95.142:8787", true).is_ok());
    }

    #[test]
    fn enrollment_link_decodes_exactly_one_bounded_bundle() {
        let bundle = "{\"version\":2}";
        let raw = format!("shiloh://enroll?bundle={}", URL_SAFE_NO_PAD.encode(bundle));
        assert_eq!(decode_link(&raw).unwrap().as_str(), bundle);
        assert!(decode_link(&(raw + "&extra=1")).is_err());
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
        assert!(parse_invite(&bundle.to_string(), 1000, false).is_err());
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
        assert_eq!(normalize_input(&format!("  {json}  ")).unwrap().as_str(), json);
        assert_eq!(normalize_input(&deep_link).unwrap().as_str(), json);
        assert_eq!(normalize_input(&format!("\n{encoded}\n")).unwrap().as_str(), json);
        assert!(normalize_input("   ").is_err());
        assert!(normalize_input("not-valid-base64!!!").is_err());
    }
}
