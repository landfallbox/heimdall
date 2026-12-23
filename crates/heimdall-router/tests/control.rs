use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind port");
    listener.local_addr().expect("addr").port()
}

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "heimdall-router-{tag}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn spawn_router(tag: &str) -> (std::process::Child, PathBuf, mpsc::Receiver<String>) {
    let dir = temp_dir(tag);
    let port = free_port();
    let config = format!(
        r#"{{
  "router": {{
    "host": "127.0.0.1",
    "port": {port},
    "apiKey": "key",
    "requestTimeoutMs": 30000,
    "maxBodyBytes": 52428800,
    "fallbackStatusCodes": [500]
  }},
  "vendors": [
    {{ "name": "Demo", "baseUrl": "https://example.com/v1", "authentication": "none", "requestFormat": "chat-completions", "models": ["model-1"] }}
  ]
}}"#
    );
    let config_path = dir.join("config.json");
    std::fs::write(&config_path, config).expect("write config");
    let binary = env!("CARGO_BIN_EXE_heimdall-router");
    let mut child = Command::new(binary)
        .env("ROUTER_CONFIG", &config_path)
        .env("HEIMDALL_DATA_DIR", &dir)
        .env("HEIMDALL_INSTANCE_ID", format!("instance-{tag}"))
        .env("HEIMDALL_MANAGEMENT_TOKEN", "mgmt-token")
        .env("HEIMDALL_LOG_LEVEL", "warn")
        .env(
            "HEIMDALL_PRICING_URL",
            "https://example.invalid/REPLACE_WITH_DISABLED",
        )
        .env(
            "HEIMDALL_MODEL_INFO_URL",
            "https://example.invalid/REPLACE_WITH_DISABLED",
        )
        .env("NO_PROXY", "127.0.0.1,localhost,::1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn router");
    let stdout = child.stdout.take().expect("stdout");
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    (child, dir, rx)
}

fn wait_for_ready(rx: &mpsc::Receiver<String>) {
    let line = rx
        .recv_timeout(Duration::from_secs(10))
        .expect("router_ready line");
    assert!(line.contains("\"type\":\"router_ready\""), "got: {line}");
}

fn wait_for_exit(child: &mut std::process::Child) -> i32 {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            return status.code().unwrap_or(-1);
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("router did not exit in time");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn exits_cleanly_on_shutdown_message_and_reload_reports_unchanged() {
    let (mut child, dir, rx) = spawn_router("shutdown");
    wait_for_ready(&rx);
    let stdin = child.stdin.as_mut().expect("stdin");
    writeln!(stdin, "{{\"type\":\"reload-config\",\"requestId\":\"r1\"}}").expect("write reload");
    stdin.flush().expect("flush");
    let reload_line = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("reload response");
    assert!(
        reload_line.contains("\"type\":\"config-reloaded\""),
        "{reload_line}"
    );
    assert!(
        reload_line.contains("\"requestId\":\"r1\""),
        "{reload_line}"
    );
    assert!(reload_line.contains("\"applied\":false"), "{reload_line}");
    writeln!(stdin, "{{\"type\":\"shutdown\"}}").expect("write shutdown");
    stdin.flush().expect("flush");
    assert_eq!(wait_for_exit(&mut child), 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn exits_cleanly_when_stdin_closes() {
    let (mut child, dir, rx) = spawn_router("eof");
    wait_for_ready(&rx);
    drop(child.stdin.take());
    assert_eq!(wait_for_exit(&mut child), 0);
    let _ = std::fs::remove_dir_all(dir);
}
