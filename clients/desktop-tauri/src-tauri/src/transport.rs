use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use tauri::{AppHandle, Manager};
use tokio::{
    net::TcpStream,
    sync::{mpsc, Semaphore},
    task::JoinSet,
    time::{self, Instant},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

use crate::{
    enrollment::{self, Enrollment, EnrollmentGeneration, Identity, Phase},
    jobs::{Jobs, LiveTurn},
    now_ms, pet_link,
    protocol::{Capability, DeviceProtocolV2Frame as Frame, JobCapability, NotificationIndicator, Opened, RiskTier, DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES},
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type ReceiptKey = (String, u64);

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const HEARTBEAT: Duration = Duration::from_secs(10);
const HEARTBEAT_DEADLINE: Duration = Duration::from_secs(45);
const MAX_STREAMS_PER_CONNECTION: usize = 240;
const MAX_AWAITING_ACK: usize = 256;
const RECEIPT_RETRY: Duration = Duration::from_secs(3);
const RECEIPT_TRANSFER_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_JOBS: usize = 8;
const MAX_CANCELLATIONS: usize = 8;
const OUTBOUND_BUFFER: usize = 16;

pub async fn supervise(app: AppHandle, data_dir: PathBuf) {
    let enrollment = app.state::<Enrollment>();
    loop {
        // Snapshot the generation and its credentials under the vault gate.
        let (generation, current) = {
            let _guard = enrollment.gate.lock().await;
            let generation = enrollment.generation();
            let current = tokio::task::spawn_blocking(enrollment::load)
                .await
                .map_err(|_| "enroll-vault-unavailable".to_string())
                .and_then(|result| result);
            (generation, current)
        };
        match current {
            Ok(Some(identity)) if identity.device_id.is_some() => {
                tokio::select! {
                    biased;
                    _ = generation.cancelled.cancelled() => continue,
                    _ = supervise_identity(&app, &enrollment, &generation, &data_dir, &identity) => {}
                }
            }
            Ok(_) => {
                enrollment.with_generation(&generation, || {
                    if enrollment.phase() != Phase::Error {
                        enrollment.set(&app, Phase::Unenrolled, None, false);
                    }
                });
            }
            Err(error) => {
                enrollment.with_generation(&generation, || {
                    enrollment.set_with_error(&app, Phase::Error, None, false, Some(error));
                });
                tokio::select! {
                    _ = generation.cancelled.cancelled() => {}
                    _ = time::sleep(Duration::from_secs(5)) => {}
                }
                continue;
            }
        }
        generation.cancelled.cancelled().await;
    }
}

async fn supervise_identity(
    app: &AppHandle,
    enrollment: &Enrollment,
    generation: &EnrollmentGeneration,
    data_dir: &Path,
    identity: &Identity,
) {
    let Some(partition) = identity.storage_partition() else { return };
    let mut runtime = None;
    let mut attempts = 0;
    let set_status = |phase, error| enrollment.with_generation(generation, || {
        enrollment.set_with_error(app, phase, Some(identity), false, error);
    }).is_some();
    loop {
        match enrollment::check_status(&enrollment.client, identity).await {
            Ok(Phase::Pending) => {
                if !set_status(Phase::Pending, None) { return; }
                time::sleep(Duration::from_secs(3)).await;
                continue;
            }
            Ok(Phase::Approved) => {
                if !set_status(Phase::Approved, None) { return; }
            }
            Ok(phase) => {
                set_status(phase, None);
                return;
            }
            Err(error) => {
                if !set_status(Phase::Error, Some(error)) { return; }
                time::sleep(backoff(attempts)).await;
                attempts = (attempts + 1).min(8);
                continue;
            }
        }
        if runtime.is_none() {
            let device_dir = data_dir.join("devices").join(&partition);
            let opened = tokio::task::spawn_blocking(move || {
                std::fs::create_dir_all(&device_dir).map_err(|_| "Could not create device storage".to_string())?;
                Jobs::open(&device_dir)
            }).await;
            if let Ok(Ok(jobs)) = opened {
                runtime = Some(Dispatch::new(jobs));
            } else {
                if !set_status(Phase::Error, Some("enroll-vault-unavailable".into())) { return; }
                time::sleep(backoff(attempts)).await;
                attempts = (attempts + 1).min(8);
                continue;
            }
        }
        if let Some(dispatch) = runtime.as_mut() {
            let started = Instant::now();
            let _ = connect(app, enrollment, generation, identity, dispatch).await;
            if enrollment.with_generation(generation, || {
                pet_link::detach(app);
                enrollment.set(app, Phase::Approved, Some(identity), false);
            }).is_none() { return; }
            show_indicator(app, generation, NotificationIndicator::Quiet);
            for turn in dispatch.live.values() { turn.disconnected(); }
            if started.elapsed() >= HEARTBEAT_DEADLINE {
                attempts = 0;
            }
            dispatch.discard_disconnected_output(backoff(attempts)).await;
            attempts = (attempts + 1).min(8);
        }
    }
}

fn backoff(attempts: u32) -> Duration {
    let upper = (500_u64 << attempts.min(8)).min(30_000);
    Duration::from_millis(rand::thread_rng().gen_range(upper / 2..=upper))
}

struct Dispatch {
    jobs: Arc<Jobs>,
    job_slots: Arc<Semaphore>,
    cancellation_slots: Arc<Semaphore>,
    sender: mpsc::Sender<Frame>,
    output: mpsc::Receiver<Frame>,
    retry_cursor: usize,
    tasks: JoinSet<()>,
    live: HashMap<String,Arc<LiveTurn>>,
}

impl Dispatch {
    fn new(jobs: Jobs) -> Self {
        let (sender, output) = mpsc::channel(OUTBOUND_BUFFER);
        Self {
            jobs: Arc::new(jobs),
            job_slots: Arc::new(Semaphore::new(MAX_JOBS)),
            cancellation_slots: Arc::new(Semaphore::new(MAX_CANCELLATIONS)),
            sender,
            output,
            retry_cursor: 0,
            tasks: JoinSet::new(),
            live: HashMap::new(),
        }
    }

    fn offer(&mut self, frame: Frame, client: reqwest::Client, identity: Identity) -> Result<(), ()> {
        let Frame::CliTurnOffer {execution_id,lease_generation,expires_at,..} = &frame else { return Err(()) };
        while self.tasks.try_join_next().is_some() {}
        self.live.retain(|_,turn| Arc::strong_count(turn) > 1);
        if self.live.contains_key(execution_id) { return Ok(()); }
        let permit = self.job_slots.clone().try_acquire_owned().map_err(|_| ())?;
        let turn = Arc::new(LiveTurn::new(*lease_generation,*expires_at));
        self.live.insert(execution_id.clone(),turn.clone());
        let jobs = self.jobs.clone();
        let output = self.sender.clone();
        self.tasks.spawn(async move {
            let _permit = permit;
            let _ = jobs.handle_turn(frame,&client,&identity,&turn,output).await;
        });
        Ok(())
    }

    fn turn(&self, id: &str, generation: u64) -> Option<&LiveTurn> {
        self.live.get(id).filter(|turn| turn.generation == generation && turn.expiry > now_ms()).map(|turn| turn.as_ref())
    }

    fn open_ide(&mut self, workspace_id: String, profile_id: String) {
        while self.tasks.try_join_next().is_some() {}
        let Ok(permit) = self.job_slots.clone().try_acquire_owned() else { return };
        let jobs = self.jobs.clone();
        let output = self.sender.clone();
        self.tasks.spawn(async move {
            let _permit = permit;
            let opened = if jobs.open_ide(&workspace_id,&profile_id).await { Opened::Yes } else { Opened::No };
            let _ = output.try_send(Frame::WorkspaceOpenIdeAck {workspace_id,profile_id,opened});
        });
    }

    fn submit(&mut self, frame: Frame) -> Result<(), ()> {
        while self.tasks.try_join_next().is_some() {}
        let slots = if matches!(frame, Frame::Cancel { .. }) {
            &self.cancellation_slots
        } else {
            &self.job_slots
        };
        let permit = slots.clone().try_acquire_owned().map_err(|_| ())?;
        let jobs = self.jobs.clone();
        let sender = self.sender.clone();
        // Jobs survive reconnects. Their terminal receipts are read from the ledger
        // even if a disconnect interrupts the immediate output.
        self.tasks.spawn(async move {
            let _permit = permit;
            let _ = jobs.handle(frame, sender).await;
        });
        Ok(())
    }

    async fn discard_disconnected_output(&mut self, delay: Duration) {
        let deadline = time::sleep(delay);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                biased;
                _ = &mut deadline => return,
                _ = self.output.recv() => {}
            }
        }
    }
}

pub(crate) fn show_indicator(app: &AppHandle, generation: &EnrollmentGeneration, indicator: NotificationIndicator) {
    let generation = generation.clone();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let enrollment = handle.state::<Enrollment>();
        enrollment.with_generation(&generation, || apply_indicator(&handle, indicator));
    });
}

fn apply_indicator(app: &AppHandle, indicator: NotificationIndicator) {
    let Some(tray) = app.tray_by_id("shiloh-desktop") else { return };
    let Some(icon) = app.default_window_icon() else { return };
    let color = match indicator {
        NotificationIndicator::Quiet => None,
        NotificationIndicator::Attention => Some([227,160,28,255]),
        NotificationIndicator::Approval => Some([42,117,231,255]),
    };
    if let Some(color) = color {
        let (width,height) = (icon.width() as usize,icon.height() as usize);
        let mut rgba = icon.rgba().to_vec();
        let radius = width.min(height) / 5;
        if radius == 0 { return; }
        let (cx,cy) = (width-radius,height-radius);
        for y in height-2*radius..height {
            for x in width-2*radius..width {
                if x.abs_diff(cx).pow(2) + y.abs_diff(cy).pow(2) <= radius.pow(2) {
                    let i = (y*width+x)*4;
                    rgba[i..i+4].copy_from_slice(&color);
                }
            }
        }
        let _ = tray.set_icon(Some(tauri::image::Image::new_owned(rgba,icon.width(),icon.height())));
    } else { let _ = tray.set_icon(Some(icon.clone())); }
}

fn advance_notification_revision(current: &mut Option<u64>, revision: u64) -> bool {
    if (*current).is_some_and(|known| revision <= known) { return false; }
    *current = Some(revision);
    true
}

fn cap_name(capability: &JobCapability) -> &'static str {
    match capability {
        JobCapability::DeviceStatus => "device.status",
        JobCapability::SessionIndex => "session.index",
        JobCapability::SessionCollect => "session.collect",
        JobCapability::ArtifactMetadata => "artifact.metadata",
        JobCapability::CliResume => "cli.resume",
    }
}

fn negotiated(offered: &[Capability], welcome: Vec<Capability>) -> Result<HashMap<String, RiskTier>, ()> {
    let mut result = HashMap::new();
    for capability in welcome {
        if !offered.iter().any(|offer| *offer == capability)
            || result.insert(capability.id, capability.risk_tier).is_some()
        {
            return Err(());
        }
    }
    Ok(result)
}

async fn connect(
    app: &AppHandle,
    enrollment: &Enrollment,
    generation: &EnrollmentGeneration,
    identity: &Identity,
    dispatch: &mut Dispatch,
) -> Result<(), ()> {
    let mut url = enrollment::endpoint_for(&identity.hub, "/ws/devices/v2", enrollment::allows_http(identity)).map_err(|_| ())?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme).map_err(|_| ())?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES))
        .max_frame_size(Some(DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES))
        .write_buffer_size(0)
        .max_write_buffer_size(2 * DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES);
    let (mut socket, _) = time::timeout(
        IO_TIMEOUT,
        connect_async_with_config(url.as_str(), Some(config), true),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())?;

    let mut offered = dispatch.jobs.capabilities();
    if offered.iter().any(|capability| capability.id == "cli.turn.v1") {
        offered.push(Capability { id:"cli.subtask.v1".into(),risk_tier:RiskTier::L2ConfirmRequired });
    }
    offered.push(Capability {id:"notification.state.v1".into(),risk_tier:RiskTier::L0Read});
    offered.push(Capability {id:pet_link::CAPABILITY.into(),risk_tier:RiskTier::L2ConfirmRequired});
    offered.push(Capability {id:pet_link::REPLY_CAPABILITY.into(),risk_tier:RiskTier::L0Read});
    if !offered.iter().any(|capability| capability.id == "task.receipt") {
        offered.push(Capability { id: "task.receipt".into(), risk_tier: RiskTier::L0Read });
    }
    send(
        &mut socket,
        &Frame::Hello {
            versions: vec![2],
            device_id: identity.device_id.clone().ok_or(())?,
            token: identity.token.clone(),
            capabilities: offered.clone(),
        },
    ).await?;
    let welcome = time::timeout(IO_TIMEOUT, socket.next()).await.map_err(|_| ())?;
    let Frame::Welcome { version: 2, capabilities } = decode_message(welcome)? else {
        return Err(());
    };
    let negotiated = negotiated(&offered, capabilities)?;
    enrollment.with_generation(generation, || {
        enrollment.set(app, Phase::Approved, Some(identity), true);
    }).ok_or(())?;
    exchange(&mut socket, dispatch, &negotiated, app, enrollment, generation, identity).await
}

async fn send(socket: &mut Socket, frame: &Frame) -> Result<(), ()> {
    let serialized = serde_json::to_string(frame).map_err(|_| ())?;
    if serialized.len() > DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES {
        return Err(());
    }
    time::timeout(IO_TIMEOUT, socket.send(Message::Text(serialized.into())))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

fn decode_message(
    input: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>,
) -> Result<Frame, ()> {
    match input {
        Some(Ok(Message::Text(text))) => Frame::decode(text.as_str()).map_err(|_| ()),
        _ => Err(()),
    }
}

async fn exchange(
    socket: &mut Socket,
    dispatch: &mut Dispatch,
    negotiated: &HashMap<String, RiskTier>,
    app: &AppHandle,
    enrollment: &Enrollment,
    generation: &EnrollmentGeneration,
    identity: &Identity,
) -> Result<(), ()> {
    let mut heartbeat = time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
    let mut retry = time::interval(RECEIPT_RETRY);
    retry.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
    let mut last_heartbeat = Instant::now();
    let mut awaiting_ack = HashSet::<ReceiptKey>::new();
    let mut streams_sent = 0;
    let receipts_enabled = negotiated.contains_key("task.receipt");
    let mut notification_revision = None;
    let pet_enabled = negotiated.get(pet_link::CAPABILITY) == Some(&RiskTier::L2ConfirmRequired);
    let (_idle_sender, mut pet_requests) = mpsc::channel(1);
    if pet_enabled {
        pet_requests = enrollment.with_generation(generation, || pet_link::attach(app)).ok_or(())?;
    }
    let mut pet_replies = HashMap::<String, tokio::sync::oneshot::Sender<pet_link::PetReply>>::new();

    loop {
        tokio::select! {
            input = socket.next() => {
                match input {
                    Some(Ok(Message::Ping(_))) => {
                        // tungstenite queues the matching pong when it reads the ping.
                        time::timeout(IO_TIMEOUT, socket.flush()).await.map_err(|_| ())?.map_err(|_| ())?;
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    message => {
                        match decode_message(message)? {
                            Frame::Heartbeat { .. } => last_heartbeat = Instant::now(),
                            Frame::ReceiptAck { execution_id, lease_generation, .. } if receipts_enabled => {
                                if awaiting_ack.remove(&(execution_id.clone(), lease_generation)) {
                                    let jobs = dispatch.jobs.clone();
                                    tokio::task::spawn_blocking(move || jobs.acknowledge(&execution_id, lease_generation))
                                        .await.map_err(|_| ())?.map_err(|_| ())?;
                                }
                            }
                            ref frame @ Frame::Job { ref capability, expires_at, .. }
                                if receipts_enabled && expires_at > now_ms() && negotiated.contains_key(cap_name(capability)) => {
                                enrollment.with_generation(generation, || dispatch.submit(frame.clone())).ok_or(())??;
                            }
                            ref frame @ Frame::Cancel { ref job_capability, ref job_risk_tier, expires_at, .. }
                                if expires_at > now_ms()
                                    && negotiated.get("cli.cancel") == Some(&RiskTier::L2ConfirmRequired)
                                    && negotiated.get(cap_name(job_capability)) == Some(job_risk_tier) => {
                                enrollment.with_generation(generation, || dispatch.submit(frame.clone())).ok_or(())??;
                            }
                            Frame::Job { .. } | Frame::Cancel { .. } => {}
                            ref frame @ Frame::CliTurnOffer {expires_at,ref child_id,..}
                                if receipts_enabled && expires_at > now_ms() && negotiated.contains_key("cli.turn.v1")
                                    && (child_id.is_none() || negotiated.get("cli.subtask.v1") == Some(&RiskTier::L2ConfirmRequired)) => {
                                enrollment.with_generation(generation, || {
                                    dispatch.offer(frame.clone(), enrollment.client.clone(), (*identity).clone())
                                }).ok_or(())??;
                            }
                            Frame::CliInterrupt {execution_id,lease_generation} if negotiated.contains_key("cli.interrupt.v1") => {
                                if let Some(turn) = dispatch.turn(&execution_id,lease_generation) { turn.stop.notify_one(); }
                            }
                            Frame::CliTurnOffer {..} => {}
                            Frame::WatchStart {execution_id,lease_generation,watch_id,epoch,after_seq} if negotiated.contains_key("session.watch.v1") => {
                                if let Some(turn) = dispatch.turn(&execution_id,lease_generation) { turn.watch(true,watch_id,epoch,after_seq); }
                            }
                            Frame::WatchStop {execution_id,lease_generation,watch_id,epoch} if negotiated.contains_key("session.watch.v1") => {
                                if let Some(turn) = dispatch.turn(&execution_id,lease_generation) { turn.watch(false,watch_id,epoch,0); }
                            }
                            Frame::LiveCredit {execution_id,lease_generation,credits} if negotiated.contains_key("session.live.v1") => {
                                if let Some(turn) = dispatch.turn(&execution_id,lease_generation) {
                                    turn.credit(credits);
                                    turn.catch_up(&execution_id,&dispatch.sender);
                                }
                            }
                            Frame::WorkspaceOpenIde {workspace_id,profile_id} if negotiated.contains_key("workspace.open_ide.v1") => {
                                enrollment.with_generation(generation, || dispatch.open_ide(workspace_id, profile_id)).ok_or(())?;
                            }
                            Frame::PetState {revision,state,reason,run_id,step_id,challenge,title,enabled} if pet_enabled => {
                                enrollment.with_generation(generation, || {
                                    pet_link::update(app, enabled == Some(true), pet_link::PetSignal { revision,state,reason,run_id,step_id,challenge,title });
                                }).ok_or(())?;
                            }
                            Frame::PetReply {request_id,ok,message,run_id,error_code,truncated} if pet_enabled => {
                                if let Some(reply) = pet_replies.remove(&request_id) {
                                    let _ = reply.send(pet_link::PetReply { ok,message,run_id,error_code,truncated });
                                }
                            }
                            Frame::NotificationState {indicator,revision} if negotiated.contains_key("notification.state.v1") => {
                                if advance_notification_revision(&mut notification_revision,revision) {
                                    show_indicator(app, generation, indicator);
                                }
                            }
                            _ => return Err(()),
                        }
                    }
                }
            }
            Some(request) = pet_requests.recv(), if pet_enabled => {
                pet_replies.retain(|_, reply| !reply.is_closed());
                if pet_replies.len() < 8 && !request.reply.is_closed() && pet_link::can_send(app, &request.frame) {
                    send(socket, &request.frame).await?;
                    pet_replies.insert(request.id, request.reply);
                }
            }
            _ = heartbeat.tick() => {
                if last_heartbeat.elapsed() >= HEARTBEAT_DEADLINE {
                    return Err(());
                }
                send(socket, &Frame::Heartbeat { sent_at: now_ms() }).await?;
            }
            _ = retry.tick(), if receipts_enabled && dispatch.output.is_empty() => {
                let interrupt_enabled = negotiated.contains_key("cli.interrupt.v1");
                transfer_receipt(socket, dispatch, &mut awaiting_ack, &mut streams_sent, interrupt_enabled).await?;
            }
            Some(frame) = dispatch.output.recv() => {
                match frame {
                    Frame::Receipt { .. } if receipts_enabled => retry.reset_immediately(),
                    Frame::CliLive {ref execution_id,lease_generation,seq,ref kind,..}
                        if negotiated.contains_key("session.live.v1") &&
                            dispatch.turn(execution_id,lease_generation).is_some_and(|turn| turn.may_send(seq,kind)) => {
                        send(socket,&frame).await?;
                    }
                    Frame::WorkspaceOpenIdeAck {..} if negotiated.contains_key("workspace.open_ide.v1") => send(socket,&frame).await?,
                    _ => {}
                }
            }
        }
    }
}

async fn transfer_receipt(
    socket: &mut Socket,
    dispatch: &mut Dispatch,
    awaiting_ack: &mut HashSet<ReceiptKey>,
    streams_sent: &mut usize,
    interrupt_enabled: bool,
) -> Result<(), ()> {
    let jobs = dispatch.jobs.clone();
    let pending = tokio::task::spawn_blocking(move || jobs.unacknowledged())
        .await.map_err(|_| ())?.map_err(|_| ())?;
    if pending.is_empty() {
        dispatch.retry_cursor = 0;
        return Ok(());
    }
    // Rotate across reconnects so an expired or rejected entry cannot block
    // other receipts. An acknowledged entry is removed by the local ledger.
    let index = dispatch.retry_cursor % pending.len();
    dispatch.retry_cursor = index + 1;
    let receipt = &pending[index];
    let Frame::Receipt { execution_id, lease_generation, status, evidence_sha256, .. } = receipt else {
        return Err(());
    };
    let key = (execution_id.clone(), *lease_generation);
    let interrupted = interrupt_enabled && *status == crate::protocol::ReceiptStatus::Failed &&
        evidence_sha256 == &crate::collection::digest(b"interrupted");
    if awaiting_ack.contains(&key) {
        return send(socket, receipt).await;
    }
    if awaiting_ack.len() >= MAX_AWAITING_ACK {
        dispatch.retry_cursor = index;
        return Err(());
    }

    let jobs = dispatch.jobs.clone();
    let stream_id = execution_id.clone();
    let generation = *lease_generation;
    let pending_stream = tokio::task::spawn_blocking(move || jobs.pending_stream(&stream_id, generation))
        .await.map_err(|_| ())?;
    let Ok((expiry, pending_stream)) = pending_stream else { return Ok(()) };
    if interrupted && expiry > now_ms() {
        send(socket,&Frame::CliInterruptAck {execution_id:execution_id.clone(),lease_generation:*lease_generation}).await?;
    }
    if !pending_stream.is_empty() {
        if *streams_sent >= MAX_STREAMS_PER_CONNECTION {
            dispatch.retry_cursor = index;
            return Err(());
        }
        *streams_sent += 1;
    }

    time::timeout(RECEIPT_TRANSFER_TIMEOUT, async {
        for fragment in &pending_stream {
            if expiry <= now_ms() { return Err(()); }
            match fragment {
                Frame::Stream { execution_id, lease_generation, .. }
                    if execution_id == &key.0 && *lease_generation == key.1 => {
                    send(socket, fragment).await?;
                }
                _ => return Err(()),
            }
        }
        if !pending_stream.is_empty() && expiry <= now_ms() { return Err(()); }
        send(socket, receipt).await
    }).await.map_err(|_| ())??;
    awaiting_ack.insert(key);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_welcome_keeps_user_scope_off_the_wire() {
        let welcome = r#"{"type":"welcome","version":2,"capabilities":[]}"#;
        let scoped = r#"{"type":"welcome","version":2,"capabilities":[],"ownerUserId":"user-1"}"#;
        assert!(matches!(decode_message(Some(Ok(Message::Text(welcome.into())))), Ok(Frame::Welcome { version: 2, .. })));
        assert!(decode_message(Some(Ok(Message::Text(scoped.into())))).is_err());
    }

    #[test]
    fn negotiation_rejects_downgrade_and_duplicates() {
        let offered = [Capability { id: "session.collect".into(), risk_tier: RiskTier::L2ConfirmRequired }];
        assert!(negotiated(&offered, offered.to_vec()).is_ok());
        assert!(negotiated(&offered, vec![offered[0].clone(), offered[0].clone()]).is_err());
        let downgrade = Capability { id: "session.collect".into(), risk_tier: RiskTier::L0Read };
        assert!(negotiated(&offered, vec![downgrade]).is_err());
    }

    #[test]
    fn reconnect_delay_remains_bounded() {
        for attempt in [0, 1, 5, 8, u32::MAX] {
            let duration = backoff(attempt);
            assert!((Duration::from_millis(250)..=Duration::from_secs(30)).contains(&duration));
        }
    }

    #[test]
    fn tray_revision_accepts_zero_then_ignores_replays() {
        let mut revision = None;
        assert!(advance_notification_revision(&mut revision,0));
        assert!(!advance_notification_revision(&mut revision,0));
        assert!(advance_notification_revision(&mut revision,2));
        assert!(!advance_notification_revision(&mut revision,1));
    }
}
