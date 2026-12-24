//! Reads the words in copied pictures on this computer, so they can be searched.
use crate::{with_store, Desktop};
use anyhow::{Context, Result};
use clip_core::Content;
use image::{imageops::FilterType, DynamicImage, RgbaImage};
use std::{path::Path, sync::mpsc, time::Duration};
use tauri::{AppHandle, Emitter, Listener, Manager};

pub fn start(app: &AppHandle) {
    let engine = match native::Engine::new() {
        Ok(engine) => engine,
        Err(error) => {
            *app.state::<Desktop>().ocr_error.lock().unwrap() = Some(format!("{error:#}"));
            return;
        }
    };
    let (sender, receiver) = mpsc::channel();
    for event in ["clips-changed", "vault-ready"] {
        let sender = sender.clone();
        app.listen_any(event, move |_| {
            let _ = sender.send(());
        });
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        while receiver.try_recv().is_ok() {}
        match read_next(&app, &engine) {
            Ok(true) => {}
            // Nothing left to read, or no vault yet. The timeout is only a safety net.
            _ => {
                let _ = receiver.recv_timeout(Duration::from_secs(60));
            }
        }
    });
}

/// Read one picture, newest first. False means there was none left.
fn read_next(app: &AppHandle, engine: &native::Engine) -> Result<bool> {
    let state = app.state::<Desktop>();
    let Some((id, content)) = with_store(&state, |store| {
        let Some(id) = store.next_unread()? else {
            return Ok(None);
        };
        let content = store.get(&id)?.content;
        Ok(Some((id, content)))
    })?
    else {
        return Ok(false);
    };
    // A picture that can't be read is marked as read, so it can't block the others.
    let text = pictures(content)
        .into_iter()
        .filter_map(|picture| engine.read(&prepare(picture, engine.max_side())?).ok())
        .collect::<Vec<_>>()
        .join("\n");
    // Fails harmlessly if the clip was deleted meanwhile.
    with_store(&state, |store| store.set_image_text(&id, &text))?;
    let _ = app.emit("clips-changed", ());
    Ok(true)
}

fn pictures(content: Content) -> Vec<RgbaImage> {
    match content {
        Content::Text(_) => vec![],
        Content::Image {
            width,
            height,
            rgba,
        } => RgbaImage::from_raw(width as u32, height as u32, rgba)
            .into_iter()
            .collect(),
        Content::Files(files) => files
            .iter()
            .filter(|(name, _)| {
                Path::new(name)
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| {
                        ["png", "jpg", "jpeg", "webp", "bmp", "gif"]
                            .contains(&extension.to_lowercase().as_str())
                    })
            })
            .filter_map(|(_, bytes)| image::load_from_memory(bytes).ok())
            .map(DynamicImage::into_rgba8)
            .collect(),
    }
}

/// Put transparent pictures on white and fit them to what the reader accepts.
fn prepare(mut picture: RgbaImage, max_side: u32) -> Option<RgbaImage> {
    const MIN_SIDE: u32 = 40;
    for pixel in picture.pixels_mut() {
        let alpha = u32::from(pixel.0[3]);
        for channel in &mut pixel.0[..3] {
            *channel = ((u32::from(*channel) * alpha + 255 * (255 - alpha)) / 255) as u8;
        }
        pixel.0[3] = 255;
    }
    if picture.width().max(picture.height()) > max_side {
        picture = DynamicImage::ImageRgba8(picture)
            .resize(max_side, max_side, FilterType::Triangle)
            .into_rgba8();
    }
    let (width, height) = picture.dimensions();
    if width == 0 || height == 0 {
        return None;
    }
    if width.min(height) < MIN_SIDE {
        let mut padded = RgbaImage::from_pixel(
            width.max(MIN_SIDE),
            height.max(MIN_SIDE),
            image::Rgba([255; 4]),
        );
        image::imageops::overlay(&mut padded, &picture, 0, 0);
        picture = padded;
    }
    Some(picture)
}

#[cfg(target_os = "windows")]
mod native {
    use super::*;
    use windows::{
        Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
        Media::Ocr::OcrEngine,
        Storage::Streams::DataWriter,
    };

    pub struct Engine(OcrEngine);

    impl Engine {
        pub fn new() -> Result<Self> {
            OcrEngine::TryCreateFromUserProfileLanguages()
                .map(Self)
                .context("Windows has no text recognition installed for your language")
        }

        pub fn max_side(&self) -> u32 {
            OcrEngine::MaxImageDimension().unwrap_or(2600)
        }

        pub fn read(&self, picture: &RgbaImage) -> Result<String> {
            let mut pixels = picture.as_raw().clone();
            for pixel in pixels.as_chunks_mut::<4>().0 {
                pixel.swap(0, 2);
            }
            let writer = DataWriter::new()?;
            writer.WriteBytes(&pixels)?;
            let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
                &writer.DetachBuffer()?,
                BitmapPixelFormat::Bgra8,
                picture.width() as i32,
                picture.height() as i32,
            )?;
            let mut lines = Vec::new();
            for line in self.0.RecognizeAsync(&bitmap)?.join()?.Lines()? {
                lines.push(line.Text()?.to_string());
            }
            Ok(lines.join("\n"))
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod native {
    use super::*;

    pub struct Engine;

    impl Engine {
        pub fn new() -> Result<Self> {
            anyhow::bail!("Reading text in pictures works on Windows only")
        }
        pub fn max_side(&self) -> u32 {
            2600
        }
        pub fn read(&self, _: &RgbaImage) -> Result<String> {
            None.context("Unavailable")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_come_from_images_and_picture_files_only() {
        let mut png = std::io::Cursor::new(Vec::new());
        RgbaImage::new(3, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let png = png.into_inner();
        let files = Content::Files(vec![
            ("shot.PNG".into(), png.clone()),
            ("notes.txt".into(), png),
            ("broken.jpg".into(), vec![1, 2, 3]),
        ]);
        assert_eq!(pictures(files).len(), 1);
        assert!(pictures(Content::Text("x".into())).is_empty());
    }

    #[test]
    fn pictures_are_made_readable() {
        let clear = prepare(RgbaImage::new(100, 10), 2600).unwrap();
        assert_eq!(clear.dimensions(), (100, 40));
        assert_eq!(clear.get_pixel(0, 0).0, [255; 4]);
        let wide = prepare(RgbaImage::new(400, 200), 100).unwrap();
        assert_eq!(wide.dimensions(), (100, 50));
        assert!(prepare(RgbaImage::new(0, 0), 100).is_none());
    }
}
