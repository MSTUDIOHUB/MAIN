use serde_json::{json, Value};

pub(crate) fn snapshot() -> Value {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let total = sys.total_memory();
    let available = available_memory(total, sys.available_memory());
    memory_info(total, available, pressure_level())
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

#[cfg(any(target_os = "macos", test))]
fn available_bytes_from_vm_counts(
    total_bytes: u64,
    free_count: u32,
    inactive_count: u32,
    page_size: u64,
) -> u64 {
    // `free_count` already includes speculative pages in XNU. Do not add
    // `purgeable_count` (can overlap `inactive_count`) or subtract
    // `compressor_page_count` (already disjoint from `free` and `inactive`).
    u64::from(free_count)
        .saturating_add(u64::from(inactive_count))
        .saturating_mul(page_size)
        .min(total_bytes)
}

#[cfg(not(target_os = "macos"))]
fn available_memory(_total_bytes: u64, fallback: u64) -> u64 {
    fallback
}

#[cfg(not(target_os = "macos"))]
fn pressure_level() -> Option<&'static str> {
    None
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_int, c_void};
    use std::sync::OnceLock;

    const HOST_VM_INFO64: c_int = 4;
    const KERN_SUCCESS: c_int = 0;

    // Matches Apple's `mach/vm_statistics.h` rev1 layout (152 bytes total).
    #[repr(C)]
    struct VmStatistics64 {
        free_count: u32,
        active_count: u32,
        inactive_count: u32,
        wire_count: u32,
        zero_fill_count: u64,
        reactivations: u64,
        pageins: u64,
        pageouts: u64,
        faults: u64,
        cow_faults: u64,
        lookups: u64,
        hits: u64,
        purges: u64,
        purgeable_count: u32,
        speculative_count: u32,
        decompressions: u64,
        compressions: u64,
        swapins: u64,
        swapouts: u64,
        compressor_page_count: u32,
        throttled_count: u32,
        external_page_count: u32,
        internal_page_count: u32,
        total_uncompressed_pages_in_compressor: u64,
    }

    const _: () = assert!(std::mem::size_of::<VmStatistics64>() == 152);
    const HOST_VM_INFO64_COUNT: u32 =
        (std::mem::size_of::<VmStatistics64>() / std::mem::size_of::<c_int>()) as u32;

    extern "C" {
        fn sysctlbyname(
            name: *const c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
        fn mach_host_self() -> u32;
        fn host_statistics64(
            host_priv: u32,
            flavor: c_int,
            host_info64_out: *mut c_int,
            host_info64_out_cnt: *mut u32,
        ) -> c_int;
    }

    fn host_port() -> u32 {
        static HOST_PORT: OnceLock<u32> = OnceLock::new();
        // SAFETY: `mach_host_self` returns a send right to the host port; cache
        // it once so repeated snapshots do not leak Mach send rights.
        *HOST_PORT.get_or_init(|| unsafe { mach_host_self() })
    }

    fn page_size() -> Option<u64> {
        static PAGE_SIZE: OnceLock<Option<u64>> = OnceLock::new();
        *PAGE_SIZE.get_or_init(|| {
            let mut page_size = 0_u32;
            let mut size = std::mem::size_of_val(&page_size);
            // SAFETY: The key is NUL-terminated. `hw.pagesize` is a 4-byte int,
            // and the null new-value pointer makes this a read-only query.
            let result = unsafe {
                sysctlbyname(
                    c"hw.pagesize".as_ptr(),
                    std::ptr::addr_of_mut!(page_size).cast(),
                    &mut size,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if result != 0 || size != std::mem::size_of_val(&page_size) || page_size == 0 {
                return None;
            }
            Some(u64::from(page_size))
        })
    }

    pub(super) fn available_memory(total_bytes: u64) -> Option<u64> {
        let page_size = page_size()?;
        let mut count = HOST_VM_INFO64_COUNT;
        let mut stat = std::mem::MaybeUninit::<VmStatistics64>::zeroed();
        // SAFETY: `stat` is a properly aligned writable buffer of size
        // `HOST_VM_INFO64_COUNT * size_of::<c_int>()` matching `VmStatistics64`.
        let result = unsafe {
            host_statistics64(
                host_port(),
                HOST_VM_INFO64,
                stat.as_mut_ptr().cast(),
                &mut count,
            )
        };
        if result != KERN_SUCCESS {
            return None;
        }
        // SAFETY: `host_statistics64` succeeded and populated `stat`.
        let stat = unsafe { stat.assume_init() };
        Some(super::available_bytes_from_vm_counts(
            total_bytes,
            stat.free_count,
            stat.inactive_count,
            page_size,
        ))
    }

    pub(super) fn pressure_level() -> Option<u32> {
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
        Some(level)
    }
}

#[cfg(target_os = "macos")]
fn available_memory(total_bytes: u64, fallback: u64) -> u64 {
    macos::available_memory(total_bytes).unwrap_or(fallback)
}

#[cfg(target_os = "macos")]
fn pressure_level() -> Option<&'static str> {
    decode(macos::pressure_level()?)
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

    #[test]
    fn available_bytes_from_vm_counts_ignores_compressor_and_caps_at_total() {
        let page_size = 16_384_u64;
        let total = 64_u64 << 30;
        assert_eq!(
            available_bytes_from_vm_counts(total, 100_000, 200_000, page_size),
            300_000 * page_size,
        );
        assert_eq!(
            available_bytes_from_vm_counts(total, u32::MAX, 1, page_size),
            total,
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_snapshot_reports_positive_available_memory_within_total() {
        let info = snapshot();
        let total = info["total_bytes"].as_u64().expect("total_bytes");
        let available = info["available_bytes"].as_u64().expect("available_bytes");
        assert!(total > 0);
        assert!(available > 0);
        assert!(available <= total);
    }
}
