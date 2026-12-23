use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_temp_path(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(".{file_name}.{}.{nanos}.{counter}.tmp", std::process::id());
    path.with_file_name(temp_name)
}

fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    let mut last_error = None;
    for attempt in 0..5 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 4 {
                    thread::sleep(Duration::from_millis(10 * (attempt + 1)));
                }
            }
        }
    }
    Err(last_error.unwrap_or_else(|| io::Error::other("rename failed")))
}

/// Writes bytes to a unique temporary file in the same directory and then
/// atomically renames it over the target.
pub fn write_bytes_atomic(path: &Path, bytes: &[u8], sync: bool) -> io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    let temp_path = unique_temp_path(path);
    let result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_path)?;
        file.write_all(bytes)?;
        if sync {
            file.sync_all()?;
        }
        file.flush()?;
        drop(file);
        rename_with_retry(&temp_path, path)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

pub fn write_text_atomic(path: &Path, text: &str, sync: bool) -> io::Result<()> {
    write_bytes_atomic(path, text.as_bytes(), sync)
}

pub fn write_json_pretty_atomic(
    path: &Path,
    value: &serde_json::Value,
    sync: bool,
) -> io::Result<()> {
    let mut text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    text.push('\n');
    write_text_atomic(path, &text, sync)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn writes_json_pretty_atomically_and_leaves_no_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "heimdall-core-atomic-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("config.json");
        write_json_pretty_atomic(&target, &json!({"ok": true}), true).unwrap();
        let text = fs::read_to_string(&target).unwrap();
        assert_eq!(text, "{\n  \"ok\": true\n}\n");
        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1);
        write_text_atomic(&target, "replaced", false).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "replaced");
        let _ = fs::remove_dir_all(&dir);
    }
}
