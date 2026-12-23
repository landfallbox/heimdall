use crate::receipt;
use crate::workspace::is_path_within;
use std::fs;
use std::path::Path;

/// The decision the uninstaller must act on. `DeleteOwned` lists entries to
/// remove; unknown files always stay and are reported to the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataRemovalDecision {
    /// No marker: remove only well-known Heimdall files/dirs.
    DeleteOwned(Vec<String>, Vec<String>),
    /// Marker present: the directory itself is a Heimdall-managed tree.
    DeleteWholeDirectory,
    /// Unsafe path (drive root, system dir, user home, install dir, ...).
    Refused(String),
}

fn unsafe_reason(path: &Path, install_dir: Option<&Path>) -> Option<String> {
    let text = path.to_string_lossy();
    let normalized = text.trim_end_matches(['\\', '/']).to_string();
    let lower = normalized.to_lowercase();
    if normalized.len() <= 3 {
        return Some(format!("refusing to delete a drive root: {normalized}"));
    }
    if lower == r"\\?\c:\" || lower == "c:\\" {
        return Some(format!("refusing to delete a drive root: {normalized}"));
    }
    const PROTECTED: &[&str] = &[
        r"c:\windows",
        r"c:\program files",
        r"c:\program files (x86)",
        r"c:\programdata",
        r"c:\users",
    ];
    if PROTECTED.iter().any(|protected| lower == *protected) {
        return Some(format!(
            "refusing to delete a protected system directory: {normalized}"
        ));
    }
    if let Ok(home) = std::env::var("USERPROFILE")
        && is_path_within(Path::new(&home), path)
        && normalized.len() == home.trim_end_matches(['\\', '/']).len()
    {
        return Some(format!(
            "refusing to delete the user home directory: {normalized}"
        ));
    }
    if let Some(install_dir) = install_dir
        && (is_path_within(path, install_dir) || is_path_within(install_dir, path))
    {
        return Some(format!(
            "refusing to delete inside or containing the install directory: {}",
            install_dir.display()
        ));
    }
    None
}

/// Resolves what may be deleted from `data_dir`. Never follows reparse
/// points beyond the top level; junction checks happen in the delete step.
pub fn plan_data_removal(
    data_dir: &Path,
    install_dir: Option<&Path>,
    delete_data: bool,
) -> DataRemovalDecision {
    if !delete_data {
        return DataRemovalDecision::Refused("delete_data flag not set".into());
    }
    if let Some(reason) = unsafe_reason(data_dir, install_dir) {
        return DataRemovalDecision::Refused(reason);
    }
    if !data_dir.exists() {
        return DataRemovalDecision::DeleteOwned(vec![], vec![]);
    }
    if receipt::read_data_marker(data_dir).is_some() {
        return DataRemovalDecision::DeleteWholeDirectory;
    }
    let (owned, unknown) = receipt::plan_data_removal(data_dir);
    DataRemovalDecision::DeleteOwned(owned, unknown)
}

fn remove_entry(data_dir: &Path, name: &str, failures: &mut Vec<String>) {
    let path = data_dir.join(name);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(_) => return,
    };
    let result = if metadata.is_dir() {
        fs::remove_dir_all(&path)
    } else {
        fs::remove_file(&path)
    };
    if let Err(error) = result {
        failures.push(format!("{}: {error}", path.display()));
    }
}

/// Executes the removal plan. Returns the list of failures (empty = success).
pub fn execute_data_removal(decision: &DataRemovalDecision, data_dir: &Path) -> Vec<String> {
    let mut failures = Vec::new();
    match decision {
        DataRemovalDecision::Refused(reason) => failures.push(reason.clone()),
        DataRemovalDecision::DeleteWholeDirectory => {
            if let Err(error) = fs::remove_dir_all(data_dir) {
                failures.push(format!("{}: {error}", data_dir.display()));
            }
        }
        DataRemovalDecision::DeleteOwned(owned, _unknown) => {
            for name in owned {
                remove_entry(data_dir, name, &mut failures);
            }
        }
    }
    failures
}

/// Remaining entries after removal, for reporting.
pub fn leftovers(data_dir: &Path) -> Vec<String> {
    receipt::plan_data_removal(data_dir).1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::receipt::{ensure_data_marker, plan_data_removal as plan_entries};
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn refuses_delete_data_without_flag() {
        let dir = tempfile::tempdir().unwrap();
        match plan_data_removal(dir.path(), None, false) {
            DataRemovalDecision::Refused(_) => {}
            other => panic!("expected refusal, got {other:?}"),
        }
    }

    #[test]
    fn refuses_dangerous_paths() {
        for path in [
            PathBuf::from("C:\\"),
            PathBuf::from("C:\\Windows"),
            PathBuf::from("D:"),
        ] {
            match plan_data_removal(&path, None, true) {
                DataRemovalDecision::Refused(_) => {}
                other => panic!("expected refusal for {path:?}, got {other:?}"),
            }
        }
    }

    #[test]
    fn refuses_install_dir_tree() {
        let install = tempfile::tempdir().unwrap();
        let nested = install.path().join("data");
        fs::create_dir_all(&nested).unwrap();
        match plan_data_removal(&nested, Some(install.path()), true) {
            DataRemovalDecision::Refused(reason) => assert!(reason.contains("install directory")),
            other => panic!("expected refusal, got {other:?}"),
        }
    }

    #[test]
    fn marker_means_whole_directory() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("custom.txt"), b"mine").unwrap();
        ensure_data_marker(dir.path()).unwrap();
        match plan_data_removal(dir.path(), None, true) {
            DataRemovalDecision::DeleteWholeDirectory => {}
            other => panic!("expected whole-directory removal, got {other:?}"),
        }
        execute_data_removal(&plan_data_removal(dir.path(), None, true), dir.path());
        assert!(!dir.path().exists() || plan_entries(dir.path()).0.is_empty());
    }

    #[test]
    fn legacy_directory_only_deletes_known_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("config.json"), b"{}").unwrap();
        fs::create_dir(dir.path().join("logs")).unwrap();
        fs::write(dir.path().join("logs").join("router-2026-01-01.log"), b"x").unwrap();
        fs::write(dir.path().join("user-file.txt"), b"keep").unwrap();
        match plan_data_removal(dir.path(), None, true) {
            DataRemovalDecision::DeleteOwned(owned, unknown) => {
                assert!(owned.contains(&"config.json".to_owned()));
                assert!(owned.contains(&"logs".to_owned()));
                assert_eq!(unknown, vec!["user-file.txt"]);
            }
            other => panic!("unexpected decision {other:?}"),
        }
        execute_data_removal(&plan_data_removal(dir.path(), None, true), dir.path());
        assert!(dir.path().join("user-file.txt").exists());
        assert!(!dir.path().join("config.json").exists());
        assert!(!dir.path().join("logs").exists());
    }
}
