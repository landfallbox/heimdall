use std::path::{Path, PathBuf};
use std::process::Command;

/// Old electron-builder NSIS install identifiers (UUIDv5 of "local.heimdall"),
/// mirrored from `build/heimdall.iss`.
pub const OLD_NSIS_GUID: &str = "5f1af358-1741-5d1a-99a6-6c4880522cb8";
/// Uninstall key Inno Setup 6 writes for our AppId.
pub const INNO_UNINSTALL_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DE9625C4-291A-4F4F-BCD6-229A655A370E_is1";
/// NSIS uninstall key in Add/Remove Programs.
pub const OLD_NSIS_UNINSTALL_SUBKEY: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\5f1af358-1741-5d1a-99a6-6c4880522cb8";

const HKCU: &str = "HKCU";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LegacyInstall {
    None,
    Inno { install_dir: String },
    Nsis { install_dir: String },
}

/// Parses `reg query` output for a `REG_SZ` value (case-insensitive name).
pub fn parse_reg_query_value(output: &str, name: &str) -> Option<String> {
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        // e.g. `    InstallLocation    REG_SZ    D:\App\Heimdall`
        if parts.len() >= 3
            && parts[1].eq_ignore_ascii_case("REG_SZ")
            && parts[0].eq_ignore_ascii_case(name)
        {
            // Rejoin everything after REG_SZ in case the value has spaces.
            let idx = line.find("REG_SZ")? + "REG_SZ".len();
            return Some(line[idx..].trim().to_owned());
        }
    }
    None
}

fn reg_query_value(key: &str, value_name: &str) -> Option<String> {
    if cfg!(not(windows)) {
        return None;
    }
    let output = Command::new("reg")
        .args(["query", key, "/v", value_name])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_reg_query_value(&text, value_name)
}

fn reg_key_exists(key: &str) -> bool {
    if cfg!(not(windows)) {
        return false;
    }
    Command::new("reg")
        .args(["query", key])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn reg_delete_key(key: &str) -> bool {
    if cfg!(not(windows)) {
        return false;
    }
    Command::new("reg")
        .args(["delete", key, "/f"])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// Detects the install directory recorded by the current Heimdall installer
/// (`HKCU\...\Uninstall\<APP_ID>\InstallLocation`).
pub fn detect_current_install_dir() -> Option<PathBuf> {
    let subkey = crate::shortcuts::uninstall_subkey();
    let dir = reg_query_value(&format!("{HKCU}\\{subkey}"), "InstallLocation")?;
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    path.exists().then_some(path)
}

/// Detects a previous install: Inno first (so an Inno upgrade reuses its own
/// path and never re-runs the NSIS migration), then the old NSIS install.
pub fn detect_legacy_install() -> LegacyInstall {
    if let Some(dir) = reg_query_value(&format!("HKCU\\{INNO_UNINSTALL_SUBKEY}"), "InstallLocation")
    {
        let dir = dir.trim();
        if !dir.is_empty() {
            return LegacyInstall::Inno {
                install_dir: dir.to_owned(),
            };
        }
    }
    if let Some(dir) = reg_query_value(
        &format!("{HKCU}\\Software\\{OLD_NSIS_GUID}"),
        "InstallLocation",
    ) {
        let dir = dir.trim();
        if !dir.is_empty() {
            return LegacyInstall::Nsis {
                install_dir: dir.to_owned(),
            };
        }
    }
    LegacyInstall::None
}

/// True when an Inno install already exists (its presence means the NSIS
/// migration must not run).
pub fn inno_install_exists() -> bool {
    reg_key_exists(&format!("HKCU\\{INNO_UNINSTALL_SUBKEY}"))
}

/// Drops the old NSIS Add/Remove Programs entry and its install-info key, and
/// the stray public-desktop shortcut left by all-users/NSIS installs.
/// Returns true when nothing failed (or nothing existed to remove).
pub fn cleanup_nsis_artifacts() -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    let install_key = format!("{HKCU}\\Software\\{OLD_NSIS_GUID}");
    if reg_key_exists(&install_key) && !reg_delete_key(&install_key) {
        errors.push(format!("failed to delete registry key {install_key}"));
    }
    let uninstall_key = format!("HKCU\\{OLD_NSIS_UNINSTALL_SUBKEY}");
    if reg_key_exists(&uninstall_key) && !reg_delete_key(&uninstall_key) {
        errors.push(format!("failed to delete registry key {uninstall_key}"));
    }
    if cfg!(windows)
        && let Ok(public_desktop) = std::env::var("PUBLIC")
    {
        let shortcut = PathBuf::from(public_desktop)
            .join("Desktop")
            .join("Heimdall.lnk");
        if shortcut.exists() && std::fs::remove_file(&shortcut).is_err() {
            errors.push(format!("failed to remove {}", shortcut.display()));
        }
    }
    if let Err(error) = crate::shortcuts::remove_legacy_start_menu_shortcut() {
        errors.push(error);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

/// Runs the old (lowercase) NSIS uninstaller in-place so leftover files are
/// removed before the new files are copied. Mirrors the Inno script's
/// `Exec(OldUninstallExe, '/S _?=' + OldInstallDir, ...)`.
pub fn run_nsis_uninstaller(old_install_dir: &Path) -> Result<bool, String> {
    let uninstaller = old_install_dir.join("Uninstall Heimdall.exe");
    if !uninstaller.exists() {
        return Ok(true); // nothing to run
    }
    let dir_text = old_install_dir.to_string_lossy().into_owned();
    let output = Command::new(&uninstaller)
        .args(["/S", &format!("_?={dir_text}")])
        .current_dir(old_install_dir)
        .status()
        .map_err(|error| format!("run old uninstaller: {error}"))?;
    if output.success() {
        // The in-place uninstaller cannot delete its own exe; remove the orphan.
        let _ = std::fs::remove_file(&uninstaller);
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Extracts the executable path from a registry `UninstallString` value
/// (supports quoted paths like `"D:\App\Heimdall\unins000.exe" /arg` as well
/// as bare unquoted paths).
pub fn parse_inno_uninstall_command(uninstall_string: &str) -> Option<PathBuf> {
    let trimmed = uninstall_string.trim();
    if trimmed.is_empty() {
        return None;
    }
    let exe = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split_once('"')?.0.trim()
    } else if let Some(idx) = trimmed.to_lowercase().find(".exe") {
        trimmed[..idx + 4].trim()
    } else {
        trimmed.split_whitespace().next()?
    };
    if exe.is_empty() {
        None
    } else {
        Some(PathBuf::from(exe))
    }
}

/// Silently runs the old Inno Setup uninstaller (never passing any flag that
/// deletes user data) so stale `unins000.*` files and shortcuts are removed.
pub fn run_inno_uninstaller() -> Result<bool, String> {
    let key = format!("{HKCU}\\{INNO_UNINSTALL_SUBKEY}");
    let Some(command) = reg_query_value(&key, "UninstallString") else {
        return Ok(true);
    };
    let Some(uninstaller) = parse_inno_uninstall_command(&command) else {
        return Ok(false);
    };
    if !uninstaller.exists() {
        return Ok(true);
    }
    let status = Command::new(&uninstaller)
        .args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"])
        .status()
        .map_err(|error| format!("run old Inno uninstaller: {error}"))?;
    Ok(status.success())
}

/// Removes the old Inno Setup `_is1` uninstall registry entry and any stray
/// public-desktop shortcut left behind. User data and `data-location.ini` are
/// never touched.
pub fn cleanup_inno_artifacts() -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    let inno_key = format!("{HKCU}\\{INNO_UNINSTALL_SUBKEY}");
    if reg_key_exists(&inno_key) && !reg_delete_key(&inno_key) {
        errors.push(format!("failed to delete registry key {inno_key}"));
    }
    if cfg!(windows)
        && let Ok(public_desktop) = std::env::var("PUBLIC")
    {
        let shortcut = PathBuf::from(public_desktop)
            .join("Desktop")
            .join("Heimdall.lnk");
        if shortcut.exists() && std::fs::remove_file(&shortcut).is_err() {
            errors.push(format!("failed to remove {}", shortcut.display()));
        }
    }
    if let Err(error) = crate::shortcuts::remove_legacy_start_menu_shortcut() {
        errors.push(error);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

/// Default NSIS install directory (lowercase `heimdall`) used when the old
/// registry entry is missing but files are still on disk.
pub fn default_nsis_install_dir() -> PathBuf {
    let local_appdata = std::env::var("LOCALAPPDATA")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = std::env::var("USERPROFILE").unwrap_or_default();
            PathBuf::from(home).join("AppData").join("Local")
        });
    local_appdata.join("Programs").join("heimdall")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::detect_existing_install;
    use std::path::Path;

    #[test]
    fn parses_reg_query_values() {
        let output = "HKEY_CURRENT_USER\\Software\\Test\r\n    InstallLocation    REG_SZ    D:\\App\\Heimdall\r\n";
        assert_eq!(
            parse_reg_query_value(output, "InstallLocation").as_deref(),
            Some("D:\\App\\Heimdall")
        );
        assert_eq!(parse_reg_query_value(output, "Missing"), None);
        // Values containing spaces survive.
        let spaced = "    InstallLocation    REG_SZ    D:\\My Apps\\Heimdall\r\n";
        assert_eq!(
            parse_reg_query_value(spaced, "InstallLocation").as_deref(),
            Some("D:\\My Apps\\Heimdall")
        );
        // Case-insensitive key name.
        assert_eq!(
            parse_reg_query_value(output, "installlocation").as_deref(),
            Some("D:\\App\\Heimdall")
        );
    }

    #[test]
    fn detect_returns_none_without_registry_entries() {
        // The detection helper never panics; on this machine it reports
        // whatever the registry holds (absent in CI). Its parsing is covered
        // by `parses_reg_query_values` above.
        let detected = detect_legacy_install();
        match detected {
            LegacyInstall::None => {}
            LegacyInstall::Inno { install_dir } | LegacyInstall::Nsis { install_dir } => {
                assert!(Path::new(&install_dir).is_absolute());
            }
        }
        // The pure helper is deterministic: only an on-disk path is reused.
        assert_eq!(detect_existing_install(&LegacyInstall::None), None);
        assert_eq!(
            detect_existing_install(&LegacyInstall::Inno {
                install_dir: "definitely/not/absolute".into()
            }),
            None
        );
    }

    #[test]
    fn parses_inno_uninstall_command_variants() {
        assert_eq!(
            parse_inno_uninstall_command(r#""D:\App\Heimdall\unins000.exe""#),
            Some(PathBuf::from(r"D:\App\Heimdall\unins000.exe"))
        );
        assert_eq!(
            parse_inno_uninstall_command(r#""C:\My Apps\Heimdall\unins000.exe" /VERYSILENT"#),
            Some(PathBuf::from(r"C:\My Apps\Heimdall\unins000.exe"))
        );
        assert_eq!(
            parse_inno_uninstall_command(r"D:\App\Heimdall\unins000.exe"),
            Some(PathBuf::from(r"D:\App\Heimdall\unins000.exe"))
        );
        assert_eq!(parse_inno_uninstall_command("   "), None);
    }

    #[test]
    fn default_nsis_dir_is_under_localappdata() {
        let dir = default_nsis_install_dir();
        assert!(
            dir.to_string_lossy().ends_with("Programs\\heimdall")
                || dir.to_string_lossy().ends_with("Programs/heimdall")
        );
    }
}
