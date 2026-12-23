//! Packaging helper: builds `payload.bin` + `manifest.json` from a source
//! directory and appends them (plus a trailer) to a setup executable, so the
//! shipped `heimdall-Setup-<version>.exe` is fully self-contained.

use heimdall_installer::engine::append_payload_to_exe;
use heimdall_installer::payload;
use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() != 4 {
        eprintln!("usage: heimdall-pack <source-dir> <setup-exe> <payload-out-dir> <app-version>");
        std::process::exit(2);
    }
    let source = PathBuf::from(&args[0]);
    let setup_exe = PathBuf::from(&args[1]);
    let payload_out = PathBuf::from(&args[2]);
    let app_version = args[3].trim();
    if app_version.is_empty() {
        eprintln!("heimdall-pack: app version must not be empty");
        std::process::exit(2);
    }

    let exe_bytes =
        std::fs::read(&setup_exe).unwrap_or_else(|error| panic!("read setup exe: {error}"));
    let (payload_path, manifest_path) = payload::build_payload(
        &source,
        &payload_out,
        heimdall_installer::APP_ID,
        app_version,
        env!("CARGO_PKG_VERSION"),
    )
    .unwrap_or_else(|error| panic!("build payload: {error}"));

    append_payload_to_exe(&exe_bytes, &payload_path, &manifest_path, &setup_exe)
        .unwrap_or_else(|error| panic!("append payload: {error}"));
    println!(
        "packaged {} version {} ({} payload bytes)",
        setup_exe.display(),
        app_version,
        payload_path.metadata().map(|m| m.len()).unwrap_or(0)
    );
}
