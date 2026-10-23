//! Image detection and thumbnails for uploads.

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, GenericImageView, ImageFormat, ImageReader, Limits, Rgb, RgbImage};

/// Longest side of a thumbnail, in pixels.
const THUMB_SIDE: u32 = 640;

pub struct Image {
    /// The real type, detected from the bytes (never trusted from the client).
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
    pub thumb_jpeg: Vec<u8>,
}

/// Image types shown in the browser; everything else is served as a download.
pub fn is_inline_image(mime: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp"
    )
}

/// Decodes `bytes` if they are a JPEG, PNG, GIF or WebP image and makes a
/// thumbnail. Limits stop tiny files that expand to huge images ("image bombs").
pub fn inspect(bytes: &[u8]) -> Option<Image> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mime = match reader.format()? {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        _ => return None,
    };
    let mut limits = Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let (width, height) = image.dimensions();

    let mut thumb_jpeg = Vec::new();
    let flat = flatten_on_white(&image.thumbnail(THUMB_SIDE, THUMB_SIDE));
    JpegEncoder::new_with_quality(&mut thumb_jpeg, 82)
        .encode_image(&flat)
        .ok()?;
    Some(Image {
        mime,
        width,
        height,
        thumb_jpeg,
    })
}

/// JPEG has no transparency, so see-through pixels are painted on white.
fn flatten_on_white(image: &DynamicImage) -> RgbImage {
    let rgba = image.to_rgba8();
    let mut out = RgbImage::new(rgba.width(), rgba.height());
    for (x, y, p) in rgba.enumerate_pixels() {
        let alpha = u32::from(p[3]);
        let blend = |c: u8| ((u32::from(c) * alpha + 255 * (255 - alpha)) / 255) as u8;
        out.put_pixel(x, y, Rgb([blend(p[0]), blend(p[1]), blend(p[2])]));
    }
    out
}
