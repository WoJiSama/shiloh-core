//! Only a local, device-specific grant can name a file. No filesystem path is
//! accepted from the network. A cursor is durable only after Hub receipt ACK.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
};

pub const MAX_WINDOW: usize = 128 * 1024;
const MAX_LINE: usize = 64 * 1024;
const MAX_RECORDS: usize = 32;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub workspace_id: String,
    pub profile_id: String,
    pub session_id: String,
    pub expires_at: u64,
    pub root: PathBuf,
    pub records: Option<PathBuf>,
    #[serde(default)]
    pub export_messages: bool,
    pub codex: Option<CodexGrant>,
    pub remote_codex: Option<ExecutableGrant>,
    pub host_cli: Option<HostCliGrant>,
    pub ide: Option<ExecutableGrant>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutableGrant {
    pub executable: PathBuf,
    pub sha256: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostCliGrant {
    pub adapter: String,
    pub executable: PathBuf,
    pub sha256: String,
    pub version: String,
    pub worktree: Option<PathBuf>,
    pub run_id: Option<String>,
    pub worktree_id: Option<String>,
    pub child_id: Option<String>,
    #[serde(default)]
    pub allow_native_subagents: bool,
    /// Locally reviewed effective OS and adapter restrictions, for this exact hash.
    #[serde(default)]
    pub restricted_environment: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodexGrant {
    pub executable: PathBuf,
    pub sha256: String,
    pub session: String,
    // One local confirmation binds an immutable prompt to exactly one execution.
    pub execution_id: String,
    pub prompt: String,
}

#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct Cursor {
    pub offset: u64,
    pub epoch: u64,
    boundary: String,
    first: String,
}

pub struct Window {
    pub wire: String,
    pub next: Option<Cursor>,
}

pub fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn ordinary(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "inaccessible path")?;
    if meta.is_symlink() { return Err("link denied".into()); }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 { return Err("reparse point denied".into()); }
    }
    Ok(meta)
}

pub fn directory(root: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute() || root.parent().is_none() { return Err("absolute workspace required".into()); }
    let mut p = PathBuf::new();
    for component in root.components() {
        if matches!(component, Component::ParentDir | Component::CurDir) { return Err("relative root".into()); }
        p.push(component);
        if matches!(component, Component::Normal(_)) && !ordinary(&p)?.is_dir() {
            return Err("invalid workspace".into());
        }
    }
    root.canonicalize().map_err(|_| "unavailable workspace".into())
}

// Open by handle and compare filesystem identity before and after opening.
// same-file also supports Windows file indices from file handles.
pub fn local_file(path: &Path) -> Result<File, String> {
    if !ordinary(path)?.is_file() { return Err("ordinary file required".into()); }
    let before = same_file::Handle::from_path(path).map_err(|_| "missing file")?;
    let file = File::open(path).map_err(|_| "unavailable file")?;
    let opened = same_file::Handle::from_file(file.try_clone().map_err(|_| "unavailable handle")?)
        .map_err(|_| "invalid handle")?;
    if !ordinary(path)?.is_file() || before != opened ||
        opened != same_file::Handle::from_path(path).map_err(|_| "file changed")? {
        return Err("file changed".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().map_err(|_| "stat failed")?.nlink() != 1 { return Err("hard link denied".into()); }
    }
    Ok(file)
}

fn open_records(grant: &Grant) -> Result<File, String> {
    let root = directory(&grant.root)?;
    let relative = grant.records.as_ref().ok_or("records not authorized")?;
    let mut p = root.clone();
    for part in relative.components() {
        let Component::Normal(name) = part else { return Err("relative file required".into()); };
        let text = name.to_str().ok_or("invalid component")?;
        if text.contains([':', '\\']) || text.starts_with('.') || text.ends_with([' ', '.']) ||
           matches!(text.to_ascii_lowercase().as_str(), "credentials" | "auth" | "secrets") {
            return Err("sensitive path".into());
        }
        p.push(name);
        ordinary(&p)?;
    }
    if p.extension().and_then(|s| s.to_str()) != Some("jsonl") { return Err("only exported jsonl".into()); }
    let file = local_file(&p)?;
    if p.canonicalize().map_err(|_| "path changed")? != p || directory(&grant.root)? != root {
        return Err("workspace changed".into());
    }
    Ok(file)
}

fn slice(file: &mut File, start: u64, end: u64) -> Result<Vec<u8>, String> {
    file.seek(SeekFrom::Start(start)).map_err(|_| "seek failed")?;
    let mut buf = vec![0; (end - start) as usize];
    file.read_exact(&mut buf).map_err(|_| "file truncated")?;
    Ok(buf)
}

fn mark(file: &mut File, offset: u64, epoch: u64) -> Result<Cursor, String> {
    Ok(Cursor {
        offset, epoch,
        first: digest(&slice(file, 0, offset.min(1024))?),
        boundary: digest(&slice(file, offset.saturating_sub(1024), offset)?),
    })
}

// Restrict native export to public user/assistant text blocks. Deliberately
// omit tool input, metadata, private reasoning, filesystem names and IDs.
fn visible(value: &Value) -> Option<Value> {
    let row = value.get("message").or_else(|| value.get("payload")).unwrap_or(value);
    for layer in [value, row] {
        if layer.get("type").is_some_and(|t| !matches!(t.as_str(),
            Some("message" | "user" | "assistant" | "response_item"))) ||
           layer.get("phase").is_some_and(|t| t.as_str() != Some("final_answer")) { return None; }
    }
    let role = row.get("role")?.as_str()?;
    if !matches!(role, "user" | "assistant") { return None; }
    let content = row.get("content")?;
    let texts = match content {
        Value::String(t) => vec![t.as_str()],
        Value::Array(blocks) => blocks.iter().filter_map(|b| match b.get("type")?.as_str()? {
            "text" | "input_text" | "output_text" => b.get("text")?.as_str(),
            _ => None,
        }).collect(),
        _ => return None,
    };
    if texts.is_empty() { return None; }
    Some(json!({ "role": role, "content": texts.join("\n") }))
}

pub fn read_window(grant: &Grant, previous: &Cursor, body: bool) -> Result<Window, String> {
    read_until(grant, previous, body, None)
}

pub fn read_until(grant: &Grant, previous: &Cursor, body: bool, stop: Option<u64>) -> Result<Window, String> {
    if body && !grant.export_messages { return Err("content denied".into()); }
    let mut file = open_records(grant)?;
    let len = file.metadata().map_err(|_| "cannot stat")?.len();
    if stop.is_some_and(|n| n > len) { return Err("window truncated".into()); }
    let len = stop.unwrap_or(len);
    let header = slice(&mut file, 0, len.min(16))?;
    if header.starts_with(b"SQLite format 3") || header.contains(&0) { return Err("database or binary denied".into()); }
    let rotated = previous.offset > len || (previous.offset > 0 && mark(&mut file, previous.offset, previous.epoch)? != *previous);
    let epoch = if rotated { previous.epoch.checked_add(1).ok_or("generation exhausted")? } else { previous.epoch };
    let start = if rotated { 0 } else { previous.offset };
    let mut offset = start;
    let mut records = Vec::new();
    let mut count = 0;
    let mut read_hash = Sha256::new();
    file.seek(SeekFrom::Start(start)).map_err(|_| "seek failed")?;
    let mut reader = BufReader::new((&mut file).take(len - start));
    while count < MAX_RECORDS {
        let mut line = Vec::new();
        let size = (&mut reader).take((MAX_LINE+1) as u64).read_until(b'\n', &mut line)
            .map_err(|_| "read failed")?;
        if size > MAX_LINE { return Err("oversized record".into()); }
        if line.last() != Some(&b'\n') || offset - start + size as u64 > MAX_WINDOW as u64 { break; }
        let value: Value = serde_json::from_slice(&line).map_err(|_| "malformed record")?;
        if body {
            if let Some(public) = visible(&value) { records.push(public); }
        }
        read_hash.update(&line);
        offset += size as u64;
        count += 1;
    }
    drop(reader);
    if digest(&slice(&mut file, start, offset)?) != hex::encode(read_hash.finalize()) {
        return Err("records changed".into());
    }
    let mut again = open_records(grant)?;
    let next = mark(&mut file, offset, epoch)?;
    if mark(&mut again, offset, epoch)? != next { return Err("rotation during collection".into()); }
    let mut packet = json!({ "epoch": epoch, "start": start, "end": offset, "count": count });
    if body { packet["messages"] = Value::Array(records); }
    let wire = packet.to_string();
    if wire.len() > MAX_WINDOW + 4096 { return Err("export window exceeded".into()); }
    Ok(Window { wire, next: Some(next) })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn complete_boundaries_minimal_statistics_and_rotation() {
        let root = std::env::temp_dir().canonicalize().unwrap().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&root).unwrap();
        let p = root.join("records.jsonl");
        let first = "{\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"text\":\"private\"},{\"type\":\"text\",\"text\":\"ok\"}]}\n";
        fs::write(&p, format!("{first}{{")).unwrap();
        let mut grant = Grant { workspace_id: "ws".into(), profile_id: "owner".into(),
            session_id: "id".into(), expires_at: u64::MAX, root: root.clone(),
            records: Some("records.jsonl".into()), export_messages: false, codex: None, remote_codex: None, host_cli: None, ide: None };
        let initial = Cursor::default();
        let index = read_window(&grant, &initial, false).unwrap();
        assert!(!index.wire.contains("private") && !index.wire.contains("records") && !index.wire.contains("ok"));
        assert_eq!(index.next.as_ref().unwrap().offset, first.len() as u64);
        assert!(read_window(&grant, &initial, true).is_err());
        grant.export_messages = true;
        let public = read_window(&grant, &initial, true).unwrap();
        assert!(!public.wire.contains("private") && public.wire.contains("ok"));
        assert_eq!(public.wire, read_window(&grant, &initial, true).unwrap().wire);
        fs::write(&p, "{}\n").unwrap();
        let rotated = read_window(&grant, &public.next.unwrap(), true).unwrap().next.unwrap();
        assert_eq!((rotated.offset, rotated.epoch), (3,1));
        fs::write(&p, b"SQLite format 3\0").unwrap();
        assert!(read_window(&grant, &initial, false).is_err());
        grant.records = Some("../records.jsonl".into());
        assert!(read_window(&grant, &initial, false).is_err());
        fs::remove_file(p).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
