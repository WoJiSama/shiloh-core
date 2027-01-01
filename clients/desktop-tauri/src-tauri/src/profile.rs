use std::{path::PathBuf, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;

use crate::enrollment::{self, Enrollment, Phase};

const REPORT_PATH: &str = "/device/v2/profiles/report";
const REPORT_LIMIT: usize = 2048;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ProcessState {
    Idle,
    Running,
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ConfigState {
    Managed,
    Drifted,
    Uninitialized,
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
enum Provider {
    #[serde(rename = "agy")]
    Agy,
}

#[derive(PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Intent {
    provider: Provider,
    version: String,
    profile_id: String,
    revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReportResponse {
    ok: bool,
    intent: Option<Intent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Observation {
    provider: &'static str,
    version: String,
    process_state: ProcessState,
    config_state: ConfigState,
    #[serde(skip)]
    notify: bool,
}

impl Observation {
    fn unknown() -> Self {
        Self {
            provider: "agy",
            version: "unknown".into(),
            process_state: ProcessState::Unknown,
            config_state: ConfigState::Unknown,
            notify: false,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    device_id: &'a str,
    #[serde(flatten)]
    observation: Observation,
}

struct Exchange {
    hub: String,
    device_id: String,
    intent: Option<Intent>,
}

fn version_valid(value: &str) -> bool {
    let mut parts = value.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|part| {
            (1..=9).contains(&part.len())
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|c| c.is_ascii_digit())
        })
    }) && parts.next().is_none()
}

fn profile_id_valid(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && value.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choice {
    profile_id: String,
    notifications: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    schema: u8,
    version: String,
    profiles: Vec<Choice>,
}

impl Policy {
    fn valid(&self) -> bool {
        self.schema == 1
            && version_valid(&self.version)
            && (1..=8).contains(&self.profiles.len())
            && self.profiles.iter().enumerate().all(|(index, choice)| {
                profile_id_valid(&choice.profile_id)
                    && !self.profiles[..index].iter().any(|earlier| earlier.profile_id == choice.profile_id)
            })
    }

    fn next(&self, intent: &Intent, current: Option<&Snapshot>) -> Option<Snapshot> {
        let Provider::Agy = intent.provider;
        if self.version != intent.version
            || !(1..=9_007_199_254_740_991).contains(&intent.revision)
            || current.is_some_and(|snapshot| snapshot.revision >= intent.revision)
        {
            return None;
        }
        let choice = self.profiles.iter().find(|choice| choice.profile_id == intent.profile_id)?;
        Some(Snapshot {
            schema: 1,
            version: self.version.clone(),
            profile_id: choice.profile_id.clone(),
            revision: intent.revision,
            notifications: choice.notifications,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    schema: u8,
    version: String,
    profile_id: String,
    revision: u64,
    notifications: bool,
}

impl Snapshot {
    fn valid(&self) -> bool {
        self.schema == 1
            && version_valid(&self.version)
            && profile_id_valid(&self.profile_id)
            && (1..=9_007_199_254_740_991).contains(&self.revision)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Current {
    Uninitialized,
    Managed(Snapshot),
    Drifted,
}

fn classify(config: Option<&[u8]>, receipt: Option<&[u8]>, policy: &Policy) -> Current {
    let (config, receipt) = match (config, receipt) {
        (None, None) => return Current::Uninitialized,
        (Some(config), Some(receipt)) if config == receipt => (config, receipt),
        _ => return Current::Drifted,
    };
    let Ok(snapshot) = serde_json::from_slice::<Snapshot>(config) else {
        return Current::Drifted;
    };
    let reviewed = policy.profiles.iter().any(|choice| {
        choice.profile_id == snapshot.profile_id && choice.notifications == snapshot.notifications
    });
    if snapshot.valid()
        && snapshot.version == policy.version
        && reviewed
        && serde_json::to_vec(&snapshot).is_ok_and(|canonical| canonical.as_slice() == receipt)
    {
        Current::Managed(snapshot)
    } else {
        Current::Drifted
    }
}

pub struct Profiles {
    data_dir: PathBuf,
    report_gate: Mutex<()>,
    #[cfg(target_os = "windows")]
    approval_gate: Mutex<()>,
}

impl Profiles {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            report_gate: Mutex::new(()),
            #[cfg(target_os = "windows")]
            approval_gate: Mutex::new(()),
        }
    }

    async fn exchange(&self, app: &AppHandle) -> Result<Exchange, &'static str> {
        let _report = self.report_gate.lock().await;
        let enrollment = app.state::<Enrollment>();
        if enrollment.phase() != Phase::Approved {
            return Err("Device approval is required");
        }
        let identity = {
            let _gate = enrollment.gate.lock().await;
            tokio::task::spawn_blocking(enrollment::load).await
                .map_err(|_| "Could not load device enrollment")?
                .map_err(|_| "Could not load device enrollment")?
                .ok_or("Device enrollment is required")?
        };
        let device_id = identity.device_id.as_deref().ok_or("Device enrollment is required")?;
        let allow_http = enrollment::allows_http(&identity);
        let url = enrollment::endpoint_for(&identity.hub, REPORT_PATH, allow_http).map_err(|_| "Invalid Hub endpoint")?;
        if url.scheme() != "https" && !(url.scheme() == "http" && allow_http) {
            return Err("Profile reporting requires HTTPS");
        }
        let data_dir = self.data_dir.clone();
        let observation = tokio::task::spawn_blocking(move || observe(&data_dir)).await
            .unwrap_or_else(|_| Observation::unknown());
        #[cfg(target_os = "windows")]
        if let Some(tray) = app.tray_by_id("shiloh-desktop") {
            let label = match (observation.notify, observation.process_state) {
                (true, ProcessState::Idle) => "Hespera · Editor idle / 编辑器空闲",
                (true, ProcessState::Running) => "Hespera · Editor in use / 编辑器使用中",
                (true, ProcessState::Unknown) => "Hespera · Editor status unavailable / 暂无法获取编辑器状态",
                (false, _) => "Hespera",
            };
            let _ = tray.set_tooltip(Some(label));
        }
        let mut response = enrollment.client.post(url).bearer_auth(&identity.token)
            .json(&Report { device_id, observation }).send().await
            .map_err(|_| "Unable to report profile status")?
            .error_for_status().map_err(|_| "Hub rejected profile status")?;
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "Invalid Hub profile response")? {
            if body.len().saturating_add(chunk.len()) > REPORT_LIMIT {
                return Err("Hub profile response is too large");
            }
            body.extend_from_slice(&chunk);
        }
        let reply: ReportResponse = serde_json::from_slice(&body).map_err(|_| "Invalid Hub profile response")?;
        if !reply.ok {
            return Err("Hub rejected profile status");
        }
        Ok(Exchange { hub: identity.hub.clone(), device_id: device_id.into(), intent: reply.intent })
    }
}

pub async fn supervise(app: AppHandle) {
    let mut interval = tokio::time::interval(Duration::from_secs(30));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        // Periodic synchronization only observes. It discards any write intent.
        let _ = app.state::<Profiles>().exchange(&app).await;
    }
}

#[cfg(target_os = "windows")]
pub async fn review(app: AppHandle) {
    async fn apply(app: &AppHandle, profiles: &Profiles) -> Result<&'static str, &'static str> {
        let exchange = profiles.exchange(app).await?;
        let intent = exchange.intent.ok_or("There is no pending agy profile intent")?;
        let data_dir = profiles.data_dir.clone();
        let preview = tokio::task::spawn_blocking(move || windows::review_local(data_dir, intent)).await
            .map_err(|_| "Could not review the profile")??;
        let Some(preview) = preview else { return Ok("Profile change declined") };
        let latest = profiles.exchange(app).await?;
        if latest.hub != exchange.hub || latest.device_id != exchange.device_id
            || latest.intent.as_ref() != Some(preview.intent())
        {
            return Err("The Hub profile intent changed during review");
        }
        tokio::task::spawn_blocking(move || preview.apply()).await
            .map_err(|_| "Could not apply the profile")??;
        let _ = profiles.exchange(app).await;
        Ok("Hespera editor profile applied")
    }

    let profiles = app.state::<Profiles>();
    let Ok(_approval) = profiles.approval_gate.try_lock() else { return };
    let result = apply(&app, &profiles).await.unwrap_or_else(|error| error);
    let _ = tokio::task::spawn_blocking(move || windows::notice(result)).await;
}

#[cfg(target_os = "windows")]
use windows::observe;

#[cfg(not(target_os = "windows"))]
fn observe(_data_dir: &std::path::Path) -> Observation {
    Observation::unknown()
}

#[cfg(target_os = "windows")]
pub(crate) mod windows {
    use std::{
        ffi::OsStr,
        fs::{File, OpenOptions},
        io::{self, Read, Write},
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
        path::{Component, Path, PathBuf, Prefix},
    };

    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_NO_MORE_FILES, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            GetDriveTypeW, GetFileInformationByHandle, SetFileInformationByHandle, FileDispositionInfo,
            FileRenameInfoEx, BY_HANDLE_FILE_INFORMATION, DELETE,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        },
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
        },
        UI::WindowsAndMessaging::{
            MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONINFORMATION, MB_ICONWARNING, MB_OK,
            MB_SETFOREGROUND, MB_YESNO,
        },
    };

    use super::*;

    const PROFILE_DIR: &str = "agy-profile-v1";
    const POLICY: &str = "local-policy.json";
    const CONFIG: &str = "shiloh-settings.json";
    const RECEIPT: &str = "applied-receipt.json";
    const BACKUP: &str = "first-write-backup.json";
    const LOCK: &str = "write-lock";
    const LIMIT: u64 = 4096;

    fn invalid() -> io::Error {
        io::Error::other("Cannot verify the local profile storage")
    }

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn inspect(file: &File, directory: bool) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
        let mut info = unsafe { std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
            || (!directory && info.nNumberOfLinks != 1)
        {
            return Err(invalid());
        }
        Ok(info)
    }

    pub(crate) struct Directory {
        pub(crate) path: PathBuf,
        // Handles deny delete sharing. Every ancestor stays pinned until the operation ends.
        _ancestors: Vec<File>,
    }

    impl Directory {
        fn open(data_dir: &Path) -> io::Result<Self> {
            Self::open_path(data_dir.join(PROFILE_DIR))
        }

        pub(crate) fn open_path(path: PathBuf) -> io::Result<Self> {
            let mut components = path.components();
            let Some(Component::Prefix(prefix)) = components.next() else { return Err(invalid()) };
            if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
                || components.next() != Some(Component::RootDir)
            {
                return Err(invalid());
            }
            let mut current = PathBuf::from(prefix.as_os_str());
            current.push(r"\");
            // DRIVE_FIXED excludes network shares, removable media and other unknown drive types.
            if unsafe { GetDriveTypeW(wide(current.as_os_str()).as_ptr()) } != 3 {
                return Err(invalid());
            }
            let mut ancestors = Vec::new();
            for component in components {
                let Component::Normal(name) = component else { return Err(invalid()) };
                if name.encode_wide().any(|unit| matches!(unit, 0 | 58))
                    || !name.encode_wide().last().is_some_and(|unit| !matches!(unit, 32 | 46))
                {
                    return Err(invalid());
                }
                current.push(name);
                let handle = OpenOptions::new().read(true)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&current)?;
                inspect(&handle, true)?;
                ancestors.push(handle);
            }
            Ok(Self { path, _ancestors: ancestors })
        }

        fn read(&self, name: &str) -> io::Result<Option<ReadFile>> {
            self.read_entry(name, LIMIT, matches!(name, CONFIG | RECEIPT))
        }

        pub(crate) fn read_entry(&self, name: &str, limit: u64, mutable: bool) -> io::Result<Option<ReadFile>> {
            let share = FILE_SHARE_READ | if mutable { FILE_SHARE_DELETE } else { 0 };
            let mut handle = match OpenOptions::new().read(true)
                .share_mode(share)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(self.path.join(name))
            {
                Ok(handle) => handle,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            };
            let info = inspect(&handle, false)?;
            let length = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
            if length > limit {
                return Err(invalid());
            }
            let mut bytes = Vec::new();
            (&mut handle).take(limit + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 != length {
                return Err(invalid());
            }
            Ok(Some(ReadFile { bytes, info, _handle: handle }))
        }

        fn lock(&self) -> io::Result<File> {
            self.lock_entry(LOCK)
        }

        pub(crate) fn lock_entry(&self, name: &str) -> io::Result<File> {
            let lock = OpenOptions::new().read(true).write(true).create(true)
                .share_mode(0).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(self.path.join(name))?;
            let info = inspect(&lock, false)?;
            if info.nFileSizeHigh != 0 || info.nFileSizeLow != 0 {
                return Err(invalid());
            }
            Ok(lock)
        }

        pub(crate) fn stage(&self, bytes: &[u8]) -> io::Result<StagedFile> {
            let path = self.path.join(format!(".pending-{}", uuid::Uuid::new_v4()));
            let file = OpenOptions::new().write(true).create_new(true)
                .access_mode(GENERIC_WRITE | DELETE | FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&path)?;
            let mut staged = StagedFile { file, pending: true };
            inspect(&staged.file, false)?;
            staged.file.write_all(bytes)?;
            staged.file.sync_all()?;
            Ok(staged)
        }
    }

    pub(crate) struct ReadFile {
        pub(crate) bytes: Vec<u8>,
        info: BY_HANDLE_FILE_INFORMATION,
        _handle: File,
    }

    impl ReadFile {
        fn same(&self, other: &Self) -> bool {
            self.info.dwVolumeSerialNumber == other.info.dwVolumeSerialNumber
                && self.info.nFileIndexHigh == other.info.nFileIndexHigh
                && self.info.nFileIndexLow == other.info.nFileIndexLow
                && self.bytes == other.bytes
        }
    }

    pub(crate) fn unchanged(before: &Option<ReadFile>, current: &Option<ReadFile>) -> bool {
        match (before, current) {
            (Some(before), Some(current)) => before.same(current),
            (None, None) => true,
            _ => false,
        }
    }

    pub(crate) struct StagedFile {
        file: File,
        pending: bool,
    }

    // Layout of FILE_RENAME_INFO, with space for a bounded absolute Windows path.
    #[repr(C)]
    struct RenameInfo {
        flags: u32,
        root_directory: windows_sys::Win32::Foundation::HANDLE,
        file_name_length: u32,
        file_name: [u16; 1024],
    }

    impl StagedFile {
        pub(crate) fn install(mut self, destination: &Path, replace: bool) -> io::Result<()> {
            let name = wide(destination.as_os_str());
            let mut info = RenameInfo {
                // REPLACE_IF_EXISTS | POSIX_SEMANTICS permits replacing a name with live reader handles.
                flags: if replace { 0x01 | 0x02 } else { 0 },
                root_directory: std::ptr::null_mut(),
                file_name_length: ((name.len() - 1) * std::mem::size_of::<u16>()) as u32,
                file_name: [0; 1024],
            };
            info.file_name.get_mut(..name.len()).ok_or_else(invalid)?.copy_from_slice(&name);
            let info_size = std::mem::offset_of!(RenameInfo, file_name) + name.len() * std::mem::size_of::<u16>();
            if unsafe {
                SetFileInformationByHandle(
                    self.file.as_raw_handle(),
                    FileRenameInfoEx,
                    (&info as *const RenameInfo).cast(),
                    info_size as u32,
                )
            } == 0 {
                return Err(io::Error::last_os_error());
            }
            self.pending = false;
            Ok(())
        }
    }

    impl Drop for StagedFile {
        fn drop(&mut self) {
            if self.pending {
                let delete_file: u8 = 1; // FILE_DISPOSITION_INFO.DeleteFile is a BOOLEAN.
                unsafe {
                    SetFileInformationByHandle(
                        self.file.as_raw_handle(),
                        FileDispositionInfo,
                        (&delete_file as *const u8).cast(),
                        std::mem::size_of::<u8>() as u32,
                    );
                }
            }
        }
    }

    #[derive(Deserialize, Serialize)]
    #[serde(deny_unknown_fields)]
    struct FirstBackup {
        before: Option<Snapshot>,
    }

    struct Storage {
        directory: Directory,
        policy_file: Option<ReadFile>,
        policy: Policy,
        config: Option<ReadFile>,
        receipt: Option<ReadFile>,
        backup: Option<ReadFile>,
    }

    fn bytes(file: &Option<ReadFile>) -> Option<&[u8]> {
        file.as_ref().map(|file| file.bytes.as_slice())
    }

    impl Storage {
        fn read(directory: Directory) -> io::Result<Self> {
            let policy_file = directory.read(POLICY)?;
            let policy: Policy = serde_json::from_slice(bytes(&policy_file).ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            if !policy.valid() {
                return Err(invalid());
            }
            let config = directory.read(CONFIG)?;
            let receipt = directory.read(RECEIPT)?;
            let backup = directory.read(BACKUP)?;
            Ok(Self { directory, policy_file, policy, config, receipt, backup })
        }

        fn current(&self) -> Current {
            let current = classify(bytes(&self.config), bytes(&self.receipt), &self.policy);
            let backup_valid = bytes(&self.backup).is_some_and(|backup| {
                serde_json::from_slice::<FirstBackup>(backup).is_ok_and(|saved| {
                    saved.before.as_ref().is_none_or(Snapshot::valid)
                        && serde_json::to_vec(&saved).is_ok_and(|canonical| canonical.as_slice() == backup)
                })
            });
            match (&current, backup_valid) {
                (Current::Managed(_), false) => Current::Drifted,
                (Current::Uninitialized, false) if self.backup.is_some() => Current::Drifted,
                _ => current,
            }
        }

        fn recheck(&self, process: fn() -> ProcessState) -> io::Result<()> {
            for (name, before) in [
                (POLICY, &self.policy_file),
                (CONFIG, &self.config),
                (RECEIPT, &self.receipt),
                (BACKUP, &self.backup),
            ] {
                if !unchanged(before, &self.directory.read(name)?) {
                    return Err(invalid());
                }
            }
            if process() != ProcessState::Idle {
                return Err(invalid());
            }
            Ok(())
        }

        fn apply(&mut self, next: &Snapshot, process: fn() -> ProcessState) -> io::Result<()> {
            self.recheck(process)?;
            let _lock = self.directory.lock()?;
            self.recheck(process)?;

            // Prepare and flush new bytes before touching any durable entry.
            let payload = serde_json::to_vec(next).map_err(|_| invalid())?;
            let config = self.directory.stage(&payload)?;
            let receipt = self.directory.stage(&payload)?;

            // Preserve the first-write baseline once. The no-replace move will reject a competing backup.
            if self.backup.is_none() {
                let backup = self.directory.stage(&serde_json::to_vec(&FirstBackup { before: None }).map_err(|_| invalid())?)?;
                backup.install(&self.directory.path.join(BACKUP), false)?;
                self.backup = self.directory.read(BACKUP)?;
                if self.backup.is_none() {
                    return Err(invalid());
                }
            }

            // Rename a prepared file in the same directory, then publish the receipt.
            // Interruption between the moves leaves detectable drift.
            self.recheck(process)?;
            config.install(&self.directory.path.join(CONFIG), self.config.is_some())?;
            let applied = self.directory.read(CONFIG)?.ok_or_else(invalid)?;
            if applied.bytes != payload || !unchanged(&self.receipt, &self.directory.read(RECEIPT)?) {
                return Err(invalid());
            }
            receipt.install(&self.directory.path.join(RECEIPT), self.receipt.is_some())?;
            Ok(())
        }
    }

    fn process_state() -> ProcessState {
        let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if handle == INVALID_HANDLE_VALUE {
            return ProcessState::Unknown;
        }
        let mut entry = unsafe { std::mem::zeroed::<PROCESSENTRY32W>() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = unsafe { Process32FirstW(handle, &mut entry) };
        let mut state = ProcessState::Unknown;
        while found != 0 {
            let end = entry.szExeFile.iter().position(|unit| *unit == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]).to_ascii_lowercase();
            if name == "agy.exe" || name == "agy" || name.starts_with("antigravity") {
                state = ProcessState::Running;
                break;
            }
            found = unsafe { Process32NextW(handle, &mut entry) };
            if found == 0 && unsafe { GetLastError() } == ERROR_NO_MORE_FILES {
                state = ProcessState::Idle;
            }
        }
        unsafe { CloseHandle(handle) };
        state
    }

    pub(super) fn observe(data_dir: &Path) -> Observation {
        let mut observation = Observation { process_state: process_state(), ..Observation::unknown() };
        if let Ok(storage) = Directory::open(data_dir).and_then(Storage::read) {
            observation.version = storage.policy.version.clone();
            observation.config_state = match storage.current() {
                Current::Managed(snapshot) => {
                    observation.notify = snapshot.notifications;
                    ConfigState::Managed
                },
                Current::Uninitialized => ConfigState::Uninitialized,
                Current::Drifted => ConfigState::Drifted,
            };
        }
        observation
    }

    pub(crate) fn message(body: &str, style: u32) -> i32 {
        let title = wide(OsStr::new("Hespera"));
        let body = wide(OsStr::new(body));
        unsafe { MessageBoxW(std::ptr::null_mut(), body.as_ptr(), title.as_ptr(), style | MB_SETFOREGROUND) }
    }

    pub(super) fn notice(body: &str) {
        message(body, MB_OK | MB_ICONINFORMATION);
    }

    pub(super) struct Preview {
        storage: Storage,
        intent: Intent,
        next: Snapshot,
    }

    impl Preview {
        pub(super) fn intent(&self) -> &Intent {
            &self.intent
        }

        pub(super) fn apply(mut self) -> Result<(), &'static str> {
            self.storage.apply(&self.next, process_state).map_err(|_| "Could not safely apply the local profile")
        }
    }

    pub(super) fn review_local(data_dir: PathBuf, intent: Intent) -> Result<Option<Preview>, &'static str> {
        if process_state() != ProcessState::Idle {
            return Err("agy may be running. Close it before reviewing the profile.");
        }
        let storage = Directory::open(&data_dir).and_then(Storage::read)
            .map_err(|_| "Local profile storage is unavailable")?;
        let current = match storage.current() {
            Current::Managed(snapshot) => Some(snapshot),
            Current::Uninitialized => None,
            Current::Drifted => return Err("The local agy profile has drifted"),
        };
        let next = storage.policy.next(&intent, current.as_ref()).ok_or("The requested agy profile or revision is not approved locally")?;
        let prompt = format!(
            "Apply the Hespera editor profile '{}' for locally reviewed version {} (revision {})?\n\nHespera-managed notifications: {}",
            next.profile_id, next.version, next.revision, if next.notifications { "on" } else { "off" }
        );
        if message(&prompt, MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING) != IDYES {
            return Ok(None);
        }
        Ok(Some(Preview { storage, intent, next }))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        struct Fixture(PathBuf);

        impl Fixture {
            fn new() -> Self {
                let path = std::env::temp_dir().join(format!("shiloh-{}", uuid::Uuid::new_v4()));
                let root = path.join(PROFILE_DIR);
                std::fs::create_dir_all(&root).unwrap();
                std::fs::write(root.join(POLICY), br#"{"schema":1,"version":"1.2.3","profiles":[{"profileId":"quiet","notifications":false}]}"#).unwrap();
                Self(path)
            }

            fn open(&self) -> Storage {
                Storage::read(Directory::open(&self.0).unwrap()).unwrap()
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn writes_twice_preserving_first_backup_and_rejecting_unknown_process() {
            let fixture = Fixture::new();
            let expected = |revision| Snapshot {
                schema: 1,
                version: "1.2.3".into(),
                profile_id: "quiet".into(),
                revision,
                notifications: false,
            };
            assert!(fixture.open().apply(&expected(1), || ProcessState::Unknown).is_err());
            assert_eq!(fixture.open().current(), Current::Uninitialized);
            fixture.open().apply(&expected(1), || ProcessState::Idle).unwrap();
            assert_eq!(fixture.open().current(), Current::Managed(expected(1)));
            fixture.open().apply(&expected(2), || ProcessState::Idle).unwrap();
            assert_eq!(fixture.open().current(), Current::Managed(expected(2)));
            assert_eq!(std::fs::read(fixture.0.join(PROFILE_DIR).join(BACKUP)).unwrap().as_slice(), br#"{"before":null}"#);
        }

        #[test]
        fn competing_names_and_hardlinks_fail_closed() {
            let fixture = Fixture::new();
            let mut storage = fixture.open();
            let config = fixture.0.join(PROFILE_DIR).join(CONFIG);
            std::fs::write(&config, b"{}").unwrap();
            let next = Snapshot {
                schema: 1, version: "1.2.3".into(), profile_id: "quiet".into(),
                revision: 1, notifications: false,
            };
            assert!(storage.apply(&next, || ProcessState::Idle).is_err());
            assert_eq!(std::fs::read(&config).unwrap().as_slice(), b"{}");
            std::fs::hard_link(&config, fixture.0.join("second-name")).unwrap();
            assert!(Storage::read(Directory::open(&fixture.0).unwrap()).is_err());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> Policy {
        Policy {
            schema: 1,
            version: "1.2.3".into(),
            profiles: vec![Choice { profile_id: "quiet".into(), notifications: false }],
        }
    }

    fn intent() -> Intent {
        Intent { provider: Provider::Agy, version: "1.2.3".into(), profile_id: "quiet".into(), revision: 2 }
    }

    #[test]
    fn requires_a_reviewed_version_and_new_revision() {
        let policy = policy();
        assert!(policy.valid());
        let applied = policy.next(&intent(), None).unwrap();
        assert_eq!(applied.revision, 2);
        assert!(policy.next(&intent(), Some(&applied)).is_none());
        let mut request = intent();
        request.version = "1.2.4".into();
        assert!(policy.next(&request, None).is_none());
        request = intent();
        request.profile_id = "unknown".into();
        assert!(policy.next(&request, None).is_none());
        for invalid in ["unknown", "01.2.3", "1.2", "1.2.3.4", "1.2.3-rc.1"] {
            assert!(!version_valid(invalid));
        }
    }

    #[test]
    fn detects_interrupted_commits_and_unreviewed_changes() {
        let policy = policy();
        let snapshot = policy.next(&intent(), None).unwrap();
        let canonical = serde_json::to_vec(&snapshot).unwrap();
        let mut modified = snapshot.clone();
        modified.notifications = true;
        let modified = serde_json::to_vec(&modified).unwrap();
        assert_eq!(classify(None, None, &policy), Current::Uninitialized);
        assert_eq!(classify(Some(&canonical), None, &policy), Current::Drifted);
        assert_eq!(classify(Some(&canonical), Some(&canonical), &policy), Current::Managed(snapshot));
        assert_eq!(classify(Some(&modified), Some(&canonical), &policy), Current::Drifted);
        assert_eq!(classify(Some(&modified), Some(&modified), &policy), Current::Drifted);
    }

    #[test]
    fn wire_schema_contains_only_observation_fields_and_rejects_executable_intents() {
        let body = serde_json::to_value(Report { device_id: "device", observation: Observation::unknown() }).unwrap();
        assert_eq!(body, serde_json::json!({
            "deviceId": "device", "provider": "agy", "version": "unknown",
            "processState": "unknown", "configState": "unknown"
        }));
        assert!(serde_json::from_str::<ReportResponse>(r#"{"ok":true,"intent":{"provider":"agy","version":"1.2.3","profileId":"quiet","revision":2,"path":"any"}}"#).is_err());
    }
}
