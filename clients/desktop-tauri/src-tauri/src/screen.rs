use std::{io::Cursor, sync::Mutex};

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{imageops::FilterType, DynamicImage, ImageFormat, RgbaImage};
use tauri::{Manager, WebviewWindow};
use xcap::Monitor;

const MAX_PNG_BYTES: usize = 6 * 1024 * 1024;
const MAX_IMAGE_EDGE: u32 = 2800;

#[derive(Default)]
pub struct ScreenCapture(Mutex<()>);

#[tauri::command]
pub async fn capture_screen(window: WebviewWindow) -> Result<String, String> {
    if window.label() != "main" || !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
        return Err("Open and focus Shiloh Desktop before taking a screenshot".into());
    }
    let position = window.outer_position().map_err(|_| "Could not locate the desktop window")?;
    let size = window.outer_size().map_err(|_| "Could not locate the desktop window")?;
    let x = position.x.saturating_add((size.width / 2) as i32);
    let y = position.y.saturating_add((size.height / 2) as i32);

    // The IPC handler is the only capture entry point. Jobs never access it.
    let app = window.app_handle().clone();
    drop(window);
    tokio::task::spawn_blocking(move || {
        let capture = app.state::<ScreenCapture>();
        let _guard = capture.0.try_lock().map_err(|_| "A screenshot is already in progress")?;
        let monitor = Monitor::from_point(x, y).map_err(|_| "Could not identify the current display")?;
        let pixels = monitor.capture_image().map_err(|_| "Could not capture the display. Check system screen recording permission.")?;
        let image = RgbaImage::from_raw(pixels.width(), pixels.height(), pixels.into_raw())
            .ok_or("Could not decode captured pixels")?;
        encode(image)
    }).await.map_err(|_| "Could not complete the screenshot")?
}

fn encode(image: RgbaImage) -> Result<String, String> {
    let mut image = DynamicImage::ImageRgba8(image);
    if image.width().max(image.height()) > MAX_IMAGE_EDGE {
        image = image.resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, FilterType::Triangle);
    }
    for _ in 0..4 {
        let mut output = Cursor::new(Vec::new());
        image.write_to(&mut output, ImageFormat::Png).map_err(|_| "Could not encode screenshot PNG")?;
        if output.get_ref().len() <= MAX_PNG_BYTES {
            return Ok(STANDARD.encode(output.into_inner()));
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
        let screenshot = encode(RgbaImage::new(4, 4)).unwrap();
        let bytes = STANDARD.decode(screenshot).unwrap();
        assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    }
}
