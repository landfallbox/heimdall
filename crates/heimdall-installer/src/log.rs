//! Structured installer log.
//!
//! Written as JSON lines to `%TEMP%\Heimdall\installer-<timestamp>-<pid>.log`
//! so support can inspect a failed install without elevation. Logging is
//! best-effort: a write failure never affects the install outcome.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static LOG: OnceLock<InstallerLog> = OnceLock::new();

pub struct InstallerLog {
    path: PathBuf,
}

impl InstallerLog {
    fn create(mode: &str) -> Self {
        let dir = std::env::temp_dir().join("Heimdall");
        let _ = std::fs::create_dir_all(&dir);
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let path = dir.join(format!("installer-{stamp}-{}.log", std::process::id()));
        let log = Self { path };
        log.write_line(
            "info",
            "installer.start",
            serde_json::json!({ "mode": mode, "exe": std::env::current_exe().ok().map(|p| p.display().to_string()) }),
        );
        log
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn write_line(&self, level: &str, event: &str, data: serde_json::Value) {
        let line = serde_json::json!({
            "ts": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "level": level,
            "event": event,
            "data": data,
        });
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            let _ = writeln!(file, "{line}");
        }
    }
}

/// Starts the process-wide installer log (idempotent).
pub fn init(mode: &str) -> &'static InstallerLog {
    LOG.get_or_init(|| InstallerLog::create(mode))
}

/// Records one structured event; a no-op until [`init`] ran.
pub fn event(level: &str, event: &str, data: serde_json::Value) {
    if let Some(log) = LOG.get() {
        log.write_line(level, event, data);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_json_lines_to_the_log_file() {
        let log = init("test");
        event("info", "installer.test", serde_json::json!({ "value": 42 }));
        let content = std::fs::read_to_string(log.path()).unwrap();
        // Other tests share the process-wide log, so find our own line.
        let line = content
            .lines()
            .find(|line| line.contains("installer.test"))
            .expect("installer.test event was logged");
        let parsed: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(parsed["level"], "info");
        assert_eq!(parsed["event"], "installer.test");
        assert_eq!(parsed["data"]["value"], 42);
        let _ = std::fs::remove_file(log.path());
    }
}
