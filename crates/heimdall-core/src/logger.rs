use chrono::{DateTime, Local};
use serde_json::{Map, Value};

pub const LOGS_DIRECTORY: &str = "logs";
pub const LOG_FILE_PREFIX: &str = "router-";
pub const LEGACY_LOG_FILE: &str = "router.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    Debug = 10,
    Info = 20,
    Warn = 30,
    Error = 40,
}

impl LogLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            LogLevel::Debug => "debug",
            LogLevel::Info => "info",
            LogLevel::Warn => "warn",
            LogLevel::Error => "error",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_lowercase().as_str() {
            "debug" => LogLevel::Debug,
            "info" => LogLevel::Info,
            "warn" => LogLevel::Warn,
            "error" => LogLevel::Error,
            _ => LogLevel::Info,
        }
    }
}

pub fn resolve_log_level(value: Option<&str>) -> LogLevel {
    value.map(LogLevel::parse).unwrap_or(LogLevel::Info)
}

pub fn should_log(level: LogLevel, threshold: LogLevel) -> bool {
    level >= threshold
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_lowercase();
    lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("authorization")
        || lower.contains("token")
        || lower.contains("secret")
}

pub fn redact_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(redact_value).collect()),
        Value::Object(object) => {
            let mut out = Map::new();
            for (key, item) in object {
                if is_sensitive_key(key) {
                    out.insert(key.clone(), Value::String("[redacted]".into()));
                } else {
                    out.insert(key.clone(), redact_value(item));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Mirrors `JSON.stringify({time, level, event, ...redact(data)})`.
pub fn format_log_line(
    time_iso: &str,
    level: LogLevel,
    event: &str,
    data: Option<&Map<String, Value>>,
) -> Value {
    let mut out = Map::new();
    out.insert("time".into(), Value::String(time_iso.to_owned()));
    out.insert("level".into(), Value::String(level.as_str().into()));
    out.insert("event".into(), Value::String(event.to_owned()));
    if let Some(data) = data {
        let redacted = redact_value(&Value::Object(data.clone()));
        if let Value::Object(redacted_map) = redacted {
            for (key, value) in redacted_map {
                out.insert(key, value);
            }
        }
    }
    Value::Object(out)
}

pub fn format_log_line_string(
    time_iso: &str,
    level: LogLevel,
    event: &str,
    data: Option<&Map<String, Value>>,
) -> String {
    serde_json::to_string(&format_log_line(time_iso, level, event, data)).unwrap_or_default()
}

pub fn format_log_date(date: DateTime<Local>) -> String {
    date.format("%Y-%m-%d").to_string()
}

pub fn log_file_name(date: DateTime<Local>) -> String {
    format!("{LOG_FILE_PREFIX}{}.log", format_log_date(date))
}

fn append_line_with_lock(
    log_dir: &std::path::Path,
    file_name: &str,
    line: &str,
) -> std::io::Result<()> {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::time::{Duration, Instant, SystemTime};

    fs::create_dir_all(log_dir)?;
    let lock_path = log_dir.join(format!("{file_name}.lock"));
    let start = Instant::now();
    loop {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut file) => {
                let _ = write!(file, "{}", std::process::id());
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(metadata) = fs::metadata(&lock_path)
                    && let Ok(modified) = metadata.modified()
                    && SystemTime::now()
                        .duration_since(modified)
                        .is_ok_and(|elapsed| elapsed > Duration::from_secs(10))
                {
                    let _ = fs::remove_file(&lock_path);
                    continue;
                }
                if start.elapsed() > Duration::from_secs(5) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "timed out waiting for log append lock",
                    ));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    let result = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_dir.join(file_name))?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
        file.flush()
    })();
    let _ = fs::remove_file(&lock_path);
    result
}

#[derive(Clone)]
pub struct Logger {
    log_dir: std::path::PathBuf,
    threshold: LogLevel,
    write_mutex: std::sync::Arc<std::sync::Mutex<()>>,
}

impl Logger {
    pub fn new(runtime_root: &std::path::Path) -> Self {
        let threshold = resolve_log_level(std::env::var("HEIMDALL_LOG_LEVEL").ok().as_deref());
        Self {
            log_dir: runtime_root.join(LOGS_DIRECTORY),
            threshold,
            write_mutex: std::sync::Arc::new(std::sync::Mutex::new(())),
        }
    }

    pub fn with_level(runtime_root: &std::path::Path, threshold: LogLevel) -> Self {
        Self {
            log_dir: runtime_root.join(LOGS_DIRECTORY),
            threshold,
            write_mutex: std::sync::Arc::new(std::sync::Mutex::new(())),
        }
    }

    pub fn enabled(&self, level: LogLevel) -> bool {
        should_log(level, self.threshold)
    }

    pub fn log_at(
        &self,
        now: DateTime<Local>,
        level: LogLevel,
        event: &str,
        data: Option<&Map<String, Value>>,
    ) -> std::io::Result<()> {
        if !self.enabled(level) {
            return Ok(());
        }
        let utc = now.with_timezone(&chrono::Utc);
        let time_iso = utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let line = format_log_line_string(&time_iso, level, event, data);
        let file_name = log_file_name(now);
        let _guard = self.write_mutex.lock().ok();
        append_line_with_lock(&self.log_dir, &file_name, &line)
    }

    pub fn log(&self, level: LogLevel, event: &str, data: Option<&Map<String, Value>>) {
        let _ = self.log_at(Local::now(), level, event, data);
        if level == LogLevel::Error
            && let Some(data) = data
        {
            eprintln!(
                "{}",
                format_log_line_string(
                    &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    level,
                    event,
                    Some(data),
                )
            );
        }
    }

    pub fn debug(&self, event: &str, data: Option<&Map<String, Value>>) {
        self.log(LogLevel::Debug, event, data);
    }
    pub fn info(&self, event: &str, data: Option<&Map<String, Value>>) {
        self.log(LogLevel::Info, event, data);
    }
    pub fn warn(&self, event: &str, data: Option<&Map<String, Value>>) {
        self.log(LogLevel::Warn, event, data);
    }
    pub fn error(&self, event: &str, data: Option<&Map<String, Value>>) {
        self.log(LogLevel::Error, event, data);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_sensitive_keys_recursively() {
        let value = json!({
            "apiKey": "secret",
            "nested": {"authorization": "Bearer x", "ok": 1, "list": [{"token": "t"}]}
        });
        assert_eq!(
            redact_value(&value),
            json!({
                "apiKey": "[redacted]",
                "nested": {"authorization": "[redacted]", "ok": 1, "list": [{"token": "[redacted]"}]}
            })
        );
    }

    #[test]
    fn log_line_matches_ts_field_order() {
        let data = json!({"requestId": "r1", "token": "secret"});
        let line = format_log_line_string(
            "2026-12-19T10:00:00.000Z",
            LogLevel::Info,
            "usage_recorded",
            data.as_object(),
        );
        assert_eq!(
            line,
            r#"{"time":"2026-12-19T10:00:00.000Z","level":"info","event":"usage_recorded","requestId":"r1","token":"[redacted]"}"#
        );
    }
}
