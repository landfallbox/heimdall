use crate::cli::Options;
use crate::exit_code;
use crate::legacy::{self, LegacyInstall};
use crate::manifest::{self, Manifest};
use crate::payload;
use crate::pointer;
use crate::processes;
use crate::receipt::{self, InstallReceipt, ReceiptFile};
use crate::safety::{self, DataRemovalDecision};
use crate::shortcuts;
use crate::transaction::Transaction;
use crate::workspace;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const APP_ID: &str = "local.heimdall";
/// Executable the transaction probes for lock before replacing it.
pub const MAIN_EXECUTABLE: &str = "Heimdall.exe";
/// Core files probed for sharing locks before backing up or replacing any file.
/// Electron's `resources/app.asar`, DLLs, and Chromium PAKs can stay locked
/// even when renaming `Heimdall.exe` alone would succeed.
pub const LOCK_PROBE_FILES: &[&str] = &[
    MAIN_EXECUTABLE,
    "resources/app.asar",
    "resources/bin/heimdall-router.exe",
    "resources/bin/heimdall-native.exe",
    "ffmpeg.dll",
    "d3dcompiler_47.dll",
    "libEGL.dll",
    "libGLESv2.dll",
    "resources.pak",
    "chrome_100_percent.pak",
    "chrome_200_percent.pak",
    "icudtl.dat",
    "v8_context_snapshot.bin",
];

fn normalize_probe_path(path: &str) -> String {
    path.replace('\\', "/")
}

/// Builds the deduplicated list of files to probe for locks before committing:
/// the well-known core files plus every binary/archive/pak/dat/bin entry from
/// the manifest.
pub fn collect_lock_probe_targets(manifest: &Manifest) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut targets = Vec::new();
    let mut push_unique = |rel: &str| {
        let normalized = normalize_probe_path(rel);
        let key = normalized.to_lowercase();
        if seen.insert(key) {
            targets.push(normalized);
        }
    };
    for &rel in LOCK_PROBE_FILES {
        push_unique(rel);
    }
    for entry in &manifest.files {
        let lower = entry.path.to_lowercase();
        if [".exe", ".dll", ".asar", ".pak", ".dat", ".bin"]
            .iter()
            .any(|ext| lower.ends_with(ext))
        {
            push_unique(&entry.path);
        }
    }
    targets
}

fn format_files_in_use_message(locked: &[String]) -> String {
    const MAX_SHOWN: usize = 3;
    let shown = locked
        .iter()
        .take(MAX_SHOWN)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    let suffix = if locked.len() > MAX_SHOWN {
        format!(" and {} more", locked.len() - MAX_SHOWN)
    } else {
        String::new()
    };
    format!("Heimdall is still running ({shown}{suffix} in use). Close it and try again.")
}

fn format_remaining_pids_message(pids: &[u32]) -> String {
    let list = pids
        .iter()
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    format!("Heimdall is still running (PIDs: {list}). Close it and try again.")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PayloadSource {
    /// Directory holding `payload.bin` + `manifest.json` (dev/test builds).
    Directory(PathBuf),
    /// Payload appended to the setup executable itself (shipping builds).
    AppendedToSelf,
}

impl PayloadSource {
    /// Reads only the manifest metadata without extracting `payload.bin` to
    /// disk, so the wizard can show the real app version immediately.
    pub fn read_manifest(&self, exe_path: &Path) -> Result<Manifest, String> {
        match self {
            PayloadSource::Directory(dir) => manifest::load(&dir.join(manifest::MANIFEST_FILE)),
            PayloadSource::AppendedToSelf => read_appended_manifest(exe_path),
        }
    }

    pub fn locate(&self, exe_path: &Path) -> Result<(PathBuf, Manifest), String> {
        match self {
            PayloadSource::Directory(dir) => {
                let manifest_path = dir.join(manifest::MANIFEST_FILE);
                let manifest = manifest::load(&manifest_path)?;
                Ok((dir.join("payload.bin"), manifest))
            }
            PayloadSource::AppendedToSelf => {
                let (payload_path, manifest_path) = match read_appended_payload(exe_path) {
                    Ok(found) => found,
                    Err(error) => {
                        cleanup_payload_staging(exe_path);
                        return Err(error);
                    }
                };
                let manifest = match manifest::load(&manifest_path) {
                    Ok(manifest) => manifest,
                    Err(error) => {
                        cleanup_payload_staging(exe_path);
                        return Err(error);
                    }
                };
                Ok((payload_path, manifest))
            }
        }
    }
}

const TRAILER_MAGIC: &[u8; 8] = b"HEIMDPAY";
const TRAILER_SIZE: usize = 8 + 8 * 4;
/// Authenticode signing appends a certificate table after our trailer, so the
/// trailer is searched for in a bounded window at the end of the setup exe.
const TRAILER_SEARCH_WINDOW: u64 = 4 * 1024 * 1024;

struct AppendedPayloadLayout {
    manifest_offset: u64,
    manifest_len: u64,
    payload_offset: u64,
    payload_len: u64,
}

fn parse_trailer(candidate: &[u8], trailer_offset: u64) -> Option<AppendedPayloadLayout> {
    if candidate.len() < TRAILER_SIZE || &candidate[..8] != TRAILER_MAGIC {
        return None;
    }
    let read_u64 = |at: usize| u64::from_le_bytes(candidate[at..at + 8].try_into().unwrap());
    let layout = AppendedPayloadLayout {
        manifest_offset: read_u64(8),
        manifest_len: read_u64(16),
        payload_offset: read_u64(24),
        payload_len: read_u64(32),
    };
    let manifest_end = layout.manifest_offset.checked_add(layout.manifest_len)?;
    let payload_end = layout.payload_offset.checked_add(layout.payload_len)?;
    (layout.manifest_len > 0
        && layout.payload_len > 0
        && manifest_end <= layout.payload_offset
        && payload_end <= trailer_offset)
        .then_some(layout)
}

fn find_trailer(buffer: &[u8], base_offset: u64) -> Option<AppendedPayloadLayout> {
    if buffer.len() < TRAILER_SIZE {
        return None;
    }
    for start in (0..=buffer.len() - TRAILER_SIZE).rev() {
        if buffer[start..].starts_with(TRAILER_MAGIC) {
            let trailer_offset = base_offset + start as u64;
            if let Some(layout) =
                parse_trailer(&buffer[start..start + TRAILER_SIZE], trailer_offset)
            {
                return Some(layout);
            }
        }
    }
    None
}

fn find_appended_layout(exe_path: &Path) -> Result<AppendedPayloadLayout, String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = fs::File::open(exe_path).map_err(|error| format!("open setup exe: {error}"))?;
    let file_len = file.metadata().map_err(|error| error.to_string())?.len();
    if file_len < TRAILER_SIZE as u64 {
        return Err("setup exe too small for payload trailer".into());
    }
    let window_len = file_len.min(TRAILER_SEARCH_WINDOW) as usize;
    let window_start = file_len - window_len as u64;
    file.seek(SeekFrom::Start(window_start))
        .map_err(|error| error.to_string())?;
    let mut window = vec![0u8; window_len];
    file.read_exact(&mut window)
        .map_err(|error| format!("read payload trailer: {error}"))?;
    find_trailer(&window, window_start)
        .ok_or_else(|| "setup exe has no embedded payload trailer".into())
}

fn read_appended_manifest(exe_path: &Path) -> Result<Manifest, String> {
    use std::io::{Read, Seek, SeekFrom};

    let layout = find_appended_layout(exe_path)?;
    let mut file = fs::File::open(exe_path).map_err(|error| format!("open setup exe: {error}"))?;
    file.seek(SeekFrom::Start(layout.manifest_offset))
        .map_err(|error| error.to_string())?;
    let mut bytes = vec![0u8; layout.manifest_len as usize];
    file.read_exact(&mut bytes)
        .map_err(|error| format!("read embedded manifest: {error}"))?;
    serde_json::from_slice(&bytes).map_err(|error| format!("manifest parse failed: {error}"))
}

/// Reads `<manifest><payload><trailer>` appended to the setup exe.
/// Trailer layout: magic(8) | manifest_offset(u64) | manifest_len(u64) |
/// payload_offset(u64) | payload_len(u64) — all little-endian, fixed 40 bytes.
fn read_appended_payload(exe_path: &Path) -> Result<(PathBuf, PathBuf), String> {
    let layout = find_appended_layout(exe_path)?;
    let AppendedPayloadLayout {
        manifest_offset,
        manifest_len,
        payload_offset,
        payload_len,
    } = layout;

    let staging = exe_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!(".heimdall-payload-{}", std::process::id()));
    fs::create_dir_all(&staging).map_err(|error| format!("create payload staging: {error}"))?;

    let manifest_path = staging.join(manifest::MANIFEST_FILE);
    copy_slice(exe_path, manifest_offset, manifest_len, &manifest_path)?;
    let payload_path = staging.join("payload.bin");
    copy_slice(exe_path, payload_offset, payload_len, &payload_path)?;
    Ok((payload_path, manifest_path))
}

/// Starts the installed app detached from the installer process.
pub fn launch_app(install_dir: &Path) -> Result<(), String> {
    let exe = install_dir.join(MAIN_EXECUTABLE);
    if !exe.is_file() {
        return Err(format!("{} was not found", exe.display()));
    }
    let mut command = std::process::Command::new(&exe);
    command.current_dir(install_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("failed to start {}: {error}", exe.display()))
}

/// Removes the `.heimdall-payload-<pid>` staging directory created when the
/// payload is extracted from the setup executable. Best-effort: a stale file
/// only wastes disk space in the setup directory.
pub fn cleanup_payload_staging(exe_path: &Path) {
    let staging = exe_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!(".heimdall-payload-{}", std::process::id()));
    let _ = fs::remove_dir_all(staging);
}

fn copy_slice(source: &Path, offset: u64, len: u64, target: &Path) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut input = fs::File::open(source).map_err(|error| error.to_string())?;
    input
        .seek(SeekFrom::Start(offset))
        .map_err(|error| error.to_string())?;
    let mut remaining = len;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut output = fs::File::create(target).map_err(|error| error.to_string())?;
    while remaining > 0 {
        let chunk = buffer.len().min(remaining as usize);
        input
            .read_exact(&mut buffer[..chunk])
            .map_err(|error| format!("read payload slice: {error}"))?;
        output
            .write_all(&buffer[..chunk])
            .map_err(|error| format!("write payload slice: {error}"))?;
        remaining -= chunk as u64;
    }
    Ok(())
}

/// Writes `<payload><manifest><trailer>` after `exe_bytes` — used by the
/// packaging script and by tests to build a self-extracting setup.
pub fn append_payload_to_exe(
    exe_bytes: &[u8],
    payload_path: &Path,
    manifest_path: &Path,
    out: &Path,
) -> Result<(), String> {
    use std::io::Write;
    let payload = fs::read(payload_path).map_err(|error| error.to_string())?;
    let manifest = fs::read(manifest_path).map_err(|error| error.to_string())?;
    let manifest_offset = exe_bytes.len() as u64;
    let payload_offset = manifest_offset + manifest.len() as u64;
    let mut file = fs::File::create(out).map_err(|error| error.to_string())?;
    file.write_all(exe_bytes)
        .and_then(|()| file.write_all(&manifest))
        .and_then(|()| file.write_all(&payload))
        .map_err(|error| format!("write setup exe: {error}"))?;
    let mut trailer = Vec::with_capacity(TRAILER_SIZE);
    trailer.extend_from_slice(TRAILER_MAGIC);
    trailer.extend_from_slice(&manifest_offset.to_le_bytes());
    trailer.extend_from_slice(&(manifest.len() as u64).to_le_bytes());
    trailer.extend_from_slice(&payload_offset.to_le_bytes());
    trailer.extend_from_slice(&(payload.len() as u64).to_le_bytes());
    file.write_all(&trailer)
        .map_err(|error| format!("write trailer: {error}"))?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallPlan {
    pub install_dir: PathBuf,
    /// Effective data directory (pointer target, or platform default).
    pub data_dir: PathBuf,
    /// Platform default data directory (pointer file location).
    pub default_data_dir: PathBuf,
    /// Whether the pointer file must be rewritten for this install.
    pub write_pointer: bool,
    pub desktop_shortcut: bool,
    pub start_menu_shortcut: bool,
    /// Write the shell uninstall entry and shortcuts. Enabled by the CLI and
    /// wizard; engine tests disable it so they never touch the real shell.
    pub shell_integration: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallOutcome {
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    pub migrated_data: bool,
    pub warnings: Vec<String>,
}

fn existing_install_dir() -> Option<PathBuf> {
    legacy::detect_current_install_dir()
        .or_else(|| detect_existing_install(&legacy::detect_legacy_install()))
}

/// Pure helper so tests can inject a legacy-install detection result without
/// touching the real registry.
pub fn detect_existing_install(detected: &LegacyInstall) -> Option<PathBuf> {
    match detected {
        LegacyInstall::Inno { install_dir } | LegacyInstall::Nsis { install_dir } => {
            let path = PathBuf::from(install_dir);
            path.exists().then_some(path)
        }
        LegacyInstall::None => None,
    }
}

/// Resolves the install directory: explicit option > existing install (current
/// receipt key, then legacy Inno/NSIS) > default `%LOCALAPPDATA%\Programs\Heimdall`.
pub fn resolve_install_dir(options: &Options) -> Result<PathBuf, (i32, String)> {
    resolve_install_dir_with_current(
        options,
        legacy::detect_current_install_dir(),
        &legacy::detect_legacy_install(),
    )
}

pub fn resolve_install_dir_with(
    options: &Options,
    detected: &LegacyInstall,
) -> Result<PathBuf, (i32, String)> {
    resolve_install_dir_with_current(options, None, detected)
}

pub fn resolve_install_dir_with_current(
    options: &Options,
    current: Option<PathBuf>,
    detected: &LegacyInstall,
) -> Result<PathBuf, (i32, String)> {
    let requested = options
        .install_dir
        .as_deref()
        .map(PathBuf::from)
        .or_else(|| current.filter(|path| path.exists()))
        .or_else(|| detect_existing_install(detected))
        .unwrap_or_else(default_install_dir);
    workspace::validate_absolute_path(&requested, "install")?;
    Ok(requested)
}

pub fn default_install_dir() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = std::env::var("USERPROFILE").unwrap_or_default();
            PathBuf::from(home).join("AppData").join("Local")
        });
    local_appdata.join("Programs").join("Heimdall")
}

/// Resolves the effective data directory: explicit option > existing pointer >
/// platform default. Returns whether the pointer must be written.
pub fn resolve_data_dir(options: &Options) -> Result<(PathBuf, PathBuf, bool), (i32, String)> {
    resolve_data_dir_with(options, &pointer::default_data_dir())
}

pub fn resolve_data_dir_with(
    options: &Options,
    default_dir: &Path,
) -> Result<(PathBuf, PathBuf, bool), (i32, String)> {
    let default_dir = default_dir.to_path_buf();
    if let Some(dir) = options.data_dir.as_deref() {
        let path = PathBuf::from(dir);
        workspace::validate_absolute_path(&path, "data")?;
        let same = workspace::is_path_within(&path, &default_dir)
            && workspace::is_path_within(&default_dir, &path);
        return Ok((path, default_dir, !same));
    }
    match pointer::read_pointer(&default_dir) {
        Some(target) => {
            let path = PathBuf::from(target);
            if workspace::validate_absolute_path(&path, "data").is_ok() {
                return Ok((path, default_dir, false));
            }
            // Invalid stored pointer: fall back to the default but keep the
            // pointer file untouched (the app reports it to the user).
            Ok((default_dir.clone(), default_dir, false))
        }
        None => Ok((default_dir.clone(), default_dir, false)),
    }
}

fn validate_plan(plan: &InstallPlan) -> Result<(), (i32, String)> {
    workspace::validate_absolute_path(&plan.install_dir, "install")?;
    workspace::validate_absolute_path(&plan.data_dir, "data")?;
    workspace::ensure_not_nested(&plan.install_dir, &plan.data_dir, "install/data")?;
    workspace::ensure_usable(&plan.install_dir, "install")?;
    workspace::ensure_usable(&plan.data_dir, "data")?;
    Ok(())
}

/// Returns the previous effective data directory before applying a new choice:
/// existing valid pointer target if present, otherwise `default_data_dir`.
pub fn previous_data_dir(default_data_dir: &Path) -> PathBuf {
    pointer::read_pointer(default_data_dir)
        .map(PathBuf::from)
        .filter(|path| workspace::validate_absolute_path(path, "data").is_ok())
        .unwrap_or_else(|| default_data_dir.to_path_buf())
}

/// Copies existing user data into a new data directory. Never overwrites
/// existing files in the destination; skips runtime artifacts.
pub fn migrate_data(from: &Path, to: &Path) -> Result<usize, String> {
    if from == to || !from.exists() {
        return Ok(0);
    }
    if workspace::is_path_within(from, to) || workspace::is_path_within(to, from) {
        return Err(format!(
            "data directories must not contain each other: {} / {}",
            from.display(),
            to.display()
        ));
    }
    let mut copied = 0usize;
    copy_data_tree(from, to, &mut copied)?;
    Ok(copied)
}

fn copy_data_tree(from: &Path, to: &Path, copied: &mut usize) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|error| format!("mkdir {}: {error}", to.display()))?;
    let entries =
        fs::read_dir(from).map_err(|error| format!("read {}: {error}", from.display()))?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if crate::skip_entries::is_migration_skip_entry(&name) {
            continue;
        }
        let source = entry.path();
        let target = to.join(&name);
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        if file_type.is_dir() {
            copy_data_tree(&source, &target, copied)?;
        } else if !target.exists() {
            fs::copy(&source, &target)
                .map_err(|error| format!("copy {}: {error}", source.display()))?;
            *copied += 1;
        }
    }
    Ok(())
}

pub struct InstallContext {
    pub payload: PayloadSource,
    pub exe_path: PathBuf,
}

/// Runs a full install/update: validate, migrate legacy installs, extract the
/// payload into staging, commit with backups, then record receipt/pointer.
pub fn install(
    plan: &InstallPlan,
    context: &InstallContext,
    update: bool,
) -> Result<InstallOutcome, (i32, String)> {
    crate::log::event(
        "info",
        "install.start",
        serde_json::json!({
            "update": update,
            "installDir": plan.install_dir.display().to_string(),
            "dataDir": plan.data_dir.display().to_string(),
            "writePointer": plan.write_pointer,
            "shellIntegration": plan.shell_integration,
        }),
    );
    let result = install_inner(plan, context, update);
    match &result {
        Ok(outcome) => crate::log::event(
            "info",
            "install.completed",
            serde_json::json!({
                "installDir": outcome.install_dir.display().to_string(),
                "dataDir": outcome.data_dir.display().to_string(),
                "migratedData": outcome.migrated_data,
                "warnings": outcome.warnings,
            }),
        ),
        Err((code, message)) => crate::log::event(
            "error",
            "install.failed",
            serde_json::json!({ "code": code, "message": message }),
        ),
    }
    result
}

fn install_inner(
    plan: &InstallPlan,
    context: &InstallContext,
    update: bool,
) -> Result<InstallOutcome, (i32, String)> {
    validate_plan(plan)?;

    let mut warnings: Vec<String> = Vec::new();
    let mut migrated_data = false;

    let inno_detected = plan.shell_integration && legacy::inno_install_exists();
    // One-time legacy NSIS cleanup: skipped when an Inno install owns the path
    // and never runs when shell integration is disabled (sandboxed tests).
    if plan.shell_integration && !inno_detected {
        if let Err(error) = legacy::cleanup_nsis_artifacts() {
            warnings.push(format!("legacy NSIS cleanup incomplete: {error}"));
        }
        let nsis_dir = existing_install_dir()
            .filter(|path| path == &legacy::default_nsis_install_dir())
            .unwrap_or_else(legacy::default_nsis_install_dir);
        if nsis_dir.exists() {
            match legacy::run_nsis_uninstaller(&nsis_dir) {
                Ok(true) => {}
                Ok(false) => warnings.push(
                    "the previous Heimdall version could not be fully uninstalled; some old files may remain"
                        .to_owned(),
                ),
                Err(error) => warnings.push(format!("old uninstaller failed: {error}")),
            }
        }
    }

    let (payload_path, manifest) = context
        .payload
        .locate(&context.exe_path)
        .map_err(|error| (exit_code::PAYLOAD_INVALID, error))?;

    // Move existing data from the previous effective directory (pointer target
    // when one already exists, otherwise the default directory).
    let old_data_dir = previous_data_dir(&plan.default_data_dir);
    if plan.write_pointer && old_data_dir.exists() && old_data_dir != plan.data_dir {
        match migrate_data(&old_data_dir, &plan.data_dir) {
            Ok(count) if count > 0 => migrated_data = true,
            Ok(_) => {}
            Err(error) => {
                return Err((
                    exit_code::INSTALL_FAILED,
                    format!(
                        "copying the existing Heimdall data to the new directory failed: {error}. \
                         The data directory was not changed; your data remains in its original location."
                    ),
                ));
            }
        }
    }

    let mut transaction = Transaction::begin(&plan.install_dir)
        .map_err(|error| (exit_code::INSTALL_FAILED, error))?;

    // Extract into staging, verifying every frame against the manifest.
    let staging = transaction.staging().to_path_buf();
    let extraction = payload::extract_payload(&payload_path, &manifest, &staging);
    // The payload file has been fully read; drop the temporary staging copy
    // even when extraction reported problems.
    cleanup_payload_staging(&context.exe_path);
    if let Err(problems) = extraction {
        transaction.discard();
        return Err((exit_code::PAYLOAD_INVALID, problems.join("; ")));
    }

    // Close any running Heimdall processes inside the install dir before
    // probing locks and swapping binaries. Never proceed while target PIDs remain.
    let close_report =
        processes::request_close_and_wait(&plan.install_dir, Duration::from_secs(10));
    warnings.extend(close_report.warnings);
    if !close_report.remaining_pids.is_empty() {
        transaction.discard();
        return Err((
            exit_code::FILES_IN_USE,
            format_remaining_pids_message(&close_report.remaining_pids),
        ));
    }

    // Probe the main executable, app.asar, and key DLL/PAK files before running
    // the legacy uninstaller or backing up anything so sharing violations fail
    // cleanly with FILES_IN_USE instead of mid-commit OS error 32.
    let probe_targets = collect_lock_probe_targets(&manifest);
    let probe_refs: Vec<&str> = probe_targets.iter().map(String::as_str).collect();
    if let Err(locked) = transaction.wait_for_targets_unlocked(&probe_refs, Duration::from_secs(10))
    {
        transaction.discard();
        return Err((
            exit_code::FILES_IN_USE,
            format_files_in_use_message(&locked),
        ));
    }

    // Only run the old Inno uninstaller after the new payload is verified and
    // processes are stopped, so a bad payload never destroys the old install.
    if inno_detected {
        match legacy::run_inno_uninstaller() {
            Ok(true) => {}
            Ok(false) => warnings.push(
                "the previous Inno Heimdall installation could not be fully uninstalled; some old files may remain"
                    .to_owned(),
            ),
            Err(error) => warnings.push(format!("old Inno uninstaller failed: {error}")),
        }
        if let Err(error) = legacy::cleanup_inno_artifacts() {
            warnings.push(format!("legacy Inno cleanup incomplete: {error}"));
        }
    }

    let mut installed: Vec<String> = Vec::new();
    for entry in &manifest.files {
        if let Err(error) = transaction.commit_file(&entry.path) {
            let rollback = transaction.rollback(&installed);
            let detail = match rollback {
                Ok(()) => error,
                Err(rollback_error) => format!("{error}; rollback also failed: {rollback_error}"),
            };
            let code = if update {
                exit_code::UPDATE_FAILED
            } else {
                exit_code::INSTALL_FAILED
            };
            return Err((code, detail));
        }
        installed.push(entry.path.clone());
    }

    // Receipt + data marker + pointer, all after the files are in place.
    let receipt = build_receipt(&manifest, plan);
    if let Err(error) = receipt::write_receipt(&plan.install_dir, &receipt) {
        warnings.push(error);
    }
    if plan.shell_integration {
        if let Err(error) =
            shortcuts::write_uninstall_registry_entry(&plan.install_dir, &receipt, plan)
        {
            warnings.push(error);
        }
        if let Err(error) = shortcuts::write_shortcuts(plan, &plan.install_dir) {
            warnings.push(error);
        }
    }
    if let Err(error) = receipt::ensure_data_marker(&plan.data_dir) {
        return Err((exit_code::INSTALL_FAILED, error));
    }
    if plan.write_pointer
        && let Err(error) = pointer::write_pointer(
            &plan.default_data_dir,
            Some(&plan.data_dir.to_string_lossy()),
        )
    {
        warnings.push(error);
    }

    transaction.commit();
    Ok(InstallOutcome {
        install_dir: plan.install_dir.clone(),
        data_dir: plan.data_dir.clone(),
        migrated_data,
        warnings,
    })
}

fn build_receipt(manifest: &Manifest, plan: &InstallPlan) -> InstallReceipt {
    InstallReceipt {
        app_id: APP_ID.to_owned(),
        version: manifest.version.clone(),
        install_dir: plan.install_dir.to_string_lossy().into_owned(),
        installed_at: receipt::now_iso(),
        installer_version: manifest.installer_version.clone(),
        files: manifest
            .files
            .iter()
            .map(|entry| ReceiptFile {
                path: entry.path.clone(),
                size: entry.size,
                sha256: entry.sha256.clone(),
            })
            .collect(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UninstallOutcome {
    pub removed_files: usize,
    pub data_removed: bool,
    pub data_dir: PathBuf,
    pub unknown_data_entries: Vec<String>,
    pub warnings: Vec<String>,
}

/// Removes the installed program files (per receipt, falling back to a
/// best-effort walk) and optionally the user data.
pub fn uninstall(install_dir: &Path, delete_data: bool) -> Result<UninstallOutcome, (i32, String)> {
    uninstall_impl(install_dir, delete_data, true)
}

/// Uninstall without touching the shell (registry entry, shortcuts).
pub fn uninstall_without_shell(
    install_dir: &Path,
    delete_data: bool,
) -> Result<UninstallOutcome, (i32, String)> {
    uninstall_impl(install_dir, delete_data, false)
}

fn uninstall_impl(
    install_dir: &Path,
    delete_data: bool,
    shell_integration: bool,
) -> Result<UninstallOutcome, (i32, String)> {
    crate::log::event(
        "info",
        "uninstall.start",
        serde_json::json!({
            "installDir": install_dir.display().to_string(),
            "deleteData": delete_data,
        }),
    );
    let close_report = processes::request_close_and_wait(install_dir, Duration::from_secs(10));
    if !close_report.remaining_pids.is_empty() {
        let message = format_remaining_pids_message(&close_report.remaining_pids);
        crate::log::event(
            "error",
            "uninstall.failed",
            serde_json::json!({ "code": exit_code::FILES_IN_USE, "message": message }),
        );
        return Err((exit_code::FILES_IN_USE, message));
    }
    let mut outcome = match uninstall_with(install_dir, delete_data, &pointer::default_data_dir()) {
        Ok(outcome) => outcome,
        Err((code, message)) => {
            crate::log::event(
                "error",
                "uninstall.failed",
                serde_json::json!({ "code": code, "message": message }),
            );
            return Err((code, message));
        }
    };
    outcome.warnings.extend(close_report.warnings);
    // Shell integration is removed only by the real uninstall entry point so
    // engine tests never touch the user's registry or shortcuts.
    if shell_integration {
        if let Err(error) = shortcuts::remove_uninstall_registry_entry(install_dir) {
            outcome.warnings.push(error);
        }
        if let Err(error) = shortcuts::remove_shortcuts(install_dir) {
            outcome.warnings.push(error);
        }
    }
    crate::log::event(
        "info",
        "uninstall.completed",
        serde_json::json!({
            "removedFiles": outcome.removed_files,
            "dataRemoved": outcome.data_removed,
            "warnings": outcome.warnings,
        }),
    );
    Ok(outcome)
}

pub fn uninstall_with(
    install_dir: &Path,
    delete_data: bool,
    default_data_dir: &Path,
) -> Result<UninstallOutcome, (i32, String)> {
    let mut warnings: Vec<String> = Vec::new();
    let mut removed_files = 0usize;

    let default_data_dir = default_data_dir.to_path_buf();
    let data_dir = pointer::read_pointer(&default_data_dir)
        .map(PathBuf::from)
        .filter(|path| workspace::validate_absolute_path(path, "data").is_ok())
        .unwrap_or_else(|| default_data_dir.clone());

    // Remove program files listed in the receipt; unknown leftovers stay.
    match receipt::read_receipt(install_dir) {
        Some(receipt) => {
            for file in &receipt.files {
                let path = install_dir.join(&file.path);
                match fs::remove_file(&path) {
                    Ok(()) => removed_files += 1,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => warnings.push(format!("{}: {error}", path.display())),
                }
            }
            let _ = fs::remove_file(install_dir.join(crate::INSTALL_RECEIPT_FILE));
        }
        None => {
            // No receipt: remove only well-known program files.
            for name in ["Heimdall.exe", "uninstall.exe"] {
                let path = install_dir.join(name);
                if path.exists() && fs::remove_file(&path).is_ok() {
                    removed_files += 1;
                }
            }
        }
    }

    let decision = safety::plan_data_removal(&data_dir, Some(install_dir), delete_data);
    let data_removed = matches!(decision, DataRemovalDecision::DeleteWholeDirectory)
        || matches!(&decision, DataRemovalDecision::DeleteOwned(owned, _) if !owned.is_empty());
    // Report what would be preserved even when deletion was not requested, so
    // the UI can warn before a destructive uninstall.
    let unknown_data_entries = match &decision {
        DataRemovalDecision::DeleteOwned(_, unknown) => unknown.clone(),
        _ if data_dir.exists() => receipt::plan_data_removal(&data_dir).1,
        _ => Vec::new(),
    };
    for failure in safety::execute_data_removal(&decision, &data_dir) {
        warnings.push(failure);
    }

    // The pointer only moves when the app data itself was removed.
    if delete_data && data_removed {
        let _ = pointer::write_pointer(&default_data_dir, None);
    }
    Ok(UninstallOutcome {
        removed_files,
        data_removed,
        data_dir,
        unknown_data_entries,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn plan_for(install_dir: &Path, data_dir: &Path, default_data_dir: &Path) -> InstallPlan {
        InstallPlan {
            install_dir: install_dir.to_path_buf(),
            data_dir: data_dir.to_path_buf(),
            default_data_dir: default_data_dir.to_path_buf(),
            write_pointer: false,
            desktop_shortcut: false,
            start_menu_shortcut: false,
            shell_integration: false,
        }
    }

    fn build_context(dir: &Path) -> InstallContext {
        let source = dir.join("source");
        fs::create_dir_all(source.join("resources")).unwrap();
        fs::write(source.join(MAIN_EXECUTABLE), b"MZ new binary").unwrap();
        fs::write(source.join("resources").join("app.asar"), b"asar").unwrap();
        let payload_out = dir.join("payload");
        let (payload_path, manifest_path) =
            payload::build_payload(&source, &payload_out, APP_ID, "9.9.9", "0.1.0-test").unwrap();
        assert!(payload_path.exists());
        assert!(manifest_path.exists());
        InstallContext {
            payload: PayloadSource::Directory(payload_out),
            exe_path: dir.join("setup.exe"),
        }
    }

    #[test]
    fn fresh_install_extracts_files_and_writes_receipt() {
        let root = tempfile::tempdir().unwrap();
        let install_dir = root.path().join("app");
        let data_dir = root.path().join("data");
        let default_dir = root.path().join("default-data");
        fs::create_dir_all(&default_dir).unwrap();
        let context = build_context(root.path());
        let plan = plan_for(&install_dir, &data_dir, &default_dir);

        let outcome = install(&plan, &context, false).unwrap();
        assert_eq!(outcome.install_dir, install_dir);
        assert_eq!(outcome.data_dir, data_dir);
        assert!(!outcome.migrated_data);
        assert_eq!(
            fs::read(install_dir.join(MAIN_EXECUTABLE)).unwrap(),
            b"MZ new binary"
        );
        assert!(install_dir.join("resources").join("app.asar").exists());
        let receipt = receipt::read_receipt(&install_dir).expect("receipt written");
        assert_eq!(receipt.version, "9.9.9");
        assert_eq!(receipt.files.len(), 2);
        assert!(receipt::read_data_marker(&data_dir).is_some());
        assert_eq!(outcome.warnings, Vec::<String>::new());
    }

    #[test]
    fn update_replaces_existing_files_and_keeps_extra_files() {
        let root = tempfile::tempdir().unwrap();
        let install_dir = root.path().join("app");
        let data_dir = root.path().join("data");
        let default_dir = root.path().join("default-data");
        fs::create_dir_all(&install_dir).unwrap();
        fs::write(install_dir.join(MAIN_EXECUTABLE), b"old binary").unwrap();
        fs::write(install_dir.join("user-notes.txt"), b"keep me").unwrap();
        let context = build_context(root.path());
        let plan = plan_for(&install_dir, &data_dir, &default_dir);

        let _outcome = install(&plan, &context, true).unwrap();
        assert_eq!(
            fs::read(install_dir.join(MAIN_EXECUTABLE)).unwrap(),
            b"MZ new binary"
        );
        assert_eq!(
            fs::read(install_dir.join("user-notes.txt")).unwrap(),
            b"keep me"
        );
        // No staging/backup leftovers.
        let entries: Vec<String> = fs::read_dir(&install_dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(entries.iter().all(|name| !name.starts_with(".heimdall-")));
    }

    #[test]
    fn rejected_plan_leaves_no_staging() {
        let root = tempfile::tempdir().unwrap();
        let install_dir = root.path().join("app");
        // Data directory nested inside the install directory must be refused.
        let data_dir = install_dir.join("data");
        let default_dir = root.path().join("default-data");
        let context = build_context(root.path());
        let plan = plan_for(&install_dir, &data_dir, &default_dir);
        let error = install(&plan, &context, false).unwrap_err();
        assert_eq!(error.0, exit_code::INVALID_ARGUMENT);
        assert!(!install_dir.exists() || fs::read_dir(&install_dir).unwrap().next().is_none());
    }

    #[test]
    fn uninstall_removes_program_and_optional_data() {
        let root = tempfile::tempdir().unwrap();
        let install_dir = root.path().join("app");
        let data_dir = root.path().join("data");
        let default_dir = root.path().join("default-data");
        fs::create_dir_all(&default_dir).unwrap();
        let context = build_context(root.path());
        let plan = plan_for(&install_dir, &data_dir, &default_dir);
        install(&plan, &context, false).unwrap();
        // Simulate the app/installer having recorded the custom data dir;
        // uninstall resolves the data directory through this pointer.
        pointer::write_pointer(&default_dir, Some(&data_dir.to_string_lossy())).unwrap();

        fs::write(data_dir.join("user-thing.txt"), b"mine").unwrap();

        let outcome = uninstall_with(&install_dir, false, &default_dir).unwrap();
        assert!(outcome.removed_files >= 2);
        assert!(!outcome.data_removed);
        assert!(data_dir.join("user-thing.txt").exists());
        assert_eq!(outcome.unknown_data_entries, vec!["user-thing.txt"]);
        assert!(!install_dir.join(MAIN_EXECUTABLE).exists());

        let outcome = uninstall_with(&install_dir, true, &default_dir).unwrap();
        assert!(outcome.data_removed);
        assert!(!data_dir.join("user-thing.txt").exists());
    }

    #[test]
    fn data_migration_copies_and_skips_runtime_artifacts() {
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("old");
        let to = root.path().join("new");
        fs::create_dir_all(from.join("logs")).unwrap();
        fs::write(from.join("config.json"), b"{}").unwrap();
        fs::write(from.join("logs").join("router-2026-01-01.log"), b"log").unwrap();
        fs::write(from.join("router.pid"), b"123").unwrap();
        fs::write(from.join("data-location.ini"), b"[Heimdall]\r\n").unwrap();

        let copied = migrate_data(&from, &to).unwrap();
        assert_eq!(copied, 2);
        assert!(to.join("config.json").exists());
        assert!(to.join("logs").join("router-2026-01-01.log").exists());
        assert!(!to.join("router.pid").exists());
        assert!(!to.join("data-location.ini").exists());
        assert!(
            from.join("config.json").exists(),
            "source must be preserved"
        );
    }

    #[test]
    fn appended_payload_roundtrip() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join(MAIN_EXECUTABLE), b"app bytes").unwrap();
        let payload_out = root.path().join("payload");
        let (payload_path, manifest_path) =
            payload::build_payload(&source, &payload_out, APP_ID, "1.0.0", "0.1.0").unwrap();

        let exe = b"PE-FAKE-EXE-BYTES";
        let setup_path = root.path().join("setup.exe");
        append_payload_to_exe(exe, &payload_path, &manifest_path, &setup_path).unwrap();

        let (read_payload, read_manifest) =
            read_appended_payload(&setup_path).expect("trailer readable");
        let manifest = manifest::load(&read_manifest).unwrap();
        assert_eq!(manifest.version, "1.0.0");
        let dest = root.path().join("extracted");
        payload::extract_payload(&read_payload, &manifest, &dest).unwrap();
        assert_eq!(fs::read(dest.join(MAIN_EXECUTABLE)).unwrap(), b"app bytes");
    }

    #[test]
    fn appended_payload_ignores_trailing_authenticode_certificate() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join(MAIN_EXECUTABLE), b"signed app bytes").unwrap();
        let payload_out = root.path().join("payload");
        let (payload_path, manifest_path) =
            payload::build_payload(&source, &payload_out, APP_ID, "2.0.0", "0.1.0").unwrap();

        let setup_path = root.path().join("setup.exe");
        append_payload_to_exe(b"PE-FAKE", &payload_path, &manifest_path, &setup_path).unwrap();
        // Signing writes the certificate table after the embedded payload.
        let mut bytes = fs::read(&setup_path).unwrap();
        bytes.extend_from_slice(&vec![0xAB; 8192]);
        bytes.extend_from_slice(b"HEIMDPAY-not-a-real-trailer");
        fs::write(&setup_path, bytes).unwrap();

        let (read_payload, read_manifest) =
            read_appended_payload(&setup_path).expect("trailer readable before certificate");
        let manifest = manifest::load(&read_manifest).unwrap();
        assert_eq!(manifest.version, "2.0.0");
        let dest = root.path().join("extracted");
        payload::extract_payload(&read_payload, &manifest, &dest).unwrap();
        assert_eq!(
            fs::read(dest.join(MAIN_EXECUTABLE)).unwrap(),
            b"signed app bytes"
        );
    }

    #[test]
    fn resolve_install_dir_prefers_option_then_existing_then_default() {
        let options = Options {
            install_dir: Some("D:\\Custom\\Heimdall".into()),
            ..Options::default()
        };
        assert_eq!(
            resolve_install_dir(&options).unwrap(),
            PathBuf::from("D:\\Custom\\Heimdall")
        );

        let options = Options::default();
        let resolved = resolve_install_dir_with(&options, &LegacyInstall::None).unwrap();
        assert!(
            resolved.ends_with("Programs\\Heimdall") || resolved.ends_with("Programs/Heimdall")
        );

        let options = Options {
            install_dir: Some("relative".into()),
            ..Options::default()
        };
        assert!(resolve_install_dir_with(&options, &LegacyInstall::None).is_err());

        // An existing install path that exists on disk is reused from the
        // injected detection.
        let existing_root = tempfile::tempdir().unwrap();
        let existing = existing_root.path().join("Heimdall");
        fs::create_dir_all(&existing).unwrap();
        let options = Options::default();
        assert_eq!(
            resolve_install_dir_with(
                &options,
                &LegacyInstall::Inno {
                    install_dir: existing.display().to_string()
                }
            )
            .ok(),
            Some(existing.clone())
        );
        // An existing install path from the current installer's registry entry
        // takes precedence over legacy Inno/NSIS detection.
        let current_root = tempfile::tempdir().unwrap();
        let current = current_root.path().join("CurrentHeimdall");
        fs::create_dir_all(&current).unwrap();
        let options = Options::default();
        assert_eq!(
            resolve_install_dir_with_current(
                &options,
                Some(current.clone()),
                &LegacyInstall::Inno {
                    install_dir: existing.display().to_string()
                }
            )
            .ok(),
            Some(current)
        );
    }

    #[test]
    fn previous_data_dir_and_migration_follow_existing_pointer() {
        let root = tempfile::tempdir().unwrap();
        let default_dir = root.path().join("default-data");
        let old_custom = root.path().join("old-custom");
        let new_custom = root.path().join("new-custom");
        let install_dir = root.path().join("app");
        fs::create_dir_all(&default_dir).unwrap();
        fs::create_dir_all(&old_custom).unwrap();
        fs::write(default_dir.join("config.json"), b"{\"from\":\"default\"}").unwrap();
        fs::write(old_custom.join("config.json"), b"{\"from\":\"old-custom\"}").unwrap();

        // Without pointer -> falls back to default.
        assert_eq!(previous_data_dir(&default_dir), default_dir);

        // With valid pointer -> uses pointer target, not default dir.
        pointer::write_pointer(&default_dir, Some(&old_custom.to_string_lossy())).unwrap();
        assert_eq!(previous_data_dir(&default_dir), old_custom);

        // Installing with a newly chosen data dir migrates from old_custom.
        let context = build_context(root.path());
        let mut plan = plan_for(&install_dir, &new_custom, &default_dir);
        plan.write_pointer = true;
        let outcome = install(&plan, &context, false).unwrap();
        assert!(outcome.migrated_data);
        assert_eq!(
            fs::read(new_custom.join("config.json")).unwrap(),
            b"{\"from\":\"old-custom\"}"
        );
        assert_eq!(
            pointer::read_pointer(&default_dir),
            Some(new_custom.to_string_lossy().into_owned())
        );
        assert!(old_custom.join("config.json").exists());
    }

    #[test]
    fn resolve_data_dir_honours_option_and_pointer() {
        // Option wins (pointer helpers are parameterised so tests can sandbox).
        let options = Options {
            data_dir: Some("D:\\HeimdallData".into()),
            ..Options::default()
        };
        let (data_dir, default_dir, write_pointer) = resolve_data_dir(&options).unwrap();
        assert_eq!(data_dir, PathBuf::from("D:\\HeimdallData"));
        assert!(write_pointer);
        assert!(!default_dir.as_os_str().is_empty());

        // Invalid option path is rejected.
        let options = Options {
            data_dir: Some("relative".into()),
            ..Options::default()
        };
        assert!(resolve_data_dir(&options).is_err());
    }

    #[test]
    fn read_manifest_reads_appended_version_without_staging() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join(MAIN_EXECUTABLE), b"app").unwrap();
        let payload_out = root.path().join("payload");
        let (payload_path, manifest_path) =
            payload::build_payload(&source, &payload_out, APP_ID, "0.29.1", "0.29.1").unwrap();

        let setup_path = root.path().join("setup.exe");
        append_payload_to_exe(b"PE-FAKE", &payload_path, &manifest_path, &setup_path).unwrap();

        let manifest = PayloadSource::AppendedToSelf
            .read_manifest(&setup_path)
            .unwrap();
        assert_eq!(manifest.version, "0.29.1");
        let staging = root
            .path()
            .join(format!(".heimdall-payload-{}", std::process::id()));
        assert!(
            !staging.exists(),
            "read_manifest must not create staging dir"
        );

        let dir_manifest = PayloadSource::Directory(payload_out)
            .read_manifest(&setup_path)
            .unwrap();
        assert_eq!(dir_manifest.version, "0.29.1");
    }

    #[test]
    fn lock_probe_targets_include_core_and_manifest_binaries() {
        let manifest = Manifest {
            app_id: APP_ID.into(),
            version: "0.29.1".into(),
            installer_version: "0.29.1".into(),
            files: vec![
                manifest::ManifestEntry {
                    path: "locales\\zh-CN.pak".into(),
                    size: 1,
                    sha256: "abc".into(),
                    executable: false,
                },
                manifest::ManifestEntry {
                    path: "resources/app.asar".into(),
                    size: 1,
                    sha256: "def".into(),
                    executable: false,
                },
                manifest::ManifestEntry {
                    path: "custom.dll".into(),
                    size: 1,
                    sha256: "ghi".into(),
                    executable: false,
                },
                manifest::ManifestEntry {
                    path: "README.txt".into(),
                    size: 1,
                    sha256: "jkl".into(),
                    executable: false,
                },
            ],
        };
        let targets = collect_lock_probe_targets(&manifest);
        assert!(targets.contains(&"Heimdall.exe".to_owned()));
        assert!(targets.contains(&"resources/app.asar".to_owned()));
        assert!(targets.contains(&"locales/zh-CN.pak".to_owned()));
        assert!(targets.contains(&"custom.dll".to_owned()));
        assert!(!targets.contains(&"README.txt".to_owned()));
        assert_eq!(
            targets
                .iter()
                .filter(|t| *t == "resources/app.asar")
                .count(),
            1
        );
    }

    #[cfg(windows)]
    #[test]
    fn install_returns_files_in_use_when_app_asar_is_locked() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = tempfile::tempdir().unwrap();
        let install_dir = root.path().join("app");
        let data_dir = root.path().join("data");
        let default_dir = root.path().join("default-data");
        fs::create_dir_all(install_dir.join("resources")).unwrap();
        fs::write(install_dir.join(MAIN_EXECUTABLE), b"old exe").unwrap();
        let asar_path = install_dir.join("resources").join("app.asar");
        fs::write(&asar_path, b"old asar").unwrap();

        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&asar_path)
            .unwrap();

        let context = build_context(root.path());
        let plan = plan_for(&install_dir, &data_dir, &default_dir);
        let (code, message) = install(&plan, &context, true).unwrap_err();
        assert_eq!(code, exit_code::FILES_IN_USE);
        assert!(message.contains("resources/app.asar"), "got: {message}");
        assert!(message.contains("Close it and try again"), "got: {message}");
    }
}
