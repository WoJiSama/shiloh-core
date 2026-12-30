use std::{sync::Mutex, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::{
    enrollment::{self, Enrollment},
    protocol::DeviceProtocolV2Frame as Frame,
};

pub(crate) const CAPABILITY: &str = "desktop.pet.v1";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PetSignal {
    pub revision: u64,
    pub state: String,
    pub reason: String,
    #[serde(skip)]
    pub challenge: Option<String>,
    pub run_id: Option<String>,
    pub step_id: Option<String>,
    pub title: Option<String>,
}

#[derive(Clone, Default, Serialize)]
pub(crate) struct PetStatus {
    enabled: bool,
    signal: Option<PetSignal>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PetReply {
    pub ok: bool,
    pub message: String,
    pub run_id: Option<String>,
}

pub(crate) struct Request {
    pub id: String,
    pub frame: Frame,
    pub reply: oneshot::Sender<PetReply>,
}

#[derive(Default)]
struct Link {
    session: Option<Uuid>,
    sender: Option<mpsc::Sender<Request>>,
    status: PetStatus,
    revision: Option<u64>,
}

#[derive(Default)]
pub(crate) struct PetLink(Mutex<Link>);

pub(crate) fn attach(app: &AppHandle) -> mpsc::Receiver<Request> {
    let (sender, receiver) = mpsc::channel(8);
    let state = app.state::<PetLink>();
    if let Ok(mut link) = state.0.lock() {
        link.session = Some(Uuid::new_v4());
        link.sender = Some(sender);
        link.status = PetStatus::default();
        link.revision = None;
        publish(app, &link.status);
    }
    receiver
}

pub(crate) fn detach(app: &AppHandle) {
    let state = app.state::<PetLink>();
    if let Ok(mut link) = state.0.lock() {
        if link.session.is_some() {
            *link = Link::default();
            publish(app, &link.status);
        }
    };
}

pub(crate) fn can_send(app: &AppHandle, frame: &Frame) -> bool {
    let state = app.state::<PetLink>();
    let Ok(link) = state.0.lock() else { return false };
    if !link.status.enabled { return false; }
    let Frame::PetAction { action, run_id, step_id, challenge, .. } = frame else { return false };
    if !matches!(action.as_str(), "approve" | "reject" | "add_round") { return true; }
    link.status.signal.as_ref().is_some_and(|current| {
        current.run_id.as_ref() == run_id.as_ref()
            && current.step_id.as_ref() == step_id.as_ref()
            && current.challenge.as_ref() == challenge.as_ref()
    })
}

pub(crate) fn update(app: &AppHandle, enabled: bool, signal: PetSignal) {
    let state = app.state::<PetLink>();
    if let Ok(mut link) = state.0.lock() {
        if link.session.is_some() && link.revision.is_none_or(|old| signal.revision > old) {
            link.revision = Some(signal.revision);
            link.status = PetStatus { enabled, signal: enabled.then_some(signal) };
            publish(app, &link.status);
        }
    };
}

fn publish(app: &AppHandle, status: &PetStatus) {
    let _ = app.emit_to("pet", "pet-status", status.clone());
    let _ = app.emit_to("commander", "pet-status", status.clone());
}

#[tauri::command]
pub(crate) fn pet_status(state: State<'_, PetLink>) -> PetStatus {
    state.0.lock().map(|link| link.status.clone()).unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PetCommand {
    action: String,
    revision: Option<u64>,
    message: Option<String>,
    target: Option<String>,
    drop_id: Option<String>,
    screenshot_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn pet_action(app: AppHandle, command: PetCommand) -> Result<PetReply, String> {
    let enrollment = app.state::<Enrollment>();
    let epoch = enrollment.active_epoch().ok_or("pet-offline")?;
    let link = app.state::<PetLink>();
    let (session, sender, signal) = {
        let state = link.0.lock().map_err(|_| "pet-offline")?;
        if !state.status.enabled { return Err("pet-offline".into()); }
        (state.session.ok_or("pet-offline")?, state.sender.clone().ok_or("pet-offline")?, state.status.signal.clone())
    };
    let PetCommand { action, revision, message, target, drop_id, screenshot_id } = command;
    if !["approve", "reject", "add_round", "status", "chat", "workflow", "device", "draft"].contains(&action.as_str())
        || message.as_ref().is_some_and(|value| value.trim().is_empty() || value.encode_utf16().count() > 3200 || value.contains('\0'))
        || target.as_ref().is_some_and(|value| value.is_empty() || value.len() > 128 || !value.as_bytes()[0].is_ascii_alphanumeric() || !value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte)))
    {
        return Err("pet-invalid".into());
    }
    let context = if let Some(revision) = revision {
        Some(signal.filter(|signal| revision == signal.revision).ok_or("pet-stale")?)
    } else { None };
    let privileged = matches!(action.as_str(), "approve" | "reject" | "add_round");
    if privileged {
        let active = context.as_ref().ok_or("pet-stale")?;
        let reason = if action == "add_round" { "loop" } else { "approval" };
        if active.reason != reason || active.run_id.is_none() || active.step_id.is_none() || active.challenge.is_none() {
            return Err("pet-stale".into());
        }
    }
    let attachment = match (drop_id, screenshot_id) {
        (None, None) => None,
        (Some(id), None) if matches!(action.as_str(), "chat" | "draft") => Some(crate::companion::take_drop(&app, &id, &epoch)?),
        (None, Some(id)) if action == "chat" => Some(crate::screen::take_preview(&app, &id, &epoch)?),
        _ => return Err("pet-invalid".into()),
    };
    let attachment_id = if let Some((name, bytes)) = attachment {
        if action == "draft" && (bytes.len() > 8192 || std::str::from_utf8(&bytes).ok().is_none_or(|text| text.contains('\0'))) {
            return Err("pet-invalid".into());
        }
        Some(upload(&app, &epoch, &name, &bytes, &action).await?)
    } else { None };
    {
        let state = link.0.lock().map_err(|_| "pet-offline")?;
        if state.session != Some(session) || !state.status.enabled || enrollment.active_epoch().as_deref() != Some(epoch.as_str()) {
            return Err("pet-offline".into());
        }
    }
    let id = Uuid::new_v4().to_string();
    let (reply, receive) = oneshot::channel();
    let run_id = context.as_ref().and_then(|signal| signal.run_id.clone());
    let step_id = context.as_ref().and_then(|signal| signal.step_id.clone());
    let challenge = if privileged { context.and_then(|signal| signal.challenge) } else { None };
    sender.try_send(Request {
        id: id.clone(),
        frame: Frame::PetAction {
            request_id: id, action, run_id, step_id, challenge, message, target, attachment_id,
        },
        reply,
    }).map_err(|_| "pet-unavailable")?;
    tokio::time::timeout(Duration::from_secs(15), receive).await.map_err(|_| "pet-timeout")?.map_err(|_| "pet-offline".into())
}

async fn upload(app: &AppHandle, epoch: &str, name: &str, bytes: &[u8], purpose: &str) -> Result<String, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Uploaded { attachment_id: String }

    let enrollment = app.state::<Enrollment>();
    let identity = {
        let _guard = enrollment.gate.lock().await;
        if !enrollment.snapshot().connected || enrollment.active_epoch().as_deref() != Some(epoch) { return Err("pet-offline".into()); }
        let identity = tokio::task::spawn_blocking(enrollment::load).await.map_err(|_| "pet-offline")??.ok_or("pet-offline")?;
        if identity.epoch().as_deref() != Some(epoch) { return Err("pet-offline".into()); }
        identity
    };
    let url = enrollment::endpoint_for(&identity.hub, "/device/v2/pet/attachments", enrollment::allows_http(&identity))?;
    let mut response = enrollment.client.post(url)
        .timeout(Duration::from_secs(25))
        .bearer_auth(&identity.token)
        .json(&serde_json::json!({
            "deviceId": identity.device_id.as_ref().ok_or("pet-offline")?,
            "filename": name,
            "contentBase64": STANDARD.encode(bytes),
            "purpose": purpose,
        }))
        .send().await.map_err(|_| "pet-upload-failed")?
        .error_for_status().map_err(|_| "pet-upload-failed")?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "pet-upload-failed")? {
        if body.len() + chunk.len() > 1024 { return Err("pet-upload-failed".into()); }
        body.extend_from_slice(&chunk);
    }
    let response: Uploaded = serde_json::from_slice(&body).map_err(|_| "pet-upload-failed")?;
    if response.attachment_id.is_empty() || response.attachment_id.len() > 128 { return Err("pet-upload-failed".into()); }
    Ok(response.attachment_id)
}
