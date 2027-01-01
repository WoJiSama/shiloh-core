//! This node never interprets a Hub-supplied path, command line or program.
//! Its per-device ledger survives socket replacement and process crashes.
use crate::{
    collection::{self, digest, Cursor, ExecutableGrant, Grant},
    enrollment::{self, Identity},
    now_ms,
    protocol::{Capability, CliLiveKind, DeviceProtocolV2Frame as Frame, JobCapability, ReceiptStatus, RiskTier, StreamKind},
};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex, MutexGuard},
    time::Duration,
};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command, sync::{mpsc, oneshot, Notify}};

type Result<T, E = String> = std::result::Result<T, E>;
type Stop = (String, oneshot::Sender<()>);
const DB_ERROR: &str = "device ledger unavailable";
const DENIED: &str = "local capability unavailable";
const MAX_PENDING: usize = 128;
static AGY_SLOT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const MAX_LIVE_CREDITS: u64 = 32;

pub struct LiveTurn {
    pub generation: u64,
    pub expiry: u64,
    pub stop: Notify,
    pipe: Mutex<LivePipe>,
}

#[derive(Default)]
struct LivePipe {
    watch: Option<(String, u64)>,
    credits: u64,
    seq: u64,
    sent: u64,
    recent: String,
    floor: u64,
}

impl LiveTurn {
    pub fn new(generation: u64, expiry: u64) -> Self {
        Self { generation, expiry, stop: Notify::new(), pipe: Mutex::new(LivePipe::default()) }
    }

    pub fn watch(&self, start: bool, id: String, epoch: u64, after_seq: u64) {
        if let Ok(mut pipe) = self.pipe.lock() {
            if start {
                pipe.watch = Some((id,epoch));
                // Reject queued output from a prior watch. Sequence zero is
                // also the protocol's empty-cursor sentinel.
                pipe.floor = pipe.seq.max(if after_seq == 0 { 0 } else { after_seq.saturating_add(1) });
                let acknowledged = if after_seq == 0 { 0 } else { after_seq.saturating_add(1) };
                pipe.sent = pipe.sent.min(acknowledged);
            }
            else if pipe.watch.as_ref().is_some_and(|(key,e)| key == &id && *e == epoch) { pipe.watch = None; }
            else { return; }
            pipe.credits = 0;
        }
    }

    pub fn disconnected(&self) {
        if let Ok(mut pipe) = self.pipe.lock() {
            pipe.watch = None;
            pipe.credits = 0;
        }
    }

    pub fn credit(&self, credits: u64) {
        if let Ok(mut pipe) = self.pipe.lock() {
            if pipe.watch.is_some() { pipe.credits = pipe.credits.saturating_add(credits).min(MAX_LIVE_CREDITS); }
        }
    }

    pub fn may_send(&self, seq: u64, kind: &CliLiveKind) -> bool {
        self.pipe.lock().is_ok_and(|pipe| pipe.watch.is_some() && (seq >= pipe.floor || *kind == CliLiveKind::Gap))
    }

    fn emit(&self, id: &str, output: &mpsc::Sender<Frame>, event: (CliLiveKind, &str), device_secret: &str) {
        let Ok(mut pipe) = self.pipe.lock() else { return };
        let (mut kind, mut text) = event;
        let seq = pipe.seq;
        pipe.seq += 1;
        let combined = format!("{}{}",pipe.recent,text);
        if text.is_empty() || text.len() > 2048 || !shareable(&combined) ||
            (!device_secret.is_empty() && combined.contains(device_secret)) {
            kind = CliLiveKind::Gap;
            text = "…";
            pipe.recent.clear();
        } else {
            let mut offset = combined.len().saturating_sub(8192);
            while !combined.is_char_boundary(offset) { offset += 1; }
            pipe.recent = combined[offset..].to_owned();
        }
        if pipe.watch.is_some() && pipe.credits > 0 && output.try_send(Frame::CliLive {
            execution_id:id.to_owned(), lease_generation:self.generation, seq, kind, text:text.to_owned(), progress:None,
        }).is_ok() {
            pipe.credits -= 1;
            pipe.sent = pipe.seq;
        }
    }

    fn flush_gap(&self, id: &str, output: &mpsc::Sender<Frame>) {
        let Ok(mut pipe) = self.pipe.lock() else { return };
        pipe.recent.clear();
        if pipe.sent < pipe.seq && pipe.watch.is_some() && pipe.credits > 0 && output.try_send(Frame::CliLive {
            execution_id:id.to_owned(), lease_generation:self.generation, seq:pipe.seq-1,
            kind:CliLiveKind::Gap, text:"…".into(), progress:None,
        }).is_ok() { pipe.credits -= 1; pipe.sent = pipe.seq; }
    }

    pub fn catch_up(&self, id: &str, output: &mpsc::Sender<Frame>) {
        let Ok(mut pipe) = self.pipe.lock() else { return };
        if pipe.floor == 0 || pipe.sent >= pipe.floor || pipe.watch.is_none() || pipe.credits == 0 { return; }
        if output.try_send(Frame::CliLive {
            execution_id:id.to_owned(), lease_generation:self.generation, seq:pipe.floor-1,
            kind:CliLiveKind::Gap, text:"…".into(), progress:None,
        }).is_ok() {
            pipe.credits -= 1;
            pipe.sent = pipe.floor;
        }
    }
}

// Match cliLiveWindow.ts. A live fragment cannot yet prove a price is
// complete, so reserve the unit price exception for the final plan.
static PROTECTED_TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)bearer\s|sk-|eyJ[a-z0-9_.-]{12}|api[_ -]?key|access[_ -]?token|authorization|password|secret|-----begin|[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]").unwrap());
static TOKEN_FIELD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)token\s*[:=]").unwrap());

fn shareable(text: &str) -> bool {
    !text.chars().any(char::is_control) && !PROTECTED_TEXT.is_match(text) && !TOKEN_FIELD.is_match(text)
}

fn shareable_plan(text: &str) -> bool {
    static PRICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(
        r"(?i)^token[ \t]*:[ \t]*(?:(?:US)?[$¥￥€£][ \t]*[0-9]+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?[ \t]*(?:元|美元|USD|CNY|RMB|EUR)|([0-9]+\.[0-9]+))(?:$|[\s,，。;；、)）]|\.(?:$|\s))").unwrap());
    static UNIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(
        r"(?i)(?:(?:^|[^a-z0-9_])per[ \t]+|每[ \t]*(?:(?:[0-9]+[km万千]?|百万|万|千|百)[ \t]*)?(?:个[ \t]*)?)$").unwrap());
    if text.len() > 8192 || text.trim().is_empty() || PROTECTED_TEXT.is_match(text) { return false; }
    TOKEN_FIELD.find_iter(text).all(|field| {
        let prefix = &text[..field.start()];
        if prefix.ends_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')) { return false; }
        let Some(price) = PRICE.captures(&text[field.start()..]) else { return false; };
        price.get(1).is_none() || UNIT.is_match(prefix)
    })
}

#[derive(Serialize, Deserialize)]
struct Delivery {
    key: String,
    before: Cursor,
    next: Cursor,
    grant_hash: String,
}

pub struct Jobs {
    directory: PathBuf,
    ledger: Mutex<Connection>,
    active: Mutex<HashMap<String, Stop>>,
}

fn encode<T: Serialize>(val: &T) -> Result<String> {
    serde_json::to_string(val).map_err(|_| "invalid local record".into())
}

fn decode<T: serde::de::DeserializeOwned>(val: &str) -> Result<T> {
    serde_json::from_str(val).map_err(|_| "invalid local record".into())
}

fn receipt(id: &str, generation: u64, status: ReceiptStatus, hash: String) -> Frame {
    Frame::Receipt { execution_id: id.to_owned(), lease_generation: generation, status,
        evidence_sha256: hash, artifact_id: None, workflow_plan: None, workflow_session_id: None }
}

fn grants(root: &Path) -> Result<(Vec<Grant>, String)> {
    let file = collection::local_file(&root.join("grants.json"))?;
    let mut data = Vec::new();
    file.take(262145).read_to_end(&mut data).map_err(|_| DENIED)?;
    if data.len() > 262144 { return Err(DENIED.into()); }
    let values: Vec<Grant> = serde_json::from_slice(&data).map_err(|_| DENIED)?;
    if values.len() > 64 { return Err(DENIED.into()); }
    Ok((values, digest(&data)))
}

fn authorized(root: &Path, frame: &Frame) -> Result<(Grant, String)> {
    let (workspace_id,profile_id,id,expires_at) = match frame {
        Frame::Job { workspace_id,profile_id,session_id:Some(id),expires_at,.. } |
        Frame::CliTurnOffer { workspace_id,profile_id,session_id:id,expires_at,.. } => (workspace_id,profile_id,id,expires_at),
        _ => return Err(DENIED.into()),
    };
    let (rules, hash) = grants(root)?;
    let mut candidates = rules.into_iter().filter(|r| &r.workspace_id == workspace_id &&
        &r.profile_id == profile_id && &r.session_id == id && r.expires_at >= *expires_at && r.expires_at > now_ms());
    let rule = candidates.next().ok_or(DENIED)?;
    if candidates.next().is_some() { return Err(DENIED.into()); }
    Ok((rule, hash))
}

// Only a durable terminal CLI workflow receipt may outlive its lease. A
// collection delivery still needs a live lease and must revalidate its grant.
// Legacy remote sessions also use cli_turn_offer, but omit the workflow
// adapter, permission mode and explicit session continuation decision.
const RECEIPT_GRACE_MS: u64 = 24 * 60 * 60 * 1000;
const REPLAYABLE_RECEIPT: &str = "acknowledged=0 AND receipt IS NOT NULL AND
    (expiry > ?1 OR (expiry > ?2 AND delivery IS NULL AND
        json_extract(request, '$.type') = 'cli_turn_offer' AND
        json_extract(request, '$.adapter') IN ('codex', 'agy', 'dsh') AND
        json_extract(request, '$.mode') IN ('read_only', 'controlled_write') AND
        json_type(request, '$.continueSession') IN ('true', 'false') AND
        json_extract(receipt, '$.type') = 'receipt' AND
        json_extract(receipt, '$.status') IN ('succeeded', 'failed', 'unknown') AND
        json_extract(receipt, '$.artifactId') IS NULL))";

impl Jobs {
    pub fn open(data_dir: &Path) -> Result<Self> {
        let directory = collection::directory(data_dir)?;
        let path = directory.join("jobs.sqlite");
        if path.try_exists().map_err(|_| DB_ERROR)? { collection::local_file(&path)?; }
        let mut db = Connection::open(path).map_err(|_| DB_ERROR)?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS runs(
                id TEXT PRIMARY KEY, generation INTEGER NOT NULL, request TEXT NOT NULL, expiry INTEGER NOT NULL,
                receipt TEXT, acknowledged INTEGER NOT NULL DEFAULT 0, delivery TEXT, cursor_key TEXT UNIQUE
            ) STRICT;
            CREATE TABLE IF NOT EXISTS cursors(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;")
            .map_err(|_| DB_ERROR)?;
        let tx = db.transaction().map_err(|_| DB_ERROR)?;
        {
            let mut stmt = tx.prepare("SELECT id,generation FROM runs WHERE receipt IS NULL").map_err(|_| DB_ERROR)?;
            let interrupted = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?,r.get::<_,u64>(1)?))).map_err(|_| DB_ERROR)?;
            for row in interrupted {
                let (id,generation) = row.map_err(|_| DB_ERROR)?;
                let result = receipt(&id,generation,ReceiptStatus::Unknown,digest(b"interrupted"));
                tx.execute("UPDATE runs SET receipt=?,cursor_key=NULL,delivery=NULL WHERE id=?",params![encode(&result)?,id])
                    .map_err(|_| DB_ERROR)?;
            }
        }
        tx.commit().map_err(|_| DB_ERROR)?;
        Ok(Self { directory, ledger: Mutex::new(db), active: Mutex::new(HashMap::new()) })
    }

    fn db(&self) -> Result<MutexGuard<'_,Connection>> { self.ledger.lock().map_err(|_| DB_ERROR.into()) }

    pub fn capabilities(&self) -> Vec<Capability> {
        let mut caps = vec![
            Capability { id: "device.status".into(), risk_tier: RiskTier::L0Read },
            Capability { id: "task.receipt".into(), risk_tier: RiskTier::L0Read },
        ];
        if let Ok((grants, _)) = grants(&self.directory) {
            let active = |g: &Grant| g.expires_at > now_ms();
            if grants.iter().any(|g| active(g) && g.records.is_some()) {
                caps.push(Capability { id: "session.index".into(), risk_tier: RiskTier::L0Read });
            }
            if grants.iter().any(|g| active(g) && g.records.is_some() && g.export_messages) {
                caps.push(Capability { id: "session.collect".into(), risk_tier: RiskTier::L2ConfirmRequired });
            }
            if grants.iter().any(|g| active(g) && g.codex.is_some()) {
                for name in ["cli.resume", "cli.cancel"] {
                    caps.push(Capability { id: name.into(), risk_tier: RiskTier::L2ConfirmRequired });
                }
            }
            if grants.iter().any(|g| active(g) && (g.remote_codex.is_some() ||
                g.host_cli.as_ref().is_some_and(|cli| cli.restricted_environment))) {
                for name in ["cli.turn.v1","cli.interrupt.v1","session.watch.v1","session.live.v1"] {
                    caps.push(Capability { id:name.into(), risk_tier:RiskTier::L2ConfirmRequired });
                }
            }
            if grants.iter().any(|g| active(g) && g.host_cli.as_ref().is_some_and(|cli| cli.restricted_environment)) {
                caps.push(Capability { id:"cli.workflow.v1".into(), risk_tier:RiskTier::L2ConfirmRequired });
            }
            if grants.iter().any(|g| active(g) && g.ide.is_some()) {
                caps.push(Capability { id:"workspace.open_ide.v1".into(), risk_tier:RiskTier::L2ConfirmRequired });
            }
        }
        caps
    }

    fn begin(&self, frame: &Frame, key: Option<&str>) -> Result<bool> {
        let (execution_id,lease_generation,expires_at) = match frame {
            Frame::Job {execution_id,lease_generation,expires_at,..} |
            Frame::CliTurnOffer {execution_id,lease_generation,expires_at,..} => (execution_id,lease_generation,expires_at),
            _ => return Err(DENIED.into()),
        };
        if *expires_at <= now_ms() { return Err("expired lease".into()); }
        let request = encode(frame)?;
        let mut db = self.db()?;
        let tx = db.transaction().map_err(|_| DB_ERROR)?;
        let previous: Option<String> = tx.query_row("SELECT request FROM runs WHERE id=?", [execution_id], |r| r.get(0))
            .optional().map_err(|_| DB_ERROR)?;
        if let Some(existing) = previous {
            if existing != request { return Err("conflicting execution identity".into()); }
            return Ok(false);
        }
        tx.execute("UPDATE runs SET delivery=NULL,cursor_key=NULL WHERE expiry<=? AND delivery IS NOT NULL",[now_ms()])
            .map_err(|_| DB_ERROR)?;
        let pending: usize = tx.query_row("SELECT count(*) FROM runs WHERE acknowledged=0 AND expiry>?", [now_ms()],|r| r.get(0))
            .map_err(|_| DB_ERROR)?;
        if pending >= MAX_PENDING { return Err("receipt backpressure".into()); }
        tx.execute("INSERT INTO runs(id,generation,request,expiry,cursor_key) VALUES(?,?,?,?,?)",
            params![execution_id,lease_generation,request,expires_at,key]).map_err(|_| DB_ERROR)?;
        tx.commit().map_err(|_| DB_ERROR)?;
        Ok(true)
    }

    fn finish(&self, id: &str, frame: Frame, delivery: Option<Delivery>) -> Result<()> {
        let metadata = delivery.as_ref().map(encode).transpose()?;
        let updated = self.db()?.execute("UPDATE runs SET receipt=?,delivery=?,cursor_key=CASE WHEN ? IS NULL THEN NULL ELSE cursor_key END
            WHERE id=? AND receipt IS NULL", params![encode(&frame)?,metadata,metadata,id]).map_err(|_| DB_ERROR)?;
        if updated != 1 { return Err(DB_ERROR.into()); }
        Ok(())
    }

    fn collect(&self, frame: &Frame, key: String, body: bool) -> Result<(String, Delivery)> {
        let (grant, grant_hash) = authorized(&self.directory, frame)?;
        let saved: Option<String> = self.db()?.query_row("SELECT value FROM cursors WHERE key=?", [&key], |r| r.get(0))
            .optional().map_err(|_| DB_ERROR)?;
        let before = saved.as_deref().map(decode::<Cursor>).transpose()?.unwrap_or_default();
        let window = collection::read_window(&grant, &before, body)?;
        let next = window.next.ok_or("missing cursor")?;
        Ok((digest(window.wire.as_bytes()), Delivery { key, before, next, grant_hash }))
    }

    pub async fn handle(&self, frame: Frame, output: mpsc::Sender<Frame>) -> Result<()> {
        if let Frame::Cancel { execution_id, task_id, lease_generation, workspace_id, profile_id,
                expires_at, job_capability: JobCapability::CliResume, job_risk_tier: RiskTier::L2ConfirmRequired,
                session_id, artifact_id, .. } = &frame {
            let expected = Frame::Job { execution_id: execution_id.clone(), task_id: task_id.clone(),
                lease_generation: *lease_generation, workspace_id: workspace_id.clone(), profile_id: profile_id.clone(),
                expires_at: *expires_at, capability: JobCapability::CliResume, session_id: session_id.clone(),
                artifact_id: artifact_id.clone() };
            let mut active = self.active.lock().map_err(|_| DB_ERROR)?;
            if *expires_at <= now_ms() || active.get(execution_id).map(|pair| &pair.0) != Some(&encode(&expected)?) {
                return Err(DENIED.into());
            }
            if let Some((_,stop)) = active.remove(execution_id) { let _ = stop.send(()); }
            return Ok(());
        }
        let Frame::Job { execution_id: id, lease_generation: generation, capability, expires_at,
                    workspace_id, profile_id, session_id, artifact_id, .. } = &frame else { return Err(DENIED.into()) };
        let collect = matches!(capability, JobCapability::SessionIndex | JobCapability::SessionCollect);
        let key = if collect { Some(digest(encode(&(workspace_id,profile_id,session_id,capability))?.as_bytes())) } else { None };
        if !self.begin(&frame,key.as_deref())? { return Ok(()); }
        let mut delivery = None;
        let mut state = ReceiptStatus::Succeeded;
        let mut hash = digest(b"local-policy-denied");
        if artifact_id.is_some() {
            state = ReceiptStatus::Failed;
        } else if let Some(key) = key {
            match self.collect(&frame, key, *capability == JobCapability::SessionCollect) {
                Ok((evidence, metadata)) => { hash = evidence; delivery = Some(metadata); }
                Err(_) => { state = ReceiptStatus::Failed; }
            }
        } else if *capability == JobCapability::DeviceStatus {
            hash = digest(format!("online:{}",std::env::consts::OS).as_bytes());
        } else if *capability == JobCapability::CliResume {
            let (stop, stopped) = oneshot::channel();
            self.active.lock().map_err(|_| DB_ERROR)?.insert(id.clone(), (encode(&frame)?,stop));
            let result = run_codex(&self.directory,&frame,id,*expires_at,stopped).await;
            self.active.lock().map_err(|_| DB_ERROR)?.remove(id);
            match result {
                Ok((status,evidence)) => { state = status; hash = evidence; }
                Err(_) => state = ReceiptStatus::Failed,
            }
        } else {
            state = ReceiptStatus::Failed;
        }
        let result = receipt(id,*generation,state,hash);
        self.finish(id,result.clone(),delivery)?;
        // Best-effort wake-up only. The sender always fetches durable evidence
        // and the corresponding acknowledged window from the ledger.
        let _ = output.try_send(result);
        Ok(())
    }

    pub async fn handle_turn(&self, frame: Frame, client: &reqwest::Client, identity: &Identity,
                             live: &LiveTurn, output: mpsc::Sender<Frame>) -> Result<()> {
        let Frame::CliTurnOffer {execution_id:id,lease_generation:generation,session_id,expires_at,
            briefing_id,briefing_sha256,adapter,mode,run_id,worktree_id,allow_native_subagents,continue_session,workflow_phase,workflow_resume_id,child_id,..} =
            &frame else { return Err(DENIED.into()) };
        let (grant, grant_hash) = authorized(&self.directory,&frame)?;
        let adapter = adapter.as_deref().unwrap_or("codex");
        let mode = mode.as_deref().unwrap_or("read_only");
        let writes = mode == "controlled_write";
        let subagents = allow_native_subagents.unwrap_or(false);
        let resume = continue_session.unwrap_or(true);
        let planning = workflow_phase.as_deref() == Some("plan");
        let resumed = workflow_resume_id.as_deref().or_else(|| resume.then_some(session_id.as_str()));
        if workflow_phase.as_deref().is_some_and(|phase| !matches!(phase,"plan" | "execute")) ||
            resumed.is_some_and(|id| !native_id(id)) || (planning && (writes || resume)) || (workflow_resume_id.is_some() && !resume) ||
            (workflow_phase.as_deref() == Some("execute") && !writes) { return Err(DENIED.into()); }
        if !matches!(adapter,"codex" | "agy" | "dsh") ||
            !matches!(mode,"read_only" | "controlled_write") || (subagents && !writes) ||
            ((!writes) && (run_id.is_some() || worktree_id.is_some() || child_id.is_some())) ||
            (adapter == "codex" && resume && resumed.map_or(true,|id| uuid::Uuid::parse_str(id).is_err())) ||
            (adapter == "agy" && (writes || resume)) { return Err(DENIED.into()); }
        let _agy_slot = if adapter == "agy" { Some(AGY_SLOT.try_lock().map_err(|_| DENIED)?) } else { None };
        let workspace = collection::directory(&grant.root)?;
        let mut cwd = workspace.clone();
        let executable = if let Some(cli) = grant.host_cli {
            if cli.adapter != adapter || !cli.restricted_environment || (subagents && !cli.allow_native_subagents) {
                return Err(DENIED.into());
            }
            // Only Codex has verified per-turn sandbox flags. A fixed native
            // environment may serve exactly the permission set reviewed locally.
            if adapter != "codex" && (cli.allow_native_subagents != subagents ||
                cli.run_id.is_some() != writes || cli.worktree.is_some() != writes ||
                cli.worktree_id.is_some() != writes) { return Err(DENIED.into()); }
            if writes {
                let expected_run = run_id.as_deref().ok_or(DENIED)?;
                if cli.run_id.as_deref() != Some(expected_run) || worktree_id.is_none() ||
                    cli.worktree_id.as_ref() != worktree_id.as_ref() || cli.child_id.as_ref() != child_id.as_ref() { return Err(DENIED.into()); }
                cwd = verified_worktree(&cwd,cli.worktree.as_deref().ok_or(DENIED)?,expected_run,child_id.as_deref()).await?;
            }
            let executable = verified_executable(ExecutableGrant { executable: cli.executable, sha256: cli.sha256 }, &[adapter]).await?;
            probe_adapter(&executable,adapter,&cli.version).await?;
            executable
        } else {
            if adapter != "codex" || writes || !resume { return Err(DENIED.into()); }
            verified_executable(grant.remote_codex.ok_or(DENIED)?, &["codex"]).await?
        };
        if !self.begin(&frame,None)? { return Ok(()); }
        let metadata = Mutex::new((None::<String>,None::<String>));
        let observe = |session: Option<&str>, message: Option<&str>| {
            if let Ok(mut pair) = metadata.lock() {
                if let Some(session) = session { pair.0 = Some(session.to_owned()); }
                if planning {
                    if let Some(text) = message {
                        pair.1 = (shareable_plan(text) && !text.contains(identity.token.as_str())).then(|| text.to_owned());
                    }
                }
            }
        };
        let result: Result<(ReceiptStatus,String)> = async {
            let prompt = tokio::select! {
                biased;
                _ = live.stop.notified() => return Ok((ReceiptStatus::Failed,digest(b"interrupted"))),
                result = claim_briefing(client,identity,briefing_id,briefing_sha256) => match result {
                    Ok(prompt) => prompt,
                    // No local process was started. Only the Hub knows whether it
                    // released the briefing, so leave the disposition to its ledger.
                    Err(_) => return Ok((ReceiptStatus::Failed, digest(b"briefing-not-received"))),
                },
            };
            let check = || matches!(authorized(&self.directory,&frame),Ok((_,ref current)) if current == &grant_hash);
            if writes {
                cwd = verified_worktree(&workspace,&cwd,run_id.as_deref().ok_or(DENIED)?,child_id.as_deref()).await?;
            }
            if !check() || *expires_at <= now_ms() || prompt.contains(identity.token.as_str()) { return Err(DENIED.into()); }
            let stop = live.stop.notified();
            let emit = |event: (CliLiveKind, &str)| live.emit(id,&output,event,&identity.token);
            if adapter == "codex" {
                execute_codex(executable,cwd,resumed,&prompt,*expires_at,stop,check,emit,true,
                    writes,subagents,observe).await
            } else {
                execute_headless(executable,cwd,adapter,resumed,&prompt,*expires_at,
                    stop,check,emit,observe).await
            }
        }.await;
        live.flush_gap(id,&output);
        let (status,evidence) = result.unwrap_or((ReceiptStatus::Failed,digest(b"briefing-or-local-policy")));
        let (session,plan) = metadata.into_inner().map_err(|_| DENIED)?;
        let mut receipt = receipt(id,*generation,status,evidence);
        if let Frame::Receipt { status,evidence_sha256,workflow_plan,workflow_session_id,.. } = &mut receipt {
            if matches!(status,ReceiptStatus::Succeeded) {
                if planning && plan.is_none() {
                    *status = ReceiptStatus::Failed;
                    *evidence_sha256 = digest(b"workflow_plan_rejected");
                } else if workflow_phase.is_some() || workflow_resume_id.is_some() || mode != "read_only" || continue_session.is_some() {
                    *workflow_plan = plan; *workflow_session_id = session;
                }
            }
        }
        self.finish(id,receipt.clone(),None)?;
        let _ = output.try_send(receipt);
        Ok(())
    }

    pub async fn open_ide(&self, workspace: &str, profile: &str) -> bool {
        let Ok((rules, grant_hash)) = grants(&self.directory) else { return false };
        let mut matching = rules.into_iter().filter(|grant| grant.workspace_id == workspace &&
            grant.profile_id == profile && grant.expires_at > now_ms() && grant.ide.is_some());
        let Some(first) = matching.next() else { return false };
        let config = first.ide.expect("matched a configured IDE");
        if matching.any(|other| other.root != first.root || other.ide.as_ref().is_some_and(|ide|
            ide.executable != config.executable || ide.sha256 != config.sha256)) { return false; }
        let Ok(root) = collection::directory(&first.root) else { return false };
        let Ok(executable) = verified_executable(config,&["code","cursor"]).await else { return false };
        if first.expires_at <= now_ms() || !matches!(grants(&self.directory),Ok((_,ref current)) if current == &grant_hash) {
            return false;
        }
        crate::workspace_ide::launch(executable,&root)
    }

    pub fn unacknowledged(&self) -> Result<Vec<Frame>> {
        let db = self.db()?;
        let now = now_ms();
        let mut stmt = db.prepare(&format!(
            "SELECT receipt FROM runs WHERE {REPLAYABLE_RECEIPT} ORDER BY rowid LIMIT 128"
        )).map_err(|_| DB_ERROR)?;
        let rows = stmt.query_map(params![now, now.saturating_sub(RECEIPT_GRACE_MS)],
            |r| r.get::<_, String>(0)).map_err(|_| DB_ERROR)?;
        rows.map(|s| decode(&s.map_err(|_| DB_ERROR)?)).collect()
    }

    pub fn pending_stream(&self, id: &str, generation: u64) -> Result<(u64, Vec<Frame>)> {
        let now = now_ms();
        let (request, evidence, metadata, expiry): (String,String,Option<String>,u64) = self.db()?.query_row(
            &format!("SELECT request,receipt,delivery,expiry FROM runs WHERE {REPLAYABLE_RECEIPT} AND id=?3 AND generation=?4"),
            params![now, now.saturating_sub(RECEIPT_GRACE_MS), id, generation],
            |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(|_| DB_ERROR)?;
        let Some(saved) = metadata else { return Ok((expiry, vec![])) };
        if expiry <= now_ms() { return Err("expired lease".into()); }
        let delivery: Delivery = decode(&saved)?;
        let frame: Frame = decode(&request)?;
        let (grant, hash) = authorized(&self.directory,&frame)?;
        if delivery.grant_hash != hash { return Err("grant changed".into()); }
        let body = matches!(frame, Frame::Job { capability: JobCapability::SessionCollect, .. });
        let window = collection::read_until(&grant,&delivery.before,body,Some(delivery.next.offset))?;
        let Frame::Receipt { evidence_sha256, .. } = decode(&evidence)? else { return Err(DB_ERROR.into()) };
        if window.next.as_ref() != Some(&delivery.next) || digest(window.wire.as_bytes()) != evidence_sha256 {
            return Err("collection window changed".into());
        }
        let mut result = Vec::new();
        let stream_id = uuid::Uuid::new_v4().to_string();
        let mut chars = window.wire.chars().peekable();
        while chars.peek().is_some() {
            let mut text = String::new();
            while let Some(c) = chars.peek() {
                if text.len() + c.len_utf8() > 2048 { break; }
                text.push(chars.next().ok_or(DB_ERROR)?);
            }
            result.push(Frame::Stream { stream_id: stream_id.clone(), sequence: result.len() as u64,
                kind: StreamKind::Delta, text: Some(text), execution_id: id.into(), lease_generation: generation });
        }
        result.push(Frame::Stream { stream_id, sequence: result.len() as u64, kind: StreamKind::End, text: None,
            execution_id: id.into(), lease_generation: generation });
        Ok((expiry, result))
    }

    pub fn acknowledge(&self, id: &str, generation: u64) -> Result<()> {
        let mut db = self.db()?;
        let tx = db.transaction().map_err(|_| DB_ERROR)?;
        let saved: Option<String> = tx.query_row("SELECT delivery FROM runs WHERE id=? AND generation=? AND receipt IS NOT NULL",
            params![id,generation], |r| r.get(0)).map_err(|_| DB_ERROR)?;
        if let Some(saved) = saved {
            let delivery: Delivery = decode(&saved)?;
            tx.execute("INSERT INTO cursors VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![delivery.key,encode(&delivery.next)?]).map_err(|_| DB_ERROR)?;
        }
        tx.execute("UPDATE runs SET acknowledged=1,delivery=NULL,cursor_key=NULL WHERE id=? AND generation=?",
            params![id,generation]).map_err(|_| DB_ERROR)?;
        tx.commit().map_err(|_| DB_ERROR.to_owned())
    }
}

async fn claim_briefing(client: &reqwest::Client, identity: &Identity, id: &str, sha256: &str) -> Result<zeroize::Zeroizing<String>> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Briefing { prompt: String }
    let url = enrollment::endpoint_for(&identity.hub, "/device/v2/cli-briefing", enrollment::allows_http(identity))?;
    let mut response = client.post(url).bearer_auth(&identity.token)
        .json(&serde_json::json!({"deviceId":identity.device_id.as_ref().ok_or(DENIED)?,"briefingId":id}))
        .send().await.map_err(|_| DENIED)?.error_for_status().map_err(|_| DENIED)?;
    let mut body = zeroize::Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| DENIED)? {
        if body.len() + chunk.len() > 98_320 { return Err(DENIED.into()); }
        body.extend_from_slice(&chunk);
    }
    let Briefing {prompt} = serde_json::from_slice(&body).map_err(|_| DENIED)?;
    let prompt = zeroize::Zeroizing::new(prompt);
    if prompt.trim().is_empty() || prompt.len() > 16_384 || prompt.contains('\0') || digest(prompt.as_bytes()) != sha256 {
        return Err(DENIED.into());
    }
    Ok(prompt)
}

async fn verified_executable(config: ExecutableGrant, names: &[&str]) -> Result<PathBuf> {
    let path = config.executable;
    let expected = config.sha256;
    let name = path.file_name().and_then(|v| v.to_str()).ok_or(DENIED)?;
    if !path.is_absolute() || !names.iter().any(|base| {
        if cfg!(windows) { name.strip_suffix(".exe") == Some(*base) } else { name == *base }
    }) || expected.len() != 64 { return Err(DENIED.into()); }
    collection::directory(path.parent().ok_or(DENIED)?)?;
    tokio::task::spawn_blocking(move || -> Result<PathBuf> {
        let mut input = collection::local_file(&path)?;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; 65536];
        if input.metadata().map_err(|_| DENIED)?.len() > 512 * 1024 * 1024 { return Err(DENIED.into()); }
        let mut size = 0usize;
        loop {
            let n = input.read(&mut buffer).map_err(|_| DENIED)?;
            if n == 0 { break; }
            size += n;
            if size > 512 * 1024 * 1024 { return Err(DENIED.into()); }
            hasher.update(&buffer[..n]);
        }
        if hex::encode(hasher.finalize()) != expected { return Err(DENIED.into()); }
        path.canonicalize().map_err(|_| DENIED.into())
    }).await.map_err(|_| DENIED)?
}

// A single launch boundary for approved programs, read-only probes and Git metadata checks.
fn local_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.env_clear().kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
}

async fn probe_adapter(executable: &Path, adapter: &str, version: &str) -> Result<()> {
    if version.is_empty() || version.len() > 256 { return Err(DENIED.into()); }
    let read = |args: Vec<&'static str>| async move {
        let mut command = local_command(executable);
        command.args(args).env_clear().kill_on_drop(true).stdin(Stdio::null()).stderr(Stdio::null());
        for name in ["SystemRoot","WINDIR","SystemDrive","TEMP","TMP"] {
            if let Some(value) = std::env::var_os(name) { command.env(name,value); }
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let output = tokio::time::timeout(Duration::from_secs(3),command.output())
            .await.map_err(|_| DENIED)?.map_err(|_| DENIED)?;
        if !output.status.success() || output.stdout.len() > 256 * 1024 { return Err(DENIED); }
        String::from_utf8(output.stdout).map_err(|_| DENIED)
    };
    if read(vec!["--version"]).await?.trim() != version { return Err(DENIED.into()); }
    let usage = read(if adapter == "codex" { vec!["exec","--help"] } else { vec!["--help"] }).await?;
    let expected: &[&str] = match adapter {
        "codex" => &["--sandbox","read-only","workspace-write","--json"],
        "agy" => &["--headless","--output-format","json","--prompt"],
        "dsh" => &["--profile","headless","acp"],
        _ => return Err(DENIED.into()),
    };
    if expected.iter().any(|flag| !usage.contains(*flag)) { return Err(DENIED.into()); }
    if adapter == "codex" {
        let resume = read(vec!["exec","resume","--help"]).await?;
        if ["SESSION_ID","--ignore-user-config","--ignore-rules","--web-search","--json"]
            .iter().any(|flag| !resume.contains(*flag)) { return Err(DENIED.into()); }
    }
    Ok(())
}
fn valid_branch_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 80 && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn verified_worktree(workspace: &Path, candidate: &Path, run_id: &str, child_id: Option<&str>) -> Result<PathBuf> {
    if !valid_branch_id(run_id) || child_id.is_some_and(|child| !valid_branch_id(child)) { return Err(DENIED.into()); }
    let branch = if let Some(child) = child_id {
        format!("refs/heads/shiloh/subtask/{run_id}/{child}")
    } else {
        format!("refs/heads/shiloh/run/{run_id}")
    };
    let root = collection::directory(candidate)?;
    if root == workspace || root.starts_with(workspace) || workspace.starts_with(&root) {
        return Err(DENIED.into());
    }
    async fn git(root: &Path, args: &[&str]) -> Result<String> {
        let output = tokio::time::timeout(Duration::from_secs(3),local_command("git").args(args)
            .current_dir(root).env("PATH",std::env::var_os("PATH").ok_or(DENIED)?)
            .env("GIT_CONFIG_NOSYSTEM","1").env("GIT_CONFIG_GLOBAL",if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_OPTIONAL_LOCKS","0").env("GIT_TERMINAL_PROMPT","0")
            .env("GIT_ALLOW_PROTOCOL","").env("GIT_NO_LAZY_FETCH","1")
            .stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output()).await
            .map_err(|_| DENIED)?.map_err(|_| DENIED)?;
        if !output.status.success() || output.stdout.len() > 4096 { return Err(DENIED.into()); }
        Ok(String::from_utf8(output.stdout).map_err(|_| DENIED)?.trim_end().to_owned())
    }
    let top = git(&root,&["rev-parse","--show-toplevel"]).await?;
    let common = ["rev-parse","--path-format=absolute","--git-common-dir"];
    if Path::new(&top).canonicalize().map_err(|_| DENIED)? != root ||
        git(&root,&common).await? != git(workspace,&common).await? ||
        git(&root,&["symbolic-ref","HEAD"]).await? != branch {
        return Err(DENIED.into());
    }
    Ok(root)
}

fn native_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 96 && value.as_bytes()[0].is_ascii_alphanumeric() &&
        value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'.' | b'_' | b':' | b'-'))
}

fn native_command(program: PathBuf) -> Command {
    let mut command = local_command(program);
    #[cfg(unix)]
    command.process_group(0);
    command
}

async fn stop_native(child: &mut tokio::process::Child) -> bool {
    if let Some(pid) = child.id() {
        #[cfg(windows)]
        if let Some(system) = std::env::var_os("SystemRoot") {
            let exe = PathBuf::from(system).join("System32").join("taskkill.exe");
            let mut kill = local_command(exe);
            kill.args(["/pid",&pid.to_string(),"/t","/f"])
                .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            let _ = tokio::time::timeout(Duration::from_secs(2),kill.status()).await;
        }
        #[cfg(unix)]
        {
            let mut kill = local_command("/bin/kill");
            kill.args(["-KILL","--",&format!("-{pid}")])
                .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            let _ = tokio::time::timeout(Duration::from_secs(2),kill.status()).await;
        }
    }
    matches!(tokio::time::timeout(Duration::from_secs(2),child.kill()).await, Ok(Ok(())))
}

// A probe may outlive its offer. Recheck the grant, cancellation and clock
// after it completes, without yielding again between the last check and spawn.
async fn guarded_spawn<T>(
    expiry: u64, stopped: impl std::future::Future, check: impl Fn() -> bool,
    now: impl Fn() -> u64, probe: impl std::future::Future<Output = bool>,
    spawn: impl FnOnce() -> std::io::Result<T>,
) -> Result<T, &'static str> {
    use futures_util::FutureExt;
    let remaining = expiry.saturating_sub(now());
    if remaining == 0 { return Err("expired"); }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(remaining);
    tokio::pin!(stopped);
    let ready = tokio::select! {
        biased;
        _ = &mut stopped => return Err("interrupted"),
        _ = tokio::time::sleep_until(deadline) => return Err("expired"),
        ready = probe => ready,
    };
    let allowed = ready && check();
    if stopped.now_or_never().is_some() { return Err("interrupted"); }
    if now() >= expiry || tokio::time::Instant::now() >= deadline { return Err("expired"); }
    if !allowed { return Err(DENIED); }
    spawn().map_err(|_| DENIED)
}

async fn execute_headless(
    executable: PathBuf, cwd: PathBuf, adapter: &str, session: Option<&str>, prompt: &str, expiry: u64,
    stopped: impl std::future::Future, check: impl Fn() -> bool,
    emit: impl for<'a> Fn((CliLiveKind, &'a str)), observe: impl Fn(Option<&str>,Option<&str>),
) -> Result<(ReceiptStatus,String)> {
    let mut command = native_command(executable);
    command.current_dir(&cwd).env_clear().kill_on_drop(true)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    for name in ["HOME","USERPROFILE","SystemRoot","WINDIR","SystemDrive","TEMP","TMP","LOCALAPPDATA","APPDATA"] {
        if let Some(value) = std::env::var_os(name) { command.env(name,value); }
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    if adapter == "agy" { command.args(["--headless","--output-format","json","--prompt","-"]); }
    else { command.args(["--profile",if session.is_some() { "acp" } else { "headless" }]); }
    tokio::pin!(stopped);
    let mut child = match guarded_spawn(expiry, stopped.as_mut(), &check, now_ms,
        async { adapter != "agy" || agy_idle().await }, || command.spawn()).await {
        Ok(child) => child,
        Err(reason) => return Ok((ReceiptStatus::Failed, digest(reason.as_bytes()))),
    };
    let io = async {
        use serde_json::{json, Value};
        let mut input = child.stdin.take().ok_or(DENIED)?;
        let mut output = tokio::io::BufReader::new(child.stdout.take().ok_or(DENIED)?);
        let mut state = if session.is_some() { 1 } else { 0 };
        let send = |value: Value| (value.to_string() + "\n").into_bytes();
        if state == 1 {
            input.write_all(&send(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                "protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"shiloh","version":"1"}}})))
                .await.map_err(|_| DENIED)?;
        } else {
            input.write_all(prompt.as_bytes()).await.map_err(|_| DENIED)?;
            input.shutdown().await.map_err(|_| DENIED)?;
        }
        let mut total = 0;
        let mut terminal = None;
        loop {
            let mut line = Vec::new();
            let size = tokio::io::AsyncBufReadExt::read_until(&mut (&mut output).take(65537),b'\n',&mut line)
                .await.map_err(|_| DENIED)?;
            if size == 0 { break; }
            total += size;
            if size > 65536 || total > 2 * 1024 * 1024 || terminal.is_some() { return Err(DENIED); }
            let message: Value = serde_json::from_slice(&line).map_err(|_| DENIED)?;
            if state == 0 {
                if message["type"] != "result" { return Err(DENIED); }
                terminal = match message["status"].as_str() {
                    Some("success") => Some(ReceiptStatus::Succeeded),
                    Some("error") => Some(ReceiptStatus::Failed),
                    _ => return Err(DENIED),
                };
                observe(message["session_id"].as_str().filter(|id| native_id(id)),message["result"].as_str());
                if let Some(text) = message["result"].as_str() { emit((CliLiveKind::Output,text)); }
                continue;
            }
            if message["jsonrpc"] != "2.0" || message.get("error").is_some() { return Err(DENIED); }
            if message["method"] == "session/request_permission" && message.get("id").is_some() {
                input.write_all(&send(json!({"jsonrpc":"2.0","id":message["id"],"result":{"outcome":{"outcome":"cancelled"}}})))
                    .await.map_err(|_| DENIED)?;
                continue;
            }
            if state == 3 && message["method"] == "session/update" && message["params"]["sessionId"].as_str() == session {
                continue;
            }
            match state {
                1 if message["id"] == 1 && message["result"]["protocolVersion"] == 1 &&
                    message["result"]["agentCapabilities"]["loadSession"] == true => {
                    state = 2;
                    input.write_all(&send(json!({"jsonrpc":"2.0","id":2,"method":"session/load",
                        "params":{"sessionId":session,"cwd":cwd,"mcpServers":[]}}))).await.map_err(|_| DENIED)?;
                }
                2 if message["id"] == 2 && message["result"].is_object() => {
                    state = 3;
                    input.write_all(&send(json!({"jsonrpc":"2.0","id":3,"method":"session/prompt",
                        "params":{"sessionId":session,"prompt":[{"type":"text","text":prompt}]}}))).await.map_err(|_| DENIED)?;
                }
                3 if message["id"] == 3 && message["result"]["stopReason"] == "end_turn" => {
                    terminal = Some(ReceiptStatus::Succeeded);
                    observe(session,None);
                    input.shutdown().await.map_err(|_| DENIED)?;
                }
                _ => return Err(DENIED),
            }
        }
        if !child.wait().await.map_err(|_| DENIED)?.success() { return Err(DENIED); }
        terminal.ok_or(DENIED)
    };
    let monitor = async {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if !check() { break; }
        }
    };
    let status = tokio::select! {
        biased;
        _ = &mut stopped => Err(DENIED),
        _ = monitor => Err(DENIED),
        _ = tokio::time::sleep(Duration::from_millis(expiry.saturating_sub(now_ms()).min(300_000))) => Err(DENIED),
        status = io => status,
    };
    match status {
        Ok(ReceiptStatus::Succeeded) => Ok((ReceiptStatus::Succeeded,digest(b"native-completed"))),
        Ok(_) => Ok((ReceiptStatus::Failed,digest(b"native-rejected"))),
        Err(_) => { let _ = stop_native(&mut child).await; Ok((ReceiptStatus::Unknown,digest(b"unconfirmed-side-effects"))) }
    }
}
async fn agy_idle() -> bool {
    #[cfg(windows)]
    {
        let Some(system) = std::env::var_os("SystemRoot") else { return false; };
        let executable = PathBuf::from(system).join("System32").join("tasklist.exe");
        let output = tokio::time::timeout(Duration::from_secs(2), local_command(executable)
            .env("SystemRoot",std::env::var_os("SystemRoot").ok_or(DENIED).unwrap_or_default())
            .args(["/fo","csv","/nh"]).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output()).await;
        let Ok(Ok(output)) = output else { return false; };
        if !output.status.success() || output.stdout.len() > 2 * 1024 * 1024 { return false; }
        let text = String::from_utf8_lossy(&output.stdout);
        !text.is_empty() && text.lines().all(|line| {
            let name = line.split(',').next().unwrap_or("").trim_matches('"').to_ascii_lowercase();
            !name.is_empty() && !name.contains("antigravity") && name != "agy.exe"
        })
    }
    #[cfg(target_os = "linux")]
    {
        let Ok(mut entries) = tokio::fs::read_dir("/proc").await else { return false; };
        loop {
            let entry = match entries.next_entry().await {
                Ok(Some(entry)) => entry,
                Ok(None) => return true,
                Err(_) => return false,
            };
            if !entry.file_name().to_string_lossy().bytes().all(|b| b.is_ascii_digit()) { continue; }
            match tokio::fs::read_to_string(entry.path().join("comm")).await {
                Ok(name) if name.trim().eq_ignore_ascii_case("agy") || name.to_ascii_lowercase().contains("antigravity") => return false,
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return false,
                _ => {}
            }
        }
    }
    #[cfg(not(any(windows,target_os = "linux")))]
    { false }
}

async fn run_codex(root: &Path, frame: &Frame, id: &str, expiry: u64, mut stopped: oneshot::Receiver<()>) -> Result<(ReceiptStatus,String)> {
    let (grant, grant_hash) = authorized(root,frame)?;
    let cli = grant.codex.ok_or(DENIED)?;
    if cli.execution_id != id || !cli.executable.is_absolute() ||
        cli.executable.file_name().and_then(|v| v.to_str()) != Some(if cfg!(windows) { "codex.exe" } else { "codex" }) ||
        cli.prompt.trim().is_empty() || cli.prompt.len() > 16_384 || cli.prompt.contains('\0') ||
        cli.sha256.len() != 64 || uuid::Uuid::parse_str(&cli.session).is_err() {
        return Err(DENIED.into());
    }
    let cwd = collection::directory(&grant.root)?;
    let executable = verified_executable(ExecutableGrant {executable:cli.executable,sha256:cli.sha256}, &["codex"]).await?;
    let check = || matches!(authorized(root,frame),Ok((_,ref current)) if current == &grant_hash);
    if expiry <= now_ms() || !check() ||
        !matches!(stopped.try_recv(),Err(oneshot::error::TryRecvError::Empty)) {
        return Err(DENIED.into());
    }
    execute_codex(executable,cwd,Some(cli.session.as_str()),&cli.prompt,expiry,stopped,check,|_| {},false,false,false,|_,_| {}).await
}

async fn execute_codex(
    executable: PathBuf, cwd: PathBuf, session: Option<&str>, prompt: &str, expiry: u64,
    stopped: impl std::future::Future, check: impl Fn() -> bool,
    emit: impl for<'a> Fn((CliLiveKind, &'a str)), live: bool, writes: bool, subagents: bool,
    observe: impl Fn(Option<&str>,Option<&str>),
) -> Result<(ReceiptStatus,String)> {
    let mut command = native_command(executable);
    command.env_clear();
    for name in ["HOME","USERPROFILE","SystemRoot","WINDIR","SystemDrive","TEMP","TMP","LOCALAPPDATA","APPDATA"] {
        if let Some(value) = std::env::var_os(name) { command.env(name,value); }
    }
    command.current_dir(&cwd)
        .args(["--no-daemon","--ask-for-approval","never",
            "-c","model_provider=\"openai\"","-c","forced_login_method=\"chatgpt\"",
            "-c","chatgpt_base_url=\"https://chatgpt.com/backend-api/\"","-c","features.apps=false",
            "-c","features.hooks=false","-c","sandbox_workspace_write.network_access=false"])
        .arg("-c").arg(format!("features.shell_tool={writes}"))
        .arg("-c").arg(format!("features.multi_agent={subagents}"))
        .arg("-c").arg(format!("features.multi_agent_v2={subagents}"));
    if writes {
        command.args(["exec","--sandbox","workspace-write","--cd"]).arg(&cwd);
    } else {
        if subagents { return Err(DENIED.into()); }
        command.args(["exec","--sandbox","read-only","--cd"]).arg(&cwd);
    }
    if session.is_some() { command.arg("resume"); }
    command.args(["--ignore-user-config","--ignore-rules","--web-search","disabled","--json"]);
    if let Some(id) = session { command.arg(id); }
    command.arg("-").env_remove("OPENAI_API_KEY").env_remove("CODEX_API_KEY")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    tokio::pin!(stopped);
    let mut child = match guarded_spawn(expiry, stopped.as_mut(), &check, now_ms,
        std::future::ready(true), || command.spawn()).await {
        Ok(child) => child,
        Err(reason) => return Ok((ReceiptStatus::Failed, digest(reason.as_bytes()))),
    };
    let mut interrupted = false;
    let outcome = {
        let execution = async {
            let mut stdin = child.stdin.take().ok_or(DENIED)?;
            let mut stdout = child.stdout.take().ok_or(DENIED)?;
            stdin.write_all(prompt.as_bytes()).await.map_err(|_| DENIED)?;
            stdin.shutdown().await.map_err(|_| DENIED)?;
            drop(stdin);
            let mut h = Sha256::new();
            let mut reader = tokio::io::BufReader::new(&mut stdout);
            let mut accepted = false;
            let mut started = false;
            let mut completed = false;
            let mut total = 0;
            loop {
                let mut line = Vec::new();
                let n = tokio::io::AsyncBufReadExt::read_until(&mut (&mut reader).take(65537),b'\n',&mut line)
                    .await.map_err(|_| DENIED)?;
                if n == 0 { break; }
                total += n;
                if n > 65536 || total > 2 * 1024 * 1024 || line.last() != Some(&b'\n') || completed { return Err(DENIED); }
                let event: serde_json::Value = serde_json::from_slice(&line).map_err(|_| DENIED)?;
                match event["type"].as_str() {
                    Some("thread.started") if !accepted && event["thread_id"].as_str().is_some_and(|actual|
                        session.map_or_else(|| uuid::Uuid::parse_str(actual).is_ok(), |expected| actual == expected)) => {
                        accepted = true;
                        observe(event["thread_id"].as_str(),None);
                    },
                    Some("thread.started" | "error" | "turn.failed") | None => return Err(DENIED),
                    Some("turn.started") if accepted && !started => started = true,
                    Some("turn.completed") if started => completed = true,
                    Some("turn.completed" | "turn.started") => return Err(DENIED),
                    _ => {}
                }
                if live && started && check() {
                    match (event["type"].as_str(),event["item"]["type"].as_str()) {
                        (Some("item.completed"),Some("agent_message")) => {
                            if let Some(text) = event["item"]["text"].as_str() {
                                observe(None,Some(text));
                                let kind = if matches!(text.trim_end().chars().last(),Some('?' | '？')) {
                                    CliLiveKind::Question
                                } else { CliLiveKind::Output };
                                emit((kind,text));
                            }
                        }
                        (Some("item.started"),Some("command_execution" | "mcp_tool_call")) => emit((CliLiveKind::ToolStarted,"…")),
                        (Some("item.completed"),Some("command_execution" | "mcp_tool_call")) => emit((CliLiveKind::ToolCompleted,"…")),
                        (Some("item.completed"),Some("file_change")) => emit((CliLiveKind::FileChangeSummary,"…")),
                        _ => {}
                    }
                }
                if !live { h.update(&line); }
            }
            if !child.wait().await.map_err(|_| DENIED)?.success() || !completed { return Err(DENIED); }
            Ok(if live { digest(b"completed") } else { hex::encode(h.finalize()) })
        };
        let monitor = async {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if !check() { break; }
            }
        };
        tokio::select! {
            biased;
            _ = &mut stopped => { interrupted = true; Err("cancel requested") },
            _ = monitor => Err("grant lost"),
            _ = tokio::time::sleep(Duration::from_millis(expiry.saturating_sub(now_ms()).min(300_000))) => Err("deadline"),
            result = execution => result,
        }
    };
    match outcome {
        Ok(evidence) => Ok((ReceiptStatus::Succeeded,evidence)),
        Err(_) => {
            if stop_native(&mut child).await && live && interrupted && !writes {
                return Ok((ReceiptStatus::Failed,digest(b"interrupted")));
            }
            Ok((ReceiptStatus::Unknown,digest(b"unconfirmed-side-effects")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_plan_policy_matches_the_hub_fixtures() {
        let cases: HashMap<String, Vec<String>> = serde_json::from_str(
            include_str!("../../../../tests/fixtures/desktopWorkflowPlans.json")).unwrap();
        for text in &cases["accepted"] { assert!(shareable_plan(text), "{text:?}"); }
        for text in &cases["rejected"] { assert!(!shareable_plan(text), "{text:?}"); }
        assert!(!shareable("per token: $1"));
        assert!(!shareable("token: fixture-value"));
        assert!(shareable_plan(&"a".repeat(8192)));
        assert!(!shareable_plan(&"文".repeat(2731)));
    }

    #[tokio::test]
    async fn launch_gate_never_starts_after_expiry_cancellation_or_grant_loss() {
        use std::{cell::Cell, future::{pending, ready}};
        let clock = Cell::new(1000_u64);
        let starts = Cell::new(0);
        let spawn = || { starts.set(starts.get() + 1); Ok(()) };
        let now = || clock.get();
        let expiry = 61_000;
        let probe = async { clock.set(expiry); true };
        assert_eq!(guarded_spawn(expiry, pending::<()>(), || true, now, probe, spawn).await, Err("expired"));
        clock.set(1000);
        let grant = || { clock.set(expiry + 1); true };
        assert_eq!(guarded_spawn(expiry, pending::<()>(), grant, now, ready(true), spawn).await, Err("expired"));
        clock.set(1000);
        assert_eq!(guarded_spawn(expiry, pending::<()>(), || false, now, ready(true), spawn).await, Err(DENIED));
        assert_eq!(guarded_spawn(1001, pending::<()>(), || true, now, pending(), spawn).await, Err("expired"));

        let stop = Notify::new();
        let interrupted = async { stop.notify_one(); pending::<bool>().await };
        assert_eq!(guarded_spawn(expiry, stop.notified(), || true, now, interrupted, spawn).await, Err("interrupted"));
        let (cancel, stopped) = oneshot::channel::<()>();
        let race = async { cancel.send(()).unwrap(); true };
        assert_eq!(guarded_spawn(expiry, stopped, || true, now, race, spawn).await, Err("interrupted"));
        assert_eq!(starts.get(), 0);

        assert_eq!(guarded_spawn(expiry, stop.notified(), || true, now, ready(true), spawn).await, Ok(()));
        assert_eq!(starts.get(), 1);
    }

    #[test]
    fn live_watch_drops_uncredited_output_and_reconnects_with_a_gap() {
        let turn = LiveTurn::new(1,now_ms()+60_000);
        let (tx,mut rx) = mpsc::channel(8);
        turn.watch(true,"watch".into(),1,0);
        turn.credit(1);
        turn.emit("execution",&tx,(CliLiveKind::Output,"first"),"");
        turn.emit("execution",&tx,(CliLiveKind::Output,"over budget"),"");
        assert!(matches!(rx.try_recv().unwrap(),Frame::CliLive{seq:0,..}));
        assert!(rx.try_recv().is_err());
        turn.disconnected();
        assert!(!turn.may_send(0,&CliLiveKind::Output));
        turn.emit("execution",&tx,(CliLiveKind::Question,"while disconnected?"),"");
        turn.watch(true,"watch".into(),1,0);
        turn.credit(2);
        turn.catch_up("execution",&tx);
        assert!(matches!(rx.try_recv().unwrap(),Frame::CliLive{seq:2,kind:CliLiveKind::Gap,..}));
        turn.emit("execution",&tx,(CliLiveKind::Output,"back"),"");
        assert!(matches!(rx.try_recv().unwrap(),Frame::CliLive{seq:3,..}));
        assert!(!turn.may_send(0,&CliLiveKind::Output));
        turn.watch(false,"different".into(),1,0);
        assert!(turn.may_send(3,&CliLiveKind::Output));
        turn.watch(false,"watch".into(),1,0);
        assert!(!turn.may_send(3,&CliLiveKind::Output));
    }

    #[test]
    fn native_live_filter_checks_more_than_two_fragments() {
        let turn = LiveTurn::new(1,now_ms()+60_000);
        let (tx,mut rx) = mpsc::channel(8);
        turn.watch(true,"watch".into(),1,0);
        turn.credit(8);
        for fragment in ["a","pi","_","key=value"] {
            turn.emit("execution",&tx,(CliLiveKind::Output,fragment),"");
        }
        for _ in 0..3 { assert!(matches!(rx.try_recv().unwrap(),Frame::CliLive{kind:CliLiveKind::Output,..})); }
        assert!(matches!(rx.try_recv().unwrap(),Frame::CliLive{kind:CliLiveKind::Gap,text,..} if !text.contains("value")));
    }
    fn fixture() -> PathBuf {
        let p = std::env::temp_dir().canonicalize().unwrap().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&p).unwrap();
        p
    }
    fn job(capability: JobCapability) -> Frame {
        Frame::Job { task_id: "t".into(), execution_id: "e".into(), lease_generation: 1,
            workspace_id: "workspace".into(), profile_id: "default".into(), expires_at: now_ms()+60000,
            capability, session_id: Some("session".into()), artifact_id: None }
    }

    #[test]
    fn expired_workflow_receipts_resume_without_streaming_or_reviving_jobs() {
        let root = fixture();
        let jobs = Jobs::open(&root).unwrap();
        let now = now_ms();
        let offer = r#"{"type":"cli_turn_offer","adapter":"codex","mode":"read_only","continueSession":false}"#;
        let legacy = r#"{"type":"cli_turn_offer"}"#;
        let job = encode(&job(JobCapability::SessionCollect)).unwrap();
        for (id, expiry, request, delivery) in [
            ("workflow", now - 1000, offer, None),
            ("legacy", now - 1000, legacy, None),
            ("stale", now - RECEIPT_GRACE_MS - 1000, offer, None),
            ("collection", now - 1000, job.as_str(), Some("{}")),
        ] {
            let saved = encode(&receipt(id, 1, ReceiptStatus::Succeeded, digest(b"saved"))).unwrap();
            jobs.db().unwrap().execute(
                "INSERT INTO runs (id,generation,request,expiry,receipt,delivery) VALUES (?,1,?,?,?,?)",
                params![id, request, expiry, saved, delivery],
            ).unwrap();
        }

        let pending = jobs.unacknowledged().unwrap();
        assert!(matches!(pending.as_slice(), [Frame::Receipt { execution_id, .. }] if execution_id == "workflow"));
        assert!(jobs.pending_stream("workflow", 1).unwrap().1.is_empty());
        assert!(jobs.pending_stream("stale", 1).is_err());
        assert!(jobs.pending_stream("collection", 1).is_err());
        jobs.acknowledge("workflow", 1).unwrap();
        assert!(jobs.unacknowledged().unwrap().is_empty());
        drop(jobs);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn duplicate_lease_and_crash_never_reexecute() {
        let p = fixture();
        let frame = job(JobCapability::DeviceStatus);
        {
            let jobs = Jobs::open(&p).unwrap();
            assert!(jobs.begin(&frame,None).unwrap());
            assert!(!jobs.begin(&frame,None).unwrap());
            assert!(jobs.begin(&job(JobCapability::CliResume),None).is_err());
        }
        {
            let jobs = Jobs::open(&p).unwrap();
            jobs.handle(frame,mpsc::channel(1).0).await.unwrap();
            assert!(matches!(&jobs.unacknowledged().unwrap()[0],Frame::Receipt { status: ReceiptStatus::Unknown,.. }));
            assert!(jobs.acknowledge("e",2).is_err());
            jobs.acknowledge("e",1).unwrap();
            assert!(jobs.unacknowledged().unwrap().is_empty());
        }
        std::fs::remove_dir_all(p).unwrap();
    }

    #[tokio::test]
    async fn unapproved_cli_never_starts() {
        let root = fixture();
        let jobs = Jobs::open(&root).unwrap();
        assert_eq!(jobs.capabilities().len(),2);
        jobs.handle(job(JobCapability::CliResume),mpsc::channel(1).0).await.unwrap();
        assert!(matches!(&jobs.unacknowledged().unwrap()[0],Frame::Receipt { status: ReceiptStatus::Failed,.. }));
        drop(jobs);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn local_cursor_requires_ack_and_replay_rechecks_grant() {
        let p = fixture();
        let rules = serde_json::json!([{
            "workspaceId":"workspace","sessionId":"session","profileId":"default",
            "root":p,"records":"log.jsonl","expiresAt":now_ms()+120000,"exportMessages":true
        }]);
        let grant = p.join("grants.json");
        std::fs::write(&grant,rules.to_string()).unwrap();
        let records = p.join("log.jsonl");
        let line = "{\"role\":\"user\",\"content\":\"hello\"}\n";
        std::fs::write(&records,line).unwrap();
        let jobs = Jobs::open(&p).unwrap();
        jobs.handle(job(JobCapability::SessionCollect),mpsc::channel(1).0).await.unwrap();
        std::fs::write(&records,format!("{line}{line}")).unwrap();
        let (_, batch) = jobs.pending_stream("e",1).unwrap();
        assert!(matches!(&batch[0],Frame::Stream { text:Some(text),.. } if text.matches("hello").count()==1));
        assert!(matches!(batch.last(),Some(Frame::Stream { kind:StreamKind::End,.. })));
        let count = || jobs.db().unwrap().query_row("SELECT COUNT(*) FROM cursors",[],|r| r.get::<_,usize>(0)).unwrap();
        assert_eq!(count(),0);
        std::fs::remove_file(grant).unwrap();
        assert!(jobs.pending_stream("e",1).is_err());
        jobs.acknowledge("e",1).unwrap();
        assert_eq!(count(),1);
        drop(jobs);
        std::fs::remove_dir_all(p).unwrap();
    }
}
