fn main() {
    const COMMANDS: &[&str] = &[
        "desktop_state",
        "direct_state",
        "direct_configure",
        "direct_open_received",
        "direct_send",
        "direct_send_text",
        "enroll",
        "set_clipboard_monitoring",
        "read_clipboard",
        "write_clipboard",
        "sync_clipboard",
        "capture_screen",
        "capture_displays",
        "finish_region",
        "cancel_region",
        "pet_status",
        "pet_action",
        "hide_window",
        "open_companion_window",
        "commander_shortcut",
        "set_commander_shortcut",
        "pet_surface",
        "pet_dock",
        "companion_discard_drop",
        "companion_send_drop",
    ];
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    let attributes = tauri_build::Attributes::new().app_manifest(manifest);
    tauri_build::try_build(attributes).expect("could not configure Shiloh Desktop");
}
