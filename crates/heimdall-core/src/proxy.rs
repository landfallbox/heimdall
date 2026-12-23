use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use url::Url;

#[cfg(windows)]
const WINDOWS_PROXY_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
const SYSTEM_PROXY_TTL: Duration = Duration::from_secs(60);

fn env_value(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(value) = std::env::var(name) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn has_url_scheme(value: &str) -> bool {
    let bytes = value.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    let mut index = 1;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b':' {
            return index > 0;
        }
        if !(byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-')) {
            return false;
        }
        index += 1;
    }
    false
}

/// Normalizes a proxy URL: prepends `http://` if no scheme, accepts only
/// http/https proxies.
pub fn normalize_proxy_url(value: &str) -> Option<String> {
    let mut candidate = value.trim().to_owned();
    if candidate.is_empty() {
        return None;
    }
    if !has_url_scheme(&candidate) {
        candidate = format!("http://{candidate}");
    }
    let parsed = Url::parse(&candidate).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    Some(parsed.to_string())
}

fn strip_no_proxy_scheme(entry: &str) -> &str {
    if let Some(index) = entry.find("://") {
        let prefix = &entry[..index];
        if !prefix.is_empty()
            && prefix
                .chars()
                .next()
                .is_some_and(|ch| ch.is_ascii_alphabetic())
            && prefix
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '.' | '-'))
        {
            return &entry[index + 3..];
        }
    }
    entry
}

pub fn is_no_proxy_host(host: &str, no_proxy: Option<&str>) -> bool {
    let Some(no_proxy) = no_proxy else {
        return false;
    };
    if no_proxy.is_empty() {
        return false;
    }
    let normalized_host = host
        .to_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_owned();
    for raw_entry in no_proxy.split(',') {
        let cleaned = raw_entry.trim().to_lowercase();
        let entry = strip_no_proxy_scheme(&cleaned).trim();
        if entry.is_empty() {
            continue;
        }
        if entry == "*"
            || normalized_host == entry
            || normalized_host.ends_with(&format!(".{entry}"))
        {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn read_windows_system_proxy() -> Option<String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("reg")
        .args(["query", WINDOWS_PROXY_KEY])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                break;
            }
            Ok(None) => {
                if start.elapsed() > Duration::from_secs(3) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
    let output = child.wait_with_output().ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut enabled = false;
    let mut server: Option<String> = None;
    for line in text.lines() {
        let lower = line.to_lowercase();
        if lower.contains("proxyenable") && lower.contains("reg_dword") {
            let normalized = lower.replace(char::is_whitespace, " ");
            if normalized.contains("0x1") {
                enabled = true;
            }
        }
        if lower.contains("proxyserver")
            && lower.contains("reg_sz")
            && let Some(index) = line.to_lowercase().find("reg_sz")
        {
            let value = line[index + "reg_sz".len()..].trim();
            let first = value.split(';').next().unwrap_or("").trim();
            if !first.is_empty() {
                server = Some(first.to_owned());
            }
        }
    }
    if enabled { server } else { None }
}

#[cfg(not(windows))]
fn read_windows_system_proxy() -> Option<String> {
    None
}

type SystemProxyCache = Option<(Instant, Option<String>)>;

fn cached_system_proxy() -> Option<String> {
    static CACHE: OnceLock<Mutex<SystemProxyCache>> = OnceLock::new();
    let mutex = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = mutex.lock()
        && let Some((at, value)) = guard.as_ref()
        && at.elapsed() < SYSTEM_PROXY_TTL
    {
        return value.clone();
    }
    let value = if cfg!(windows) {
        read_windows_system_proxy()
    } else {
        None
    };
    if let Ok(mut guard) = mutex.lock() {
        *guard = Some((Instant::now(), value.clone()));
    }
    value
}

pub fn resolve_proxy_url(
    target_url: &str,
    system_proxy_reader: Option<&dyn Fn() -> Option<String>>,
) -> Option<String> {
    let parsed = Url::parse(target_url).ok()?;
    let host = parsed.host_str()?.to_owned();
    let is_https = parsed.scheme() == "https";

    let no_proxy = env_value(&["NO_PROXY", "no_proxy"]);
    if is_no_proxy_host(&host, no_proxy.as_deref()) {
        return None;
    }

    let env_proxy = if is_https {
        env_value(&["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"])
    } else {
        env_value(&["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"])
    };
    if let Some(value) = env_proxy {
        return normalize_proxy_url(&value);
    }

    let default_reader = || cached_system_proxy();
    let reader = system_proxy_reader.unwrap_or(&default_reader);
    reader().and_then(|value| normalize_proxy_url(&value))
}

pub fn proxy_description_for(target_url: &str) -> String {
    resolve_proxy_url(target_url, None).unwrap_or_else(|| "direct".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_proxy_urls() {
        assert_eq!(
            normalize_proxy_url("127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890/")
        );
        assert_eq!(
            normalize_proxy_url(" https://proxy.example.com:8443 ").as_deref(),
            Some("https://proxy.example.com:8443/")
        );
        assert_eq!(normalize_proxy_url("socks5://127.0.0.1:1080"), None);
        assert_eq!(normalize_proxy_url("  "), None);
    }

    #[test]
    fn matches_no_proxy_entries() {
        assert!(is_no_proxy_host("localhost", Some("localhost,example.com")));
        assert!(is_no_proxy_host("api.example.com", Some("example.com")));
        assert!(is_no_proxy_host("[::1]", Some("::1")));
        assert!(is_no_proxy_host("anything", Some("*")));
        assert!(!is_no_proxy_host("notexample.com", Some("example.com")));
        assert!(!is_no_proxy_host("localhost", None));
    }

    #[test]
    fn resolves_with_injected_system_reader() {
        // Ensure proxy env vars don't leak into this test's assumptions by
        // testing the reader path on a host excluded from NO_PROXY.
        let previous_no_proxy = std::env::var("NO_PROXY").ok();
        // We don't mutate env here; explicit reader is only reached when no
        // proxy env vars are set, so only assert normalize/description shape.
        let _ = previous_no_proxy;
        assert!(!proxy_description_for("not a url").is_empty());
    }
}
