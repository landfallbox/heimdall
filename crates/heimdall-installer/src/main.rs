//! Heimdall Windows installer/uninstaller CLI.
//!
//! Engine modules live in the library (`heimdall_installer`); this binary
//! wires the CLI contract (spec ﾧ6.6) to the engine. Interactive installs
//! host the WebView2 wizard; silent/update/uninstall modes never start it.

use heimdall_installer::cli::{self, Mode, Options};
use heimdall_installer::engine::{self, PayloadSource};
use heimdall_installer::exit_code;
use heimdall_installer::ui;
use std::path::PathBuf;

fn print_help() {
    eprintln!(
        "Heimdall installer\n\
         \n\
         Usage:\n\
           heimdall-installer                 Interactive install wizard\n\
           heimdall-installer --silent [--install-dir <p>] [--data-dir <p>] [--no-launch]\n\
           heimdall-installer --update [--no-restart]\n\
           heimdall-installer --uninstall [--silent] [--delete-data]\n\
         \n\
         Exit codes: 0 success, 2 invalid args, 3 cancelled, 10 files in use,\n\
         11 no write permission, 12 directory unavailable, 20 payload invalid,\n\
         21 install failed, 22 update failed, 30 legacy migration partial,\n\
         40 WebView2 missing."
    );
}

/// `--payload-dir` is a development/test override: it points at a directory
/// holding `payload.bin` + `manifest.json` instead of reading the payload
/// appended to the setup executable.
fn payload_dir_override(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if let Some(value) = arg.strip_prefix("--payload-dir=") {
            return Some(PathBuf::from(value));
        }
        if arg == "--payload-dir" {
            return iter.next().map(PathBuf::from);
        }
    }
    None
}

fn current_exe() -> Result<PathBuf, i32> {
    std::env::current_exe().map_err(|error| {
        eprintln!("cannot locate the setup executable: {error}");
        exit_code::INVALID_ARGUMENT
    })
}

fn plan_for(options: &Options) -> Result<engine::InstallPlan, (i32, String)> {
    let install_dir = engine::resolve_install_dir(options)?;
    let (data_dir, default_data_dir, write_pointer) = engine::resolve_data_dir(options)?;
    Ok(engine::InstallPlan {
        install_dir,
        data_dir,
        default_data_dir,
        write_pointer,
        desktop_shortcut: true,
        start_menu_shortcut: true,
        shell_integration: !options.no_shell_integration,
    })
}

fn run_engine(
    plan: engine::InstallPlan,
    payload: PayloadSource,
    update: bool,
    options: &Options,
) -> i32 {
    let exe_path = match current_exe() {
        Ok(path) => path,
        Err(code) => return code,
    };
    let context = engine::InstallContext { payload, exe_path };
    match engine::install(&plan, &context, update) {
        Ok(outcome) => {
            for warning in &outcome.warnings {
                eprintln!("warning: {warning}");
            }
            println!(
                "Heimdall {} to {} (data: {})",
                if update { "updated" } else { "installed" },
                outcome.install_dir.display(),
                outcome.data_dir.display()
            );
            // Updates relaunch by default so the app returns after the swap;
            // silent fresh installs honor --no-launch.
            let should_launch = if update {
                !options.no_restart
            } else {
                !options.no_launch
            };
            if should_launch && let Err(error) = engine::launch_app(&outcome.install_dir) {
                eprintln!("warning: {error}");
            }
            exit_code::SUCCESS
        }
        Err((code, message)) => {
            eprintln!("error: {message}");
            // A failed update was rolled back; bring the previous version back
            // so the user is not left without a running app.
            if update
                && !options.no_restart
                && let Err(error) = engine::launch_app(&plan.install_dir)
            {
                eprintln!("warning: could not restart the previous version: {error}");
            }
            code
        }
    }
}

fn run_uninstall(options: &Options) -> i32 {
    let install_dir = match options
        .install_dir
        .as_deref()
        .map(PathBuf::from)
        .or_else(|| {
            engine::detect_existing_install(&heimdall_installer::legacy::detect_legacy_install())
        })
        .or_else(|| {
            // The uninstaller lives inside the install directory.
            std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(PathBuf::from))
        }) {
        Some(dir) => dir,
        None => {
            eprintln!("cannot determine the install directory");
            return exit_code::INVALID_ARGUMENT;
        }
    };
    let uninstall_result = if options.no_shell_integration {
        engine::uninstall_without_shell(&install_dir, options.delete_data)
    } else {
        engine::uninstall(&install_dir, options.delete_data)
    };
    match uninstall_result {
        Ok(outcome) => {
            for warning in &outcome.warnings {
                eprintln!("warning: {warning}");
            }
            if !outcome.unknown_data_entries.is_empty() {
                println!(
                    "kept unrecognized data entries in {}: {}",
                    outcome.data_dir.display(),
                    outcome.unknown_data_entries.join(", ")
                );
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
            exit_code::SUCCESS
        }
        Err((code, message)) => {
            eprintln!("error: {message}");
            code
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        print_help();
        return;
    }
    let parsed = match cli::parse(&args) {
        Ok(parsed) => parsed,
        Err(code) => {
            print_help();
            std::process::exit(code);
        }
    };
    if let Some(warning) = parsed.warning {
        eprintln!("warning: {warning}");
    }
    let options = parsed.options;

    let log = heimdall_installer::log::init(match options.mode {
        Mode::Update => "update",
        Mode::Uninstall => "uninstall",
        Mode::Silent => "silent-install",
        Mode::Interactive => "wizard",
    });
    eprintln!("installer log: {}", log.path().display());

    let payload = match payload_dir_override(&args) {
        Some(dir) => PayloadSource::Directory(dir),
        None => PayloadSource::AppendedToSelf,
    };

    let code = if options.mode == Mode::Uninstall {
        run_uninstall(&options)
    } else if options.requires_webview() {
        // Interactive install: the WebView2 wizard drives the same engine.
        match plan_for(&options) {
            Ok(plan) => ui::run_wizard(plan, payload),
            Err((code, message)) => {
                eprintln!("error: {message}");
                code
            }
        }
    } else {
        let update = options.mode == Mode::Update;
        match plan_for(&options) {
            Ok(plan) => run_engine(plan, payload, update, &options),
            Err((code, message)) => {
                eprintln!("error: {message}");
                code
            }
        }
    };
    std::process::exit(code);
}
