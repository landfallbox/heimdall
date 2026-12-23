use std::collections::HashSet;
use std::sync::OnceLock;

/// Runtime artifacts (not user data) that a data-directory migration must
/// never copy. Mirrors `MIGRATION_SKIP_ENTRIES` in
/// `gui/electron/data-location.ts` plus the transient config-store temp files
/// handled by the old Inno script (`.config-*`).
const SKIP_ENTRIES: &[&str] = &[
    "data-location.ini",
    "router.pid",
    "Cache",
    "Code Cache",
    "GPUCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
    "Crashpad",
    "Crash Reports",
    "blob_storage",
    "Local Storage",
    "Session Storage",
    "IndexedDB",
    "Network",
    "Partitions",
    "DIPS",
    "DIPS-wal",
    "SharedStorage",
    "SharedStorage-wal",
    "Shared Dictionary",
    "Preferences",
    "lockfile",
    "Local State",
    ".updaterId",
    // Legacy Inno transient config-store files.
    ".config-*",
];

fn skip_set() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| SKIP_ENTRIES.iter().copied().collect())
}

pub fn is_migration_skip_entry(name: &str) -> bool {
    if name.starts_with(".config-") {
        return true;
    }
    skip_set().contains(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_known_entries_and_transient_files() {
        for name in [
            "data-location.ini",
            "router.pid",
            "Cache",
            "Local State",
            ".updaterId",
        ] {
            assert!(is_migration_skip_entry(name), "{name} should be skipped");
        }
        assert!(is_migration_skip_entry(".config-abcd.tmp"));
        assert!(!is_migration_skip_entry("config.json"));
        assert!(!is_migration_skip_entry("usage"));
        assert!(!is_migration_skip_entry("logs"));
        assert!(!is_migration_skip_entry("pricing-cache.json"));
    }
}
