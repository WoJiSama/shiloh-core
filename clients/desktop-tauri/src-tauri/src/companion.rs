use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, State, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const DEFAULT_PET_SIZE: u32 = 72;
const MIN_PET_SIZE: u32 = 48;
const MAX_PET_SIZE: u32 = 144;
const COMPACT_MIN_WIDTH: u32 = 176;
const COMPACT_SIDE_PAD: u32 = 44;
const COMPACT_VERTICAL_PAD: u32 = 62;
const EXPANDED_WIDTH: u32 = 304;
const EXPANDED_HEIGHT: u32 = 368;
const MAX_SKIN_FRAMES: usize = 32;
const MAX_SKIN_JSON_BYTES: usize = 3_200_000;
const MAX_DROP_BYTES: u64 = 6 * 1024 * 1024;
const DROP_LIFETIME: Duration = Duration::from_secs(120);

fn default_pet_size() -> u32 {
    DEFAULT_PET_SIZE
}

fn default_pet_opacity() -> f64 {
    1.0
}

fn default_pet_visibility() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PetPrefs {
    #[serde(default = "default_pet_size")]
    pub size: u32,
    #[serde(default = "default_pet_opacity")]
    pub opacity: f64,
    #[serde(default)]
    pub orb: bool,
    #[serde(default)]
    pub docked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dock_side: Option<String>,
    #[serde(default = "default_pet_visibility")]
    pub visible: bool,
    #[serde(default, skip_deserializing)]
    pub passthrough: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
}

impl Default for PetPrefs {
    fn default() -> Self {
        Self {
            size: DEFAULT_PET_SIZE,
            opacity: 1.0,
            orb: false,
            docked: false,
            dock_side: None,
            visible: default_pet_visibility(),
            passthrough: false,
            x: None,
            y: None,
        }
    }
}

impl PetPrefs {
    fn sanitize(&mut self) {
        self.size = self.size.clamp(MIN_PET_SIZE, MAX_PET_SIZE);
        self.opacity = if self.opacity.is_finite() {
            self.opacity.clamp(0.35, 1.0)
        } else {
            1.0
        };
        if !matches!(self.dock_side.as_deref(), Some("left" | "right")) {
            self.dock_side = None;
        }
        if !self.docked {
            self.dock_side = None;
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PetPrefsUpdate {
    size: Option<u32>,
    opacity: Option<f64>,
    orb: Option<bool>,
    docked: Option<bool>,
    passthrough: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SurfaceMode {
    Compact,
    Expanded,
}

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
    epoch: String,
}

pub(crate) struct Companion {
    shortcut_path: PathBuf,
    prefs_path: PathBuf,
    skin_path: PathBuf,
    shortcut: Mutex<Option<(Shortcut, String)>>,
    prefs: Mutex<PetPrefs>,
    surface_mode: Mutex<SurfaceMode>,
    expand_origin: Mutex<Option<PhysicalPosition<i32>>>,
    suppress_move: AtomicBool,
    dropped: Arc<Mutex<Option<StagedFile>>>,
}

fn compact_logical_dimensions(pet_size: u32) -> (u32, u32) {
    let clamped = pet_size.clamp(MIN_PET_SIZE, MAX_PET_SIZE);
    ((clamped + COMPACT_SIDE_PAD).max(COMPACT_MIN_WIDTH), clamped + COMPACT_VERTICAL_PAD)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path.parent().ok_or(std::io::ErrorKind::NotFound)?;
    std::fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn load_prefs_file(path: &Path) -> PetPrefs {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return PetPrefs::default();
    };
    if raw.len() > 8192 {
        return PetPrefs::default();
    }
    let mut prefs: PetPrefs = serde_json::from_str(&raw).unwrap_or_default();
    prefs.passthrough = false;
    prefs.sanitize();
    prefs
}

fn save_prefs_file(path: &Path, prefs: &PetPrefs) -> Result<(), String> {
    let mut persisted = prefs.clone();
    persisted.passthrough = false;
    persisted.sanitize();
    let encoded = serde_json::to_vec(&persisted).map_err(|_| "prefs-save-failed")?;
    write_atomic(path, &encoded).map_err(|_| "prefs-save-failed".into())
}

fn emit_prefs(app: &AppHandle, prefs: &PetPrefs) {
    let _ = app.emit_to("pet", "pet-prefs", prefs.clone());
    let _ = app.emit_to("main", "pet-prefs", prefs.clone());
}

impl Companion {
    pub(crate) fn new(root: PathBuf) -> Self {
        let companion_dir = root.join("companion");
        let prefs_path = companion_dir.join("prefs.json");
        let skin_path = companion_dir.join("skin.json");
        let prefs = load_prefs_file(&prefs_path);
        Self {
            shortcut_path: root.join("commander-shortcut"),
            prefs_path,
            skin_path,
            shortcut: Mutex::new(None),
            prefs: Mutex::new(prefs),
            surface_mode: Mutex::new(SurfaceMode::Compact),
            expand_origin: Mutex::new(None),
            suppress_move: AtomicBool::new(false),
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
            const FLOATING_WINDOW_LEVEL: isize = 3;
            unsafe {
                let current: usize = msg_send![ns_window, collectionBehavior];
                let next = (current & !(MOVE_TO_ACTIVE_SPACE | FULL_SCREEN_PRIMARY))
                    | CAN_JOIN_ALL_SPACES
                    | STATIONARY
                    | FULL_SCREEN_AUXILIARY;
                let _: () = msg_send![ns_window, setCollectionBehavior: next];
                let _: () = msg_send![ns_window, setLevel: FLOATING_WINDOW_LEVEL];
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
        let visible = !window.is_visible().unwrap_or(false);
        let result = if visible {
            configure_floating_window(&window);
            window.show()
        } else {
            window.hide()
        };
        if result.is_ok() {
            let _ = save_pet_visibility(app, visible);
        }
    }
}

pub(crate) fn save_pet_visibility(app: &AppHandle, visible: bool) -> Result<(), String> {
    let state = app.state::<Companion>();
    let updated = {
        let mut current = state.prefs.lock().map_err(|_| "prefs-unavailable")?;
        current.visible = visible;
        save_prefs_file(&state.prefs_path, &current)?;
        current.clone()
    };
    emit_prefs(app, &updated);
    Ok(())
}

fn monitor_for_point(window: &WebviewWindow, cx: i32, cy: i32) -> Option<Monitor> {
    if let Ok(monitors) = window.available_monitors() {
        if let Some(found) = monitors.into_iter().find(|monitor| {
            let area = monitor.work_area();
            let right = area.position.x.saturating_add(area.size.width as i32);
            let bottom = area.position.y.saturating_add(area.size.height as i32);
            cx >= area.position.x && cx <= right && cy >= area.position.y && cy <= bottom
        }) {
            return Some(found);
        }
    }
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
}

fn position_visible_on_any_monitor(window: &WebviewWindow, pos: PhysicalPosition<i32>, width: u32, height: u32) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return false;
    };
    let cx = pos.x.saturating_add((width / 2) as i32);
    let cy = pos.y.saturating_add((height / 2) as i32);
    monitors.iter().any(|monitor| {
        let area = monitor.work_area();
        let right = area.position.x.saturating_add(area.size.width as i32);
        let bottom = area.position.y.saturating_add(area.size.height as i32);
        cx >= area.position.x && cx <= right && cy >= area.position.y && cy <= bottom
    })
}

fn default_primary_position(window: &WebviewWindow, pet_size: u32) -> Option<PhysicalPosition<i32>> {
    let monitor = window.primary_monitor().ok().flatten()?;
    let area = monitor.work_area();
    let (lw, lh) = compact_logical_dimensions(pet_size);
    let scale = monitor.scale_factor();
    let pw = (f64::from(lw) * scale).round() as i32;
    let ph = (f64::from(lh) * scale).round() as i32;
    let margin = (24.0 * scale).round() as i32;
    Some(PhysicalPosition::new(
        area.position.x.saturating_add(area.size.width as i32).saturating_sub(pw + margin),
        area.position.y.saturating_add(area.size.height as i32).saturating_sub(ph + margin),
    ))
}

fn set_position_suppressed(window: &WebviewWindow, state: &Companion, pos: PhysicalPosition<i32>) -> Result<(), String> {
    state.suppress_move.store(true, Ordering::SeqCst);
    let result = window.set_position(pos).map_err(|_| "window-unavailable".to_owned());
    state.suppress_move.store(false, Ordering::SeqCst);
    result
}

pub(crate) fn on_pet_moved(app: &AppHandle, pos: PhysicalPosition<i32>) {
    let state = app.state::<Companion>();
    if state.suppress_move.load(Ordering::SeqCst) {
        return;
    }
    let mode = state.surface_mode.lock().map(|guard| *guard).unwrap_or(SurfaceMode::Compact);
    if mode != SurfaceMode::Compact {
        return;
    }
    let Ok(mut current) = state.prefs.lock() else {
        return;
    };
    if current.x == Some(pos.x) && current.y == Some(pos.y) {
        return;
    }
    current.x = Some(pos.x);
    current.y = Some(pos.y);
    if current.docked {
        current.docked = false;
        current.dock_side = None;
    }
    let _ = save_prefs_file(&state.prefs_path, &current);
}

pub(crate) fn place_pet(app: &AppHandle) {
    let Some(window) = app.get_webview_window("pet") else { return };
    configure_floating_window(&window);
    let state = app.state::<Companion>();
    let prefs = state.prefs.lock().map(|guard| guard.clone()).unwrap_or_default();
    let (lw, lh) = compact_logical_dimensions(prefs.size);
    let _ = window.set_size(LogicalSize::new(f64::from(lw), f64::from(lh)));
    let scale = window.scale_factor().unwrap_or(1.0);
    let pw = (f64::from(lw) * scale).round().max(1.0) as u32;
    let ph = (f64::from(lh) * scale).round().max(1.0) as u32;
    let restored = prefs
        .x
        .zip(prefs.y)
        .map(|(x, y)| PhysicalPosition::new(x, y))
        .filter(|pos| position_visible_on_any_monitor(&window, *pos, pw, ph));
    if let Some(pos) = restored {
        let _ = set_position_suppressed(&window, &state, pos);
    } else if let Some(pos) = default_primary_position(&window, prefs.size) {
        let _ = set_position_suppressed(&window, &state, pos);
    }
    #[cfg(target_os = "windows")]
    if let Ok(size) = window.outer_size() {
        let _ = native_region(&window, size.width, size.height, true, None);
    }
    if prefs.docked {
        let _ = pet_dock(window.clone(), true);
    }
    let _ = window.set_ignore_cursor_events(false);
    if prefs.visible {
        let _ = window.show();
    } else {
        let _ = window.hide();
    }
}

pub(crate) fn reset_pet_position_inner(app: &AppHandle) -> Result<PetPrefs, String> {
    let window = app.get_webview_window("pet").ok_or("window-unavailable")?;
    let state = app.state::<Companion>();
    configure_floating_window(&window);
    let pet_size = state
        .prefs
        .lock()
        .map(|guard| guard.size.clamp(MIN_PET_SIZE, MAX_PET_SIZE))
        .unwrap_or(DEFAULT_PET_SIZE);
    let (lw, lh) = compact_logical_dimensions(pet_size);
    if let Ok(mut mode) = state.surface_mode.lock() {
        *mode = SurfaceMode::Compact;
    }
    if let Ok(mut origin) = state.expand_origin.lock() {
        *origin = None;
    }
    window
        .set_size(LogicalSize::new(f64::from(lw), f64::from(lh)))
        .map_err(|_| "window-unavailable")?;
    let pos = default_primary_position(&window, pet_size).unwrap_or(PhysicalPosition::new(120, 120));
    set_position_suppressed(&window, &state, pos)?;
    let _ = window.set_ignore_cursor_events(false);
    window.show().map_err(|_| "window-unavailable")?;
    let updated = {
        let mut current = state.prefs.lock().map_err(|_| "prefs-unavailable")?;
        current.docked = false;
        current.dock_side = None;
        current.visible = true;
        current.passthrough = false;
        current.x = Some(pos.x);
        current.y = Some(pos.y);
        save_prefs_file(&state.prefs_path, &current)?;
        current.clone()
    };
    emit_prefs(app, &updated);
    Ok(updated)
}

#[tauri::command]
pub(crate) fn pet_reset_position(app: AppHandle) -> Result<PetPrefs, String> {
    reset_pet_position_inner(&app)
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
        if write_atomic(&state.shortcut_path, value.as_bytes()).is_err() {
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
    let state = app.state::<Companion>();
    register_shortcut(&app, &state, value.trim(), true)
}

#[tauri::command]
pub(crate) fn pet_prefs(state: State<'_, Companion>) -> PetPrefs {
    state.prefs.lock().map(|guard| guard.clone()).unwrap_or_default()
}

#[tauri::command]
pub(crate) fn set_pet_prefs(app: AppHandle, state: State<'_, Companion>, prefs: PetPrefsUpdate) -> Result<PetPrefs, String> {
    let mut size_changed = false;
    let mut passthrough_changed = None;
    let updated = {
        let mut current = state.prefs.lock().map_err(|_| "prefs-unavailable")?;
        if let Some(size) = prefs.size {
            let clamped = size.clamp(MIN_PET_SIZE, MAX_PET_SIZE);
            if current.size != clamped {
                current.size = clamped;
                size_changed = true;
            }
        }
        if let Some(opacity) = prefs.opacity {
            current.opacity = if opacity.is_finite() { opacity.clamp(0.35, 1.0) } else { 1.0 };
        }
        if let Some(orb) = prefs.orb {
            current.orb = orb;
        }
        if let Some(docked) = prefs.docked {
            current.docked = docked;
            if !docked {
                current.dock_side = None;
            }
        }
        if let Some(passthrough) = prefs.passthrough {
            if current.passthrough != passthrough {
                current.passthrough = passthrough;
                passthrough_changed = Some(passthrough);
            }
        }
        current.sanitize();
        save_prefs_file(&state.prefs_path, &current)?;
        current.clone()
    };
    if let Some(enabled) = passthrough_changed {
        if let Some(window) = app.get_webview_window("pet") {
            let _ = window.set_ignore_cursor_events(enabled);
        }
    }
    if size_changed {
        if let Some(window) = app.get_webview_window("pet") {
            let mode = state.surface_mode.lock().map(|m| *m).unwrap_or(SurfaceMode::Compact);
            if mode == SurfaceMode::Compact {
                let (lw, lh) = compact_logical_dimensions(updated.size);
                let _ = window.set_size(LogicalSize::new(f64::from(lw), f64::from(lh)));
            }
        }
    }
    emit_prefs(&app, &updated);
    Ok(updated)
}

#[tauri::command]
pub(crate) fn pet_save_position(window: WebviewWindow, state: State<'_, Companion>) -> Result<(), String> {
    let mode = state.surface_mode.lock().map(|m| *m).unwrap_or(SurfaceMode::Compact);
    if mode != SurfaceMode::Compact {
        return Ok(());
    }
    let pos = window.outer_position().map_err(|_| "window-unavailable")?;
    let updated = {
        let mut current = state.prefs.lock().map_err(|_| "prefs-unavailable")?;
        current.x = Some(pos.x);
        current.y = Some(pos.y);
        if current.docked {
            current.docked = false;
            current.dock_side = None;
        }
        save_prefs_file(&state.prefs_path, &current)?;
        current.clone()
    };
    emit_prefs(window.app_handle(), &updated);
    Ok(())
}

#[tauri::command]
pub(crate) fn pet_set_passthrough(app: AppHandle, state: State<'_, Companion>, enabled: bool) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window("pet") {
        window.set_ignore_cursor_events(enabled).map_err(|_| "window-unavailable")?;
    }
    let updated = {
        let mut current = state.prefs.lock().map_err(|_| "prefs-unavailable")?;
        current.passthrough = enabled;
        current.clone()
    };
    emit_prefs(&app, &updated);
    Ok(enabled)
}

pub(crate) fn toggle_pet_passthrough(app: &AppHandle) {
    let state = app.state::<Companion>();
    let next = state.prefs.lock().map(|guard| !guard.passthrough).unwrap_or(false);
    if let Some(window) = app.get_webview_window("pet") {
        let _ = window.set_ignore_cursor_events(next);
    }
    let updated = state.prefs.lock().ok().map(|mut current| {
        current.passthrough = next;
        current.clone()
    });
    if let Some(updated) = updated {
        emit_prefs(app, &updated);
    }
}

#[tauri::command]
pub(crate) fn pet_start_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|_| "window-unavailable".into())
}

fn validate_skin_frames(frames: &[String]) -> Result<(), String> {
    if frames.is_empty() || frames.len() > MAX_SKIN_FRAMES {
        return Err("skin-invalid".into());
    }
    let mut total_bytes = 0usize;
    for frame in frames {
        let valid_prefix = frame.starts_with("data:image/png;base64,") || frame.starts_with("data:image/gif;base64,");
        if !valid_prefix || frame.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
            return Err("skin-invalid".into());
        }
        total_bytes = total_bytes.saturating_add(frame.len());
        if total_bytes > MAX_SKIN_JSON_BYTES {
            return Err("skin-too-large".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn pet_load_skin(state: State<'_, Companion>) -> Result<Vec<String>, String> {
    let raw = match std::fs::read_to_string(&state.skin_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("skin-load-failed".into()),
    };
    if raw.len() > MAX_SKIN_JSON_BYTES + 4096 {
        return Ok(Vec::new());
    }
    let frames: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    if frames.is_empty() || validate_skin_frames(&frames).is_err() {
        return Ok(Vec::new());
    }
    Ok(frames)
}

#[tauri::command]
pub(crate) fn pet_save_skin(state: State<'_, Companion>, frames: Vec<String>) -> Result<(), String> {
    validate_skin_frames(&frames)?;
    let encoded = serde_json::to_vec(&frames).map_err(|_| "skin-save-failed")?;
    if encoded.len() > MAX_SKIN_JSON_BYTES + 4096 {
        return Err("skin-too-large".into());
    }
    write_atomic(&state.skin_path, &encoded).map_err(|_| "skin-save-failed".into())
}

#[tauri::command]
pub(crate) fn pet_clear_skin(state: State<'_, Companion>) -> Result<(), String> {
    match std::fs::remove_file(&state.skin_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("skin-clear-failed".into()),
    }
}

fn clamp_to_monitor(monitor: &Monitor, pos: PhysicalPosition<i32>, width: u32, height: u32) -> PhysicalPosition<i32> {
    let area = monitor.work_area();
    let max_x = area.position.x.saturating_add(area.size.width.saturating_sub(width) as i32);
    let max_y = area.position.y.saturating_add(area.size.height.saturating_sub(height) as i32);
    PhysicalPosition::new(
        pos.x.clamp(area.position.x, max_x.max(area.position.x)),
        pos.y.clamp(area.position.y, max_y.max(area.position.y)),
    )
}

fn apply_pet_surface(window: &WebviewWindow, state: &Companion, expanded: bool) -> Result<(), String> {
    let prev_mode = state.surface_mode.lock().map(|guard| *guard).unwrap_or(SurfaceMode::Compact);
    let next_mode = if expanded { SurfaceMode::Expanded } else { SurfaceMode::Compact };
    // Never resize or reposition while staying compact (prevents hover jitter & multi-monitor teleport).
    if prev_mode == SurfaceMode::Compact && next_mode == SurfaceMode::Compact {
        return Ok(());
    }
    let pet_size = state
        .prefs
        .lock()
        .map(|guard| guard.size.clamp(MIN_PET_SIZE, MAX_PET_SIZE))
        .unwrap_or(DEFAULT_PET_SIZE);
    let (compact_lw, compact_lh) = compact_logical_dimensions(pet_size);

    if next_mode == SurfaceMode::Expanded {
        let live_pos = window.outer_position().map_err(|_| "window-unavailable")?;
        let live_size = window.outer_size().map_err(|_| "window-unavailable")?;
        let cx = live_pos.x.saturating_add((live_size.width / 2) as i32);
        let cy = live_pos.y.saturating_add((live_size.height / 2) as i32);
        let monitor = monitor_for_point(window, cx, cy);
        if prev_mode == SurfaceMode::Compact {
            if let Ok(mut origin) = state.expand_origin.lock() {
                *origin = Some(live_pos);
            }
        }
        window
            .set_size(LogicalSize::new(f64::from(EXPANDED_WIDTH), f64::from(EXPANDED_HEIGHT)))
            .map_err(|_| "window-unavailable")?;
        if let Some(monitor) = monitor {
            let scale = monitor.scale_factor();
            let exp_pw = (f64::from(EXPANDED_WIDTH) * scale).round() as u32;
            let exp_ph = (f64::from(EXPANDED_HEIGHT) * scale).round() as u32;
            let area = monitor.work_area();
            let mid_x = area.position.x.saturating_add((area.size.width / 2) as i32);
            let mid_y = area.position.y.saturating_add((area.size.height / 2) as i32);
            // Grow inward from whichever screen corner the pet currently occupies so it stays anchored.
            let target_x = if cx > mid_x {
                live_pos.x.saturating_add(live_size.width as i32).saturating_sub(exp_pw as i32)
            } else {
                live_pos.x
            };
            let target_y = if cy > mid_y {
                live_pos.y.saturating_add(live_size.height as i32).saturating_sub(exp_ph as i32)
            } else {
                live_pos.y
            };
            let clamped = clamp_to_monitor(&monitor, PhysicalPosition::new(target_x, target_y), exp_pw, exp_ph);
            let _ = set_position_suppressed(window, state, clamped);
        }
    } else {
        window
            .set_size(LogicalSize::new(f64::from(compact_lw), f64::from(compact_lh)))
            .map_err(|_| "window-unavailable")?;
        let origin = state.expand_origin.lock().ok().and_then(|mut guard| guard.take());
        if let Some(pos) = origin {
            let _ = set_position_suppressed(window, state, pos);
        }
    }

    if let Ok(mut mode) = state.surface_mode.lock() {
        *mode = next_mode;
    }
    #[cfg(target_os = "windows")]
    if let Ok(size) = window.outer_size() {
        let _ = native_region(window, size.width, size.height, true, None);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn pet_surface(window: WebviewWindow, expanded: bool, _hover_bar: Option<bool>) -> Result<(), String> {
    let state = window.app_handle().state::<Companion>();
    apply_pet_surface(&window, &state, expanded)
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
    let state = window.app_handle().state::<Companion>();
    apply_pet_surface(&window, &state, false)?;
    let position = window.outer_position().map_err(|_| "window-unavailable")?;
    let size = window.outer_size().map_err(|_| "window-unavailable")?;
    let cx = position.x.saturating_add((size.width / 2) as i32);
    let cy = position.y.saturating_add((size.height / 2) as i32);
    let monitor = monitor_for_point(&window, cx, cy).ok_or("window-unavailable")?;
    let area = monitor.work_area();
    let left = area.position.x;
    let right = left.saturating_add(area.size.width as i32);
    let width = size.width as i32;
    let use_left = cx <= left.saturating_add((area.size.width / 2) as i32);
    let inset = (16.0 * monitor.scale_factor()).round() as i32;
    // Stay flush inside the monitor's work area so macOS never fights off-screen coordinates.
    let x = match (use_left, docked) {
        (true, true) => left,
        (true, false) => left.saturating_add(inset),
        (false, true) => right.saturating_sub(width),
        (false, false) => right.saturating_sub(width).saturating_sub(inset),
    };
    let max_y = area.position.y.saturating_add(area.size.height.saturating_sub(size.height) as i32);
    let y = position.y.clamp(area.position.y, max_y.max(area.position.y));
    let next_pos = PhysicalPosition::new(x, y);
    set_position_suppressed(&window, &state, next_pos)?;
    if let Ok(mut current) = state.prefs.lock() {
        current.docked = docked;
        current.dock_side = docked.then(|| if use_left { "left".into() } else { "right".into() });
        current.x = Some(next_pos.x);
        current.y = Some(next_pos.y);
        let _ = save_prefs_file(&state.prefs_path, &current);
        emit_prefs(window.app_handle(), &current);
    }
    Ok(())
}

pub(crate) fn stage_drop(app: AppHandle, paths: Vec<PathBuf>) {
    use std::io::Read;
    let result = (|| {
        let enrollment = app.state::<crate::enrollment::Enrollment>();
        let epoch = enrollment.active_epoch().ok_or("drop-invalid")?;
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
        if enrollment.active_epoch().as_deref() != Some(epoch.as_str()) { return Err("drop-invalid"); }
        *staged = Some(StagedFile { preview: preview.clone(), data, created: Instant::now(), epoch });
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

pub(crate) fn clear_drop(app: &AppHandle) {
    if let Ok(mut staged) = app.state::<Companion>().dropped.lock() { *staged = None; }
}

#[tauri::command]
pub(crate) fn companion_discard_drop(state: State<'_, Companion>, id: String) {
    if let Ok(mut staged) = state.dropped.lock() {
        if staged.as_ref().is_some_and(|file| file.preview.id == id) { *staged = None; }
    }
}

pub(crate) fn staged_drop(app: &AppHandle, id: &str, epoch: &str, consume: bool) -> Result<(String, Vec<u8>), String> {
    let state = app.state::<Companion>();
    let mut staged = state.dropped.lock().map_err(|_| "drop-invalid")?;
    if staged.as_ref().is_none_or(|file| file.preview.id != id || file.epoch != epoch || file.created.elapsed() > DROP_LIFETIME) {
        return Err("drop-expired".into());
    }
    if consume {
        let file = staged.take().ok_or("drop-expired")?;
        Ok((file.preview.name, file.data))
    } else {
        let file = staged.as_ref().ok_or("drop-expired")?;
        Ok((file.preview.name.clone(), file.data.clone()))
    }
}

#[tauri::command]
pub(crate) async fn companion_send_drop(app: AppHandle, id: String, target: String, relay: bool) -> Result<(), String> {
    let epoch = app.state::<crate::enrollment::Enrollment>().active_epoch().ok_or("drop-expired")?;
    let (_, data) = staged_drop(&app, &id, &epoch, true)?;
    crate::direct::send_companion_file(&app, &epoch, &target, data, relay).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pet_is_visible_with_missing_or_legacy_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prefs.json");
        assert!(PetPrefs::default().visible);
        assert!(load_prefs_file(&path).visible);
        std::fs::write(&path, r#"{"size":96,"passthrough":true}"#).unwrap();
        let legacy = load_prefs_file(&path);
        assert!(legacy.visible);
        assert!(!legacy.passthrough);
        assert_eq!(legacy.size, 96);
    }

    #[test]
    fn pet_prefs_persists_visibility_and_sanitizes_other_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prefs.json");
        let prefs = PetPrefs {
            size: 300,
            opacity: 0.1,
            orb: true,
            docked: true,
            dock_side: Some("right".into()),
            visible: false,
            passthrough: true,
            x: Some(120),
            y: Some(240),
        };
        save_prefs_file(&path, &prefs).unwrap();
        let loaded = load_prefs_file(&path);
        assert_eq!(loaded.size, MAX_PET_SIZE);
        assert!((loaded.opacity - 0.35).abs() < f64::EPSILON);
        assert!(loaded.orb);
        assert!(loaded.docked);
        assert_eq!(loaded.dock_side.as_deref(), Some("right"));
        assert!(!loaded.visible);
        assert!(!loaded.passthrough);
        assert_eq!(loaded.x, Some(120));
        assert_eq!(loaded.y, Some(240));
        let raw: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(raw["passthrough"].as_bool(), Some(false));
        save_prefs_file(&path, &PetPrefs { visible: true, ..prefs }).unwrap();
        assert!(load_prefs_file(&path).visible);
    }

    #[test]
    fn compact_canvas_accommodates_hover_bar_and_pet_size() {
        assert_eq!(compact_logical_dimensions(48), (176, 110));
        assert_eq!(compact_logical_dimensions(72), (176, 134));
        assert_eq!(compact_logical_dimensions(144), (188, 206));
    }

    #[test]
    fn skin_frame_validation_accepts_png_gif_and_rejects_untrusted_uris() {
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU2sAAAAASUVORK5CYII=".to_owned();
        let gif = "data:image/gif;base64,R0lGODlhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=".to_owned();
        assert!(validate_skin_frames(&[png.clone()]).is_ok());
        assert!(validate_skin_frames(&[gif]).is_ok());
        assert!(validate_skin_frames(&[]).is_err());
        assert!(validate_skin_frames(&["https://example.invalid/pet.png".to_owned()]).is_err());
        assert!(validate_skin_frames(&["data:image/svg+xml;base64,PHN2Zz4=".to_owned()]).is_err());
        assert!(validate_skin_frames(&vec![png; MAX_SKIN_FRAMES + 1]).is_err());
    }
}
