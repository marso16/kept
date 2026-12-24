//! Image detection and thumbnails for uploads.

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::metadata::Orientation;
use image::{
    DynamicImage, GrayImage, ImageDecoder, ImageFormat, ImageReader, Limits, Rgb, RgbImage,
};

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

/// Largest side accepted for PNG, GIF and WebP, which must be decoded in full.
const MAX_SIDE: u32 = 16_000;
/// Largest side for JPEG, which is decoded at a reduced size (as little as
/// 1/8 per side), so even very large photos stay cheap.
const MAX_JPEG_SIDE: u32 = 30_000;
/// Memory any one decode may use.
const MAX_ALLOC: u64 = 256 * 1024 * 1024;

/// Decodes `bytes` if they are a JPEG, PNG, GIF or WebP image and makes a
/// thumbnail, turned upright using the photo's orientation tag. Limits stop
/// tiny files that expand to huge images ("image bombs").
pub fn inspect(bytes: &[u8]) -> Option<Image> {
    let decoded = decode(bytes)?;
    let mut thumb = decoded.small.thumbnail(THUMB_SIDE, THUMB_SIDE);
    thumb.apply_orientation(decoded.orientation);

    let mut thumb_jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut thumb_jpeg, 82)
        .encode_image(&flatten_on_white(&thumb))
        .ok()?;
    // Report the size as people see it: a sideways-stored photo swaps sides.
    let (width, height) = if turns_sideways(decoded.orientation) {
        (decoded.height, decoded.width)
    } else {
        (decoded.width, decoded.height)
    };
    Some(Image {
        mime: decoded.mime,
        width,
        height,
        thumb_jpeg,
    })
}

/// Side of a profile picture in lists, and of the copy shown full screen.
const AVATAR_SIDE: u32 = 256;
const AVATAR_LARGE_SIDE: u32 = 1080;

/// A profile picture: the middle square of the image, upright, as a small
/// JPEG for lists and a larger one for viewing it full screen.
pub fn avatar(bytes: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let decoded = decode(bytes)?;
    let mut image = decoded.small;
    image.apply_orientation(decoded.orientation);
    let side = image.width().min(image.height());
    let square = image.crop_imm(
        (image.width() - side) / 2,
        (image.height() - side) / 2,
        side,
        side,
    );
    let encode = |target: u32, quality: u8| -> Option<Vec<u8>> {
        let sized = square.resize_exact(
            target.min(side),
            target.min(side),
            image::imageops::FilterType::Lanczos3,
        );
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, quality)
            .encode_image(&flatten_on_white(&sized))
            .ok()?;
        Some(jpeg)
    };
    Some((encode(AVATAR_SIDE, 85)?, encode(AVATAR_LARGE_SIDE, 86)?))
}

/// An image decoded small enough to work with, and how to turn it upright.
struct Decoded {
    mime: &'static str,
    /// The stored size, before turning.
    width: u32,
    height: u32,
    orientation: Orientation,
    /// Not turned yet: turning is cheaper once it is shrunk.
    small: DynamicImage,
}

fn decode(bytes: &[u8]) -> Option<Decoded> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let format = reader.format()?;
    let mime = match format {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::Gif => "image/gif",
        ImageFormat::WebP => "image/webp",
        _ => return None,
    };
    // Size and orientation come from the headers, before any pixels are decoded.
    let mut limits = Limits::default();
    let max_side = if format == ImageFormat::Jpeg {
        MAX_JPEG_SIDE
    } else {
        MAX_SIDE
    };
    limits.max_image_width = Some(max_side);
    limits.max_image_height = Some(max_side);
    limits.max_alloc = Some(MAX_ALLOC);
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    if width > max_side || height > max_side {
        return None;
    }
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);

    let small = if format == ImageFormat::Jpeg {
        drop(decoder);
        scaled_jpeg(bytes)?
    } else {
        decoder.set_limits(limits).ok()?;
        DynamicImage::from_decoder(decoder).ok()?
    };
    Some(Decoded {
        mime,
        width,
        height,
        orientation,
        small,
    })
}

fn turns_sideways(orientation: Orientation) -> bool {
    matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

/// Decodes a JPEG at the smallest built-in scale (1/1, 1/2, 1/4 or 1/8) that
/// still covers the thumbnail, so a 100-megapixel photo costs about as much
/// memory as a 2-megapixel one.
fn scaled_jpeg(bytes: &[u8]) -> Option<DynamicImage> {
    let mut decoder = jpeg_decoder::Decoder::new(Cursor::new(bytes));
    decoder.set_max_decoding_buffer_size(MAX_ALLOC as usize);
    let side = THUMB_SIDE as u16;
    let (w, h) = decoder.scale(side, side).ok()?;
    let pixels = decoder.decode().ok()?;
    let (w, h) = (u32::from(w), u32::from(h));
    match decoder.info()?.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => {
            RgbImage::from_raw(w, h, pixels).map(DynamicImage::ImageRgb8)
        }
        jpeg_decoder::PixelFormat::L8 => {
            GrayImage::from_raw(w, h, pixels).map(DynamicImage::ImageLuma8)
        }
        jpeg_decoder::PixelFormat::L16 => {
            // Big-endian 16-bit grey; the high byte is plenty for a thumbnail.
            let grey = pixels.as_chunks::<2>().0.iter().map(|p| p[0]).collect();
            GrayImage::from_raw(w, h, grey).map(DynamicImage::ImageLuma8)
        }
        jpeg_decoder::PixelFormat::CMYK32 => {
            // Adobe CMYK JPEGs store inverted values.
            let rgb = pixels
                .as_chunks::<4>()
                .0
                .iter()
                .flat_map(|p| {
                    let k = u16::from(p[3]);
                    [p[0], p[1], p[2]].map(|c| (u16::from(c) * k / 255) as u8)
                })
                .collect();
            RgbImage::from_raw(w, h, rgb).map(DynamicImage::ImageRgb8)
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(width: u32, height: u32) -> Vec<u8> {
        let image = RgbImage::from_fn(width, height, |x, y| {
            Rgb([(x % 256) as u8, (y % 256) as u8, 90])
        });
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 70)
            .encode_image(&image)
            .unwrap();
        out
    }

    #[test]
    fn large_jpeg_gets_a_small_thumbnail() {
        let image = inspect(&jpeg(4000, 1500)).expect("a thumbnail");
        assert_eq!(
            (image.mime, image.width, image.height),
            ("image/jpeg", 4000, 1500)
        );
        let thumb = image::load_from_memory(&image.thumb_jpeg).unwrap();
        assert_eq!(thumb.width(), THUMB_SIDE);
        assert!(thumb.height() < THUMB_SIDE);
    }

    #[test]
    fn avatars_are_small_squares() {
        let (small, large) = avatar(&jpeg(1200, 800)).unwrap();
        let image = image::load_from_memory(&small).unwrap();
        assert_eq!((image.width(), image.height()), (AVATAR_SIDE, AVATAR_SIDE));
        let image = image::load_from_memory(&large).unwrap();
        assert_eq!(image.width(), image.height());
        assert!(image.width() > AVATAR_SIDE);
        assert!(avatar(b"not an image").is_none());
    }

    #[test]
    fn not_an_image() {
        assert!(inspect(b"%PDF-1.7 not a picture").is_none());
    }
}
