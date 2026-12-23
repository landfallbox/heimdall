use crate::{APP_ID, DATA_MARKER_FILE, INSTALL_RECEIPT_FILE};
use serde::{Deserialize, Serialize};
use sha2::Digest;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReceiptFile {
    pub path: String,
    pub size: u64,
    #[serde(rename = "sha256")]
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InstallReceipt {
    #[serde(rename = "appId")]
    pub app_id: String,
    pub version: String,
    #[serde(rename = "installDir")]
    pub install_dir: String,
    #[serde(rename = "installedAt")]
    pub installed_at: String,
    #[serde(rename = "installerVersion")]
    pub installer_version: String,
    pub files: Vec<ReceiptFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DataMarker {
    #[serde(rename = "appId")]
    pub app_id: String,
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "managedBy")]
    pub managed_by: String,
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn write_receipt(install_dir: &Path, receipt: &InstallReceipt) -> Result<(), String> {
    let path = install_dir.join(INSTALL_RECEIPT_FILE);
    let mut text = serde_json::to_string_pretty(receipt).map_err(|error| error.to_string())?;
    text.push('\n');
    heimdall_core::atomic_fs::write_text_atomic(&path, &text, true)
        .map_err(|error| format!("write install receipt failed: {error}"))
}

pub fn read_receipt(install_dir: &Path) -> Option<InstallReceipt> {
    let text = fs::read_to_string(install_dir.join(INSTALL_RECEIPT_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Writes the data-directory ownership marker (idempotent; never overwrites
/// an existing marker from another app id).
pub fn ensure_data_marker(data_dir: &Path) -> Result<(), String> {
    let path = data_dir.join(DATA_MARKER_FILE);
    if let Ok(existing) = fs::read_to_string(&path)
        && let Ok(marker) = serde_json::from_str::<DataMarker>(&existing)
    {
        if marker.app_id != APP_ID {
            return Err(format!(
                "data directory {} is owned by another app ({})",
                data_dir.display(),
                marker.app_id
            ));
        }
        return Ok(());
    }
    let marker = DataMarker {
        app_id: APP_ID.to_owned(),
        schema_version: 1,
        created_at: now_iso(),
        managed_by: "installer".to_owned(),
    };
    let mut text = serde_json::to_string_pretty(&marker).map_err(|error| error.to_string())?;
    text.push('\n');
    heimdall_core::atomic_fs::write_text_atomic(&path, &text, true)
        .map_err(|error| format!("write data marker failed: {error}"))
}

pub fn read_data_marker(data_dir: &Path) -> Option<DataMarker> {
    let text = fs::read_to_string(data_dir.join(DATA_MARKER_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Files the uninstaller may remove from a data directory even when no
/// marker is present (legacy data directories created by older installers).
pub const KNOWN_DATA_FILES: &[&str] = &[
    "config.json",
    "pricing-cache.json",
    "model-info-cache.json",
    "router.pid",
    DATA_MARKER_FILE,
];
pub const KNOWN_DATA_DIRS: &[&str] = &["logs", "usage"];

/// Collects the files/directories that belong to Heimdall inside `data_dir`.
/// Unrecognized entries are reported separately so the uninstaller can keep
/// them and tell the user.
pub fn plan_data_removal(data_dir: &Path) -> (Vec<String>, Vec<String>) {
    let mut owned = Vec::new();
    let mut unknown = Vec::new();
    let Ok(entries) = fs::read_dir(data_dir) else {
        return (owned, unknown);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".config-") && name.ends_with(".tmp") {
            owned.push(name);
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let known = if is_dir {
            KNOWN_DATA_DIRS.contains(&name.as_str())
        } else {
            KNOWN_DATA_FILES.contains(&name.as_str()) || name == "data-location.ini"
        };
        if known {
            owned.push(name);
        } else if name != "data-location.ini" {
            unknown.push(name);
        }
    }
    owned.sort();
    unknown.sort();
    (owned, unknown)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = sha2::Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn receipt_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let receipt = InstallReceipt {
            app_id: APP_ID.into(),
            version: "1.2.3".into(),
            install_dir: dir.path().display().to_string(),
            installed_at: now_iso(),
            installer_version: "0.1.0".into(),
            files: vec![ReceiptFile {
                path: "Heimdall.exe".into(),
                size: 3,
                sha256: sha256_hex(b"abc"),
            }],
        };
        write_receipt(dir.path(), &receipt).unwrap();
        assert_eq!(read_receipt(dir.path()).unwrap(), receipt);
    }

    #[test]
    fn data_marker_is_idempotent_and_detects_foreign_owners() {
        let dir = tempfile::tempdir().unwrap();
        ensure_data_marker(dir.path()).unwrap();
        let marker = read_data_marker(dir.path()).unwrap();
        assert_eq!(marker.app_id, APP_ID);
        assert_eq!(marker.schema_version, 1);
        ensure_data_marker(dir.path()).unwrap();

        let foreign = tempfile::tempdir().unwrap();
        fs::write(
            foreign.path().join(DATA_MARKER_FILE),
            serde_json::to_string(&DataMarker {
                app_id: "other.app".into(),
                schema_version: 1,
                created_at: now_iso(),
                managed_by: "other".into(),
            })
            .unwrap(),
        )
        .unwrap();
        assert!(ensure_data_marker(foreign.path()).is_err());
    }

    #[test]
    fn data_removal_plan_separates_known_and_unknown() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("config.json"), b"{}").unwrap();
        fs::create_dir(dir.path().join("logs")).unwrap();
        fs::create_dir(dir.path().join("usage")).unwrap();
        fs::write(dir.path().join("router.pid"), b"1").unwrap();
        fs::write(dir.path().join("user-file.txt"), b"keep me").unwrap();
        fs::write(dir.path().join(".config-abc.tmp"), b"transient").unwrap();
        let (owned, unknown) = plan_data_removal(dir.path());
        assert_eq!(
            owned,
            vec![
                ".config-abc.tmp",
                "config.json",
                "logs",
                "router.pid",
                "usage"
            ]
        );
        assert_eq!(unknown, vec!["user-file.txt"]);
    }

    #[test]
    fn timestamps_are_sortable_iso() {
        let a = now_iso();
        assert!(a.ends_with('Z'));
        assert_eq!(a.len(), 24);
    }
}
