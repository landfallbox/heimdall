use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn spawn_helper() -> std::process::Child {
    Command::new(env!("CARGO_BIN_EXE_heimdall-native"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn helper")
}

fn send(child: &mut std::process::Child, value: Value) {
    let stdin = child.stdin.as_mut().expect("stdin");
    writeln!(stdin, "{value}").expect("write request");
    stdin.flush().expect("flush");
}

#[test]
fn responds_to_ping_and_rejects_invalid_hotkeys() {
    let mut child = spawn_helper();
    let stdout = child.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();
    send(
        &mut child,
        json!({"id": "1", "method": "ping", "params": {}}),
    );
    let ping: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(ping["id"], "1");
    assert_eq!(ping["result"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(ping["result"]["platform"], std::env::consts::OS);

    send(
        &mut child,
        json!({"id": "2", "method": "hotkey.set", "params": {"id": "a", "enabled": true, "modifiers": ["ctrl"], "trigger": "release"}}),
    );
    let invalid: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(invalid["id"], "2");
    assert_eq!(invalid["error"]["code"], "invalid_params");

    send(
        &mut child,
        json!({"id": "3", "method": "hotkey.set", "params": {"id": "a", "enabled": false, "modifiers": [], "trigger": "release"}}),
    );
    let disabled: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    #[cfg(any(windows, target_os = "macos"))]
    assert_eq!(disabled["result"]["ok"], true);
    #[cfg(not(any(windows, target_os = "macos")))]
    assert_eq!(disabled["error"]["code"], "unsupported_platform");

    send(
        &mut child,
        json!({"id": "4", "method": "unknown", "params": {}}),
    );
    let unknown: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(unknown["error"]["code"], "method_not_found");

    drop(child.stdin.take());
    let _ = child.wait();
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn lists_and_focuses_no_window_gracefully() {
    let mut child = spawn_helper();
    let stdout = child.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();
    send(
        &mut child,
        json!({"id": "l", "method": "window.list", "params": {"tokens": ["__heimdall_no_such_window__"]}}),
    );
    let list: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(list["result"]["windows"], json!([]));

    send(
        &mut child,
        json!({"id": "f", "method": "window.focus", "params": {"tokens": ["__heimdall_no_such_window__"]}}),
    );
    let focus: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(focus["result"]["focused"], false);

    send(
        &mut child,
        json!({"id": "bad", "method": "window.focus", "params": {}}),
    );
    let bad: Value = serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap();
    assert_eq!(bad["error"]["code"], "invalid_params");

    drop(child.stdin.take());
    let _ = child.wait();
}
