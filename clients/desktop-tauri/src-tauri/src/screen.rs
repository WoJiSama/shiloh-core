use std::{io::Cursor, sync::Mutex, time::{Duration, Instant}};

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{imageops::FilterType, DynamicImage, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use tauri::{Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;
use xcap::Monitor;

const MAX_PNG_BYTES: usize = 6 * 1024 * 1024;
const MAX_IMAGE_EDGE: u32 = 2800;
const MAX_DISPLAY_PIXELS: u64 = 64 * 1024 * 1024;
const SELECTION_LIMIT: Duration = Duration::from_secs(90);
const PREVIEW_LIMIT: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct ScreenCapture {
    gate: tokio::sync::Mutex<()>,
    selection: Mutex<Option<Selection>>,
    preview: Mutex<Option<Preview>>,
}

struct Selection {
    source: String,
    epoch: Option<String>,
    started: Instant,
    display: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    reply: oneshot::Sender<Result<CaptureResult, String>>,
}

struct Preview {
    id: String,
    epoch: Option<String>,
    bytes: Vec<u8>,
    created: Instant,
}

#[derive(Serialize)]
pub struct CaptureResult {
    id: String,
    png: String,
}

#[derive(Serialize)]
pub struct CaptureDisplay {
    id: usize,
    name: String,
    width: u32,
    height: u32,
}

#[tauri::command]
pub fn capture_displays(window: WebviewWindow) -> Result<Vec<CaptureDisplay>, String> {
    Ok(window.available_monitors().map_err(|_| "capture-display")?.into_iter().enumerate().map(|(id, monitor)| {
        CaptureDisplay {
            id, name: monitor.name().cloned().unwrap_or_default(),
            width: monitor.size().width, height: monitor.size().height,
        }
    }).collect())
}

#[tauri::command]
pub async fn capture_screen(window: WebviewWindow, display: Option<usize>) -> Result<CaptureResult, String> {
    if !matches!(window.label(), "main" | "commander") || !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
        return Err("capture-focus".into());
    }
    let app = window.app_handle().clone();
    let epoch = app.state::<crate::enrollment::Enrollment>().active_epoch();
    let monitor = if let Some(display) = display {
        window.available_monitors().map_err(|_| "capture-display")?.into_iter().nth(display)
    } else {
        window.current_monitor().map_err(|_| "capture-display")?
    }.ok_or("capture-display")?;
    let position = *monitor.position();
    let size = *monitor.size();
    if size.width == 0 || size.height == 0 || u64::from(size.width) * u64::from(size.height) > MAX_DISPLAY_PIXELS {
        return Err("capture-display".into());
    }
    let capture = app.state::<ScreenCapture>();
    let _gate = capture.gate.try_lock().map_err(|_| "capture-busy")?;
    let (reply, receiver) = oneshot::channel();
    {
        let mut selection = capture.selection.lock().map_err(|_| "capture-busy")?;
        if selection.is_some() { return Err("capture-busy".into()); }
        if let Ok(mut preview) = capture.preview.lock() { *preview = None; }
        *selection = Some(Selection {
            source: window.label().into(), epoch, started: Instant::now(), display: position, size, reply,
        });
    }
    let created = (|| -> tauri::Result<()> {
        let overlay = WebviewWindowBuilder::new(&app, "capture-region", WebviewUrl::App("index.html?view=capture".into()))
            .title("Select screenshot region")
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .visible(false)
            .build()?;
        overlay.set_position(position)?;
        overlay.set_size(size)?;
        window.hide()?;
        overlay.show()?;
        overlay.set_focus()?;
        Ok(())
    })();
    if created.is_err() {
        cancel_selection(&app);
        return Err("capture-unavailable".into());
    }
    match tokio::time::timeout(SELECTION_LIMIT, receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("capture-cancelled".into()),
        Err(_) => { cancel_selection(&app); Err("capture-cancelled".into()) }
    }
}

#[derive(Deserialize)]
pub struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Region {
    fn pixels(&self, width: u32, height: u32) -> Option<(u32, u32, u32, u32)> {
        if ![self.x, self.y, self.width, self.height].into_iter().all(f64::is_finite)
            || self.x < 0.0 || self.y < 0.0 || self.width <= 0.0 || self.height <= 0.0
            || self.x + self.width > 1.000_000_01 || self.y + self.height > 1.000_000_01
        {
            return None;
        }
        let left = (self.x * f64::from(width)).floor() as u32;
        let top = (self.y * f64::from(height)).floor() as u32;
        let right = (((self.x + self.width) * f64::from(width)).ceil() as u32).min(width);
        let bottom = (((self.y + self.height) * f64::from(height)).ceil() as u32).min(height);
        if right <= left || bottom <= top { return None; }
        Some((left, top, right - left, bottom - top))
    }
}

#[tauri::command]
pub async fn finish_region(window: WebviewWindow, region: Region) -> Result<(), String> {
    if window.label() != "capture-region" || !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
        return Err("capture-focus".into());
    }
    let app = window.app_handle().clone();
    let capture = app.state::<ScreenCapture>();
    let selection = {
        let mut state = capture.selection.lock().map_err(|_| "capture-unavailable")?;
        let active = state.as_ref().ok_or("capture-cancelled")?;
        if active.started.elapsed() >= SELECTION_LIMIT || region.pixels(active.size.width, active.size.height).is_none() {
            return Err("capture-region".into());
        }
        state.take().ok_or("capture-cancelled")?
    };
    let hidden = window.hide().is_ok();
    let _ = window.destroy();
    let result = if hidden {
        let (position, size) = (selection.display, selection.size);
        tokio::task::spawn_blocking(move || {
            std::thread::sleep(Duration::from_millis(150));
            let monitor = Monitor::from_point(
                position.x.saturating_add((size.width / 2) as i32),
                position.y.saturating_add((size.height / 2) as i32),
            ).map_err(|_| "capture-display")?;
            let pixels = monitor.capture_image().map_err(|_| "capture-permission")?;
            let image = RgbaImage::from_raw(pixels.width(), pixels.height(), pixels.into_raw())
                .ok_or("capture-unavailable")?;
            let (left, top, width, height) = region.pixels(image.width(), image.height()).ok_or("capture-region")?;
            encode_bytes(image::imageops::crop_imm(&image, left, top, width, height).to_image())
        }).await.unwrap_or_else(|_| Err("capture-unavailable".into()))
    } else { Err("capture-unavailable".into()) };
    let result = result.and_then(|bytes| {
        if app.state::<crate::enrollment::Enrollment>().active_epoch() != selection.epoch {
            return Err("capture-cancelled".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let png = STANDARD.encode(&bytes);
        if selection.source == "commander" && !selection.reply.is_closed() {
            let mut preview = capture.preview.lock().map_err(|_| "capture-unavailable")?;
            *preview = Some(Preview { id: id.clone(), epoch: selection.epoch.clone(), bytes, created: Instant::now() });
        }
        Ok(CaptureResult { id, png })
    });
    restore_source(&app, &selection.source);
    let _ = selection.reply.send(result);
    Ok(())
}

fn restore_source(app: &tauri::AppHandle, source: &str) {
    if let Some(window) = app.get_webview_window(source) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub fn cancel_region(window: WebviewWindow) {
    if window.label() == "capture-region" {
        cancel_selection(window.app_handle());
    }
}

pub(crate) fn cancel_selection(app: &tauri::AppHandle) {
    let capture = app.state::<ScreenCapture>();
    let selection = capture.selection.lock().ok().and_then(|mut selection| selection.take());
    if let Some(selection) = selection {
        if let Some(window) = app.get_webview_window("capture-region") { let _ = window.destroy(); }
        restore_source(app, &selection.source);
        let _ = selection.reply.send(Err("capture-cancelled".into()));
    }
}

pub(crate) fn clear_preview(app: &tauri::AppHandle) {
    cancel_selection(app);
    if let Ok(mut preview) = app.state::<ScreenCapture>().preview.lock() { *preview = None; }
}

pub(crate) fn read_preview(app: &tauri::AppHandle, id: &str, epoch: &str) -> Result<(String, Vec<u8>), String> {
    let state = app.state::<ScreenCapture>();
    let preview = state.preview.lock().map_err(|_| "capture-unavailable")?;
    if preview.as_ref().is_none_or(|value| value.id != id || value.epoch.as_deref() != Some(epoch) || value.created.elapsed() > PREVIEW_LIMIT) {
        return Err("capture-expired".into());
    }
    let value = preview.as_ref().ok_or("capture-expired")?;
    Ok(("hespera-screenshot.png".into(), value.bytes.clone()))
}
fn encode_bytes(image: RgbaImage) -> Result<Vec<u8>, String> {
    let mut image = DynamicImage::ImageRgba8(image);
    if image.width().max(image.height()) > MAX_IMAGE_EDGE {
        image = image.resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, FilterType::Triangle);
    }
    for _ in 0..4 {
        let mut output = Cursor::new(Vec::new());
        image.write_to(&mut output, ImageFormat::Png).map_err(|_| "Could not encode screenshot PNG")?;
        if output.get_ref().len() <= MAX_PNG_BYTES {
            return Ok(output.into_inner());
        }
        image = image.resize(
            (image.width() * 3 / 4).max(1),
            (image.height() * 3 / 4).max(1),
            FilterType::Triangle,
        );
    }
    Err("Screenshot exceeds the size limit".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_a_png_with_no_data_url_prefix() {
        let bytes = encode_bytes(RgbaImage::new(4, 4)).unwrap();
        assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    }
    #[test]
    fn region_uses_capture_pixel_dimensions_and_checks_bounds() {
        let region = Region { x: 0.25, y: 0.125, width: 0.5, height: 0.5 };
        assert_eq!(region.pixels(1920, 1080), Some((480, 135, 960, 540)));
        assert_eq!(region.pixels(3840, 2160), Some((960, 270, 1920, 1080)));
        let outside = Region { x: -0.1, ..region };
        assert!(outside.pixels(100, 100).is_none());
    }
}
