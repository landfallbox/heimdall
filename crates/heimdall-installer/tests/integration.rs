#![cfg(windows)]

//! End-to-end CLI coverage for the installer without touching the real shell.

use heimdall_installer::engine::{APP_ID, append_payload_to_exe};
use heimdall_installer::{DATA_MARKER_FILE, exit_code, payload, pointer, receipt};
use std::fs;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const INSTALLER_BIN: &str = env!("CARGO_BIN_EXE_heimdall-installer");

struct Sandbox {
    root: tempfile::TempDir,
}

impl Sandbox {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        for name in [
            "app",
            "data",
            "profile",
            "appdata",
            "localappdata",
            "public",
            "temp",
        ] {
            fs::create_dir_all(root.path().join(name)).unwrap();
        }
        Self { root }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    fn app(&self) -> PathBuf {
        self.path("app")
    }

    fn data(&self) -> PathBuf {
        self.path("data")
    }

    fn command(&self, program: &Path) -> Command {
        let mut command = Command::new(program);
        command
            .env("APPDATA", self.path("appdata"))
            .env("LOCALAPPDATA", self.path("localappdata"))
            .env("USERPROFILE", self.path("profile"))
            .env("PUBLIC", self.path("public"))
            .env("TEMP", self.path("temp"))
            .env("TMP", self.path("temp"));
        command
    }

    fn installer(&self, args: &[&str]) -> Output {
        self.command(Path::new(INSTALLER_BIN))
            .args(args)
            .output()
            .unwrap()
    }
}

fn build_payload(
    sandbox: &Sandbox,
    name: &str,
    version: &str,
    main_bytes: &[u8],
    asar_bytes: &[u8],
) -> PathBuf {
    let source = sandbox.path("sources").join(name);
    fs::create_dir_all(source.join("resources")).unwrap();
    fs::write(source.join("Heimdall.exe"), main_bytes).unwrap();
    fs::write(source.join("resources").join("app.asar"), asar_bytes).unwrap();

    let output = sandbox.path("payloads").join(name);
    payload::build_payload(&source, &output, APP_ID, version, "0.1.0-test").unwrap();
    output
}

fn install_args<'a>(
    install_dir: &'a Path,
    data_dir: &'a Path,
    payload_dir: &'a Path,
    mode: &'a str,
) -> Vec<&'a str> {
    vec![
        mode,
        "--no-launch",
        "--no-restart",
        "--no-shell-integration",
        "--install-dir",
        install_dir.to_str().unwrap(),
        "--data-dir",
        data_dir.to_str().unwrap(),
        "--payload-dir",
        payload_dir.to_str().unwrap(),
    ]
}

fn assert_success(output: &Output) {
    assert!(
        output.status.success(),
        "command failed with {}:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
}

fn assert_no_transaction_artifacts(dir: &Path) {
    if !dir.exists() {
        return;
    }
    for entry in fs::read_dir(dir).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        assert!(
            !name.starts_with(".heimdall-"),
            "transaction artifact remained: {}",
            entry.path().display()
        );
    }
}

#[test]
fn silent_install_update_and_uninstall_data_policy_work_end_to_end() {
    let sandbox = Sandbox::new();
    let install_dir = sandbox.app();
    let data_dir = sandbox.data();
    let v1 = build_payload(&sandbox, "v1", "1.0.0", b"MZ-v1", b"asar-v1");

    let installed = sandbox.installer(&install_args(&install_dir, &data_dir, &v1, "--silent"));
    assert_success(&installed);
    assert_eq!(
        fs::read(install_dir.join("Heimdall.exe")).unwrap(),
        b"MZ-v1"
    );
    assert_eq!(
        fs::read(install_dir.join("resources").join("app.asar")).unwrap(),
        b"asar-v1"
    );
    assert_eq!(
        receipt::read_receipt(&install_dir).unwrap().version,
        "1.0.0"
    );
    assert!(data_dir.join(DATA_MARKER_FILE).exists());
    assert_eq!(
        pointer::read_pointer(&sandbox.path("appdata").join("Heimdall")),
        Some(data_dir.to_string_lossy().into_owned())
    );

    fs::write(install_dir.join("user-notes.txt"), b"keep me").unwrap();
    fs::write(data_dir.join("user-config.json"), b"keep data").unwrap();
    let v2 = build_payload(&sandbox, "v2", "2.0.0", b"MZ-v2", b"asar-v2");
    let updated = sandbox.installer(&install_args(&install_dir, &data_dir, &v2, "--update"));
    assert_success(&updated);
    assert_eq!(
        fs::read(install_dir.join("Heimdall.exe")).unwrap(),
        b"MZ-v2"
    );
    assert_eq!(
        receipt::read_receipt(&install_dir).unwrap().version,
        "2.0.0"
    );
    assert_eq!(
        fs::read(install_dir.join("user-notes.txt")).unwrap(),
        b"keep me"
    );
    assert_eq!(
        fs::read(data_dir.join("user-config.json")).unwrap(),
        b"keep data"
    );

    let kept = sandbox.installer(&[
        "--uninstall",
        "--silent",
        "--no-shell-integration",
        "--install-dir",
        install_dir.to_str().unwrap(),
    ]);
    assert_success(&kept);
    assert!(!install_dir.join("Heimdall.exe").exists());
    assert!(data_dir.join("user-config.json").exists());
    assert!(data_dir.join(DATA_MARKER_FILE).exists());

    let reinstalled = sandbox.installer(&install_args(&install_dir, &data_dir, &v2, "--silent"));
    assert_success(&reinstalled);
    let deleted = sandbox.installer(&[
        "--uninstall",
        "--silent",
        "--delete-data",
        "--no-shell-integration",
        "--install-dir",
        install_dir.to_str().unwrap(),
    ]);
    assert_success(&deleted);
    assert!(!data_dir.exists());
    assert!(
        pointer::read_pointer(&sandbox.path("appdata").join("Heimdall")).is_none(),
        "custom data pointer must be cleared after delete-data uninstall"
    );
}

#[test]
fn appended_setup_cleans_payload_staging_after_install() {
    let sandbox = Sandbox::new();
    let source = sandbox.path("sources").join("appended");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("Heimdall.exe"), b"MZ-appended").unwrap();
    let payload_dir = sandbox.path("payloads").join("appended");
    let (payload_path, manifest_path) =
        payload::build_payload(&source, &payload_dir, APP_ID, "3.0.0", "0.1.0-test").unwrap();

    let setup_dir = sandbox.path("setup");
    fs::create_dir_all(&setup_dir).unwrap();
    let setup = setup_dir.join("Heimdall-Setup-test.exe");
    append_payload_to_exe(
        &fs::read(INSTALLER_BIN).unwrap(),
        &payload_path,
        &manifest_path,
        &setup,
    )
    .unwrap();

    let output = sandbox
        .command(&setup)
        .args([
            "--silent",
            "--no-launch",
            "--no-shell-integration",
            "--install-dir",
            sandbox.app().to_str().unwrap(),
            "--data-dir",
            sandbox.data().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_success(&output);
    assert_eq!(
        fs::read(sandbox.app().join("Heimdall.exe")).unwrap(),
        b"MZ-appended"
    );
    assert!(
        fs::read_dir(&setup_dir)
            .unwrap()
            .flatten()
            .all(|entry| !entry
                .file_name()
                .to_string_lossy()
                .starts_with(".heimdall-payload-")),
        "payload staging directory remained next to setup"
    );
}

#[test]
fn corrupted_update_payload_preserves_previous_install() {
    let sandbox = Sandbox::new();
    let install_dir = sandbox.app();
    let data_dir = sandbox.data();
    let v1 = build_payload(&sandbox, "v1", "1.0.0", b"MZ-v1", b"asar-v1");
    assert_success(&sandbox.installer(&install_args(&install_dir, &data_dir, &v1, "--silent")));

    let v2 = build_payload(&sandbox, "v2", "2.0.0", b"MZ-v2", b"asar-v2");
    let payload_path = v2.join("payload.bin");
    let mut bytes = fs::read(&payload_path).unwrap();
    let corrupt_at = bytes.len().saturating_sub(16);
    bytes[corrupt_at] ^= 0xFF;
    fs::write(payload_path, bytes).unwrap();

    let failed = sandbox.installer(&install_args(&install_dir, &data_dir, &v2, "--update"));
    assert_eq!(failed.status.code(), Some(exit_code::PAYLOAD_INVALID));
    assert_eq!(
        fs::read(install_dir.join("Heimdall.exe")).unwrap(),
        b"MZ-v1"
    );
    assert_eq!(
        receipt::read_receipt(&install_dir).unwrap().version,
        "1.0.0"
    );
    assert_no_transaction_artifacts(&install_dir);
}

#[test]
fn locked_update_target_rolls_back_and_reports_files_in_use() {
    let sandbox = Sandbox::new();
    let install_dir = sandbox.app();
    let data_dir = sandbox.data();
    let v1 = build_payload(&sandbox, "v1", "1.0.0", b"MZ-v1", b"asar-v1");
    assert_success(&sandbox.installer(&install_args(&install_dir, &data_dir, &v1, "--silent")));

    let locked_secondary = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(install_dir.join("resources").join("app.asar"))
        .unwrap();
    let v2 = build_payload(&sandbox, "v2", "2.0.0", b"MZ-v2", b"asar-v2");
    let failed = sandbox.installer(&install_args(&install_dir, &data_dir, &v2, "--update"));
    drop(locked_secondary);

    assert_eq!(failed.status.code(), Some(exit_code::FILES_IN_USE));
    let stderr = String::from_utf8_lossy(&failed.stderr);
    assert!(
        stderr.contains("resources/app.asar"),
        "expected stderr to name locked app.asar, got: {stderr}"
    );
    assert_eq!(
        fs::read(install_dir.join("Heimdall.exe")).unwrap(),
        b"MZ-v1"
    );
    assert_eq!(
        fs::read(install_dir.join("resources").join("app.asar")).unwrap(),
        b"asar-v1"
    );
    assert_eq!(
        receipt::read_receipt(&install_dir).unwrap().version,
        "1.0.0"
    );
    assert_no_transaction_artifacts(&install_dir);
}
