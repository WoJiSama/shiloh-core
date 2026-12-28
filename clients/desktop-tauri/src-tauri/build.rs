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
        "hide_window",
    ];
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    let attributes = tauri_build::Attributes::new().app_manifest(manifest);
    tauri_build::try_build(attributes).expect("could not configure Shiloh Desktop");
}
