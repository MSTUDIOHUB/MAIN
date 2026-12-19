use serde_json::{json, Value};

pub(crate) fn snapshot() -> Value {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    memory_info(sys.total_memory(), sys.available_memory(), pressure_level())
}

fn memory_info(total: u64, available: u64, pressure: Option<&str>) -> Value {
    let gib = |bytes: u64| (bytes as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
    let mut snapshot = json!({
        "total_gb": gib(total),
        "available_gb": gib(available),
        "total_bytes": total,
        "available_bytes": available,
    });
    if let Some(level) = pressure {
        snapshot["pressure_level"] = level.into();
    }
    snapshot
}

#[cfg(not(target_os = "macos"))]
fn pressure_level() -> Option<&'static str> {
    None
}

#[cfg(target_os = "macos")]
fn pressure_level() -> Option<&'static str> {
    use std::ffi::{c_char, c_int, c_void};

    extern "C" {
        fn sysctlbyname(
            name: *const c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
    }

    let mut level = 0_u32;
    let mut size = std::mem::size_of_val(&level);
    // SAFETY: The key is NUL-terminated. The writable buffer is exactly size
    // bytes, and the null new-value pointer makes this a read-only query.
    let result = unsafe {
        sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            std::ptr::addr_of_mut!(level).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 || size != std::mem::size_of_val(&level) {
        return None;
    }
    decode(level)
}

// XNU translates the internal VM state to DISPATCH_MEMORYPRESSURE_* values.
#[cfg(any(target_os = "macos", test))]
fn decode(level: u32) -> Option<&'static str> {
    match level {
        1 => Some("normal"),
        2 => Some("warning"),
        4 => Some("critical"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_dispatch_levels_are_reported() {
        assert_eq!(decode(1), Some("normal"));
        assert_eq!(decode(2), Some("warning"));
        assert_eq!(decode(4), Some("critical"));
        for unknown in [0, 3, 8, u32::MAX] {
            assert_eq!(decode(unknown), None);
        }
    }

    #[test]
    fn missing_pressure_preserves_the_original_memory_snapshot() {
        let info = memory_info(64 << 30, 0, None);
        assert_eq!(
            info,
            json!({
                "total_gb": 64.0, "available_gb": 0.0,
                "total_bytes": 64_u64 << 30, "available_bytes": 0,
            })
        );
        let info = memory_info(64 << 30, 12 << 30, decode(2));
        assert_eq!(info["pressure_level"], "warning");
        assert_eq!(info["available_bytes"], 12_u64 << 30);
    }
}
