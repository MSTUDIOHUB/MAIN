fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS");
    let target_arch = std::env::var("CARGO_CFG_TARGET_ARCH").expect("Cargo target architecture");
    assert!(
        target_os != "macos" || target_arch == "aarch64",
        "MAIN supports macOS on Apple Silicon only."
    );
    tauri_build::build()
}
