use image::{DynamicImage, ImageBuffer, ImageFormat};
use jxl_oxide::{AllocTracker, EnumColourEncoding, JxlImage, RenderingIntent};
use std::io::{self, Cursor, Read, Write};

const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_PIXELS: u64 = 32 * 1024 * 1024;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

// No worker pool: one bounded, short-lived process per conversion. The launcher
// also limits total address space and CPU, including allocations outside JXL.
fn preview(input: &[u8]) -> Result<Vec<u8>> {
    if input.is_empty() || input.len() > MAX_INPUT {
        return Err("Invalid JXL input size".into());
    }
    let mut image = JxlImage::builder()
        .alloc_tracker(AllocTracker::with_limit(192 * 1024 * 1024))
        .read(input)?;
    let pixels = u64::from(image.width()) * u64::from(image.height());
    if pixels == 0 || pixels > MAX_PIXELS {
        return Err("JXL dimensions exceed preview limit".into());
    }
    image.request_color_encoding(EnumColourEncoding::srgb(RenderingIntent::Perceptual));
    // A still thumbnail of the first frame, also for animated files.
    let render = image.render_frame(0)?;
    let mut stream = render.stream();
    let (width, height, channels) = (stream.width(), stream.height(), stream.channels());
    let samples = u64::from(width) * u64::from(height) * u64::from(channels);
    if !(1..=4).contains(&channels) || samples > MAX_PIXELS * 4 {
        return Err("Unsupported JXL pixel layout".into());
    }
    let mut bytes = vec![0u8; samples as usize];
    if stream.write_to_buffer(&mut bytes) != bytes.len() {
        return Err("Incomplete JXL frame".into());
    }
    let image = match channels {
        1 => DynamicImage::ImageLuma8(ImageBuffer::from_raw(width, height, bytes).ok_or("Invalid pixels")?),
        2 => DynamicImage::ImageLumaA8(ImageBuffer::from_raw(width, height, bytes).ok_or("Invalid pixels")?),
        3 => DynamicImage::ImageRgb8(ImageBuffer::from_raw(width, height, bytes).ok_or("Invalid pixels")?),
        4 => DynamicImage::ImageRgba8(ImageBuffer::from_raw(width, height, bytes).ok_or("Invalid pixels")?),
        _ => unreachable!(),
    };
    // thumbnail() also upscales. Preserve small images and their exact pixels.
    let thumbnail = if width > 512 || height > 512 {
        image.thumbnail(512, 512)
    } else {
        image
    };
    let mut output = Cursor::new(Vec::new());
    thumbnail.write_to(&mut output, ImageFormat::Png)?;
    Ok(output.into_inner())
}

fn main() -> Result<()> {
    let mut input = Vec::new();
    io::stdin().lock().take((MAX_INPUT + 1) as u64).read_to_end(&mut input)?;
    io::stdout().lock().write_all(&preview(&input)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use zune_core::{bit_depth::BitDepth, colorspace::ColorSpace, options::EncoderOptions};
    use zune_jpegxl::JxlSimpleEncoder;

    fn encode(width: usize, height: usize) -> Vec<u8> {
        let pixels = vec![64u8; width * height * 3];
        let options = EncoderOptions::new(width, height, ColorSpace::RGB, BitDepth::Eight);
        let mut encoded = Vec::new();
        JxlSimpleEncoder::new(&pixels, options).encode(&mut encoded).unwrap();
        encoded
    }

    #[test]
    fn decodes_real_codestream_and_container_to_png() {
        let raw = encode(2, 2);
        let mut container = vec![0, 0, 0, 12, b'J', b'X', b'L', b' ', 13, 10, 135, 10,
            0, 0, 0, 20, b'f', b't', b'y', b'p', b'j', b'x', b'l', b' ', 0, 0, 0, 0, b'j', b'x', b'l', b' '];
        container.extend_from_slice(&((raw.len() + 8) as u32).to_be_bytes());
        container.extend_from_slice(b"jxlc");
        container.extend_from_slice(&raw);
        for input in [raw, container] {
            let png = preview(&input).unwrap();
            let decoded = image::load_from_memory_with_format(&png, ImageFormat::Png).unwrap().to_rgb8();
            assert_eq!(decoded.dimensions(), (2, 2));
            assert!(decoded.as_raw().iter().all(|&v| v.abs_diff(64) <= 1));
        }
    }

    #[test]
    fn downsizes_and_rejects_invalid_input() {
        let png = preview(&encode(1024, 16)).unwrap();
        let decoded = image::load_from_memory_with_format(&png, ImageFormat::Png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (512, 8));
        for input in [&[][..], &[0xff, 0x0a, 0x01], b"not an image"] {
            assert!(preview(input).is_err());
        }
        assert!(preview(&vec![0u8; MAX_INPUT + 1]).is_err());
    }
}
