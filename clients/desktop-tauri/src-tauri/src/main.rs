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
use zeroize::Zeroizing;

use enrollment::{DesktopState, Enrollment};

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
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
fn hide_window(window: WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|_| "Could not hide the desktop window".to_owned())
}

fn open_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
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
    tauri::async_runtime::spawn(async move {
        if let Err(error) = enrollment::enroll_bundle(&app, bundle.as_str()).await {
            app.state::<Enrollment>().report_error(&app, error);
        }
    });
}

fn submit_bootstrap(app: AppHandle) {
    if !std::env::args_os().any(|arg| arg == "--bootstrap-stdin") {
        return;
    }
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

        let result = match input {
            Ok(Ok(bundle)) => match enrollment::normalize_input(bundle.as_str()) {
                Ok(normalized) => enrollment::enroll_bundle(&app, normalized.as_str()).await,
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
    let open = MenuItem::with_id(app, "open", "Open Shiloh Desktop", true, None::<&str>)?;
    let pet = MenuItem::with_id(app, "pet", "Show or hide companion / 显示或隐藏桌宠", true, None::<&str>)?;
    let commander = MenuItem::with_id(app, "commander", "Quick controls / 快捷控制", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let review = MenuItem::with_id(app, "review-agy-profile", "Review agy profile", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let sync = MenuItem::with_id(app, "sync-cli-config", "Review and sync CLI configuration", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    #[cfg(target_os = "windows")]
    let menu = Menu::with_items(app, &[&open, &pet, &commander, &hide, &review, &sync, &quit])?;
    #[cfg(not(target_os = "windows"))]
    let menu = Menu::with_items(app, &[&open, &pet, &commander, &hide, &quit])?;
    let mut builder = TrayIconBuilder::with_id("shiloh-desktop")
        .tooltip("Shiloh Desktop")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => open_window(app),
            "pet" => companion::toggle_pet(app),
            "commander" => companion::toggle_commander(app),
            "hide" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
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
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    #[cfg(target_os = "macos")]
    {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        if let Ok(menu) = Menu::default(&handle) {
            let _ = app.set_menu(menu);
        }
    }
    app.manage(Enrollment::new().map_err(io::Error::other)?);
    let (clipboard_state, clipboard_commands) = clipboard::ClipboardState::new();
    app.manage(clipboard_state);
    app.manage(clipboard_sync::SyncState::default());
    app.manage(screen::ScreenCapture::default());
    let data_dir = app.path().app_local_data_dir()?;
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

    open_window(&handle);
    tauri::async_runtime::spawn(profile::supervise(handle.clone()));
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
        .setup(setup)
        .on_window_event(|window, event| {
            if window.label() == "capture-region" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    screen::cancel_selection(window.app_handle());
                }
            }
            if matches!(window.label(), "main" | "pet" | "commander") {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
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
            companion::companion_discard_drop,
            companion::companion_send_drop,
        ])
        .build(tauri::generate_context!())
        .expect("could not start Shiloh Desktop");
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
