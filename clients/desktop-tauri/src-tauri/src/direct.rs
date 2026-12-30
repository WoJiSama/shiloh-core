use std::{
    collections::HashMap, io, net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf}, sync::{Arc, Mutex}, time::Duration,
};
use futures_util::{stream::FuturesUnordered, StreamExt};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use tokio::{
    fs::{self, File}, io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt, AsyncWriteExt},
    net::{TcpListener, TcpStream}, sync::{Mutex as AsyncMutex, Notify, Semaphore}, task::{JoinHandle, JoinSet},
    time::{timeout, Instant},
};
use tokio_rustls::client::TlsStream;
use uuid::Uuid;

use crate::{
    clipboard, clipboard_sync,
    direct_tls::{self, Credentials, valid_hash},
    direct_wire::{self, device_id_valid, Header, Purpose, EMPTY_PROBE_HASH},
    enrollment::{self, Enrollment, Identity, Phase},
};

const MIB: u64 = 1024 * 1024;
const DEFAULT_MAX_BYTES: u64 = 2 * 1024 * MIB;
const MAX_CONFIGURED_BYTES: u64 = 16 * 1024 * MIB;
const RELAY_MAX_BYTES: u64 = 50 * MIB;
const REGISTER_INTERVAL: Duration = Duration::from_secs(90);
const ROUTE_TTL: Duration = Duration::from_secs(90);
const RACE_BUDGET: Duration = Duration::from_millis(1800);
const SESSION_CHECK: Duration = Duration::from_secs(5);
const RECEIVE_DEADLINE: Duration = Duration::from_secs(3600);
const MAX_HUB_REPLY: usize = 2 * MIB as usize;
const FILES_PATH: &str = "/device/v2/files";
const DIRECT_PATH: &str = "/device/v2/direct";

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
enum Route { Lan, Mesh, Public, Hub }

#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
struct Endpoint { kind: Route, host: String, port: u16 }

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Peer {
    device_id: String,
    name: String,
    online: bool,
    fingerprint: Option<String>,
    endpoints: Vec<Endpoint>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PeerView {
    device_id: String,
    name: String,
    online: bool,
    route: Route,
    #[serde(skip_serializing_if = "Option::is_none")]
    rtt_ms: Option<u64>,
}

#[derive(Clone, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    enabled: bool,
    public_enabled: bool,
    public_endpoint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectState {
    enabled: bool,
    public_enabled: bool,
    public_endpoint: String,
    phase: &'static str,
    peers: Vec<PeerView>,
    max_bytes: u64,
    received: u64,
}

#[derive(Clone)]
struct Seen {
    endpoint: Endpoint,
    fingerprint: String,
    elapsed: Duration,
    timestamp: Instant,
}

struct Runtime {
    settings: Settings,
    phase: &'static str,
    peers: Vec<Peer>,
    seen: HashMap<String, Seen>,
    attempted: HashMap<String, Instant>,
    max_bytes: u64,
    hub_max_bytes: u64,
    received: u64,
    generation: u64,
    epoch: Option<String>,
}

pub struct Direct {
    root: PathBuf,
    local: Mutex<Runtime>,
    send_gate: AsyncMutex<()>,
    config_gate: AsyncMutex<()>,
    commit_gate: AsyncMutex<()>,
    changed: Notify,
}

impl Direct {
    pub fn new(data_dir: PathBuf) -> Self {
        let root = data_dir.join("direct");
        let config = root.join("settings.json");
        let settings: Settings = safe_regular(&config).ok().filter(|safe| *safe)
            .and_then(|_| std::fs::read(config).ok())
            .and_then(|data| serde_json::from_slice(&data).ok()).unwrap_or_default();
        let phase = if settings.enabled { "discovering" } else { "disabled" };
        let max_bytes = std::env::var("SHILOH_DIRECT_MAX_BYTES").ok()
            .and_then(|value| value.parse::<u64>().ok()).filter(|value| (1u64..=MAX_CONFIGURED_BYTES).contains(value))
            .unwrap_or(DEFAULT_MAX_BYTES);
        Self {
            root, local: Mutex::new(Runtime {
                settings, phase, peers: Vec::new(), seen: HashMap::new(), attempted: HashMap::new(), max_bytes,
                hub_max_bytes: DEFAULT_MAX_BYTES, received: 0, generation: 0, epoch: None,
            }),
            send_gate: AsyncMutex::new(()), config_gate: AsyncMutex::new(()),
            commit_gate: AsyncMutex::new(()), changed: Notify::new(),
        }
    }

    fn local(&self) -> std::sync::MutexGuard<'_, Runtime> {
        self.local.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn snapshot(&self, epoch: Option<&str>) -> DirectState {
        let state = self.local();
        let current = epoch.is_some() && state.epoch.as_deref() == epoch;
        let peers = state.peers.iter().filter(|_| current).map(|peer| {
            let route = state.seen.get(&peer.device_id).filter(|seen| usable_seen(peer, seen));
            PeerView {
                device_id: peer.device_id.clone(), name: peer.name.clone(), online: peer.online,
                route: route.map_or(Route::Hub, |seen| seen.endpoint.kind),
                rtt_ms: route.map(|seen| seen.elapsed.as_millis() as u64),
            }
        }).collect();
        DirectState {
            enabled: state.settings.enabled, public_enabled: state.settings.public_enabled,
            public_endpoint: state.settings.public_endpoint.clone(),
            phase: if current { state.phase } else if state.settings.enabled { "unavailable" } else { "disabled" },
            peers, max_bytes: state.max_bytes.min(state.hub_max_bytes),
            received: if current { state.received } else { 0 },
        }
    }

    fn receive_dir(&self, partition: &str) -> PathBuf { self.root.join(partition).join("received") }
}

fn usable_seen(peer: &Peer, seen: &Seen) -> bool {
    seen.timestamp.elapsed() <= ROUTE_TTL && peer.online
        && peer.fingerprint.as_deref() == Some(seen.fingerprint.as_str())
        && peer.endpoints.contains(&seen.endpoint)
}

#[tauri::command]
pub fn direct_state(direct: State<'_, Direct>, enrollment: State<'_, Enrollment>) -> DirectState {
    direct.snapshot(enrollment.active_epoch().as_deref())
}

#[tauri::command]
pub async fn direct_configure(
    direct: State<'_, Direct>, enrollment: State<'_, Enrollment>, enabled: bool, public_enabled: bool, public_endpoint: String,
) -> Result<DirectState, String> {
    let _guard = direct.config_gate.lock().await;
    let endpoint = public_endpoint.trim();
    if endpoint.len() > 320 || (public_enabled && (!enabled || parse_public(endpoint).is_none())) {
        return Err("direct-invalid-public-endpoint".into());
    }
    let settings = Settings { enabled, public_enabled, public_endpoint: endpoint.into() };
    let root = direct.root.clone();
    let value = serde_json::to_vec(&settings).map_err(|_| "direct-config-invalid")?;
    tokio::task::spawn_blocking(move || save_settings(&root, &value)).await
        .map_err(|_| "direct-config-unavailable")?.map_err(|_| "direct-config-unavailable")?;
    {
        let mut state = direct.local();
        state.settings = settings;
        state.generation = state.generation.wrapping_add(1);
        state.seen.clear();
        state.attempted.clear();
        state.phase = if enabled { "discovering" } else { "disabled" };
    }
    direct.changed.notify_one();
    Ok(direct.snapshot(enrollment.active_epoch().as_deref()))
}

fn save_settings(root: &Path, value: &[u8]) -> io::Result<()> {
    use std::io::Write;
    controlled_directory(root)?;
    let mut temporary = tempfile::NamedTempFile::new_in(root)?;
    temporary.write_all(value)?;
    temporary.as_file().sync_all()?;
    temporary.persist(root.join("settings.json")).map_err(|error| error.error)?;
    Ok(())
}

fn parse_public(value: &str) -> Option<Endpoint> {
    let (host, port) = value.rsplit_once(':')?;
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) { return None; }
    let port = port.parse::<u16>().ok().filter(|port| *port >= 1024)?;
    let host = if host.starts_with('[') {
        let address = host.strip_prefix('[')?.strip_suffix(']')?.parse::<Ipv6Addr>().ok()?;
        if !public_ip(IpAddr::V6(address)) { return None; }
        address.to_string()
    } else if let Ok(ip) = host.parse::<Ipv4Addr>() {
        if !public_ip(IpAddr::V4(ip)) { return None; }
        ip.to_string()
    } else {
        let domain = host.trim_end_matches('.').to_ascii_lowercase();
        if domain.len() > 253 || !domain.contains('.') || domain.ends_with(".local")
            || [".localhost", ".internal", ".home", ".lan", ".test", ".invalid", ".example"].iter().any(|suffix| domain.ends_with(*suffix))
            || !domain.rsplit('.').next().is_some_and(|last| last.len() >= 2 && last.as_bytes().first().is_some_and(u8::is_ascii_alphabetic))
            || domain.split('.').any(|label| label.is_empty() || label.len() > 63 || label.starts_with('-')
                || label.ends_with('-') || !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) {
            return None;
        }
        domain
    };
    Some(Endpoint { kind: Route::Public, host, port })
}

fn mesh_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => { let bytes = ip.octets(); bytes[0] == 100 && (64..=127).contains(&bytes[1]) }
        IpAddr::V6(ip) => ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

fn private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.octets() != [100, 100, 100, 200] && (ip.is_private() || mesh_ip(ip.into())),
        IpAddr::V6(ip) => ip.is_unique_local(),
    }
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a,b,c,_] = ip.octets();
            !private_ip(ip.into()) && !matches!(ip.octets(), [100, 100, 100, 200] | [168, 63, 129, 16] | [192, 88, 99, _])
                && !ip.is_loopback() && !ip.is_link_local() && !ip.is_multicast()
                && !ip.is_broadcast() && !ip.is_documentation() && a != 0 && a < 224
                && !(a == 198 && (b == 18 || b == 19)) && !(a == 192 && b == 0 && c == 0)
        }
        IpAddr::V6(ip) => ip.segments()[0] & 0xe000 == 0x2000
            && !(ip.segments()[0] == 0x2001 && ip.segments()[1] <= 0x1ff)
            && ip.segments()[..2] != [0x2001, 0xdb8] && ip.segments()[0] != 0x2002
            && !(ip.segments()[0] == 0x3fff && ip.segments()[1] <= 0xfff),
    }
}

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct Interface { name: String, ip: IpAddr, mask: IpAddr, kind: Route }

fn interfaces() -> Vec<Interface> {
    let mut result: Vec<_> = if_addrs::get_if_addrs().unwrap_or_default().into_iter().filter_map(|interface| {
        let (ip, mask) = match interface.addr {
            if_addrs::IfAddr::V4(address) => (address.ip.into(), address.netmask.into()),
            if_addrs::IfAddr::V6(address) => (address.ip.into(), address.netmask.into()),
        };
        if !private_ip(ip) { return None; }
        let name = interface.name.to_ascii_lowercase();
        let mesh = mesh_ip(ip) || ["tailscale", "zerotier", "wireguard", "wg"].iter().any(|prefix| name.starts_with(prefix));
        Some(Interface { name, ip, mask, kind: if mesh { Route::Mesh } else { Route::Lan } })
    }).collect();
    result.sort();
    result.dedup();
    result
}

fn same_subnet(interface: &Interface, ip: IpAddr) -> bool {
    match (interface.ip, interface.mask, ip) {
        (IpAddr::V4(local), IpAddr::V4(mask), IpAddr::V4(peer)) =>
            u32::from(local) & u32::from(mask) == u32::from(peer) & u32::from(mask),
        (IpAddr::V6(local), IpAddr::V6(mask), IpAddr::V6(peer)) =>
            u128::from(local) & u128::from(mask) == u128::from(peer) & u128::from(mask),
        _ => false,
    }
}

fn candidates(peer: &Peer, interfaces: &[Interface]) -> Vec<Endpoint> {
    if !peer.online || !peer.fingerprint.as_deref().is_some_and(valid_hash) { return Vec::new(); }
    let mut routes: Vec<_> = peer.endpoints.iter().filter(|endpoint| {
        if endpoint.port < 1024 { return false; }
        match endpoint.kind {
            Route::Lan => endpoint.host.parse::<IpAddr>().ok().is_some_and(|ip| private_ip(ip)
                && interfaces.iter().any(|interface| interface.kind == Route::Lan && same_subnet(interface, ip))),
            Route::Mesh => endpoint.host.parse::<IpAddr>().ok().is_some_and(|ip| private_ip(ip)
                && interfaces.iter().any(|interface| interface.kind == Route::Mesh
                    && (same_subnet(interface, ip) || mesh_ip(ip)))),
            Route::Public => {
                let host = if endpoint.host.contains(':') { format!("[{}]", endpoint.host) } else { endpoint.host.clone() };
                parse_public(&format!("{}:{}", host, endpoint.port)).as_ref() == Some(*endpoint)
            }
            Route::Hub => false,
        }
    }).take(8).cloned().collect();
    routes.sort();
    routes.dedup();
    routes
}

struct Hub {
    identity: Identity,
    device: String,
    epoch: String,
    partition: String,
    client: reqwest::Client,
}

impl Hub {
    fn is_current(&self, app: &AppHandle) -> bool {
        app.state::<Enrollment>().active_epoch().as_deref() == Some(self.epoch.as_str())
    }

    fn url(&self, path: &str) -> Result<reqwest::Url, String> {
        let allow_http = enrollment::allows_http(&self.identity);
        let url = enrollment::endpoint_for(&self.identity.hub, path, allow_http)?;
        if url.scheme() != "https" && !(url.scheme() == "http" && allow_http) {
            return Err("direct-hub-https-required".into());
        }
        Ok(url)
    }

    fn request(&self, method: reqwest::Method, path: &str) -> Result<reqwest::RequestBuilder, String> {
        Ok(self.client.request(method, self.url(path)?).bearer_auth(&self.identity.token)
            .header("x-shiloh-device", self.device.as_str()))
    }

    async fn json<T: DeserializeOwned>(&self, path: &str, value: Option<Value>) -> Result<T, String> {
        let mut request = self.request(if value.is_some() { reqwest::Method::POST } else { reqwest::Method::GET }, path)?;
        if let Some(value) = value { request = request.json(&value); }
        let mut response = request.timeout(Duration::from_secs(6)).send().await.map_err(|_| "direct-hub-unavailable")?;
        if !response.status().is_success() {
            return Err(format!("direct-hub-http-{}", response.status().as_u16()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "direct-hub-unavailable")? {
            if bytes.len() + chunk.len() > MAX_HUB_REPLY { return Err("direct-hub-invalid-reply".into()); }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| "direct-hub-invalid-reply".into())
    }

    async fn direct<T: DeserializeOwned>(&self, value: Value) -> Result<T, String> {
        self.json(DIRECT_PATH, Some(value)).await
    }

    async fn ack(&self, value: Value) -> Result<(), String> {
        #[derive(Deserialize)]
        struct Ack { ok: bool }
        if !self.direct::<Ack>(value).await?.ok { return Err("direct-hub-denied".into()); }
        Ok(())
    }
}

async fn current_hub(app: &AppHandle) -> Result<Hub, String> {
    let enrollment = app.state::<Enrollment>();
    let _guard = enrollment.gate.lock().await;
    if enrollment.phase() != Phase::Approved { return Err("direct-unavailable".into()); }
    let identity = tokio::task::spawn_blocking(enrollment::load).await
        .map_err(|_| "direct-unavailable")??.ok_or("direct-unavailable")?;
    let device = identity.device_id.clone().filter(|device| device_id_valid(device)).ok_or("direct-unavailable")?;
    let epoch = identity.epoch().ok_or("direct-unavailable")?;
    if enrollment.active_epoch().as_deref() != Some(epoch.as_str()) { return Err("direct-unavailable".into()); }
    let partition = identity.storage_partition().ok_or("direct-unavailable")?;
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4)).build().map_err(|_| "direct-hub-unavailable")?;
    let hub = Hub { identity, device, epoch, partition, client };
    hub.url(DIRECT_PATH)?;
    Ok(hub)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeersReply { peers: Vec<Peer>, max_bytes: u64 }

async fn fetch_peers(hub: &Hub) -> Result<PeersReply, String> {
    let mut reply = hub.direct::<PeersReply>(json!({"action":"peers"})).await?;
    reply.peers.retain(|peer| peer.device_id != hub.device && device_id_valid(&peer.device_id) && peer.name.len() <= 256);
    reply.peers.truncate(256);
    Ok(reply)
}

fn bind_listener(port: u16) -> io::Result<TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    let socket = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP))
        .and_then(|socket| {
            socket.set_only_v6(false)?;
            socket.bind(&SocketAddr::new(Ipv6Addr::UNSPECIFIED.into(), port).into())?;
            Ok(socket)
        })
        .or_else(|_| {
            let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
            socket.bind(&SocketAddr::new(Ipv4Addr::UNSPECIFIED.into(), port).into())?;
            Ok::<_, io::Error>(socket)
        })?;
    socket.listen(32)?;
    socket.set_nonblocking(true)?;
    TcpListener::from_std(socket.into())
}

fn advertise(port: Option<u16>, public: Option<Endpoint>, network: &[Interface]) -> Vec<Endpoint> {
    let Some(port) = port else { return Vec::new(); };
    let mut endpoints = Vec::new();
    for kind in [Route::Lan, Route::Mesh] {
        for interface in network.iter().filter(|item| item.kind == kind).take(3) {
            let endpoint = Endpoint { kind, host: interface.ip.to_string(), port };
            if !endpoints.iter().any(|value: &Endpoint| value.host == endpoint.host && value.port == endpoint.port) {
                endpoints.push(endpoint);
            }
        }
    }
    endpoints.extend(public);
    endpoints
}

struct AbortTask<T>(JoinHandle<T>);

impl<T> Drop for AbortTask<T> {
    fn drop(&mut self) { self.0.abort(); }
}

pub async fn supervise(app: AppHandle) {
    let direct = app.state::<Direct>();
    loop {
        if let Ok(hub) = current_hub(&app).await {
            let partition = hub.partition.clone();
            let host = hub.identity.hub.clone();
            if let Ok(Ok(credentials)) = tokio::task::spawn_blocking(move || Credentials::load(&host, &partition)).await {
                supervise_session(&app, &direct, Arc::new(hub), Arc::new(credentials)).await;
            }
        }
        {
            let mut local = direct.local();
            local.phase = "unavailable";
            local.epoch = None;
            local.received = 0;
            local.hub_max_bytes = DEFAULT_MAX_BYTES;
            local.peers.clear();
            local.seen.clear();
            local.attempted.clear();
        }
        tokio::select! {
            _ = direct.changed.notified() => {}
            _ = tokio::time::sleep(SESSION_CHECK) => {}
        }
    }
}

async fn supervise_session(app: &AppHandle, direct: &Direct, hub: Arc<Hub>, credentials: Arc<Credentials>) {
    let directory = direct.receive_dir(&hub.partition);
    let previously_received = count_received(&directory).await;
    let fingerprint = credentials.fingerprint();
    let mut network = Vec::new();
    let mut generation = u64::MAX;
    let mut listener: Option<AbortTask<()>> = None;
    let mut worker: Option<AbortTask<()>> = None;
    let mut relay: Option<AbortTask<()>> = None;
    let mut last_register: Option<Instant> = None;
    let mut endpoints = Vec::new();
    let mut listen_error = false;
    {
        let mut local = direct.local();
        local.epoch = Some(hub.epoch.clone());
        local.received = previously_received;
    }
    loop {
        if !hub.is_current(app) { break; }
        let current = interfaces();
        let (settings, revision, max_bytes) = {
            let local = direct.local();
            (local.settings.clone(), local.generation, local.max_bytes.min(local.hub_max_bytes))
        };
        let public = (settings.enabled && settings.public_enabled).then(|| parse_public(&settings.public_endpoint)).flatten();
        let network_changed = revision != generation || network != current;
        if network_changed || listen_error || listener.as_ref().is_some_and(|task| task.0.is_finished()) {
            generation = revision;
            network = current;
            {
                let mut local = direct.local();
                local.seen.clear();
                local.attempted.clear();
            }
            drop(worker.take());
            drop(listener.take());
            let bind = if settings.enabled { bind_listener(public.as_ref().map_or(0, |endpoint| endpoint.port)).ok() } else { None };
            listen_error = settings.enabled && bind.is_none();
            let port = bind.as_ref().and_then(|listener| listener.local_addr().ok()).map(|address| address.port());
            endpoints = advertise(port, public.clone(), &network);
            if let Some(socket) = bind {
                let acceptor = credentials.server();
                if let Ok(acceptor) = acceptor {
                    listener = Some(AbortTask(tokio::spawn(listen(
                        app.clone(), hub.clone(), acceptor, socket, directory.clone(), max_bytes, public.is_some(),
                    ))));
                } else {
                    endpoints.clear();
                    listen_error = true;
                }
            }
            last_register = None;
        }
        let mut registered = last_register.is_some();
        if last_register.is_none_or(|at| at.elapsed() >= REGISTER_INTERVAL) {
            registered = hub.ack(json!({
                "action":"register", "fingerprint":fingerprint,
                "publicEnabled":public.is_some() && !endpoints.is_empty(), "endpoints":endpoints,
            })).await.is_ok();
            last_register = registered.then(Instant::now);
        }
        {
            let mut local = direct.local();
            if local.generation == generation && !matches!(local.phase, "sending" | "sent" | "received" | "failed" | "cancelled") {
                local.phase = if !registered || listen_error { "unavailable" }
                    else if settings.enabled { "ready" } else { "disabled" };
            }
        }
        if registered && worker.as_ref().is_none_or(|task| task.0.is_finished()) {
            worker = Some(AbortTask(tokio::spawn(refresh_routes(
                app.clone(), hub.clone(), credentials.clone(), network.clone(), generation,
            ))));
        }
        if relay.as_ref().is_none_or(|task| task.0.is_finished()) {
            relay = Some(AbortTask(tokio::spawn(receive_relay(
                app.clone(), hub.clone(), directory.clone(), max_bytes,
            ))));
        }
        tokio::select! {
            _ = direct.changed.notified() => {}
            _ = tokio::time::sleep(SESSION_CHECK) => {}
        }
    }
    drop(listener);
    if last_register.is_some() {
        let _ = hub.ack(json!({"action":"register", "fingerprint":fingerprint, "publicEnabled":false, "endpoints":[]})).await;
    }
}

#[derive(Default)]
struct Admission {
    addresses: HashMap<IpAddr, (Instant, u16)>,
    global: Option<(Instant, u16)>,
}

impl Admission {
    fn limit(bucket: &mut (Instant, u16), now: Instant, max: u16) -> bool {
        if now.duration_since(bucket.0) >= Duration::from_secs(10) { *bucket = (now, 0); }
        if bucket.1 >= max { return false; }
        bucket.1 += 1;
        true
    }

    fn allows(&mut self, ip: IpAddr) -> bool {
        let now = Instant::now();
        if !Self::limit(self.global.get_or_insert((now, 0)), now, 48) { return false; }
        let ip = match ip {
            IpAddr::V6(ip) => IpAddr::V6((u128::from(ip) & (u128::MAX << 64)).into()),
            other => other,
        };
        self.addresses.retain(|_, (start, _)| start.elapsed() < Duration::from_secs(10));
        Self::limit(self.addresses.entry(ip).or_insert((now, 0)), now, 12)
    }
}

async fn listen(
    app: AppHandle, hub: Arc<Hub>, acceptor: tokio_rustls::TlsAcceptor, listener: TcpListener,
    directory: PathBuf, max_bytes: u64, public: bool,
) {
    let permits = Arc::new(Semaphore::new(8));
    let mut admission = Admission::default();
    let mut tasks = JoinSet::new();
    loop {
        let Ok((socket, address)) = listener.accept().await else { break };
        while tasks.try_join_next().is_some() {}
        let canonical = |ip| match ip {
            IpAddr::V6(ip) => ip.to_ipv4_mapped().map_or(IpAddr::V6(ip), IpAddr::V4),
            ip => ip,
        };
        let ip = canonical(address.ip());
        let Ok(local) = socket.local_addr() else { continue; };
        if (!public && (!private_ip(ip) || !private_ip(canonical(local.ip())))) || !admission.allows(ip) { continue; }
        let Ok(permit) = permits.clone().try_acquire_owned() else { continue; };
        let (acceptor, hub, directory, app) = (acceptor.clone(), hub.clone(), directory.clone(), app.clone());
        tasks.spawn(async move {
            let _permit = permit;
            let _ = timeout(RECEIVE_DEADLINE, accept(app, hub, acceptor, socket, directory, max_bytes)).await;
        });
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant { header: Header, peer_fingerprint: String }

async fn issue(hub: &Hub, peer: &Peer, purpose: Purpose, id: Uuid, sha256: &str, size: u64) -> Result<Grant, String> {
    let grant: Grant = hub.direct(json!({
        "action":"issue", "purpose":purpose, "toDeviceId":peer.device_id, "transferId":id, "sha256":sha256, "size":size,
    })).await?;
    let header = &grant.header;
    header.validate(MAX_CONFIGURED_BYTES).map_err(|_| "direct-hub-invalid-grant")?;
    if header.transfer_id != id || header.to_device_id != peer.device_id || header.from_device_id != hub.device
        || header.sha256 != sha256 || header.size != size || header.purpose != purpose
        || peer.fingerprint.as_deref() != Some(grant.peer_fingerprint.as_str()) {
        return Err("direct-hub-invalid-grant".into());
    }
    Ok(grant)
}

#[derive(Debug)]
enum Attempt { Network, Denied }

fn transport_error(error: io::Error) -> Attempt {
    match error.kind() {
        io::ErrorKind::InvalidData | io::ErrorKind::InvalidInput | io::ErrorKind::PermissionDenied => Attempt::Denied,
        _ => Attempt::Network,
    }
}

async fn connect(credentials: &Credentials, endpoint: &Endpoint, grant: &Grant) -> Result<TlsStream<TcpStream>, Attempt> {
    let connector = credentials.client(grant.peer_fingerprint.clone()).map_err(|_| Attempt::Denied)?;
    let target = if endpoint.host.parse::<IpAddr>().is_ok() { endpoint.host.clone() }
        else { format!("{}.", endpoint.host) };
    let addresses = tokio::net::lookup_host((target.as_str(), endpoint.port)).await.map_err(|_| Attempt::Network)?;
    let eligible: Vec<_> = addresses.filter(|address| {
        if endpoint.kind == Route::Public { public_ip(address.ip()) } else { private_ip(address.ip()) }
    }).take(8).collect();
    if eligible.is_empty() { return Err(Attempt::Denied); }
    let mut connect = FuturesUnordered::new();
    for address in eligible {
        connect.push(TcpStream::connect(address));
    }
    while let Some(result) = connect.next().await {
        let Ok(socket) = result else { continue; };
        let tls = connector.connect(direct_tls::server_name(), socket).await.map_err(transport_error)?;
        return Ok(tls);
    }
    Err(Attempt::Network)
}

async fn probe(hub: &Hub, credentials: &Credentials, peer: &Peer, endpoint: Endpoint) -> Result<Seen, Attempt> {
    let grant = issue(hub, peer, Purpose::Probe, Uuid::new_v4(), EMPTY_PROBE_HASH, 0).await
        .map_err(|error| if error == "direct-hub-unavailable" { Attempt::Network } else { Attempt::Denied })?;
    let start = Instant::now();
    let mut stream = connect(credentials, &endpoint, &grant).await?;
    direct_wire::write_header(&mut stream, &grant.header).await.map_err(transport_error)?;
    let mut reply = [0];
    if stream.read(&mut reply).await.map_err(transport_error)? == 0 || reply[0] != b'P' { return Err(Attempt::Denied); }
    Ok(Seen { endpoint, fingerprint: grant.peer_fingerprint, elapsed: start.elapsed(), timestamp: Instant::now() })
}

async fn race(hub: &Hub, credentials: &Credentials, peer: &Peer, network: &[Interface]) -> Result<Option<Seen>, Attempt> {
    let routes = candidates(peer, network);
    let mut work = FuturesUnordered::new();
    for endpoint in routes { work.push(probe(hub, credentials, peer, endpoint)); }
    let mut denied = false;
    let mut winner: Option<Seen> = None;
    let _ = timeout(RACE_BUDGET, async {
        while let Some(result) = work.next().await {
            match result {
                Ok(seen) if seen.endpoint.kind == Route::Lan => { winner = Some(seen); return; }
                Ok(seen) if winner.as_ref().is_none_or(|best| seen.endpoint.kind < best.endpoint.kind) => {
                    winner = Some(seen);
                }
                Ok(_) | Err(Attempt::Network) => {}
                Err(Attempt::Denied) => denied = true,
            }
        }
    }).await;
    if winner.is_none() && denied { return Err(Attempt::Denied); }
    Ok(winner)
}

async fn refresh_routes(app: AppHandle, hub: Arc<Hub>, credentials: Arc<Credentials>, network: Vec<Interface>, generation: u64) {
    let direct = app.state::<Direct>();
    let Ok(PeersReply { peers, max_bytes }) = fetch_peers(&hub).await else {
        let mut local = direct.local();
        if local.device.as_deref() == Some(hub.device.as_str()) && local.generation == generation {
            local.peers.clear();
            local.seen.clear();
        }
        return;
    };
    let mut targets = {
        let mut local = direct.local();
        if local.device.as_deref() != Some(hub.device.as_str()) || local.generation != generation { return; }
        local.seen.retain(|id, seen| peers.iter().any(|peer| peer.device_id == *id && usable_seen(peer, seen)));
        local.attempted.retain(|id, at| at.elapsed() < ROUTE_TTL && peers.iter().any(|peer| peer.device_id == *id));
        let targets: Vec<_> = peers.iter().filter(|peer| !local.attempted.contains_key(&peer.device_id)
            && !local.seen.contains_key(&peer.device_id) && !candidates(peer, &network).is_empty()).cloned().collect();
        local.hub_max_bytes = max_bytes;
        local.peers = peers;
        targets
    };
    if targets.is_empty() { return; }
    // Sweep in bounded batches, rotating so failed peers cannot starve later rows.
    let offset = ((crate::now_ms() / 5_000) as usize).wrapping_mul(4) % targets.len();
    targets.rotate_left(offset);
    let mut work = FuturesUnordered::new();
    for peer in targets.iter().take(4) {
        direct.local().attempted.insert(peer.device_id.clone(), Instant::now());
        let (hub, credentials, network) = (&hub, &credentials, &network);
        work.push(async move { (&peer.device_id, race(hub, credentials, peer, network).await) });
    }
    while let Some((id, result)) = work.next().await {
        let Ok(Some(seen)) = result else { continue; };
        let mut local = direct.local();
        if local.device.as_deref() != Some(hub.device.as_str()) || local.generation != generation { return; }
        local.seen.insert(id.clone(), seen);
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending { transfer_id: Uuid, sha256: String, size: u64 }

impl From<&Header> for Pending {
    fn from(header: &Header) -> Self {
        Self { transfer_id: header.transfer_id, sha256: header.sha256.clone(), size: header.size }
    }
}

fn controlled_directory(directory: &Path) -> io::Result<()> {
    // Validate each parent before creating the next directory.
    let ancestors: Vec<_> = directory.ancestors().filter(|path| !path.as_os_str().is_empty()).collect();
    for path in ancestors.into_iter().rev() {
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match std::fs::create_dir(path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
                std::fs::symlink_metadata(path)?
            }
            Err(error) => return Err(error),
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Unsafe receive directory"));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Unsafe receive directory"));
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn safe_regular(path: &Path) -> io::Result<bool> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Unsafe received file"));
        }
    }
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Unsafe received file"));
    }
    Ok(true)
}

async fn hash_file(file: &mut (impl AsyncRead + Unpin), limit: u64) -> Result<(u64, String), String> {
    let mut hash = Sha256::new();
    let mut bytes = vec![0; 65_536];
    let mut total = 0;
    loop {
        let count = file.read(&mut bytes).await.map_err(|_| "direct-file-unreadable")?;
        if count == 0 { break; }
        total += count as u64;
        if total > limit { return Err("direct-file-too-large".into()); }
        hash.update(&bytes[..count]);
    }
    Ok((total, hex::encode(hash.finalize())))
}

async fn count_received(directory: &Path) -> u64 {
    let Ok(mut entries) = fs::read_dir(directory).await else { return 0; };
    let mut count = 0;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) == Some("bin")
            && path.file_stem().and_then(|stem| stem.to_str()).is_some_and(|stem| Uuid::parse_str(stem).is_ok())
            && safe_regular(&path).unwrap_or(false)
        {
            count += 1;
        }
    }
    count
}

fn staging_dir(directory: &Path) -> PathBuf { directory.join(".pending") }

fn new_staged(directory: &Path) -> Result<(File, tempfile::TempPath), String> {
    let staging = staging_dir(directory);
    controlled_directory(directory).and_then(|_| controlled_directory(&staging)).map_err(|_| "direct-receive-unavailable")?;
    let (file, path) = tempfile::NamedTempFile::new_in(staging).map_err(|_| "direct-receive-unavailable")?.into_parts();
    Ok((File::from_std(file), path))
}

async fn file_matches(path: &Path, pending: &Pending) -> Result<bool, String> {
    if !safe_regular(path).map_err(|_| "direct-receive-unavailable")? { return Ok(false); }
    let mut file = File::open(path).await.map_err(|_| "direct-receive-unavailable")?;
    let (size, sha256) = hash_file(&mut file, pending.size).await?;
    Ok(size == pending.size && sha256 == pending.sha256)
}

async fn finish(app: &AppHandle, hub: &Hub, directory: &Path, pending: Pending, staged: Option<tempfile::TempPath>) -> Result<(), String> {
    let direct = app.state::<Direct>();
    let _guard = direct.commit_gate.lock().await;
    if !hub.is_current(app) || direct.local().epoch.as_deref() != Some(hub.epoch.as_str()) {
        return Err("direct-unavailable".into());
    }
    controlled_directory(directory).and_then(|_| controlled_directory(&staging_dir(directory)))
        .map_err(|_| "direct-receive-unavailable")?;
    let staging = staging_dir(directory);
    let transfer = pending.transfer_id;
    let journal = staging.join(format!("{transfer}.json"));
    let part = staging.join(format!("{transfer}.part"));
    let final_path = directory.join(format!("{transfer}.bin"));
    let published = file_matches(&final_path, &pending).await?;
    if !published && safe_regular(&final_path).map_err(|_| "direct-receive-unavailable")? {
        return Err("direct-receive-integrity".into());
    }
    if !published {
        if let Some(staged) = staged {
            if !safe_regular(&part).map_err(|_| "direct-receive-unavailable")? {
                staged.persist_noclobber(&part).map_err(|_| "direct-receive-unavailable")?;
            }
            if !safe_regular(&journal).map_err(|_| "direct-receive-unavailable")? {
                use std::io::Write;
                let value = serde_json::to_vec(&pending).map_err(|_| "direct-receive-unavailable")?;
                let mut file = tempfile::NamedTempFile::new_in(&staging).map_err(|_| "direct-receive-unavailable")?;
                file.write_all(&value).and_then(|_| file.as_file().sync_all()).map_err(|_| "direct-receive-unavailable")?;
                file.persist_noclobber(&journal).map_err(|_| "direct-receive-unavailable")?;
                #[cfg(unix)]
                std::fs::File::open(&staging).and_then(|directory| directory.sync_all())
                    .map_err(|_| "direct-receive-unavailable")?;
            }
        }
        if !file_matches(&part, &pending).await? { return Err("direct-receive-integrity".into()); }
        hub.ack(json!({"action":"seal","transferId":transfer,"sha256":pending.sha256,"size":pending.size})).await?;
        fs::hard_link(&part, &final_path).await.map_err(|_| "direct-receive-unavailable")?;
        #[cfg(unix)]
        std::fs::File::open(directory).and_then(|directory| directory.sync_all()).map_err(|_| "direct-receive-unavailable")?;
    }
    hub.ack(json!({"action":"receipt","transferId":transfer,"sha256":pending.sha256,"size":pending.size})).await?;
    let _ = fs::remove_file(&journal).await;
    let _ = fs::remove_file(&part).await;
    if !published {
        let mut local = direct.local();
        if local.epoch.as_deref() == Some(hub.epoch.as_str()) {
            local.received += 1;
            if local.phase != "sending" { local.phase = "received"; }
        }
    }
    Ok(())
}

async fn accept(
    app: AppHandle, hub: Arc<Hub>, acceptor: tokio_rustls::TlsAcceptor, socket: TcpStream,
    directory: PathBuf, max_bytes: u64,
) -> Result<(), String> {
    let mut stream = timeout(Duration::from_secs(3), acceptor.accept(socket)).await
        .map_err(|_| "direct-tls-timeout")?.map_err(|_| "direct-tls-denied")?;
    let pin = stream.get_ref().1.peer_certificates().and_then(|certs| certs.first())
        .map(direct_tls::fingerprint).ok_or("direct-peer-pin-invalid")?;
    let header = timeout(Duration::from_secs(3), direct_wire::read_header(&mut stream, max_bytes)).await
        .map_err(|_| "direct-header-timeout")?.map_err(|_| "direct-header-invalid")?;
    if header.to_device_id != hub.device { return Err("direct-recipient-invalid".into()); }
    if let Err(error) = hub.ack(json!({"action":"redeem","header":header,"peerFingerprint":pin})).await {
        if error != "direct-hub-unavailable" { let _ = stream.shutdown().await; }
        return Err(error);
    }
    if header.purpose == Purpose::Probe {
        stream.write_all(b"P").await.map_err(|_| "direct-disconnected")?;
        stream.shutdown().await.map_err(|_| "direct-disconnected")?;
        return Ok(());
    }
    let (mut file, staged) = new_staged(&directory)?;
    stream.write_all(b"R").await.map_err(|_| "direct-disconnected")?;
    stream.flush().await.map_err(|_| "direct-disconnected")?;
    if let Err(error) = direct_wire::receive(&mut stream, &mut file, &header).await {
        if error.kind() == io::ErrorKind::InvalidData { let _ = stream.shutdown().await; }
        return Err("direct-receive-integrity".into());
    }
    file.sync_all().await.map_err(|_| "direct-receive-unavailable")?;
    drop(file);
    if let Err(error) = finish(&app, &hub, &directory, Pending::from(&header), Some(staged)).await {
        if error != "direct-hub-unavailable" { let _ = stream.shutdown().await; }
        return Err(error);
    }
    stream.write_all(b"D").await.map_err(|_| "direct-disconnected")?;
    stream.shutdown().await.map_err(|_| "direct-disconnected".to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectInfo {
    object_id: Uuid,
    transfer_id: Option<Uuid>,
    size: u64,
    sha256: String,
}

async fn recover_pending(app: &AppHandle, hub: &Hub, directory: &Path) {
    let staging = staging_dir(directory);
    if controlled_directory(directory).and_then(|_| controlled_directory(&staging)).is_err() { return; }
    let Ok(mut entries) = fs::read_dir(&staging).await else { return; };
    let mut attempted = 0;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|stem| stem.to_str()).and_then(|stem| Uuid::parse_str(stem).ok()) else { continue; };
        if path.extension().and_then(|extension| extension.to_str()) != Some("json") { continue; }
        if !safe_regular(&path).unwrap_or(false) || entry.metadata().await.map_or(true, |m| m.len() > 1024) { continue; }
        let Ok(bytes) = fs::read(&path).await else { continue; };
        let Ok(pending) = serde_json::from_slice::<Pending>(&bytes) else { continue; };
        if pending.transfer_id != id || pending.size > MAX_CONFIGURED_BYTES || !valid_hash(&pending.sha256) { continue; }
        let result = finish(app, hub, directory, pending, None).await;
        if matches!(result.as_ref().err().map(String::as_str), Some("direct-hub-http-403" | "direct-hub-http-404" | "direct-receive-integrity")) {
            let part = staging.join(format!("{id}.part"));
            let _ = fs::remove_file(part).await;
            let _ = fs::remove_file(path).await;
        }
        attempted += 1;
        if attempted >= 8 { break; }
    }
}

async fn receive_relay(app: AppHandle, hub: Arc<Hub>, directory: PathBuf, max_bytes: u64) {
    recover_pending(&app, &hub, &directory).await;
    #[derive(Deserialize)]
    struct Objects { objects: Vec<ObjectInfo> }
    let Ok(reply) = hub.json::<Objects>(FILES_PATH, None).await else { return; };
    for object in reply.objects.into_iter().filter(|object| object.transfer_id.is_some()).take(12) {
        if object.size > max_bytes.min(RELAY_MAX_BYTES) || !valid_hash(&object.sha256) { continue; }
        let _ = download_relay(&app, &hub, &directory, object).await;
    }
}

async fn download_relay(app: &AppHandle, hub: &Hub, directory: &Path, object: ObjectInfo) -> Result<(), String> {
    let pending = Pending { transfer_id: object.transfer_id.ok_or("direct-relay-invalid")?, sha256: object.sha256, size: object.size };
    let published = directory.join(format!("{}.bin", pending.transfer_id));
    if file_matches(&published, &pending).await? {
        return finish(app, hub, directory, pending, None).await;
    }
    #[derive(Deserialize)]
    struct Ticket { ticket: String }
    let ticket: Ticket = hub.json(&format!("{FILES_PATH}/ticket"), Some(json!({"operation":"download","objectId":object.object_id}))).await?;
    let mut response = hub.request(reqwest::Method::GET, &format!("{FILES_PATH}/{}", object.object_id))?
        .header("x-shiloh-ticket", ticket.ticket).timeout(Duration::from_secs(120))
        .send().await.map_err(|_| "direct-relay-unavailable")?;
    if !response.status().is_success() || response.content_length() != Some(pending.size) {
        return Err("direct-relay-invalid".into());
    }
    let (mut file, staged) = new_staged(directory)?;
    let mut remaining = pending.size;
    let mut hash = Sha256::new();
    while let Some(bytes) = response.chunk().await.map_err(|_| "direct-relay-unavailable")? {
        if bytes.len() as u64 > remaining { return Err("direct-relay-integrity".into()); }
        remaining -= bytes.len() as u64;
        hash.update(&bytes);
        file.write_all(&bytes).await.map_err(|_| "direct-receive-unavailable")?;
    }
    if remaining != 0 || hex::encode(hash.finalize()) != pending.sha256 {
        return Err("direct-relay-integrity".into());
    }
    file.sync_all().await.map_err(|_| "direct-receive-unavailable")?;
    drop(file);
    finish(app, hub, directory, pending, Some(staged)).await
}

async fn upload_relay(hub: &Hub, peer: &Peer, pending: &Pending, file: impl AsyncRead + Unpin + Send + 'static) -> Result<(), String> {
    #[derive(Deserialize)]
    #[serde(tag = "status", rename_all = "lowercase")]
    enum Fallback {
        Relay { ticket: String, #[serde(rename = "objectId")] object_id: Uuid },
        Delivered,
        Sealed,
        Relayed,
    }

    let fallback: Fallback = hub.direct(json!({
        "action":"fallback","transferId":pending.transfer_id,"toDeviceId":peer.device_id,
        "sha256":pending.sha256,"size":pending.size,
    })).await.map_err(|error| if error == "direct-hub-http-413" { String::from("direct-relay-size-limit") } else { error })?;
    let (ticket, object_id) = match fallback {
        Fallback::Relay { ticket, object_id } => (ticket, object_id),
        Fallback::Sealed => return Err("direct-receipt-pending".into()),
        Fallback::Delivered | Fallback::Relayed => return Ok(()),
    };
    if pending.size > RELAY_MAX_BYTES { return Err("direct-relay-size-limit".into()); }
    let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(file.take(pending.size)));
    let response = hub.request(reqwest::Method::PUT, &format!("{FILES_PATH}/{object_id}"))?
        .header("x-shiloh-ticket", ticket)
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .header(reqwest::header::CONTENT_LENGTH, pending.size.to_string())
        .timeout(Duration::from_secs(120)).body(body).send().await.map_err(|_| "direct-relay-unavailable")?;
    if !response.status().is_success() { return Err(format!("direct-hub-http-{}", response.status().as_u16())); }
    Ok(())
}

async fn send_direct(
    hub: &Hub, credentials: &Credentials, peer: &Peer, seen: &Seen, network: &[Interface],
    pending: &Pending, file: &mut (impl AsyncRead + Unpin),
) -> Result<(), Attempt> {
    let grant = issue(hub, peer, Purpose::File, pending.transfer_id, &pending.sha256, pending.size).await
        .map_err(|error| if error == "direct-hub-unavailable" { Attempt::Network } else { Attempt::Denied })?;
    // Retry with this grant only if no application header could have reached the peer.
    let mut stream = match timeout(RACE_BUDGET, connect(credentials, &seen.endpoint, &grant)).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(Attempt::Denied)) => return Err(Attempt::Denied),
        _ => {
            let mut alternate = peer.clone();
            alternate.endpoints.retain(|endpoint| endpoint != &seen.endpoint);
            let fallback = race(hub, credentials, &alternate, network).await?.ok_or(Attempt::Network)?;
            timeout(RACE_BUDGET, connect(credentials, &fallback.endpoint, &grant)).await
                .map_err(|_| Attempt::Network)??
        }
    };
    timeout(RACE_BUDGET, async {
        direct_wire::write_header(&mut stream, &grant.header).await.map_err(transport_error)?;
        let mut reply = [0];
        if stream.read(&mut reply).await.map_err(transport_error)? == 0 || reply[0] != b'R' {
            return Err(Attempt::Denied);
        }
        Ok(())
    }).await.map_err(|_| Attempt::Network)??;
    timeout(RECEIVE_DEADLINE, direct_wire::send(&mut stream, file, pending.size)).await
        .map_err(|_| Attempt::Network)?.map_err(transport_error)?;
    let mut done = [0];
    let count = timeout(Duration::from_secs(40), stream.read(&mut done)).await
        .map_err(|_| Attempt::Network)?.map_err(transport_error)?;
    if count == 1 && done[0] == b'D' { Ok(()) } else if count == 0 {
        // Ask the Hub to resolve the seal before falling back after a lost acknowledgement.
        Err(Attempt::Network)
    } else { Err(Attempt::Denied) }
}

async fn send_payload(
    app: &AppHandle, hub: &Hub, direct: &Direct, peer_id: &str,
    mut file: impl AsyncRead + AsyncSeek + Unpin + Send + 'static, relay_only: bool,
) -> Result<(), String> {
    if !hub.is_current(app) { return Err("direct-unavailable".into()); }
    let PeersReply { peers, max_bytes } = fetch_peers(hub).await?;
    let peer = peers.iter().find(|peer| peer.device_id == peer_id).ok_or("direct-peer-unavailable")?;
    let max_bytes = direct.local().max_bytes.min(max_bytes);
    let (size, sha256) = hash_file(&mut file, max_bytes).await?;
    if !hub.is_current(app) { return Err("direct-unavailable".into()); }
    file.rewind().await.map_err(|_| "direct-file-unreadable")?;
    let pending = Pending { transfer_id: Uuid::new_v4(), sha256, size };
    let network = interfaces();
    if !relay_only && !candidates(peer, &network).is_empty() {
        let (host, partition) = (hub.identity.hub.clone(), hub.partition.clone());
        let credentials = tokio::task::spawn_blocking(move || Credentials::load(&host, &partition)).await
            .map_err(|_| "direct-vault-unavailable")??;
        let cached = direct.local().seen.get(peer_id)
            .filter(|seen| usable_seen(peer, seen) && candidates(peer, &network).contains(&seen.endpoint)).cloned();
        let seen = match cached {
            Some(seen) => Some(seen),
            None => race(hub, &credentials, peer, &network).await.map_err(|_| "direct-peer-denied")?,
        };
        if let Some(seen) = seen {
            if !hub.is_current(app) { return Err("direct-unavailable".into()); }
            match send_direct(hub, &credentials, peer, &seen, &network, &pending, &mut file).await {
                Ok(()) => return Ok(()),
                Err(Attempt::Denied) => return Err("direct-peer-denied".into()),
                Err(Attempt::Network) => {
                    direct.local().seen.remove(peer_id);
                    file.rewind().await.map_err(|_| "direct-file-unreadable")?;
                }
            }
        }
    }
    if !hub.is_current(app) { return Err("direct-unavailable".into()); }
    upload_relay(hub, peer, &pending, file).await
}

pub(crate) async fn send_companion_file(app: &AppHandle, epoch: &str, peer_id: &str, data: Vec<u8>, relay_only: bool) -> Result<(), String> {
    let direct = app.state::<Direct>();
    let _guard = direct.send_gate.try_lock().map_err(|_| "direct-send-busy")?;
    let hub = current_hub(app).await?;
    if hub.epoch != epoch { return Err("direct-unavailable".into()); }
    ensure_peer(&direct, &hub, peer_id)?;
    direct.local().phase = "sending";
    let result = send_payload(app, &hub, &direct, peer_id, std::io::Cursor::new(data), relay_only).await;
    send_result(app, &hub, &direct, result).map(|_| ())
}
#[tauri::command]
pub async fn direct_send(app: AppHandle, to_device_id: String, enrollment_epoch: String) -> Result<DirectState, String> {
    let direct = app.state::<Direct>();
    let _guard = direct.send_gate.try_lock().map_err(|_| "direct-send-busy")?;
    let hub = current_hub(&app).await?;
    if hub.epoch != enrollment_epoch { return Err("direct-unavailable".into()); }
    ensure_peer(&direct, &hub, &to_device_id)?;
    let selected = rfd::AsyncFileDialog::new().set_title("Choose a file to send").pick_file().await;
    let Some(selected) = selected else {
        if !hub.is_current(&app) { return Err("direct-unavailable".into()); }
        direct.local().phase = "cancelled";
        return Ok(direct.snapshot(Some(&hub.epoch)));
    };
    if !hub.is_current(&app) { return Err("direct-unavailable".into()); }
    direct.local().phase = "sending";
    let result = async {
        let path = selected.path();
        if !safe_regular(path).map_err(|_| "direct-file-unreadable")? {
            return Err("direct-file-unreadable".into());
        }
        let file = File::open(path).await.map_err(|_| "direct-file-unreadable")?;
        let max_bytes = {
            let local = direct.local();
            local.max_bytes.min(local.hub_max_bytes)
        };
        if file.metadata().await.map_err(|_| "direct-file-unreadable")?.len() > max_bytes {
            return Err("direct-file-too-large".into());
        }
        send_payload(&app, &hub, &direct, &to_device_id, file, false).await
    }.await;
    send_result(&app, &hub, &direct, result)
}

fn ensure_peer(direct: &Direct, hub: &Hub, id: &str) -> Result<(), String> {
    let local = direct.local();
    if local.epoch.as_deref() == Some(hub.epoch.as_str()) && device_id_valid(id) && local.peers.iter().any(|peer| peer.device_id == id) {
        Ok(())
    } else {
        Err("direct-peer-unavailable".into())
    }
}

fn send_result(app: &AppHandle, hub: &Hub, direct: &Direct, result: Result<(), String>) -> Result<DirectState, String> {
    if !hub.is_current(app) { return Err("direct-unavailable".into()); }
    direct.local().phase = if result.is_ok() { "sent" } else { "failed" };
    result.map(|_| direct.snapshot(Some(&hub.epoch)))
}

#[tauri::command]
pub async fn direct_send_text(app: AppHandle, to_device_id: String, enrollment_epoch: String) -> Result<DirectState, String> {
    let direct = app.state::<Direct>();
    let _guard = direct.send_gate.try_lock().map_err(|_| "direct-send-busy")?;
    let hub = current_hub(&app).await?;
    if hub.epoch != enrollment_epoch { return Err("direct-unavailable".into()); }
    ensure_peer(&direct, &hub, &to_device_id)?;
    direct.local().phase = "sending";
    let result = async {
        let clipboard = clipboard::read_clipboard(app.clone()).await.map_err(|_| "direct-clipboard-unavailable")?;
        if !clipboard_sync::safe_for_direct(&clipboard) {
            return Err("direct-clipboard-filtered".into());
        }
        send_payload(&app, &hub, &direct, &to_device_id, io::Cursor::new(clipboard.text.into_bytes()), false).await
    }.await;
    send_result(&app, &hub, &direct, result)
}

#[tauri::command]
pub async fn direct_open_received(app: AppHandle, enrollment_epoch: String) -> Result<(), String> {
    let direct = app.state::<Direct>();
    let hub = current_hub(&app).await?;
    if hub.epoch != enrollment_epoch { return Err("direct-unavailable".into()); }
    let directory = direct.receive_dir(&hub.partition);
    controlled_directory(&directory).map_err(|_| "direct-receive-unavailable")?;
    #[cfg(target_os = "windows")]
    let program = "explorer.exe";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let program = "xdg-open";
    tokio::process::Command::new(program).arg(directory).spawn().map_err(|_| "direct-receive-unavailable")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_endpoint_excludes_reserved_addresses_and_host_forms() {
        for invalid in [
            "127.0.0.1:4290", "169.254.169.254:4290", "100.80.4.1:4290", "[fd00::1]:4290",
            "[::ffff:8.8.8.8]:4290", "[fe80::1%eth0]:4290", "192.0.2.1:4290", "[2001:db8::1]:4290",
            "host.a:4290", "site.invalid:4290", "site.test:4290", "site.example:4290",
            "100.100.100.200:4290", "168.63.129.16:4290", "192.88.99.1:4290",
            "[2001:1::1]:4290", "[2002::1]:4290", "[3fff::1]:4290",
            "host.internal:4290", "user@example.net:4290", "https://example.net:4290", "example.net:443",
        ] {
            assert!(parse_public(invalid).is_none(), "{invalid}");
        }
        for valid in ["my-peer.example.net:4290", "8.8.8.8:4290", "[2606:4700::1]:4290"] {
            assert!(parse_public(valid).is_some(), "{valid}");
        }
    }

    #[test]
    fn lan_candidates_require_matching_local_subnet() {
        let peer = Peer {
            device_id: "peer-a".into(), name: "Peer".into(), online: true,
            fingerprint: Some("a".repeat(64)), endpoints: ["10.0.0.5", "10.1.0.5"].into_iter()
                .map(|host| Endpoint { host: host.into(), kind: Route::Lan, port: 40000 }).collect(),
        };
        let network = [Interface { name: "test".into(), ip: "10.0.0.4".parse().unwrap(),
            mask: "255.255.255.0".parse().unwrap(), kind: Route::Lan }];
        let routes = candidates(&peer, &network);
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].host, "10.0.0.5");
    }

    #[test]
    fn admission_bounds_address_and_total_before_tls() {
        let mut admission = Admission::default();
        for _ in 0..12 { assert!(admission.allows("10.0.0.4".parse().unwrap())); }
        assert!(!admission.allows("10.0.0.4".parse().unwrap()));
        // The per-address rejection above also consumes one global slot.
        for suffix in 5..=39 {
            assert!(admission.allows(Ipv4Addr::new(10, 0, 0, suffix).into()));
        }
        assert!(!admission.allows("10.0.0.50".parse().unwrap()));
    }

    #[test]
    fn configured_defaults_leave_listener_and_public_route_disabled() {
        let root = tempfile::tempdir().unwrap();
        let state = Direct::new(root.path().to_owned()).snapshot(None);
        assert!(!state.enabled);
        assert!(!state.public_enabled);
        assert_eq!(state.phase, "disabled");
    }
}
