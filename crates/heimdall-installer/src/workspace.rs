use crate::exit_code;
use std::fs;
use std::path::{Component, Path, PathBuf};

/// Returns Ok(()) when the path is acceptable for install/data use:
/// absolute (drive-letter, `\\?\`-prefixed drive, or UNC), not a drive root,
/// and not a UNC machine share root.
pub fn validate_absolute_path(path: &Path, kind: &str) -> Result<(), (i32, String)> {
    let text = path.to_string_lossy().trim().to_owned();
    if text.is_empty() {
        return Err((
            exit_code::INVALID_ARGUMENT,
            format!("{kind} directory must not be empty."),
        ));
    }
    let parsed = PathBuf::from(&text);
    let mut components = parsed.components();
    let first = components.next();
    // Absolute means: a root path (`\...`), or a prefix immediately followed by
    // a root (`C:\...`, `\\server\share\...`). A bare drive prefix without a
    // root separator (`D:relative`) is drive-relative, not absolute.
    let is_absolute = match first {
        Some(Component::Prefix(_)) => matches!(components.next(), Some(Component::RootDir)),
        Some(Component::RootDir) => true,
        _ => false,
    };
    if !is_absolute {
        return Err((
            exit_code::INVALID_ARGUMENT,
            format!("{kind} directory must be an absolute path: {text}"),
        ));
    }
    let (root_len, _) = normalized_root(&parsed);
    if normalized(&parsed).len() <= root_len {
        return Err((
            exit_code::INVALID_ARGUMENT,
            format!("{kind} directory must not be a drive root: {text}"),
        ));
    }
    Ok(())
}

fn normalized(path: &Path) -> String {
    path.to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .trim_start_matches(r"\\?\")
        .trim_end_matches(['\\', '/'])
        .to_string()
}

fn normalized_root(path: &Path) -> (usize, String) {
    let text = path.to_string_lossy();
    let trimmed = text.trim_start_matches(r"\\?\");
    if trimmed.starts_with(r"\\") {
        // UNC: \\server\share
        let parts: Vec<&str> = trimmed.trim_start_matches(r"\\").split('\\').collect();
        if parts.len() >= 2 {
            let root = format!(r"\\{}\{}", parts[0], parts[1]);
            return (root.len(), root);
        }
        return (trimmed.len(), trimmed.to_owned());
    }
    // Drive letter: X:\ or X:
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        let root = if bytes.len() >= 3 && (bytes[2] == b'\\' || bytes[2] == b'/') {
            trimmed[..3].to_owned()
        } else {
            trimmed[..2].to_owned()
        };
        return (root.len(), root);
    }
    (1, "\\".to_owned())
}

/// True when `child` equals `parent` or is located inside it (case-insensitive,
/// tolerant of trailing separators). Does not resolve reparse points; callers
/// reject junction paths before this check.
pub fn is_path_within(parent: &Path, child: &Path) -> bool {
    let parent = normalized(parent).to_lowercase();
    let child = normalized(child).to_lowercase();
    if parent == child {
        return true;
    }
    child.starts_with(&format!("{parent}\\"))
}

/// Directories must not contain each other, otherwise a data migration would
/// recursively copy into itself.
pub fn ensure_not_nested(a: &Path, b: &Path, kind: &str) -> Result<(), (i32, String)> {
    if is_path_within(a, b) || is_path_within(b, a) {
        return Err((
            exit_code::INVALID_ARGUMENT,
            format!(
                "{kind} directories must not be the same as or contain each other: {} / {}",
                a.display(),
                b.display()
            ),
        ));
    }
    Ok(())
}

/// Verifies the directory exists or can be created, then performs a real
/// write/read/delete probe to catch permission problems early.
pub fn ensure_usable(path: &Path, kind: &str) -> Result<(), (i32, String)> {
    if let Err(error) = fs::create_dir_all(path) {
        return Err((
            exit_code::DIRECTORY_UNAVAILABLE,
            format!(
                "{kind} directory cannot be created ({}): {error}",
                path.display()
            ),
        ));
    }
    let probe = path.join(format!(".heimdall-probe-{}", std::process::id()));
    match fs::write(&probe, b"ok")
        .and_then(|()| fs::read(&probe))
        .and_then(|_| fs::remove_file(&probe))
    {
        Ok(()) => Ok(()),
        Err(error) => Err((
            exit_code::NO_WRITE_PERMISSION,
            format!(
                "{kind} directory is not writable ({}): {error}",
                path.display()
            ),
        )),
    }
}

/// Free space via `GetDiskFreeSpaceExW` on Windows; `None` when unavailable
/// (callers treat unknown space as acceptable unless they require a minimum).
#[cfg(windows)]
pub fn free_space_bytes(path: &Path) -> Option<u64> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            lpDirectoryName: *const u16,
            lpFreeBytesAvailableToCaller: *mut u64,
            lpTotalNumberOfBytes: *mut u64,
            lpTotalNumberOfFreeBytes: *mut u64,
        ) -> i32;
    }
    let wide = to_wide(path.to_string_lossy().as_bytes());
    let mut available = 0u64;
    let mut total = 0u64;
    let mut free = 0u64;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut free) };
    if ok != 0 { Some(available) } else { None }
}

#[cfg(not(windows))]
pub fn free_space_bytes(_path: &Path) -> Option<u64> {
    None
}

pub fn to_wide(text: &[u8]) -> Vec<u16> {
    // Lightweight UTF-16 conversion for Win32 wide-string parameters.
    let decoded = String::from_utf8_lossy(text);
    decoded.encode_utf16().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn path(value: &str) -> PathBuf {
        PathBuf::from(value)
    }

    #[test]
    fn accepts_absolute_non_root_paths() {
        validate_absolute_path(&path("D:\\Apps\\Heimdall"), "install").unwrap();
        validate_absolute_path(&path("C:\\Users\\tang\\AppData\\Roaming\\Heimdall"), "data")
            .unwrap();
        validate_absolute_path(&path(r"\\?\D:\long\path"), "install").unwrap();
        validate_absolute_path(&path(r"\\server\share\Heimdall"), "install").unwrap();
    }

    #[test]
    fn rejects_relative_and_roots() {
        assert!(validate_absolute_path(&path("relative\\path"), "install").is_err());
        assert!(validate_absolute_path(&path("D:relative"), "install").is_err());
        assert!(validate_absolute_path(&path(""), "install").is_err());
        assert!(validate_absolute_path(&path("C:\\"), "data").is_err());
        assert!(validate_absolute_path(&path("D:"), "data").is_err());
    }

    #[test]
    fn containment_checks() {
        assert!(is_path_within(
            &path("D:\\Apps"),
            &path("D:\\Apps\\Heimdall")
        ));
        assert!(is_path_within(
            &path("d:\\apps\\"),
            &path("D:\\APPS\\Heimdall")
        ));
        assert!(!is_path_within(
            &path("D:\\Apps2"),
            &path("D:\\Apps\\Heimdall")
        ));
        ensure_not_nested(&path("D:\\Apps"), &path("D:\\Data"), "data").unwrap();
        assert!(ensure_not_nested(&path("D:\\Apps"), &path("D:\\Apps\\Heimdall"), "data").is_err());
    }

    #[test]
    fn probe_rejects_unwritable_directory() {
        let dir = tempfile::tempdir().unwrap();
        ensure_usable(dir.path(), "data").unwrap();
        let file = dir.path().join("occupied.txt");
        fs::write(&file, b"x").unwrap();
        assert!(ensure_usable(&file, "data").is_err());
    }
}
