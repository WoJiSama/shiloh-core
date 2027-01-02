#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(any(target_os = "windows", test))]
mod cli_config;
mod clipboard;
mod clipboard_sync;
mod collection;
mod companion;
mod direct;
mod direct_tls;
mod direct_wire;
mod enrollment;
mod jobs;
mod profile;
mod pet_link;
#[path = "../../../../protocol/v2/generated/device_protocol.rs"]
mod protocol;
mod screen;
mod transport;
mod workspace_ide;
mod update;

use std::{
    io::{self, Read},
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use zeroize::Zeroizing;

use enrollment::{DesktopState, Enrollment};

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

#[cfg(target_os = "macos")]
fn set_macos_dock_visible(app: &AppHandle, visible: bool) {
    let policy = if visible {
        tauri::ActivationPolicy::Regular
    } else {
        tauri::ActivationPolicy::Accessory
    };
    let _ = app.set_activation_policy(policy);
    if let Ok(menu) = Menu::default(app) {
        let _ = app.set_menu(menu);
    }
}

#[tauri::command]
fn desktop_state(enrollment: State<'_, Enrollment>) -> DesktopState {
    enrollment.snapshot()
}

#[tauri::command]
async fn enroll(app: AppHandle, bundle: String, allow_insecure_http: Option<bool>) -> Result<(), String> {
    let bundle = Zeroizing::new(bundle);
    let normalized = enrollment::normalize_input(bundle.as_str())?;
    let allow_http = allow_insecure_http.unwrap_or(false) || enrollment::allow_insecure_http_env();
    enrollment::enroll_bundle_with_options(&app, normalized.as_str(), allow_http).await
}

#[tauri::command]
fn pending_enrollment_link(enrollment: State<'_, Enrollment>) -> bool {
    enrollment.pending_link.lock().is_ok_and(|pending| pending.is_some())
}

#[tauri::command]
async fn retry_enrollment_link(app: AppHandle, allow_insecure_http: bool) -> Result<(), String> {
    if !allow_insecure_http { return Err("enroll-https-required".into()); }
    let enrollment = app.state::<Enrollment>();
    let generation = enrollment.generation();
    let guard = enrollment.gate.lock().await;
    if generation.cancelled.is_cancelled() { return Err("enroll-cancelled".into()); }
    let bundle = enrollment.pending_link.lock().map_err(|_| "enroll-invite-format")?
        .take().ok_or("enroll-invite-format")?;
    let result = enrollment::enroll_bundle_locked(&app, bundle.as_str(), true, &guard).await;
    if matches!(result.as_ref().err().map(String::as_str), Some("enroll-hub-unreachable" | "enroll-hub-rejected")) {
        if let Ok(mut pending) = enrollment.pending_link.lock() {
            pending.get_or_insert(bundle);
        }
    }
    result
}

#[tauri::command]
async fn unpair_device(app: AppHandle) -> Result<(), String> {
    enrollment::unpair(&app).await
}

#[tauri::command]
fn autostart_enabled(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|_| "autostart-unavailable".into())
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|_| "autostart-unavailable")?;
    } else {
        manager.disable().map_err(|_| "autostart-unavailable")?;
    }
    manager.is_enabled().map_err(|_| "autostart-unavailable".into())
}

#[tauri::command]
fn hide_window(window: WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|_| "Could not hide the desktop window".to_owned())?;
    if window.label() == "pet" {
        companion::save_pet_visibility(window.app_handle(), false)?;
    }
    #[cfg(target_os = "macos")]
    if window.label() == "main" {
        set_macos_dock_visible(window.app_handle(), false);
    }
    Ok(())
}

pub(crate) fn open_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    set_macos_dock_visible(app, true);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    #[cfg(target_os = "macos")]
    set_macos_dock_visible(app, false);
}

fn submit_link(app: AppHandle, link: &str) {
    open_window(&app);
    let bundle = match enrollment::decode_link(link) {
        Ok(bundle) => bundle,
        Err(error) => {
            app.state::<Enrollment>().report_error(&app, error);
            return;
        }
    };
    let generation = app.state::<Enrollment>().generation();
    tauri::async_runtime::spawn(async move {
        let enrollment = app.state::<Enrollment>();
        let guard = enrollment.gate.lock().await;
        if generation.cancelled.is_cancelled() { return; }
        let allow_http = enrollment::allow_insecure_http_env();
        if let Err(error) = enrollment::enroll_bundle_locked(&app, bundle.as_str(), allow_http, &guard).await {
            if error == "enroll-https-required" && enrollment::requires_http_opt_in(bundle.as_str()) {
                if let Ok(mut pending) = enrollment.pending_link.lock() { *pending = Some(bundle); }
            }
            enrollment.report_error(&app, error);
        }
    });
}

fn submit_bootstrap(app: AppHandle) {
    if !std::env::args_os().any(|arg| arg == "--bootstrap-stdin") {
        return;
    }
    let generation = app.state::<Enrollment>().generation();
    tauri::async_runtime::spawn(async move {
        let input = tokio::task::spawn_blocking(|| {
            let mut bundle = Zeroizing::new(String::new());
            io::stdin()
                .lock()
                .take((enrollment::MAX_BUNDLE_BYTES.div_ceil(3) * 4 + 1) as u64)
                .read_to_string(&mut bundle)
                .map_err(|_| "Could not read an invitation from standard input")?;
            Ok::<_, &str>(bundle)
        }).await;

        let enrollment = app.state::<Enrollment>();
        let guard = enrollment.gate.lock().await;
        if generation.cancelled.is_cancelled() { return; }
        let result = match input {
            Ok(Ok(bundle)) => match enrollment::normalize_input(bundle.as_str()) {
                Ok(normalized) => enrollment::enroll_bundle_locked(
                    &app, normalized.as_str(), enrollment::allow_insecure_http_env(), &guard,
                ).await,
                Err(error) => Err(error),
            },
            _ => Err("Could not read an invitation from standard input".into()),
        };
        if let Err(error) = result {
            app.state::<Enrollment>().report_error(&app, error);
        }
    });
}

fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Hespera / 打开主窗口", true, None::<&str>)?;
    let pet = MenuItem::with_id(app, "pet", "Show or hide companion / 显示或隐藏桌宠", true, None::<&str>)?;
    let reset_pet = MenuItem::with_id(app, "pet-reset", "Bring companion to main display / 找回桌宠到主屏", true, None::<&str>)?;
    let passthrough = MenuItem::with_id(app, "pet-passthrough", "Toggle click-through / 切换鼠标穿透", true, None::<&str>)?;
    let commander = MenuItem::with_id(app, "commander", "Quick controls / 快捷控制", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, "check-update", "Check for updates / 检查更新", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide window / 隐藏窗口", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let review = MenuItem::with_id(app, "review-agy-profile", "Review editor settings / 查看编辑器设置", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let sync = MenuItem::with_id(app, "sync-cli-config", "Review and sync tool settings / 查看并同步工具设置", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit / 退出", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let menu = Menu::with_items(app, &[&open, &pet, &reset_pet, &passthrough, &commander, &check_update, &hide, &review, &sync, &quit])?;
    #[cfg(not(target_os = "windows"))]
    let menu = Menu::with_items(app, &[&open, &pet, &reset_pet, &passthrough, &commander, &check_update, &hide, &quit])?;
    let mut builder = TrayIconBuilder::with_id("shiloh-desktop")
        .tooltip("Hespera")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => open_window(app),
            "pet" => companion::toggle_pet(app),
            "pet-reset" => { let _ = companion::reset_pet_position_inner(app); }
            "pet-passthrough" => companion::toggle_pet_passthrough(app),
            "commander" => companion::toggle_commander(app),
            "check-update" => {
                open_window(app);
                tauri::async_runtime::spawn(update::check_from_tray(app.clone()));
            }
            "hide" => hide_main_window(app),
            #[cfg(target_os = "windows")]
            "review-agy-profile" => {
                tauri::async_runtime::spawn(profile::review(app.clone()));
            }
            #[cfg(target_os = "windows")]
            "sync-cli-config" => {
                tauri::async_runtime::spawn(cli_config::review(app.clone()));
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event {
                companion::toggle_pet(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    {
        if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png")) {
            builder = builder.icon(icon).icon_as_template(true);
        } else if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    #[cfg(target_os = "macos")]
    set_macos_dock_visible(&handle, false);
    let data_dir = app.path().app_local_data_dir()?;
    enrollment::init_storage(data_dir.clone());
    app.manage(Enrollment::new().map_err(io::Error::other)?);
    app.manage(update::UpdaterState::default());
    let (clipboard_state, clipboard_commands) = clipboard::ClipboardState::new();
    app.manage(clipboard_state);
    app.manage(clipboard_sync::SyncState::default());
    app.manage(screen::ScreenCapture::default());
    app.manage(direct::Direct::new(data_dir.clone()));
    app.manage(companion::Companion::new(data_dir.clone()));
    app.manage(pet_link::PetLink::default());
    tauri::async_runtime::spawn(direct::supervise(handle.clone()));
    app.manage(profile::Profiles::new(data_dir.clone()));
    if let Err(error) = install_tray(&handle) {
        eprintln!("Could not install the desktop tray: {error}");
    }
    companion::install_shortcut(&handle);
    companion::configure_floating(&handle);
    companion::place_pet(&handle);

    let loaded = enrollment::load();
    let has_paired_device = loaded
        .as_ref()
        .ok()
        .and_then(|value| value.as_ref())
        .is_some_and(|identity| identity.device_id.is_some());
    app.state::<Enrollment>().seed_startup_state(loaded.as_ref().map_err(String::as_str));
    if !has_paired_device {
        open_window(&handle);
    }

    tauri::async_runtime::spawn(profile::supervise(handle.clone()));
    tauri::async_runtime::spawn(update::supervise_checks(handle.clone()));
    clipboard::monitor(handle.clone(), clipboard_commands);
    tauri::async_runtime::spawn(transport::supervise(handle.clone(), data_dir));

    if let Some(link) = std::env::args_os()
        .skip(1)
        .filter_map(|argument| argument.into_string().ok())
        .find(|argument| argument.starts_with("shiloh://"))
    {
        submit_link(handle.clone(), &link);
    }
    submit_bootstrap(handle);
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateEnvelope {
    manifest: String,
    signature: String,
}

fn verify_update_from_stdin() -> Option<Result<String, String>> {
    const MAX_ENVELOPE_BYTES: usize = 128 * 1024;
    let mut arguments = std::env::args_os().skip(1);
    if arguments.next().as_deref() != Some(std::ffi::OsStr::new("--verify-update-stdin")) {
        return None;
    }
    Some((|| {
        let usage = "Usage: shiloh-desktop --verify-update-stdin <artifact-path> <channel>";
        let artifact = PathBuf::from(arguments.next().ok_or(usage)?);
        let channel = arguments.next().and_then(|value| value.into_string().ok()).ok_or(usage)?;
        if arguments.next().is_some() || channel.is_empty() {
            return Err(usage.into());
        }
        let mut input = Vec::new();
        io::stdin().lock().take((MAX_ENVELOPE_BYTES + 1) as u64).read_to_end(&mut input)
            .map_err(|_| "Could not read signed update metadata")?;
        if input.len() > MAX_ENVELOPE_BYTES {
            return Err("Signed update metadata exceeds the size limit".into());
        }
        let envelope: UpdateEnvelope = serde_json::from_slice(&input)
            .map_err(|_| "Invalid signed update metadata")?;
        update::verify(&envelope.manifest, &envelope.signature, &artifact, &channel)
    })())
}

fn main() {
    if let Some(verification) = verify_update_from_stdin() {
        match verification {
            Ok(version) => println!("{version}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, arguments, _| {
            if let Some(link) = arguments.iter().skip(1).find(|argument| argument.starts_with("shiloh://")) {
                submit_link(app.clone(), link);
            } else {
                open_window(app);
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(setup)
        .on_window_event(|window, event| {
            if window.label() == "capture-region" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    screen::cancel_selection(window.app_handle());
                }
            }
            if window.label() == "pet" {
                if let WindowEvent::Moved(position) = event {
                    companion::on_pet_moved(window.app_handle(), *position);
                }
            }
            if matches!(window.label(), "main" | "pet" | "commander") {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide().map(|()| {
                        if window.label() == "pet" {
                            let _ = companion::save_pet_visibility(window.app_handle(), false);
                        }
                    });
                    #[cfg(target_os = "macos")]
                    if window.label() == "main" {
                        set_macos_dock_visible(window.app_handle(), false);
                    }
                }
            }
        })
        .on_webview_event(|webview, event| {
            if webview.label() == "pet" {
                if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                    let app = webview.app_handle().clone();
                    let paths = paths.clone();
                    tauri::async_runtime::spawn_blocking(move || companion::stage_drop(app, paths));
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            desktop_state,
            enroll,
            pending_enrollment_link,
            retry_enrollment_link,
            unpair_device,
            update::app_version,
            update::check_update,
            update::take_update_check_result,
            update::install_update,
            autostart_enabled,
            set_autostart,
            clipboard::set_clipboard_monitoring,
            clipboard::read_clipboard,
            clipboard::write_clipboard,
            clipboard_sync::sync_clipboard,
            screen::capture_screen,
            screen::capture_displays,
            screen::finish_region,
            screen::cancel_region,
            pet_link::pet_status,
            pet_link::pet_action,
            pet_link::pet_cancel_action,
            direct::direct_state,
            direct::direct_configure,
            direct::direct_send,
            direct::direct_send_text,
            direct::direct_open_received,
            hide_window,
            companion::open_companion_window,
            companion::commander_shortcut,
            companion::set_commander_shortcut,
            companion::pet_surface,
            companion::pet_dock,
            companion::pet_prefs,
            companion::set_pet_prefs,
            companion::pet_save_position,
            companion::pet_reset_position,
            companion::pet_set_passthrough,
            companion::pet_start_drag,
            companion::pet_load_skin,
            companion::pet_save_skin,
            companion::pet_clear_skin,
            companion::companion_discard_drop,
            companion::companion_send_drop,
        ])
        .build(tauri::generate_context!())
        .expect("could not start Hespera");
    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        match _event {
            tauri::RunEvent::Opened { urls } => {
                if let Some(link) = urls.iter().find(|url| url.scheme() == "shiloh") {
                    submit_link(_app.clone(), link.as_str());
                }
            }
            tauri::RunEvent::Reopen { .. } => {
                open_window(_app);
            }
            _ => {}
        }
    });
}
