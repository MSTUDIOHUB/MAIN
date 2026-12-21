//! Read-only image previews. This path is shared by Files and paired devices,
//! independent of which image formats a model can accept as attachments.
use crate::{attachment_extension, open_regular_workspace_file};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::{io::Read, path::Path};

const MAX_BYTES: u64 = 8 * 1024 * 1024;
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";

pub(super) fn read(path: &str, workspace: &Path) -> Result<String, String> {
    let mut bytes = Vec::new();
    open_regular_workspace_file(path, workspace)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取图片失败: {error}"))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("图片超过 8 MiB 预览限制".into());
    }
    let mime = match attachment_extension(Path::new(path)).as_str() {
        "png" if bytes.starts_with(PNG) => "image/png",
        "jpeg" | "jpg" if bytes.starts_with(b"\xff\xd8\xff") => "image/jpeg",
        "gif" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => "image/gif",
        "webp" if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => "image/webp",
        "bmp" if bytes.starts_with(b"BM") => "image/bmp",
        "ico" if bytes.starts_with(b"\x00\x00\x01\x00") => "image/x-icon",
        "avif" if matches!(bytes.get(4..12), Some(b"ftypavif" | b"ftypavis")) => "image/avif",
        "icns" => {
            bytes = icon_png(&bytes).ok_or("无法解码此 ICNS 图标，请用桌面默认应用打开")?;
            "image/png"
        }
        _ => return Err("不支持的图片格式或文件内容与扩展名不符".into()),
    };
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

// ICNS consists of big-endian chunks. Each length includes the type and length fields.
// Keep the largest embedded PNG, without decoding or re-encoding the image on the host.
fn icon_png(bytes: &[u8]) -> Option<Vec<u8>> {
    fn uint(bytes: &[u8]) -> Option<usize> {
        Some(u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize)
    }
    if !bytes.starts_with(b"icns") || uint(&bytes[4..])? != bytes.len() {
        return None;
    }
    let mut chunks = &bytes[8..];
    let mut largest = 0;
    let mut selected = None;
    while !chunks.is_empty() {
        let size = uint(chunks.get(4..)?)?;
        let body = chunks.get(8..size)?;
        chunks = &chunks[size..];
        if body.starts_with(PNG) && body.get(12..16) == Some(b"IHDR") {
            let width = uint(&body[16..])?;
            if width > largest && width <= 1024 && width == uint(&body[20..])? {
                selected = Some(body);
                largest = width;
            }
        }
    }
    if let Some(png) = selected {
        return Some(png.to_vec());
    }
    #[cfg(target_os = "macos")]
    {
        // AppKit can also read older icon families without embedded PNGs.
        use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
        use objc2_foundation::{NSData, NSDictionary};
        return objc2::rc::autoreleasepool(|_| {
            let bitmap = NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(bytes))?;
            if !(1..=1024).contains(&bitmap.pixelsWide())
                || bitmap.pixelsWide() != bitmap.pixelsHigh()
            {
                return None;
            }
            // SAFETY: the empty property dictionary has no keys or values of incompatible type.
            let png = unsafe {
                bitmap.representationUsingType_properties(
                    NSBitmapImageFileType::PNG,
                    &NSDictionary::new(),
                )
            }?;
            (png.len() <= MAX_BYTES as usize).then(|| png.to_vec())
        });
    }
    #[cfg(not(target_os = "macos"))]
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn projects_largest_embedded_icon_and_rejects_corrupt_chunks() {
        let root = tempfile::tempdir().unwrap();
        let bytes = include_bytes!("../icons/icon.icns");
        let preview = icon_png(bytes).unwrap();
        assert!(preview.starts_with(PNG));
        assert_eq!(&preview[16..20], &1024u32.to_be_bytes());
        fs::write(root.path().join("Main.ICNS"), bytes).unwrap();
        assert_eq!(
            read("Main.ICNS", root.path()).unwrap(),
            format!("data:image/png;base64,{}", STANDARD.encode(preview))
        );
        assert!(icon_png(&bytes[..bytes.len() - 1]).is_none());
        for size in [0, 7, u32::MAX] {
            let mut bad = bytes.to_vec();
            bad[12..16].copy_from_slice(&size.to_be_bytes());
            assert!(icon_png(&bad).is_none());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn converts_a_legacy_monochrome_icon_with_mask() {
        let mut icon = b"icns\0\0\0Pics#\0\0\0H".to_vec();
        icon.extend_from_slice(&[0xff; 64]);
        assert!(icon_png(&icon).unwrap().starts_with(PNG));
    }

    #[test]
    fn preview_formats_are_bounded_and_do_not_expand_attachment_access() {
        let root = tempfile::tempdir().unwrap();
        for (name, signature, mime) in [
            ("a.PNG", PNG, "png"),
            ("b.jpg", b"\xff\xd8\xff", "jpeg"),
            ("c.webp", b"RIFFxxxxWEBP", "webp"),
            ("d.GIF", b"GIF89a", "gif"),
            ("e.bmp", b"BM", "bmp"),
            ("f.ico", b"\0\0\x01\0", "x-icon"),
            ("g.avif", b"xxxxftypavif", "avif"),
        ] {
            fs::write(root.path().join(name), signature).unwrap();
            assert!(read(name, root.path())
                .unwrap()
                .starts_with(&format!("data:image/{mime};base64,")));
        }
        assert!(!crate::is_supported_image_attachment_path(Path::new(
            "d.GIF"
        )));
        fs::write(root.path().join("bad.png"), "<svg/>").unwrap();
        assert!(read("bad.png", root.path()).is_err());
        assert!(read("../a.PNG", root.path()).is_err());
        fs::File::create(root.path().join("large.png"))
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert!(read("large.png", root.path())
            .unwrap_err()
            .contains("8 MiB"));
    }
}
