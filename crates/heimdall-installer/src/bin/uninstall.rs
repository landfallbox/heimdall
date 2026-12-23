//! Heimdall uninstaller: a tiny binary copied into the install directory
//! that removes program files (per receipt) and optionally user data.
//!
//! Registered as `Uninstall Heimdall.exe` next to the app (compatibility with
//! the old NSIS uninstaller path).

use heimdall_installer::cli;
use heimdall_installer::engine;
use heimdall_installer::exit_code;
use heimdall_installer::legacy;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let delete_data = args.iter().any(|arg| arg == "--delete-data");
    let silent = args.iter().any(|arg| arg == "--silent");
    if !silent && args.is_empty() {
        // Interactive uninstall without a wizard: default to keeping data.
        eprintln!("This uninstaller removes Heimdall program files.");
        eprintln!("Use `--delete-data` to also remove user data.");
    }
    let parsed = cli::parse(&args); // accept the same flag vocabulary
    let no_shell_integration = parsed
        .as_ref()
        .map(|parsed| parsed.options.no_shell_integration)
        .unwrap_or(false);
    heimdall_installer::log::init("uninstall");

    // The uninstaller lives in the install directory; resolve it from self.
    let install_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.to_path_buf()))
        .unwrap_or_else(|| {
            engine::detect_existing_install(&legacy::detect_legacy_install())
                .unwrap_or_else(|| std::path::PathBuf::from("."))
        });

    let uninstall_result = if no_shell_integration {
        engine::uninstall_without_shell(&install_dir, delete_data)
    } else {
        engine::uninstall(&install_dir, delete_data)
    };
    match uninstall_result {
        Ok(outcome) => {
            for warning in &outcome.warnings {
                eprintln!("warning: {warning}");
            }
            println!(
                "removed {} program file(s); user data {}",
                outcome.removed_files,
                if outcome.data_removed {
                    "deleted"
                } else {
                    "kept"
                }
            );
            std::process::exit(exit_code::SUCCESS);
        }
        Err((code, message)) => {
            eprintln!("error: {message}");
            std::process::exit(code);
        }
    }
}
