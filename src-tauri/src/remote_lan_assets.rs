//! Only paths in the compiled mobile web bundle can be served over the LAN.
//! Requests never fall back to a desktop resource or touch the filesystem.
type Asset = (&'static str, &'static [u8]);
const ASSETS: &[(&str, Asset)] = include!(concat!(env!("OUT_DIR"), "/remote_lan_assets.rs"));

pub(super) fn lan_asset(path: &str) -> Option<Asset> {
    let key = if path == "/" { "/index.html" } else { path };
    ASSETS
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| *value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_lan_assets_reject_non_bundle_paths() {
        for path in [
            "",
            "index.html",
            "/index.html?key=secret",
            "/.env",
            "/.lan-files",
            "/sw.js",
            "/assets/../index.html",
            "/%2e%2e/index.html",
            "//index.html",
            "/index.html/",
            "/src/main.tsx",
            "/tauri.conf.json",
            "/assets/index.js.map",
            "/ws",
            "/api/pair",
        ] {
            assert!(lan_asset(path).is_none(), "{path}");
        }
    }

    #[test]
    fn remote_lan_assets_include_the_mobile_entry_and_all_referenced_assets() {
        if ASSETS.is_empty() {
            // A Rust-only checkout can run the native unit tests before npm build.
            assert_eq!(lan_asset("/"), None);
            return;
        }
        let (mime, bytes) = lan_asset("/").unwrap();
        assert_eq!(lan_asset("/index.html"), Some((mime, bytes)));
        assert!(mime.starts_with("text/html"));
        let html = std::str::from_utf8(bytes).unwrap();
        assert!(html.contains("MAIN Remote"));
        assert!(html.contains("./assets/"));
        for reference in html.split('"').filter_map(|value| value.strip_prefix("./")) {
            let (_, bytes) = lan_asset(&format!("/{reference}")).expect("missing mobile asset");
            assert!(!bytes.is_empty());
        }
        for name in ["/icon-512.png", "/engine-logos/NOTICE.txt"] {
            assert!(lan_asset(name).is_some(), "{name}");
        }
    }
}
