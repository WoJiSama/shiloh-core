use std::{
    sync::{atomic::{AtomicBool, Ordering}, mpsc},
    time::{Duration, Instant},
};

use arboard::Clipboard;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

pub(crate) const MAX_TEXT_BYTES: usize = 1024 * 1024;

#[derive(PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardText {
    pub(crate) text: String,
    pub(crate) source_app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) origin_id: Option<String>,
}

#[derive(Clone, PartialEq)]
struct Sample {
    sequence: Option<u32>,
    fingerprint: Option<[u8; 32]>,
}

struct Origin {
    sample: Sample,
    id: String,
}

#[derive(Default)]
struct LocalClipboard {
    // The provider stays alive so Linux and Wayland can serve clipboard selections.
    provider: Option<Clipboard>,
    previous: Option<Sample>,
    origin: Option<Origin>,
    source_app: Option<String>,
}

pub struct ClipboardState {
    active: AtomicBool,
    commands: mpsc::SyncSender<ClipboardCommand>,
}

pub enum ClipboardCommand {
    Read(tokio::sync::oneshot::Sender<Result<ClipboardText, String>>),
    Rebaseline(tokio::sync::oneshot::Sender<()>),
    Write {
        text: String,
        origin_id: String,
        response: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
}

impl ClipboardState {
    pub fn new() -> (Self, mpsc::Receiver<ClipboardCommand>) {
        let (commands, receiver) = mpsc::sync_channel(16);
        (Self { active: AtomicBool::new(false), commands }, receiver)
    }
}

#[tauri::command]
pub fn set_clipboard_monitoring(state: tauri::State<'_, ClipboardState>, enabled: bool) {
    state.active.store(enabled, Ordering::Relaxed);
}

impl LocalClipboard {
    fn provider(&mut self) -> Result<&mut Clipboard, String> {
        if self.provider.is_none() {
            let provider = Clipboard::new().map_err(|_| "The system clipboard is unavailable")?;
            self.provider = Some(provider);
        }
        self.provider.as_mut().ok_or_else(|| "The system clipboard is unavailable".into())
    }

    fn read_text(&mut self) -> Result<String, String> {
        match self.provider()?.get_text() {
            Ok(text) if text.len() <= MAX_TEXT_BYTES => Ok(text),
            Ok(_) => Err("Clipboard text exceeds the size limit".into()),
            Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
            Err(_) => Err("Could not read system clipboard text".into()),
        }
    }

    fn record(&mut self, sample: Sample) -> bool {
        if self.previous.as_ref() == Some(&sample) {
            return false;
        }
        if self.origin.as_ref().is_some_and(|origin| origin.sample != sample) {
            self.origin = None;
        }
        self.source_app = source_application();
        self.previous = Some(sample);
        true
    }

    fn sample(&mut self) -> bool {
        let sequence = clipboard_sequence();
        if sequence.is_some() {
            return self.record(Sample { sequence, fingerprint: None });
        }
        let Ok(text) = self.read_text() else { return false };
        self.record(Sample { sequence, fingerprint: Some(fingerprint(&text)) })
    }

    fn read(&mut self) -> Result<ClipboardText, String> {
        let sequence = clipboard_sequence();
        let text = self.read_text()?;
        if clipboard_sequence() != sequence {
            return Err("The clipboard changed while it was being read".into());
        }
        let sample = Sample {
            sequence,
            fingerprint: sequence.is_none().then(|| fingerprint(&text)),
        };
        self.record(sample);
        let origin_id = self.origin.as_ref().filter(|origin| {
            origin.sample.sequence == sequence
                && origin.sample.fingerprint == Some(fingerprint(&text))
                && source_process().is_none_or(|pid| pid == std::process::id())
        }).map(|origin| origin.id.clone());
        let source_app = if origin_id.is_some() {
            "Shiloh Desktop".to_owned()
        } else {
            self.source_app.clone().unwrap_or_else(|| "Unknown".to_owned())
        };
        Ok(ClipboardText { text, source_app, origin_id })
    }

    fn write(&mut self, text: String, origin_id: String) -> Result<(), String> {
        let fingerprint = fingerprint(&text);
        self.provider()?.set_text(text).map_err(|_| "Could not write system clipboard text")?;
        let sequence = clipboard_sequence();
        self.record(Sample { sequence, fingerprint: sequence.is_none().then_some(fingerprint) });
        self.origin = Some(Origin {
            id: origin_id,
            sample: Sample { sequence, fingerprint: Some(fingerprint) },
        });
        Ok(())
    }
}

fn valid_origin(origin: &str) -> bool {
    !origin.is_empty() && origin.len() <= 128
        && origin.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

fn fingerprint(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

pub fn monitor(app: AppHandle, commands: mpsc::Receiver<ClipboardCommand>) {
    const POLL: Duration = Duration::from_millis(450);
    // All native operations run on the clipboard provider's owning thread.
    std::thread::spawn(move || {
        let mut clipboard = LocalClipboard::default();
        let mut next_poll = Instant::now();
        loop {
            if Instant::now() >= next_poll {
                let active = app.state::<ClipboardState>().active.load(Ordering::Relaxed);
                if active && clipboard.sample() {
                    let _ = app.emit("clipboard-changed", ());
                }
                next_poll = Instant::now() + POLL;
            }
            match commands.recv_timeout(next_poll.saturating_duration_since(Instant::now())) {
                Ok(ClipboardCommand::Read(response)) => {
                    let _ = response.send(clipboard.read());
                }
                Ok(ClipboardCommand::Rebaseline(response)) => {
                    clipboard.sample();
                    let _ = response.send(());
                }
                Ok(ClipboardCommand::Write { text, origin_id, response }) => {
                    let result = clipboard.write(text, origin_id);
                    if result.is_ok() {
                        let _ = app.emit("clipboard-changed", ());
                    }
                    let _ = response.send(result);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }
    });
}

pub(crate) async fn rebaseline(app: AppHandle) {
    let (response, waiting) = tokio::sync::oneshot::channel();
    let commands = app.state::<ClipboardState>().commands.clone();
    let _ = tokio::task::spawn_blocking(move || commands.send(ClipboardCommand::Rebaseline(response))).await;
    let _ = waiting.await;
}

#[tauri::command]
pub async fn read_clipboard(app: AppHandle) -> Result<ClipboardText, String> {
    let (response, waiting) = tokio::sync::oneshot::channel();
    app.state::<ClipboardState>()
        .commands
        .try_send(ClipboardCommand::Read(response))
        .map_err(|_| "The clipboard is busy or unavailable")?;
    waiting.await.map_err(|_| "Could not read the system clipboard")?
}

#[tauri::command]
pub async fn write_clipboard(app: AppHandle, text: String, origin_id: String) -> Result<(), String> {
    if text.len() > MAX_TEXT_BYTES || !valid_origin(&origin_id) {
        return Err("Clipboard text or its origin identifier is invalid".into());
    }
    let (response, waiting) = tokio::sync::oneshot::channel();
    app.state::<ClipboardState>()
        .commands
        .try_send(ClipboardCommand::Write { text, origin_id, response })
        .map_err(|_| "The clipboard is busy or unavailable")?;
    waiting.await.map_err(|_| "Could not write the system clipboard")?
}

#[cfg(target_os = "windows")]
fn clipboard_sequence() -> Option<u32> {
    use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;
    let sequence = unsafe { GetClipboardSequenceNumber() };
    (sequence != 0).then_some(sequence)
}

#[cfg(target_os = "windows")]
fn source_process() -> Option<u32> {
    use windows_sys::Win32::{
        System::DataExchange::GetClipboardOwner,
        UI::WindowsAndMessaging::GetWindowThreadProcessId,
    };
    let mut process = 0;
    // The clipboard API returns a borrowed window handle.
    unsafe {
        let window = GetClipboardOwner();
        if window.is_null() || GetWindowThreadProcessId(window, &mut process) == 0 {
            return None;
        }
    }
    (process != 0).then_some(process)
}

#[cfg(target_os = "windows")]
fn source_application() -> Option<String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    };
    let pid = source_process()?;
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    // The handle was opened with query-only rights and is closed on every path.
    let succeeded = unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let result = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length);
        CloseHandle(process);
        result != 0
    };
    if !succeeded {
        return None;
    }
    let path = String::from_utf16_lossy(&path[..length as usize]);
    std::path::Path::new(&path).file_name().map(|name| name.to_string_lossy().into_owned())
}

#[cfg(not(target_os = "windows"))]
fn clipboard_sequence() -> Option<u32> { None }

#[cfg(not(target_os = "windows"))]
fn source_process() -> Option<u32> { None }

#[cfg(not(target_os = "windows"))]
fn source_application() -> Option<String> { None }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observed_clipboard_replacement_clears_origin() {
        let mut clipboard = LocalClipboard::default();
        let first = Sample { sequence: Some(20), fingerprint: None };
        clipboard.record(first.clone());
        clipboard.origin = Some(Origin { sample: first, id: "test-origin".into() });
        assert!(!clipboard.record(Sample { sequence: Some(20), fingerprint: None }));
        assert!(clipboard.origin.is_some());
        clipboard.record(Sample { sequence: Some(21), fingerprint: None });
        assert!(clipboard.origin.is_none());
    }

    #[test]
    fn origin_is_a_small_opaque_identifier() {
        assert!(valid_origin("host-1:clip.3"));
        assert!(!valid_origin("space here"));
        assert!(!valid_origin(&"a".repeat(129)));
    }
}
