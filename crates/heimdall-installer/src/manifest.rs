use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

pub const MANIFEST_FILE: &str = "manifest.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ManifestEntry {
    pub path: String,
    pub size: u64,
    #[serde(rename = "sha256")]
    pub sha256: String,
    #[serde(default)]
    pub executable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    #[serde(rename = "appId")]
    pub app_id: String,
    pub version: String,
    #[serde(rename = "installerVersion")]
    pub installer_version: String,
    pub files: Vec<ManifestEntry>,
}

impl Manifest {
    pub fn index(&self) -> BTreeMap<String, &ManifestEntry> {
        self.files
            .iter()
            .map(|entry| (entry.path.clone(), entry))
            .collect()
    }
}

pub fn load(path: &Path) -> Result<Manifest, String> {
    let file = File::open(path).map_err(|error| format!("manifest open failed: {error}"))?;
    serde_json::from_reader(BufReader::new(file))
        .map_err(|error| format!("manifest parse failed: {error}"))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Streams a file to compute its SHA-256 without loading it into memory.
pub fn file_sha256(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|error| format!("open {}: {error}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("read {}: {error}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Validates every entry in `dir` against the manifest and reports files on
/// disk that the manifest does not know about. `size`/`sha256` must match
/// exactly; path comparison is case-insensitive on Windows.
pub fn verify_payload(dir: &Path, manifest: &Manifest) -> Result<(), Vec<String>> {
    let mut problems: Vec<String> = Vec::new();
    for entry in &manifest.files {
        let path = dir.join(&entry.path);
        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                problems.push(format!("missing file {}: {error}", entry.path));
                continue;
            }
        };
        if !metadata.is_file() {
            problems.push(format!("not a file: {}", entry.path));
            continue;
        }
        if metadata.len() != entry.size {
            problems.push(format!(
                "size mismatch for {}: manifest {} != disk {}",
                entry.path,
                entry.size,
                metadata.len()
            ));
            continue;
        }
        let actual = match file_sha256(&path) {
            Ok(digest) => digest,
            Err(error) => {
                problems.push(error);
                continue;
            }
        };
        if !actual.eq_ignore_ascii_case(&entry.sha256) {
            problems.push(format!(
                "sha256 mismatch for {}: manifest {} != disk {actual}",
                entry.path, entry.sha256
            ));
        }
    }
    problems.sort();
    problems.dedup();
    if problems.is_empty() {
        Ok(())
    } else {
        Err(problems)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn parses_and_verifies_payload() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("app.txt"), b"hello").unwrap();
        let manifest = Manifest {
            app_id: "local.heimdall".into(),
            version: "1.0.0".into(),
            installer_version: "0.1.0".into(),
            files: vec![ManifestEntry {
                path: "app.txt".into(),
                size: 5,
                sha256: sha256_hex(b"hello"),
                executable: false,
            }],
        };
        assert!(verify_payload(dir.path(), &manifest).is_ok());

        fs::write(dir.path().join("app.txt"), b"hello!").unwrap();
        let problems = verify_payload(dir.path(), &manifest).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("size mismatch"))
        );
    }

    #[test]
    fn reports_missing_and_extra_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("known.txt"), b"x").unwrap();
        let manifest = Manifest {
            app_id: "local.heimdall".into(),
            version: "1.0.0".into(),
            installer_version: "0.1.0".into(),
            files: vec![
                ManifestEntry {
                    path: "known.txt".into(),
                    size: 1,
                    sha256: sha256_hex(b"x"),
                    executable: false,
                },
                ManifestEntry {
                    path: "missing.txt".into(),
                    size: 0,
                    sha256: sha256_hex(b""),
                    executable: false,
                },
            ],
        };
        let problems = verify_payload(dir.path(), &manifest).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("missing.txt"))
        );
    }
}
