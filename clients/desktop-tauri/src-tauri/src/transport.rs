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
    enrollment::{self, Enrollment, Identity, Phase},
    jobs::Jobs,
    now_ms,
    protocol::{Capability, DeviceProtocolV2Frame as Frame, JobCapability, RiskTier, DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES},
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
        // Serialize the read with enrollment so a freshly written credential is observed.
        let current = {
            let _guard = enrollment.gate.lock().await;
            tokio::task::spawn_blocking(enrollment::load).await
        };
        match current {
            Ok(Ok(Some(identity))) if identity.device_id.is_some() => {
                supervise_identity(&app, &enrollment, &data_dir, &identity).await;
            }
            Ok(Ok(_)) => {
                if enrollment.phase() != Phase::Error {
                    enrollment.set(&app, Phase::Unenrolled, None, false);
                }
            }
            _ => {
                enrollment.set(&app, Phase::Error, None, false);
                tokio::select! {
                    _ = enrollment.changed.notified() => {}
                    _ = time::sleep(Duration::from_secs(5)) => {}
                }
                continue;
            }
        }
        enrollment.changed.notified().await;
    }
}

async fn supervise_identity(app: &AppHandle, enrollment: &Enrollment, data_dir: &Path, identity: &Identity) {
    let Some(device_id) = &identity.device_id else { return };
    let mut runtime = None;
    let mut attempts = 0;
    loop {
        match enrollment::check_status(&enrollment.client, identity).await {
            Ok(Phase::Pending) => {
                enrollment.set(app, Phase::Pending, Some(identity), false);
                time::sleep(Duration::from_secs(3)).await;
                continue;
            }
            Ok(Phase::Approved) => {
                enrollment.set(app, Phase::Approved, Some(identity), false);
            }
            Ok(phase) => {
                enrollment.set(app, phase, Some(identity), false);
                return;
            }
            Err(_) => {
                enrollment.set(app, Phase::Error, Some(identity), false);
                time::sleep(backoff(attempts)).await;
                attempts = (attempts + 1).min(8);
                continue;
            }
        }
        if runtime.is_none() {
            let device_dir = data_dir.join("devices").join(device_id);
            let opened = tokio::task::spawn_blocking(move || {
                std::fs::create_dir_all(&device_dir).map_err(|_| "Could not create device storage".to_string())?;
                Jobs::open(&device_dir)
            })
            .await;
            if let Ok(Ok(jobs)) = opened {
                runtime = Some(Dispatch::new(jobs));
            } else {
                enrollment.set(app, Phase::Error, Some(identity), false);
                time::sleep(backoff(attempts)).await;
                attempts = (attempts + 1).min(8);
                continue;
            }
        }
        if let Some(dispatch) = runtime.as_mut() {
            let started = Instant::now();
            let _ = connect(app, enrollment, identity, dispatch).await;
            enrollment.set(app, Phase::Approved, Some(identity), false);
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
        }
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
    identity: &Identity,
    dispatch: &mut Dispatch,
) -> Result<(), ()> {
    let mut url = enrollment::endpoint(&identity.hub, "/ws/devices/v2").map_err(|_| ())?;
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
    enrollment.set(app, Phase::Approved, Some(identity), true);
    exchange(&mut socket, dispatch, &negotiated).await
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
) -> Result<(), ()> {
    let mut heartbeat = time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
    let mut retry = time::interval(RECEIPT_RETRY);
    retry.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
    let mut last_heartbeat = Instant::now();
    let mut awaiting_ack = HashSet::<ReceiptKey>::new();
    let mut streams_sent = 0;
    let receipts_enabled = negotiated.contains_key("task.receipt");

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
                                dispatch.submit(frame.clone())?;
                            }
                            ref frame @ Frame::Cancel { ref job_capability, ref job_risk_tier, expires_at, .. }
                                if expires_at > now_ms()
                                    && negotiated.get("cli.cancel") == Some(&RiskTier::L2ConfirmRequired)
                                    && negotiated.get(cap_name(job_capability)) == Some(job_risk_tier) => {
                                dispatch.submit(frame.clone())?;
                            }
                            Frame::Job { .. } | Frame::Cancel { .. } => {}
                            _ => return Err(()),
                        }
                    }
                }
            }
            _ = heartbeat.tick() => {
                if last_heartbeat.elapsed() >= HEARTBEAT_DEADLINE {
                    return Err(());
                }
                send(socket, &Frame::Heartbeat { sent_at: now_ms() }).await?;
            }
            _ = retry.tick(), receipts_enabled => {
                transfer_receipt(socket, dispatch, &mut awaiting_ack, &mut streams_sent).await?;
            }
            Some(Frame::Receipt { .. }) = dispatch.output.recv(), receipts_enabled => {
                retry.reset_immediately();
            }
        }
    }
}

async fn transfer_receipt(
    socket: &mut Socket,
    dispatch: &mut Dispatch,
    awaiting_ack: &mut HashSet<ReceiptKey>,
    streams_sent: &mut usize,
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
    let Frame::Receipt { execution_id, lease_generation, .. } = receipt else {
        return Err(());
    };
    let key = (execution_id.clone(), *lease_generation);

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
    let Ok(pending_stream) = pending_stream else { return Ok(()) };
    if !pending_stream.is_empty() {
        if *streams_sent >= MAX_STREAMS_PER_CONNECTION {
            dispatch.retry_cursor = index;
            return Err(());
        }
        *streams_sent += 1;
    }

    time::timeout(RECEIPT_TRANSFER_TIMEOUT, async {
        for fragment in &pending_stream {
            match fragment {
                Frame::Stream { execution_id, lease_generation, .. }
                    if execution_id == &key.0 && *lease_generation == key.1 => {
                    send(socket, fragment).await?;
                }
                _ => return Err(()),
            }
        }
        send(socket, receipt).await
    }).await.map_err(|_| ())??;
    awaiting_ack.insert(key);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
