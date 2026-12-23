use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A staged-then-committed install: files are extracted into a staging dir
/// next to the target, then moved into place with per-file backups so any
/// failure can restore the previous version.
#[derive(Debug)]
pub struct Transaction {
    install_dir: PathBuf,
    staging_dir: PathBuf,
    backup_dir: PathBuf,
    committed: bool,
    rolled_back: bool,
}

fn unique_suffix() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

impl Transaction {
    pub fn begin(install_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(install_dir).map_err(|error| format!("create install dir: {error}"))?;
        let suffix = unique_suffix();
        let staging_dir = install_dir.join(format!(".heimdall-staging-{suffix}"));
        let backup_dir = install_dir.join(format!(".heimdall-backup-{suffix}"));
        fs::create_dir_all(&staging_dir).map_err(|error| format!("create staging: {error}"))?;
        fs::create_dir_all(&backup_dir).map_err(|error| format!("create backup: {error}"))?;
        Ok(Self {
            install_dir: install_dir.to_path_buf(),
            staging_dir,
            backup_dir,
            committed: false,
            rolled_back: false,
        })
    }

    pub fn staging(&self) -> &Path {
        &self.staging_dir
    }

    /// Moves one relative path from staging into the install dir, backing up
    /// any existing file first.
    pub fn commit_file(&self, relative: &str) -> Result<(), String> {
        let source = self.staging_dir.join(relative);
        let target = self.install_dir.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("mkdir {}: {error}", parent.display()))?;
        }
        if target.exists() {
            let backup = self.backup_dir.join(relative);
            if let Some(parent) = backup.parent() {
                fs::create_dir_all(parent)
                    .map_err(|error| format!("mkdir {}: {error}", parent.display()))?;
            }
            fs::rename(&target, &backup).map_err(|error| {
                format!(
                    "backup {}: {error} (file in use? close Heimdall and retry)",
                    target.display()
                )
            })?;
        }
        fs::rename(&source, &target)
            .map_err(|error| format!("install {}: {error}", target.display()))
    }

    pub fn commit(&mut self) {
        self.committed = true;
        let _ = fs::remove_dir_all(&self.staging_dir);
        let _ = fs::remove_dir_all(&self.backup_dir);
    }

    /// Restores backed-up files and removes files installed by this
    /// transaction, leaving the previous version runnable.
    pub fn rollback(&mut self, installed: &[String]) -> Result<(), String> {
        if self.rolled_back || self.committed {
            return Ok(());
        }
        self.rolled_back = true;
        let mut first_error: Option<String> = None;
        for relative in installed {
            let target = self.install_dir.join(relative);
            let backup = self.backup_dir.join(relative);
            if backup.exists() {
                if let Err(error) = fs::rename(&backup, &target) {
                    first_error.get_or_insert(format!("restore {}: {error}", target.display()));
                }
            } else if let Err(error) = fs::remove_file(&target)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                first_error.get_or_insert(format!("remove {}: {error}", target.display()));
            }
        }
        let _ = fs::remove_dir_all(&self.staging_dir);
        if self.backup_dir.exists()
            && let Err(error) = fs::remove_dir_all(&self.backup_dir)
        {
            first_error.get_or_insert(format!("cleanup backup: {error}"));
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    pub fn discard(&self) {
        let _ = fs::remove_dir_all(&self.staging_dir);
        let _ = fs::remove_dir_all(&self.backup_dir);
    }

    /// Waits until no process holds the target binary (best effort probe:
    /// rename of the main executable fails while the file is locked).
    pub fn wait_for_target_unlocked(&self, relative: &str, timeout: Duration) -> bool {
        let target = self.install_dir.join(relative);
        let probe = target.with_extension(format!("{}.lock-probe", std::process::id()));
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if !target.exists() {
                return true;
            }
            if fs::rename(&target, &probe).is_ok() {
                let _ = fs::rename(&probe, &target);
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }
}

impl Drop for Transaction {
    fn drop(&mut self) {
        if !self.committed {
            self.discard();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn commit_replaces_files_and_rollback_restores() {
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("app");
        fs::create_dir_all(&install_dir).unwrap();
        fs::write(install_dir.join("Heimdall.exe"), b"old").unwrap();

        let mut tx = Transaction::begin(&install_dir).unwrap();
        fs::write(tx.staging().join("Heimdall.exe"), b"new").unwrap();
        tx.commit_file("Heimdall.exe").unwrap();
        assert_eq!(fs::read(install_dir.join("Heimdall.exe")).unwrap(), b"new");
        tx.rollback(&["Heimdall.exe".to_owned()]).unwrap();
        assert_eq!(fs::read(install_dir.join("Heimdall.exe")).unwrap(), b"old");
        assert!(!tx.staging().exists());
        assert!(!dir_contains(dir.path(), ".heimdall-"));
    }

    #[test]
    fn rollback_removes_new_files() {
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("app");
        let mut tx = Transaction::begin(&install_dir).unwrap();
        fs::write(tx.staging().join("fresh.txt"), b"x").unwrap();
        tx.commit_file("fresh.txt").unwrap();
        assert!(install_dir.join("fresh.txt").exists());
        tx.rollback(&["fresh.txt".to_owned()]).unwrap();
        assert!(!install_dir.join("fresh.txt").exists());
    }

    #[test]
    fn begin_cleans_up_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path().join("app");
        let tx = Transaction::begin(&install_dir).unwrap();
        let staging = tx.staging().to_path_buf();
        drop(tx);
        assert!(!staging.exists());
    }

    fn dir_contains(dir: &Path, needle: &str) -> bool {
        fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .any(|entry| entry.file_name().to_string_lossy().contains(needle))
            })
            .unwrap_or(false)
    }
}
