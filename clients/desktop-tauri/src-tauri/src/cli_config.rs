use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const ROUTE: &str = "/device/v2/cli-config";
const BODY_LIMIT: usize = 64 * 1024;
const MAX_VERSION: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Prompt,
    Skill,
    Mcp,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Item {
    Prompt { id: String, text: String },
    Skill { id: String, text: String },
    Mcp { id: String, reference: String },
}

impl Item {
    fn fields(&self) -> (Kind, &str, &str) {
        match self {
            Self::Prompt { id, text } => (Kind::Prompt, id, text),
            Self::Skill { id, text } => (Kind::Skill, id, text),
            Self::Mcp { id, reference } => (Kind::Mcp, id, reference),
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    generation: u64,
    version: u64,
    digest: String,
}

impl Revision {
    fn valid(&self) -> bool {
        (1..=MAX_VERSION).contains(&self.generation)
            && (1..=MAX_VERSION).contains(&self.version)
            && self.digest.len() == 64
            && self.digest.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }

    fn order(&self) -> (u64, u64) {
        (self.generation, self.version)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    protocol: u8,
    source: String,
    generation: u64,
    version: u64,
    digest: String,
    items: Vec<Item>,
}

impl Snapshot {
    fn revision(&self) -> Revision {
        Revision { generation: self.generation, version: self.version, digest: self.digest.clone() }
    }

    fn digest(&self) -> String {
        let items: Vec<_> = self.items.iter().map(Item::fields).collect();
        let canonical = serde_json::to_vec(&(&self.source, self.generation, self.version, items))
            .expect("the digest input contains only strings, integers and arrays");
        hex::encode(Sha256::digest(canonical))
    }

    fn valid(&self, source: &str) -> bool {
        self.protocol == 1
            && self.source == source
            && self.revision().valid()
            && self.items.len() <= 32
            && self.items.iter().enumerate().all(|(index, item)| {
                let (kind, id, value) = item.fields();
                name_valid(id)
                    && !self.items[..index].iter().any(|previous| {
                        let (previous_kind, previous_id, _) = previous.fields();
                        previous_kind == kind && previous_id.eq_ignore_ascii_case(id)
                    })
                    && match kind {
                        Kind::Prompt | Kind::Skill => inert_text(value),
                        Kind::Mcp => name_valid(value),
                    }
            })
            && self.digest() == self.digest
    }
}

fn name_valid(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn inert_text(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let blocked_markers = [
        "`", "~~~", "$(", "${", "{{", "}}", "{%", "<%", "%>", "<script", "</script", "<?",
        "#!", "-----begin", "api_key", "api-key", "access_token", "powershell", "pwsh", "cmd.exe",
        "invoke-expression", "invoke-webrequest", "eval(", "exec(", "child_process",
        "os.system", "subprocess", "javascript:", "stdio", "&&", "||",
    ];
    let fields = [
        "api key", "client secret", "client_secret", "client-secret", "password", "passwd",
        "token", "authorization", "command", "args", "script", "executable", "install", "env",
    ];
    let programs = [
        "sudo", "curl", "wget", "bash", "sh", "python", "python2", "python3", "node", "node.exe",
        "npm", "npx", "pip", "pip3", "winget", "chmod", "eval", "exec", "install",
    ];
    let installers = ["npm", "pip", "pip3", "brew", "apt", "apt-get", "winget", "choco", "cargo", "gem"];
    !value.trim().is_empty()
        && value.len() <= 8192
        && value.chars().all(|ch| (!ch.is_control() || matches!(ch, '\n' | '\t'))
            && !matches!(ch, '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}'
                | '\u{890}'..='\u{891}' | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'
                | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}'
                | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}'))
        && !blocked_markers.iter().any(|marker| lower.contains(*marker))
        && !["data:", "sk-", "ghp_", "github_pat_", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"].iter().any(|prefix| {
            lower.match_indices(*prefix).any(|(index, _)| {
                index == 0 || !lower.as_bytes()[index - 1].is_ascii_alphanumeric()
            })
        })
        && !fields.iter().any(|field| lower.match_indices(*field).any(|(index, _)| {
            lower[index + field.len()..].trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '"' | '\''))
                .starts_with([':', '='])
        }))
        && !lower.lines().any(|line| {
            let first = line.trim_start().split_once(char::is_whitespace);
            first.is_some_and(|(word, _)| programs.contains(&word))
        })
        && !lower.split_whitespace().zip(lower.split_whitespace().skip(1)).any(|(word, next)| {
            (installers.contains(&word) && next == "install") || word == "bearer"
        })
        && !lower.split("://").skip(1).any(|authority| {
            authority.split(|ch: char| ch == '/' || ch.is_whitespace()).next()
                .is_some_and(|authority| authority.contains('@'))
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalPolicy {
    schema: u8,
    hub: String,
    device_id: String,
    source: String,
    approved: Revision,
    mcp_references: Vec<String>,
}

impl LocalPolicy {
    fn valid(&self, hub: &str, device_id: &str) -> bool {
        self.schema == 1 && self.hub == hub && self.device_id == device_id
            && name_valid(&self.source) && self.approved.valid()
            && self.mcp_references.len() <= 32 && self.mcp_references.iter().all(|id| name_valid(id))
    }

    fn permits(&self, snapshot: &Snapshot) -> bool {
        snapshot.revision() == self.approved && snapshot.items.iter().all(|item| match item {
            Item::Mcp { reference, .. } => self.mcp_references.contains(reference),
            _ => true,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Uninitialized,
    Managed,
    Drifted,
    Revoked,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    device_id: &'a str,
    source: &'a str,
    generation: u64,
    version: u64,
    digest: &'a str,
    state: State,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    hub: String,
    device_id: String,
    source: String,
    revision: Revision,
    revoked: bool,
}

impl Receipt {
    fn valid(&self, policy: &LocalPolicy) -> bool {
        self.hub == policy.hub && self.device_id == policy.device_id && self.source == policy.source
            && (self.revision.valid() || (self.revoked && self.revision == Revision::default()))
    }
}

fn canonical<T: serde::de::DeserializeOwned + Serialize>(bytes: &[u8]) -> Option<T> {
    let value: T = serde_json::from_slice(bytes).ok()?;
    (serde_json::to_vec(&value).ok()?.as_slice() == bytes).then_some(value)
}

// The receipt and body have a single atomic publication point.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct LocalState {
    receipt: Receipt,
    snapshot: Option<Snapshot>,
}

fn classify(policy: &LocalPolicy, stored: Option<&[u8]>) -> (State, Revision) {
    let Some(bytes) = stored else {
        return (State::Uninitialized, Revision::default());
    };
    let Some(data) = canonical::<LocalState>(bytes).filter(|r| r.receipt.valid(policy)) else {
        return (State::Drifted, Revision::default());
    };
    let revision = data.receipt.revision;
    let state = match (data.receipt.revoked, data.snapshot) {
        (true, None) => State::Revoked,
        (false, Some(snapshot)) if snapshot.valid(&policy.source) && snapshot.revision() == revision => State::Managed,
        _ => State::Drifted,
    };
    (state, revision)
}

fn can_receive(current: &Revision, next: &Snapshot) -> bool {
    current.order() < (next.generation, next.version)
}

#[cfg(target_os = "windows")]
pub use windows::review;

#[cfg(target_os = "windows")]
mod windows {
    use std::{io, path::Path};
    use reqwest::StatusCode;
    use url::Url;
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::UI::WindowsAndMessaging::{IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_OK, MB_YESNO};
    use crate::{
        enrollment::{self, Enrollment, Identity, Phase},
        profile::windows::{message, unchanged, Directory, ReadFile},
    };
    use super::*;

    const DIR: &str = "cli-config-v1";
    const POLICY: &str = "local-policy.json";
    const CONFIG: &str = "snapshot.json";
    const LOCAL_LIMIT: u64 = BODY_LIMIT as u64 + 4096;
    const LOCK: &str = "write-lock";
    const STORAGE_ERROR: &str = "Could not verify the Hespera CLI configuration directory";
    static REVIEW: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    struct Storage {
        directory: Directory,
        _policy_file: ReadFile,
        policy: LocalPolicy,
        config: Option<ReadFile>,
    }

    impl Storage {
        fn open(root: &Path, hub: &str, device: &str) -> Result<Self, &'static str> {
            let directory = Directory::open_path(root.join(DIR)).map_err(|_| STORAGE_ERROR)?;
            let policy_file = directory.read_entry(POLICY, 4096, false).map_err(|_| STORAGE_ERROR)?
                .ok_or("CLI configuration sync requires a local policy")?;
            let policy: LocalPolicy = serde_json::from_slice(&policy_file.bytes)
                .map_err(|_| "Invalid local CLI configuration policy")?;
            if !policy.valid(hub, device) {
                return Err("The local CLI configuration policy does not approve this enrollment");
            }
            let config = directory.read_entry(CONFIG, LOCAL_LIMIT, true).map_err(|_| STORAGE_ERROR)?;
            Ok(Self { directory, _policy_file: policy_file, policy, config })
        }

        fn diagnostic(&self) -> (State, Revision) {
            classify(&self.policy, self.config.as_ref().map(|f| f.bytes.as_slice()))
        }

        fn update(&self, snapshot: Option<&Snapshot>, revision: Revision) -> io::Result<()> {
            let _lock = self.directory.lock_entry(LOCK)?;
            let receipt = Receipt {
                hub: self.policy.hub.clone(),
                device_id: self.policy.device_id.clone(),
                source: self.policy.source.clone(),
                revision,
                revoked: snapshot.is_none(),
            };
            let content = serde_json::to_vec(&LocalState { receipt, snapshot: snapshot.cloned() })
                .map_err(io::Error::other)?;
            let invalid = || io::Error::other(STORAGE_ERROR);
            if content.len() as u64 > LOCAL_LIMIT || classify(&self.policy, Some(&content)).0 == State::Drifted {
                return Err(invalid());
            }
            let config = self.directory.stage(&content)?;
            if !unchanged(&self.config, &self.directory.read_entry(CONFIG, LOCAL_LIMIT, true)?) {
                return Err(invalid());
            }
            config.install(&self.directory.path.join(CONFIG), self.config.is_some())?;
            let actual = self.directory.read_entry(CONFIG, LOCAL_LIMIT, true)?.ok_or_else(invalid)?;
            if actual.bytes != content {
                return Err(invalid());
            }
            Ok(())
        }
    }

    enum Reply {
        Snapshot(Snapshot),
        Revoked,
    }

    async fn receive(
        client: &reqwest::Client, identity: &Identity, url: &Url, state: State,
        revision: &Revision, source: &str, device_id: &str,
    ) -> Result<Reply, &'static str> {
        let report = Report {
            device_id, source, state, generation: revision.generation, version: revision.version,
            digest: &revision.digest,
        };
        let mut response = client.post(url.clone()).bearer_auth(&identity.token)
            .header("x-shiloh-device", device_id).json(&report)
            .send().await.map_err(|_| "Could not reach the Hub for CLI configuration")?;
        if matches!(response.status(), StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED) {
            return Ok(Reply::Revoked);
        }
        if response.status() == StatusCode::CONFLICT {
            return Err("The Hub reported a conflicting CLI configuration revision");
        }
        if response.status() != StatusCode::OK {
            return Err("The Hub rejected the CLI configuration request");
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "Could not read the Hub configuration")? {
            if chunk.len() > BODY_LIMIT - body.len() {
                return Err("The Hub configuration exceeds the size limit");
            }
            body.extend_from_slice(&chunk);
        }
        let snapshot = serde_json::from_slice::<Snapshot>(&body).map_err(|_| "Invalid Hub configuration")?;
        if !snapshot.valid(source)
            || serde_json::to_vec(&snapshot).map_or(true, |bytes| bytes.len() > BODY_LIMIT)
        {
            return Err("Invalid Hub configuration source, revision, digest, or content");
        }
        Ok(Reply::Snapshot(snapshot))
    }

    async fn sync(app: &AppHandle) -> Result<&'static str, &'static str> {
        let enrollment = app.state::<Enrollment>();
        let _enrollment = enrollment.gate.lock().await;
        if !matches!(enrollment.phase(), Phase::Approved | Phase::Revoked) {
            return Err("An approved desktop enrollment is required");
        }
        let identity = tokio::task::spawn_blocking(enrollment::load).await
            .map_err(|_| "Could not load desktop enrollment")?
            .map_err(|_| "Could not load desktop enrollment")?
            .ok_or("Desktop enrollment is required")?;
        let device_id = identity.device_id.as_deref().ok_or("Desktop enrollment is required")?;
        let allow_http = enrollment::allows_http(&identity);
        let url = enrollment::endpoint_for(&identity.hub, ROUTE, allow_http).map_err(|_| "Invalid Hub endpoint")?;
        if url.scheme() != "https" && !(url.scheme() == "http" && allow_http) {
            return Err("CLI configuration sync requires HTTPS");
        }
        let root = app.path().app_local_data_dir().map_err(|_| STORAGE_ERROR)?;
        let hub = identity.hub.clone();
        let device = device_id.to_owned();
        let storage = tokio::task::spawn_blocking(move || Storage::open(&root, &hub, &device))
            .await.map_err(|_| STORAGE_ERROR)??;
        let (state, current) = storage.diagnostic();
        let source = storage.policy.source.clone();
        let reply = if enrollment.phase() == Phase::Revoked {
            Ok(Reply::Revoked)
        } else {
            receive(&enrollment.client, &identity, &url, state, &current, &source, device_id).await
        };
        if state == State::Drifted {
            return Err("Local CLI configuration has drifted. The existing files were preserved.");
        }
        let Reply::Snapshot(snapshot) = reply? else {
            if state == State::Managed || state == State::Uninitialized {
                tokio::task::spawn_blocking(move || storage.update(None, current))
                    .await.map_err(|_| STORAGE_ERROR)?.map_err(|_| STORAGE_ERROR)?;
            }
            return Ok("Hub access revoked. The Hespera CLI configuration has been cleared.");
        };
        let next = snapshot.revision();
        if state == State::Managed && current == next {
            return Ok("Hespera CLI configuration is current.");
        }
        if !(can_receive(&current, &snapshot) || (state == State::Revoked && current == next)) {
            return Err("The Hub revision would roll back or replace an accepted revision");
        }
        let clears_prior_generation = snapshot.items.is_empty() && snapshot.generation > current.generation
            && state != State::Uninitialized;
        if !clears_prior_generation && !storage.policy.permits(&snapshot) {
            return Err("The local policy does not approve this CLI configuration revision or its MCP references");
        }
        if !clears_prior_generation {
            let prompt = format!(
                "Apply Hespera CLI configuration from {}?\n\nHub: {}\nGeneration: {}\nVersion: {}\nItems: {}\nDigest: {}",
                source, identity.hub, next.generation, next.version, snapshot.items.len(), next.digest,
            );
            let accepted = tokio::task::spawn_blocking(move || {
                message(&prompt, MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING) == IDYES
            }).await.map_err(|_| "Could not review the CLI configuration")?;
            if !accepted {
                return Ok("CLI configuration sync declined.");
            }
            // Recheck the Hub after the potentially long native confirmation.
            match receive(&enrollment.client, &identity, &url, state, &current, &source, device_id).await? {
                Reply::Snapshot(latest) if latest == snapshot => {}
                Reply::Snapshot(_) => return Err("The Hub configuration changed during local review"),
                Reply::Revoked => {
                    tokio::task::spawn_blocking(move || storage.update(None, current))
                        .await.map_err(|_| STORAGE_ERROR)?.map_err(|_| STORAGE_ERROR)?;
                    return Ok("Hub access revoked. The Hespera CLI configuration has been cleared.");
                }
            }
        }
        if enrollment.phase() == Phase::Revoked {
            tokio::task::spawn_blocking(move || storage.update(None, current))
                .await.map_err(|_| STORAGE_ERROR)?.map_err(|_| STORAGE_ERROR)?;
            return Ok("Hub access revoked. The Hespera CLI configuration has been cleared.");
        }
        if enrollment.phase() != Phase::Approved {
            return Err("Desktop enrollment changed during local review");
        }
        let recorded = next.clone();
        tokio::task::spawn_blocking(move || storage.update(Some(&snapshot), recorded))
            .await.map_err(|_| STORAGE_ERROR)?.map_err(|_| STORAGE_ERROR)?;
        // This read-only call reports the committed tuple. A failed report is retried next manual sync.
        match receive(&enrollment.client, &identity, &url, State::Managed, &next, &source, device_id).await {
            Ok(Reply::Revoked) => {
                let root = app.path().app_local_data_dir().map_err(|_| STORAGE_ERROR)?;
                let hub = identity.hub.clone();
                let device = device_id.to_owned();
                tokio::task::spawn_blocking(move || {
                    let storage = Storage::open(&root, &hub, &device).map_err(io::Error::other)?;
                    if storage.diagnostic() != (State::Managed, next.clone()) {
                        return Err(io::Error::other(STORAGE_ERROR));
                    }
                    storage.update(None, next)
                }).await.map_err(|_| STORAGE_ERROR)?.map_err(|_| STORAGE_ERROR)?;
                Ok("Hub access revoked. The Hespera CLI configuration has been cleared.")
            }
            Ok(Reply::Snapshot(_)) => Ok("Hespera CLI configuration synced."),
            Err(_) => Ok("Hespera CLI configuration synced locally. The Hub diagnostic is pending."),
        }
    }

    #[cfg(test)]
    mod storage_tests {
        use super::*;

        struct Fixture(std::path::PathBuf);

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn stores_a_receipt_and_refuses_competing_names_and_hard_links() {
            let fixture = Fixture(std::env::temp_dir().join(format!("shiloh-{}", uuid::Uuid::new_v4())));
            let root = fixture.0.join(DIR);
            let hub = "https://example.org/";
            let device = "node-1";
            std::fs::create_dir_all(&root).unwrap();
            let mut snapshot = Snapshot {
                protocol: 1, source: "hub-1".into(), generation: 1, version: 1,
                digest: String::new(), items: Vec::new(),
            };
            snapshot.digest = snapshot.digest();
            let revision = snapshot.revision();
            std::fs::write(root.join(POLICY), serde_json::to_vec(&serde_json::json!({
                "schema": 1, "hub": hub, "deviceId": device, "source": "hub-1",
                "approved": revision, "mcpReferences": []
            })).unwrap()).unwrap();

            let open = || Storage::open(&fixture.0, hub, device).unwrap();
            let storage = open();
            std::fs::write(root.join(CONFIG), b"{}").unwrap();
            assert!(storage.update(Some(&snapshot), revision.clone()).is_err());
            assert_eq!(std::fs::read(root.join(CONFIG)).unwrap(), b"{}");
            std::fs::remove_file(root.join(CONFIG)).unwrap();
            storage.update(Some(&snapshot), revision.clone()).unwrap();
            drop(storage);
            let storage = open();
            assert_eq!(storage.diagnostic(), (State::Managed, revision.clone()));
            storage.update(None, revision.clone()).unwrap();
            drop(storage);
            assert_eq!(open().diagnostic(), (State::Revoked, revision));
            std::fs::hard_link(root.join(CONFIG), fixture.0.join("second-name")).unwrap();
            assert!(Storage::open(&fixture.0, hub, device).is_err());
        }
    }

    pub async fn review(app: AppHandle) {
        let Ok(_review) = REVIEW.try_lock() else { return };
        let result = sync(&app).await.unwrap_or_else(|error| error);
        let _ = tokio::task::spawn_blocking(move || message(result, MB_OK)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HASH: &str = "4ac32d3aadd620cb286dc3b9a376fb641e084ee2131b42d884136d2d1190b16e";

    fn snapshot() -> Snapshot {
        serde_json::from_value(serde_json::json!({
            "protocol": 1, "source": "hub-1", "generation": 1, "version": 2, "digest": HASH,
            "items": [
                { "kind": "prompt", "id": "Intro", "text": "Keep answers concise." },
                { "kind": "mcp", "id": "Workflow", "reference": "reviewed-mcp" }
            ]
        })).unwrap()
    }

    fn policy() -> LocalPolicy {
        LocalPolicy {
            schema: 1,
            hub: "https://example.org/".into(),
            device_id: "node-1".into(),
            source: "hub-1".into(),
            approved: snapshot().revision(),
            mcp_references: vec!["reviewed-mcp".into()],
        }
    }

    #[test]
    fn checks_hub_digest_tuple_and_local_mcp_permission() {
        let snapshot = snapshot();
        let mut policy = policy();
        assert_eq!(snapshot.digest(), HASH);
        assert!(snapshot.valid(&policy.source));
        assert!(!snapshot.valid("other-hub"));
        assert!(policy.valid("https://example.org/", "node-1"));
        assert!(!policy.valid("https://other.example/", "node-1"));
        assert!(!policy.valid("https://example.org/", "node-2"));
        assert!(policy.permits(&snapshot));
        policy.approved.version += 1;
        assert!(!policy.permits(&snapshot));
        policy.approved.version -= 1;
        policy.mcp_references.clear();
        assert!(!policy.permits(&snapshot));
    }

    #[test]
    fn rejects_executable_fields_and_text() {
        for value in [
            "## Instructions\n  python3 ./script.py",
            "Use ${TOKEN}",
            "Use `a command`.",
            "Invoke-WebRequest example.org",
            "Text\n~~~",
            "password = value",
            "https://name:secret@example.org/",
            "Set up stdio",
            "\u{202e}hidden",
        ] {
            assert!(!inert_text(value), "{value}");
        }
        assert!(inert_text("Review task-related notes. Record metadata: concise."));
        assert!(!inert_text("data:text/plain,unsafe"));
        assert!(inert_text("Explain this workflow.\n\tPreserve clarity."));
        assert!(serde_json::from_str::<Item>(
            r#"{"kind":"mcp","id":"test","reference":"allowed","command":"anything"}"#
        ).is_err());
        assert!(serde_json::from_str::<Item>(
            r#"{"kind":"skill","id":"test","text":"Plain text","script":"anything"}"#
        ).is_err());
        let mut snapshot = snapshot();
        snapshot.items.push(Item::Prompt { id: "intro".into(), text: "Duplicate identifier.".into() });
        snapshot.digest = snapshot.digest();
        assert!(!snapshot.valid("hub-1"));
    }

    #[test]
    fn refuses_rollback_and_detects_drift_and_revocation() {
        let mut snapshot = snapshot();
        let policy = policy();
        let revision = snapshot.revision();
        let mut receipt = Receipt {
            hub: policy.hub.clone(), device_id: policy.device_id.clone(), source: policy.source.clone(),
            revision: revision.clone(), revoked: false,
        };
        let committed = serde_json::to_vec(&LocalState {
            receipt: receipt.clone(), snapshot: Some(snapshot.clone()),
        }).unwrap();
        assert_eq!(classify(&policy, None).0, State::Uninitialized);
        assert_eq!(classify(&policy, Some(&committed)).0, State::Managed);
        assert_eq!(classify(&policy, Some(&committed[..committed.len()-1])).0, State::Drifted);
        assert_eq!(classify(&policy, Some(b"{}")).0, State::Drifted);
        assert!(!can_receive(&revision, &snapshot));
        snapshot.version = 1;
        assert!(!can_receive(&revision, &snapshot));
        snapshot.generation = 2;
        assert!(can_receive(&revision, &snapshot));
        receipt.revoked = true;
        let revoked = serde_json::to_vec(&LocalState { receipt, snapshot: None }).unwrap();
        assert_eq!(classify(&policy, Some(&revoked)), (State::Revoked, revision));
    }
}
