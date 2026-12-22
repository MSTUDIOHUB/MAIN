use std::{env, fmt::Write, fs, path::Path};

// Vite lists just the files it emitted, excluding untracked public files,
// stale chunks and desktop assets. Only embedded bytes are reachable at runtime.
fn embed_lan_assets() {
    let root = Path::new("../remote-web/dist");
    let manifest = root.join(".lan-files");
    let out = Path::new(&env::var_os("OUT_DIR").unwrap()).join("remote_lan_assets.rs");
    println!("cargo:rerun-if-changed={}", root.display());
    if !manifest.exists() && tauri_build::is_dev() {
        // Standalone cargo test/check needs no Node installation.
        fs::write(out, "&[]").unwrap();
        return;
    }
    assert!(!root.is_symlink() && !manifest.is_symlink());
    let files =
        fs::read_to_string(manifest).expect("Build the mobile web app with npm run build:lan");
    let mut index = String::from("&[\n");
    assert!(files.lines().any(|name| name == "index.html"));
    for name in files.lines() {
        let mime = match name {
            "index.html" => "text/html; charset=utf-8",
            "manifest.webmanifest" => "application/manifest+json",
            "icon-192.png"
            | "icon-512.png"
            | "engine-logos/tuanjie.png"
            | "engine-logos/unreal.png" => "image/png",
            "engine-logos/godot.svg" | "engine-logos/unity.svg" => "image/svg+xml",
            "engine-logos/NOTICE.txt" => "text/plain; charset=utf-8",
            _ => {
                let (stem, extension) = name
                    .strip_prefix("assets/")
                    .and_then(|chunk| chunk.rsplit_once('.'))
                    .expect("Invalid LAN bundle entry");
                assert!(
                    !stem.is_empty()
                        && stem
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                );
                match extension {
                    "js" => "text/javascript; charset=utf-8",
                    "css" => "text/css; charset=utf-8",
                    _ => panic!("Unsupported LAN bundle asset: {name}"),
                }
            }
        };
        let path = root.join(name);
        assert!(!path.parent().unwrap().is_symlink() && !path.is_symlink() && path.is_file());
        writeln!(
            index,
            r#"("/{name}", ({mime:?}, include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../remote-web/dist/{name}")))),"#
        )
        .unwrap();
    }
    index.push(']');
    fs::write(out, index).unwrap();
}

fn embed_relay() {
    let file = Path::new("../cloud-gateway/remote-relay/dist/embedded.json");
    let out = Path::new(&env::var_os("OUT_DIR").unwrap()).join("remote_relay.json");
    println!("cargo:rerun-if-changed={}", file.display());
    if !file.exists() && tauri_build::is_dev() {
        fs::write(out, "").unwrap();
        return;
    }
    assert!(!file.parent().unwrap().is_symlink() && !file.is_symlink());
    fs::copy(file, out).expect("Build the Cloudflare deployment bundle with npm run build:relay");
}

fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS");
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").expect("Cargo target architecture");
    assert!(
        target_os != "macos" || target_arch == "aarch64",
        "MAIN supports macOS on Apple Silicon only."
    );
    embed_lan_assets();
    embed_relay();
    tauri_build::build()
}
