//! Persist a declarative graph only. Sculta runs in a disposable web worker.
//! A local export requires the native save dialog, never a path from the graph.
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::Path,
    sync::LazyLock,
};
use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

#[derive(Deserialize)]
struct Spec {
    operations: HashMap<String, Operation>,
    parameters: HashMap<String, Parameter>,
    rims: Vec<String>,
}

#[derive(Deserialize)]
struct Operation {
    inputs: Vec<String>,
    #[serde(default)]
    image: bool,
    #[serde(default)]
    views: Vec<String>,
    fields: Vec<String>,
    color: Option<String>,
}

#[derive(Deserialize)]
struct Parameter {
    min: f64,
    max: f64,
    step: f64,
    unit: String,
}

static SPEC: LazyLock<Spec> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/lib/canvasModelSpec.json"))
        .expect("invalid embedded Canvas modeling specification")
});

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModelNode {
    op: String,
    params: HashMap<String, f64>,
    color: Option<String>,
    rim: Option<String>,
    alignment: Option<HashMap<String, [f64; 8]>>,
}

impl ModelNode {
    pub(crate) fn accepts_image(&self, port: &str) -> bool {
        SPEC.operations.get(&self.op).is_some_and(|spec| {
            spec.image
                && if spec.views.is_empty() {
                    port == "image"
                } else {
                    spec.views.iter().any(|name| name == port)
                }
        })
    }

    pub(crate) fn accepts(&self, port: &str, solid: bool) -> bool {
        SPEC.operations.get(&self.op).is_some_and(|spec| {
            let ports = if solid { &spec.inputs } else { &spec.fields };
            ports.iter().any(|key| key == port)
        })
    }

    pub(crate) fn valid(&self) -> bool {
        let Some(spec) = SPEC.operations.get(&self.op) else {
            return false;
        };
        let color_ok = match &self.color {
            Some(s) => {
                spec.color.is_some()
                    && s.len() == 7
                    && s.starts_with('#')
                    && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
            }
            None => spec.color.is_none(),
        };
        let rim_ok = match &self.rim {
            Some(s) => self.op == "bevel" && SPEC.rims.contains(s),
            None => self.op != "bevel",
        };
        let alignment_ok = self.alignment.as_ref().is_none_or(|map| {
            !spec.views.is_empty()
                && map.iter().all(|(view, p)| {
                    spec.views.contains(view)
                        && p.iter().all(|v| (0.0..=1.0).contains(v))
                        && (0..8).step_by(2).all(|i| {
                            let a = (i + 2) % 8;
                            let b = (i + 4) % 8;
                            (p[a] - p[i]) * (p[b + 1] - p[i + 1])
                                - (p[a + 1] - p[i + 1]) * (p[b] - p[i])
                                > 0.0001
                        })
                })
        });
        color_ok
            && rim_ok
            && alignment_ok
            && self.params.len() == spec.fields.len()
            && spec.fields.iter().all(|key| {
                let field = &SPEC.parameters[key];
                self.params.get(key).is_some_and(|n| {
                    (field.min..=field.max).contains(n)
                        && (!field.unit.is_empty() || field.step != 1.0 || n.fract() == 0.0)
                })
            })
    }
}

// Match our worker's bounded RGB8 encoder. Only a single compressed pixel
// stream is allowed; no EXIF, text, other chunks or trailing data.
fn valid_unity_map(bytes: &[u8]) -> Option<()> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    fn chunk<'a>(data: &mut &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
        let n = u32::from_be_bytes(data.get(0..4)?.try_into().ok()?) as usize;
        if data.get(4..8)? != name {
            return None;
        }
        let mut crc = flate2::Crc::new();
        crc.update(data.get(4..8 + n)?);
        if data.get(8 + n..12 + n)? != crc.sum().to_be_bytes() {
            return None;
        }
        let payload = &data[8..8 + n];
        *data = &data[12 + n..];
        Some(payload)
    }
    let mut rest = &bytes[8..];
    let header = chunk(&mut rest, b"IHDR")?;
    let side = u32::from_be_bytes(header.get(..4)?.try_into().ok()?) as usize;
    if !matches!(side, 256 | 512 | 1024 | 2048)
        || header.get(4..8)? != &header[..4]
        || header.get(8..)? != [8, 2, 0, 0, 0]
    {
        return None;
    }
    let pixels = chunk(&mut rest, b"IDAT")?;
    if !chunk(&mut rest, b"IEND")?.is_empty() || !rest.is_empty() {
        return None;
    }
    let mut decoder = flate2::read::ZlibDecoder::new(pixels);
    let mut row = vec![0; 1 + 3 * side];
    for _ in 0..side {
        decoder.read_exact(&mut row).ok()?;
        if row[0] != 1 {
            return None;
        }
    }
    (decoder.read(&mut [0]).ok()? == 0 && decoder.total_in() == pixels.len() as u64).then_some(())
}

// Inspect generated archives as data without ever extracting them. The
// importer should only see the model, materials, texture maps and their metadata.
fn valid_unity_package(bytes: &[u8]) -> Option<()> {
    const MAX: u64 = 64 * 1024 * 1024;
    let mut gzip = flate2::read::GzDecoder::new(bytes).take(MAX + 1);
    let mut contents = Vec::new();
    gzip.read_to_end(&mut contents).ok()?;
    if contents.len() as u64 > MAX {
        return None;
    }
    let mut archive = tar::Archive::new(contents.as_slice());
    let mut files = HashMap::<String, (u8, &str)>::new();
    let mut models = 0;
    for item in archive.entries().ok()?.raw(true) {
        let mut entry = item.ok()?;
        if !entry.header().entry_type().is_file() || files.len() > 128 {
            return None;
        }
        let key = entry.path().ok()?.to_str()?.to_owned();
        let (id, field) = key.split_once('/')?;
        if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let mut body = Vec::new();
        entry.read_to_end(&mut body).ok()?;
        let (flag, kind) = match field {
            "pathname" => {
                let text = std::str::from_utf8(&body).ok()?;
                let (folder, name) = text.strip_prefix("Assets/MAIN_")?.split_once('/')?;
                let (stem, extension) = name.rsplit_once('.')?;
                if ![folder, stem].iter().all(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                }) {
                    return None;
                }
                match extension {
                    "dae" => {
                        models += 1;
                        (1, "model")
                    }
                    "mat" => (1, "material"),
                    "png" if stem.ends_with("Map") => (1, "map"),
                    _ => return None,
                }
            }
            "asset.meta" => {
                let text = std::str::from_utf8(&body)
                    .ok()?
                    .strip_prefix(&format!("fileFormatVersion: 2\nguid: {id}\n"))?;
                match text.lines().next()? {
                    "ModelImporter:" => (2, "model"),
                    "NativeFormatImporter:" => (2, "material"),
                    "TextureImporter:" => (2, "map"),
                    _ => return None,
                }
            }
            "asset"
                if body.starts_with(
                    b"%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &2100000\nMaterial:",
                ) && std::str::from_utf8(&body).is_ok() =>
            {
                (4, "material")
            }
            "asset" if valid_export("dae", &body) => (4, "model"),
            "asset" if valid_unity_map(&body).is_some() => (4, "map"),
            _ => return None,
        };
        let (flags, expected) = files.entry(id.to_owned()).or_insert((0, kind));
        if *expected != kind {
            return None;
        }
        if *flags & flag != 0 {
            return None;
        }
        *flags |= flag;
    }
    (models == 1 && files.values().all(|(flags, _)| *flags == 7)).then_some(())
}

fn valid_export(format: &str, bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > 64 * 1024 * 1024 {
        return false;
    }
    match format {
        "unitypackage" => valid_unity_package(bytes).is_some(),
        "glb" => {
            bytes.starts_with(b"glTF\x02\0\0\0")
                && bytes.len() > 20
                && bytes[8..12] == (bytes.len() as u32).to_le_bytes()
        }
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "dae" => {
            bytes.starts_with(b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<COLLADA ")
                && bytes.ends_with(b"</COLLADA>")
                && std::str::from_utf8(bytes).is_ok()
        }
        "stl" => {
            bytes.len() > 84
                && (bytes.len() - 84) % 50 == 0
                && bytes[80..84] == (((bytes.len() - 84) / 50) as u32).to_le_bytes()
        }
        "3mf" => bytes.starts_with(b"PK\x03\x04"),
        "step" => bytes.starts_with(b"ISO-10303-21;"),
        "obj" => bytes.starts_with(b"# Exported by sculta") && std::str::from_utf8(bytes).is_ok(),
        "sculta" => bytes.starts_with(b"units(\"mm\")\n") && std::str::from_utf8(bytes).is_ok(),
        _ => false,
    }
}

fn write_selected(path: &Path, format: &str, data: &[u8]) -> Result<(), String> {
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(format))
    {
        return Err(format!("Choose a file with the .{format} extension."));
    }
    let parent = path.parent().ok_or("Invalid export path")?;
    let exists = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => true,
        Ok(_) => return Err("Choose a regular file, not a directory or symbolic link.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.to_string()),
    };
    // Never truncate a previous export on a short write or a full disk.
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    tmp.write_all(data)
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    if exists {
        tmp.persist(path)
    } else {
        tmp.persist_noclobber(path)
    }
    .map(|_| ())
    .map_err(|e| e.error.to_string())
}

fn suggested_stem(encoded: &str) -> String {
    let value = url::form_urlencoded::parse(encoded.as_bytes());
    let mut parts = value.into_owned();
    if let Some((name, rest)) = parts.next() {
        if !name.is_empty()
            && name.chars().count() <= 48
            && rest.is_empty()
            && parts.next().is_none()
            && name
                .chars()
                .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        {
            return name;
        }
    }
    "model".into()
}

#[tauri::command]
pub(crate) async fn export_canvas_model(
    app: tauri::AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let format = request
        .headers()
        .get("x-model-format")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected a binary model export.".into());
    };
    if !valid_export(format, data) {
        return Err("Invalid model format or export over 64 MiB.".into());
    }
    let name = request
        .headers()
        .get("x-model-name")
        .and_then(|v| v.to_str().ok())
        .map(suggested_stem)
        .unwrap_or_else(|| "model".into());
    let default_name = format!("{name}.{format}");
    let (format, data) = (format.to_owned(), data.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter(format.to_uppercase(), &[&format])
            .set_file_name(default_name)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|e| e.to_string())?;
        write_selected(&path, &format, &data)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_package(path: &str, body: &str, include_meta: bool) -> Vec<u8> {
        let id = "abcdef0123456789abcdef0123456789";
        let meta = format!("fileFormatVersion: 2\nguid: {id}\nModelImporter:\n");
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gzip);
        let mut files = vec![("pathname", path), ("asset", body)];
        if include_meta {
            files.push(("asset.meta", &meta));
        }
        for (entry, text) in files {
            let mut header = tar::Header::new_ustar();
            header.set_size(text.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, format!("{id}/{entry}"), text.as_bytes())
                .unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn unity_maps_are_bounded_rgb_pixels_without_unrelated_metadata() {
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        fn chunk(png: &mut Vec<u8>, tag: &[u8], data: &[u8]) {
            let mut crc = flate2::Crc::new();
            crc.update(tag);
            crc.update(data);
            png.extend_from_slice(&(data.len() as u32).to_be_bytes());
            png.extend_from_slice(tag);
            png.extend_from_slice(data);
            png.extend_from_slice(&crc.sum().to_be_bytes());
        }
        let mut header = [0, 0, 1, 0, 0, 0, 1, 0, 8, 2, 0, 0, 0];
        chunk(&mut png, b"IHDR", &header);
        let mut row = vec![0; 1 + 256 * 3];
        row[0] = 1;
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&row.repeat(256)).unwrap();
        let data = encoder.finish().unwrap();
        let mut extra = png.clone();
        chunk(&mut extra, b"tEXt", b"metadata");
        let mut huge = png[..8].to_vec();
        header[1] = 32;
        header[5] = 32;
        chunk(&mut huge, b"IHDR", &header);
        for bytes in [&mut png, &mut huge, &mut extra] {
            chunk(bytes, b"IDAT", &data);
            chunk(bytes, b"IEND", b"");
        }
        assert_eq!(valid_unity_map(&png), Some(()));
        assert_eq!(valid_unity_map(&extra), None);
        assert_eq!(valid_unity_map(&huge), None);
        assert_eq!(valid_unity_map(&png[..png.len() - 1]), None);
        png[45] ^= 1;
        assert_eq!(valid_unity_map(&png), None);
    }

    #[test]
    fn unity_exports_have_a_model_and_cannot_add_unexpected_assets() {
        let path = "Assets/MAIN_Cottage_1234abcd/Cottage.dae";
        let data =
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<COLLADA version=\"1.4.1\"></COLLADA>";
        assert!(valid_export(
            "unitypackage",
            &test_package(path, data, true)
        ));
        assert!(!valid_export(
            "unitypackage",
            &test_package(path, data, false)
        ));
        assert!(!valid_export(
            "unitypackage",
            &test_package(path, "text", true)
        ));
        for name in [
            "Assets/MAIN_A/Editor.cs",
            "Assets/MAIN_A/PlasterMap.png",
            "Assets/MAIN_A/Wall.mat",
            "Assets/MAIN_A/../outside.dae",
            "Assets/MAIN_A/..\\outside.dae",
            "Packages/A/model.dae",
            "/tmp/f.dae",
        ] {
            assert!(!valid_export(
                "unitypackage",
                &test_package(name, data, true)
            ));
        }
    }

    #[test]
    fn export_names_keep_unicode_but_never_paths() {
        assert_eq!(suggested_stem("%E5%B0%8F%E5%B1%8B-2"), "小屋-2");
        for name in ["", "a%2Fb", "..%5Cescape", "test%00", "foo.bar", "%0D"] {
            assert_eq!(suggested_stem(name), "model");
        }
    }

    #[test]
    fn export_requires_a_supported_matching_file_and_replaces_atomically() {
        let bytes = b"units(\"mm\")\nresult = box(1,2,3)";
        assert!(valid_export("sculta", bytes));
        for bad in [
            "glb",
            "exe",
            "../sculta",
            "obj",
            "3mf",
            "png",
            "step",
            "stl",
            "unitypackage",
            "dae",
        ] {
            assert!(!valid_export(bad, bytes));
        }
        assert!(!valid_export("glb", b"glTF\x02\0\0\0"));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sculta");
        write_selected(&path, "sculta", bytes).unwrap();
        assert!(write_selected(&path, "glb", b"bad").is_err());
        assert!(write_selected(Path::new("relative.sculta"), "sculta", bytes).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        let updated = b"units(\"mm\")\nresult = sphere(3)";
        write_selected(&path, "sculta", updated).unwrap();
        #[cfg(unix)]
        {
            let link = dir.path().join("linked.sculta");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert!(write_selected(&link, "sculta", bytes).is_err());
        }
        assert_eq!(fs::read(path).unwrap(), updated);
    }
}
