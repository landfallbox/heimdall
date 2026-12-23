use std::path::{Path, PathBuf};

/// Installs read/write the same pointer file the app uses, always located in
/// the platform default data directory (`%APPDATA%\Heimdall`).
pub fn default_data_dir() -> PathBuf {
    let appdata = std::env::var("APPDATA")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = std::env::var("USERPROFILE").unwrap_or_default();
            PathBuf::from(home).join("AppData").join("Roaming")
        });
    appdata.join("Heimdall")
}

pub fn pointer_file(default_data_dir: &Path) -> PathBuf {
    default_data_dir.join("data-location.ini")
}

pub fn read_pointer(default_data_dir: &Path) -> Option<String> {
    heimdall_core::data_dir::read_pointer(&pointer_file(default_data_dir))
        .ok()
        .flatten()
}

pub fn write_pointer(default_data_dir: &Path, target: Option<&str>) -> Result<(), String> {
    heimdall_core::data_dir::write_pointer_atomic(&pointer_file(default_data_dir), target)
        .map_err(|error| format!("write data pointer failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reads_and_writes_pointer_in_default_dir() {
        let dir = tempfile::tempdir().unwrap();
        // The pointer helpers take the default dir as a parameter so tests can
        // point at a sandbox directory.
        assert_eq!(read_pointer(dir.path()), None);
        write_pointer(dir.path(), Some("D:\\HeimdallData")).unwrap();
        assert_eq!(
            read_pointer(dir.path()).as_deref(),
            Some("D:\\HeimdallData")
        );
        write_pointer(dir.path(), None).unwrap();
        assert_eq!(read_pointer(dir.path()), None);
        let text = fs::read_to_string(pointer_file(dir.path())).unwrap();
        assert_eq!(text, "[Heimdall]\r\nDataDirectory=\r\n");
    }
}
