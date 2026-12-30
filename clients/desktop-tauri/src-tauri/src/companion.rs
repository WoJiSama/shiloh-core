use std::{path::PathBuf, sync::{Arc, Mutex}, time::{Duration, Instant}};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const PET_SIZE: u32 = 64;
const MAX_DROP_BYTES: u64 = 6 * 1024 * 1024;
const DROP_LIFETIME: Duration = Duration::from_secs(120);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DropPreview {
    id: String,
    name: String,
    bytes: u64,
}

struct StagedFile {
    preview: DropPreview,
    data: Vec<u8>,
    created: Instant,
}

pub(crate) struct Companion {
    shortcut_path: PathBuf,
    shortcut: Mutex<Option<(Shortcut, String)>>,
    dropped: Arc<Mutex<Option<StagedFile>>>,
}

impl Companion {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            shortcut_path: root.join("commander-shortcut"),
            shortcut: Mutex::new(None),
            dropped: Arc::new(Mutex::new(None)),
        }
    }
}

fn configure_floating_window(window: &WebviewWindow) {
    let _ = window.set_always_on_top(true);
    let _ = window.set_visible_on_all_workspaces(true);
    #[cfg(target_os = "macos")]
    configure_macos_floating(window);
}

#[cfg(target_os = "macos")]
fn configure_macos_floating(window: &WebviewWindow) {
    use objc2::{msg_send, runtime::{AnyObject, Bool}};
    if let Ok(ptr) = window.ns_window() {
        if let Some(ns_window) = unsafe { (ptr as *const AnyObject).as_ref() } {
            const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
            const MOVE_TO_ACTIVE_SPACE: usize = 1 << 1;
            const STATIONARY: usize = 1 << 4;
            const FULL_SCREEN_PRIMARY: usize = 1 << 7;
            const FULL_SCREEN_AUXILIARY: usize = 1 << 8;
            unsafe {
                let current: usize = msg_send![ns_window, collectionBehavior];
                let next = (current & !(MOVE_TO_ACTIVE_SPACE | FULL_SCREEN_PRIMARY))
                    | CAN_JOIN_ALL_SPACES
                    | STATIONARY
                    | FULL_SCREEN_AUXILIARY;
                let _: () = msg_send![ns_window, setCollectionBehavior: next];
                let _: () = msg_send![ns_window, setHidesOnDeactivate: Bool::NO];
            }
        }
    }
}

pub(crate) fn configure_floating(app: &AppHandle) {
    for label in ["pet", "commander"] {
        if let Some(window) = app.get_webview_window(label) {
            configure_floating_window(&window);
        }
    }
}

fn show(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub(crate) fn toggle_commander(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("commander") {
        if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
            let _ = window.hide();
        } else {
            configure_floating_window(&window);
            show(&window);
        }
    }
}

pub(crate) fn toggle_pet(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("pet") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            configure_floating_window(&window);
            let _ = window.show();
        }
    }
}

pub(crate) fn place_pet(app: &AppHandle) {
    let Some(window) = app.get_webview_window("pet") else { return };
    configure_floating_window(&window);
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let area = monitor.work_area();
        let size = (f64::from(PET_SIZE) * monitor.scale_factor()).round() as i32;
        let _ = window.set_position(PhysicalPosition::new(
            area.position.x.saturating_add(area.size.width as i32).saturating_sub(size + 20),
            area.position.y.saturating_add(area.size.height as i32).saturating_sub(size + 20),
        ));
    }
    let _ = pet_surface(window.clone(), false);
    let _ = window.show();
}

#[tauri::command]
pub(crate) fn open_companion_window(app: AppHandle, target: String) -> Result<(), String> {
    match target.as_str() {
        "settings" => crate::open_window(&app),
        "commander" => {
            let window = app.get_webview_window("commander").ok_or("window-unavailable")?;
            configure_floating_window(&window);
            show(&window);
        }
        "pet" => toggle_pet(&app),
        _ => return Err("window-unavailable".into()),
    }
    Ok(())
}

pub(crate) fn install_shortcut(app: &AppHandle) {
    let state = app.state::<Companion>();
    let default = if cfg!(target_os = "macos") { "Super+Shift+Space" } else { "Ctrl+Shift+Space" };
    use std::io::Read;
    let saved = std::fs::File::open(&state.shortcut_path).ok().and_then(|file| {
        let mut value = String::new();
        file.take(65).read_to_string(&mut value).ok()?;
        Some(value)
    });
    if saved.as_deref().is_none_or(|value| register_shortcut(app, &state, value, false).is_err()) {
        if let Err(error) = register_shortcut(app, &state, default, false) {
            eprintln!("Could not register the desktop shortcut: {error}");
        }
    }
}

fn has_modifier(value: &str) -> bool {
    let mut parts = value.split('+').map(|part| part.trim().to_ascii_lowercase());
    let Some(_) = parts.next_back() else { return false };
    parts.any(|part| {
        matches!(
            part.as_str(),
            "ctrl" | "control" | "alt" | "option" | "shift" | "super" | "meta" | "cmd" | "command" | "commandorcontrol" | "cmdorctrl"
        )
    })
}

fn register_shortcut(app: &AppHandle, state: &Companion, value: &str, persist: bool) -> Result<String, String> {
    if value.len() > 64 || !has_modifier(value) {
        return Err("shortcut-invalid".into());
    }
    let next: Shortcut = value.parse().map_err(|_| "shortcut-invalid")?;
    let mut current = state.shortcut.lock().map_err(|_| "shortcut-unavailable")?;
    if current.as_ref().is_some_and(|(existing, _)| existing == &next) {
        return Ok(value.into());
    }
    let manager = app.global_shortcut();
    manager.on_shortcut(next, |app, _, event| {
        if event.state == ShortcutState::Pressed {
            toggle_commander(app);
        }
    }).map_err(|_| "shortcut-unavailable")?;
    if persist {
        let result = (|| -> std::io::Result<()> {
            use std::io::Write;
            let parent = state.shortcut_path.parent().ok_or(std::io::ErrorKind::NotFound)?;
            std::fs::create_dir_all(parent)?;
            let mut file = tempfile::NamedTempFile::new_in(parent)?;
            file.write_all(value.as_bytes())?;
            file.persist(&state.shortcut_path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = manager.unregister(next);
            return Err("shortcut-save-failed".into());
        }
    }
    if let Some((previous, _)) = current.replace((next, value.into())) {
        let _ = manager.unregister(previous);
    }
    Ok(value.into())
}

#[tauri::command]
pub(crate) fn commander_shortcut(state: State<'_, Companion>) -> String {
    state.shortcut.lock().ok().and_then(|value| value.as_ref().map(|(_, label)| label.clone())).unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn set_commander_shortcut(app: AppHandle, value: String) -> Result<String, String> {
    // The shortcut plugin marshals registration onto the main thread.
    let state = app.state::<Companion>();
    register_shortcut(&app, &state, value.trim(), true)
}

#[tauri::command]
pub(crate) fn pet_surface(window: WebviewWindow, expanded: bool) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|_| "window-unavailable")?;
    let dimension = |value: u32| (f64::from(value) * scale).round() as u32;
    let (width, height) = if expanded { (300, 305) } else { (PET_SIZE, PET_SIZE) };
    let (width, height) = (dimension(width), dimension(height));
    window.set_size(PhysicalSize::new(width, height)).map_err(|_| "window-unavailable")?;
    if expanded {
        let position = window.outer_position().map_err(|_| "window-unavailable")?;
        if let Ok(Some(monitor)) = window.current_monitor() {
            let area = monitor.work_area();
            let right = area.position.x.saturating_add(area.size.width.saturating_sub(width) as i32);
            let bottom = area.position.y.saturating_add(area.size.height.saturating_sub(height) as i32);
            let x = position.x.clamp(area.position.x, right);
            let y = position.y.clamp(area.position.y, bottom);
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
    #[cfg(target_os = "windows")]
    native_region(&window, width, height, expanded, None)?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn native_region(window: &WebviewWindow, width: u32, height: u32, expanded: bool, dock_left: Option<bool>) -> Result<(), String> {
    use windows_sys::Win32::Graphics::Gdi::{CombineRgn, CreateEllipticRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, RGN_AND};
    let hwnd = window.hwnd().map_err(|_| "window-unavailable")?.0 as _;
    let result = unsafe {
        let region = if expanded {
            CreateRoundRectRgn(0, 0, width as i32, height as i32, 18, 18)
        } else {
            CreateEllipticRgn(0, 0, width as i32, height as i32)
        };
        if region.is_null() { return Err("window-unavailable".into()); }
        if let Some(left) = dock_left {
            let half = (width / 2) as i32;
            let (start, end) = if left { (half, width as i32) } else { (0, half) };
            let clip = CreateRectRgn(start, 0, end, height as i32);
            if clip.is_null() {
                DeleteObject(region);
                return Err("window-unavailable".into());
            }
            let combined = CombineRgn(region, region, clip, RGN_AND);
            DeleteObject(clip);
            if combined == 0 {
                DeleteObject(region);
                return Err("window-unavailable".into());
            }
        }
        let result = SetWindowRgn(hwnd, region, 1);
        // The system owns the region after a successful SetWindowRgn.
        if result == 0 { DeleteObject(region); }
        result
    };
    if result == 0 { return Err("window-unavailable".into()); }
    Ok(())
}

#[tauri::command]
pub(crate) fn pet_dock(window: WebviewWindow, docked: bool) -> Result<(), String> {
    pet_surface(window.clone(), false)?;
    let position = window.outer_position().map_err(|_| "window-unavailable")?;
    let size = window.outer_size().map_err(|_| "window-unavailable")?;
    let monitor = window.current_monitor().map_err(|_| "window-unavailable")?
        .or(window.primary_monitor().map_err(|_| "window-unavailable")?).ok_or("window-unavailable")?;
    let area = monitor.work_area();
    let left = area.position.x;
    let right = left.saturating_add(area.size.width as i32);
    let width = size.width as i32;
    let center = position.x.saturating_add(width / 2);
    let use_left = center <= left.saturating_add((area.size.width / 2) as i32);
    let x = match (use_left, docked) {
        (true, true) => left.saturating_sub(width / 2),
        (true, false) => left,
        (false, true) => right.saturating_sub(width / 2),
        (false, false) => right.saturating_sub(width),
    };
    let y = position.y.clamp(area.position.y, area.position.y.saturating_add(area.size.height.saturating_sub(size.height) as i32));
    window.set_position(PhysicalPosition::new(x, y)).map_err(|_| "window-unavailable")?;
    #[cfg(target_os = "windows")]
    native_region(&window, size.width, size.height, false, docked.then_some(use_left))?;
    Ok(())
}

pub(crate) fn stage_drop(app: AppHandle, paths: Vec<PathBuf>) {
    use std::io::Read;
    let result = (|| {
        let [path] = paths.as_slice() else { return Err("drop-one-file") };
        let name = path.file_name().and_then(|name| name.to_str()).filter(|name| !name.is_empty())
            .ok_or("drop-invalid")?.to_owned();
        let metadata = std::fs::symlink_metadata(path).map_err(|_| "drop-invalid")?;
        if !metadata.is_file() { return Err("drop-invalid"); }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 { return Err("drop-invalid"); }
        }
        if metadata.len() > MAX_DROP_BYTES { return Err("drop-too-large"); }
        let mut data = Vec::new();
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
            options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).map_err(|_| "drop-invalid")?;
        if !file.metadata().map_err(|_| "drop-invalid")?.is_file()
            || same_file::Handle::from_file(file.try_clone().map_err(|_| "drop-invalid")?).map_err(|_| "drop-invalid")? != same_file::Handle::from_path(path).map_err(|_| "drop-invalid")?
        {
            return Err("drop-invalid");
        }
        file.take(MAX_DROP_BYTES + 1).read_to_end(&mut data).map_err(|_| "drop-invalid")?;
        if data.is_empty() || data.len() as u64 > MAX_DROP_BYTES { return Err("drop-too-large"); }
        let preview = DropPreview { id: uuid::Uuid::new_v4().to_string(), name, bytes: data.len() as u64 };
        let state = app.state::<Companion>();
        let mut staged = state.dropped.lock().map_err(|_| "drop-invalid")?;
        *staged = Some(StagedFile { preview: preview.clone(), data, created: Instant::now() });
        Ok(preview)
    })();
    if let Ok(preview) = &result {
        let id = preview.id.clone();
        let staged = app.state::<Companion>().dropped.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(DROP_LIFETIME).await;
            if let Ok(mut file) = staged.lock() {
                if file.as_ref().is_some_and(|file| file.preview.id == id) { *file = None; }
            };
        });
    }
    let _ = app.emit_to("pet", "companion-drop", result);
}

#[tauri::command]
pub(crate) fn companion_discard_drop(state: State<'_, Companion>, id: String) {
    if let Ok(mut staged) = state.dropped.lock() {
        if staged.as_ref().is_some_and(|file| file.preview.id == id) { *staged = None; }
    }
}

pub(crate) fn take_drop(app: &AppHandle, id: &str) -> Result<(String, Vec<u8>), String> {
    let state = app.state::<Companion>();
    let mut staged = state.dropped.lock().map_err(|_| "drop-invalid")?;
    if staged.as_ref().is_none_or(|file| file.preview.id != id || file.created.elapsed() > DROP_LIFETIME) {
        return Err("drop-expired".into());
    }
    let file = staged.take().ok_or("drop-expired")?;
    Ok((file.preview.name, file.data))
}

#[tauri::command]
pub(crate) async fn companion_send_drop(app: AppHandle, id: String, target: String, relay: bool) -> Result<(), String> {
    let (_, data) = take_drop(&app, &id)?;
    crate::direct::send_companion_file(&app, &target, data, relay).await
}
