//! Windows shell integration: uninstall registry entry + Start/Desktop
//! shortcuts.
//!
//! - The uninstall entry lives under
//!   `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\<APP_ID>` so it
//!   shows up in "Apps & Features" without admin rights. The key is stable per
//!   app, so installing twice overwrites the same entry instead of leaking.
//! - Shortcuts are real `.lnk` files (ShellLink COM) in `%USERPROFILE%\Desktop`
//!   and `%USERPROFILE%\Start Menu\Programs\Heimdall`.
//!
//! Every side effect is best-effort: callers turn failures into install
//! warnings, never into a failed install.

use crate::engine::InstallPlan;
#[cfg(windows)]
use crate::engine::MAIN_EXECUTABLE;
use crate::receipt::InstallReceipt;
use std::path::{Path, PathBuf};

/// Display name used by the shell entry and the shortcuts.
pub const APP_DISPLAY_NAME: &str = "Heimdall";
/// Uninstaller copied into the install directory by the packaging script.
pub const UNINSTALL_EXECUTABLE: &str = "heimdall-uninstall.exe";

/// Registry subkey (relative to `HKEY_CURRENT_USER`) of our uninstall entry.
pub fn uninstall_subkey() -> String {
    format!(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{}",
        crate::APP_ID
    )
}

/// Desktop and Start Menu folders for a given user profile.
pub fn shortcut_targets_from(profile: &Path) -> (PathBuf, PathBuf) {
    let desktop = profile.join("Desktop");
    let start_menu = profile
        .join("Start Menu")
        .join("Programs")
        .join(APP_DISPLAY_NAME);
    (desktop, start_menu)
}

/// Desktop and Start Menu folders for the current user.
pub fn shortcut_targets() -> (PathBuf, PathBuf) {
    let profile = std::env::var("USERPROFILE").unwrap_or_default();
    shortcut_targets_from(Path::new(&profile))
}

#[cfg(windows)]
enum RegValue {
    Str(String),
    Dword(u32),
}

/// Writes the uninstall entry for a completed install.
pub fn write_uninstall_registry_entry(
    install_dir: &Path,
    receipt: &InstallReceipt,
    plan: &InstallPlan,
) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (install_dir, receipt, plan);
        Ok(())
    }

    #[cfg(windows)]
    {
        let install_dir = install_dir.display().to_string();
        let estimated_kb = receipt
            .files
            .iter()
            .map(|file| file.size / 1024)
            .sum::<u64>();
        let values: Vec<(&str, RegValue)> = vec![
            ("DisplayName", RegValue::Str(APP_DISPLAY_NAME.to_owned())),
            ("DisplayVersion", RegValue::Str(receipt.version.clone())),
            ("Publisher", RegValue::Str(APP_DISPLAY_NAME.to_owned())),
            ("InstallLocation", RegValue::Str(install_dir.clone())),
            (
                "DisplayIcon",
                RegValue::Str(format!("{install_dir}\\{MAIN_EXECUTABLE}")),
            ),
            (
                "UninstallString",
                RegValue::Str(format!("{install_dir}\\{UNINSTALL_EXECUTABLE}")),
            ),
            (
                "InstallSource",
                RegValue::Str(if plan.write_pointer {
                    "Heimdall Setup (custom data directory)".to_owned()
                } else {
                    "Heimdall Setup".to_owned()
                }),
            ),
            (
                "InstallDate",
                RegValue::Str(chrono::Utc::now().format("%Y%m%d").to_string()),
            ),
            ("EstimatedSize", RegValue::Dword(estimated_kb as u32)),
            ("NoModify", RegValue::Dword(1)),
            ("NoRepair", RegValue::Dword(1)),
        ];
        write_registry_values(&uninstall_subkey(), &values)
    }
}

/// Removes the uninstall entry; succeeds when it was already absent.
pub fn remove_uninstall_registry_entry(_install_dir: &Path) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        Ok(())
    }

    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
        use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteTreeW};

        let subkey = uninstall_subkey();
        let status = unsafe {
            RegDeleteTreeW(
                HKEY_CURRENT_USER,
                &windows::core::HSTRING::from(subkey.clone()),
            )
        };
        if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
            return Err(format!(
                "remove uninstall entry {subkey}: win32 error {}",
                status.0
            ));
        }
        Ok(())
    }
}

/// Creates the desktop/Start Menu shortcuts for the installed app.
pub fn write_shortcuts(plan: &InstallPlan, install_dir: &Path) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (plan, install_dir);
        Ok(())
    }

    #[cfg(windows)]
    {
        let (desktop, start_menu) = shortcut_targets();
        let target = install_dir.join(MAIN_EXECUTABLE);
        if plan.desktop_shortcut {
            fs_create_dir(&desktop)?;
            create_shortcut(
                &desktop.join(format!("{APP_DISPLAY_NAME}.lnk")),
                &target,
                install_dir,
            )?;
        }
        if plan.start_menu_shortcut {
            fs_create_dir(&start_menu)?;
            create_shortcut(
                &start_menu.join(format!("{APP_DISPLAY_NAME}.lnk")),
                &target,
                install_dir,
            )?;
        }
        Ok(())
    }
}

/// Removes the shortcuts created by [`write_shortcuts`].
pub fn remove_shortcuts(install_dir: &Path) -> Result<(), String> {
    let profile = std::env::var("USERPROFILE").unwrap_or_default();
    remove_shortcuts_from(Path::new(&profile), install_dir)
}

/// Removes shortcuts for an explicit user profile (testable without touching
/// the real desktop or Start Menu).
pub fn remove_shortcuts_from(profile: &Path, _install_dir: &Path) -> Result<(), String> {
    let (desktop, start_menu) = shortcut_targets_from(profile);
    let desktop_lnk = desktop.join(format!("{APP_DISPLAY_NAME}.lnk"));
    let start_lnk = start_menu.join(format!("{APP_DISPLAY_NAME}.lnk"));
    for lnk in [&desktop_lnk, &start_lnk] {
        match std::fs::remove_file(lnk) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("remove shortcut {}: {error}", lnk.display())),
        }
    }
    let _ = std::fs::remove_dir(&start_menu);
    Ok(())
}

#[cfg(windows)]
fn fs_create_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|error| format!("create {}: {error}", dir.display()))
}

#[cfg(windows)]
fn write_registry_values(subkey: &str, values: &[(&str, RegValue)]) -> Result<(), String> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_ALL_ACCESS, REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ,
        RegCloseKey, RegCreateKeyExW, RegSetValueExW,
    };
    use windows::core::HSTRING;

    use windows::Win32::System::Registry::REG_CREATE_KEY_DISPOSITION;

    let mut key = HKEY::default();
    let mut disposition = REG_CREATE_KEY_DISPOSITION::default();
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &HSTRING::from(subkey),
            None,
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_ALL_ACCESS,
            None,
            &mut key,
            Some(&mut disposition),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!(
            "create registry key {subkey}: win32 error {}",
            status.0
        ));
    }
    let mut outcome = Ok(());
    for (name, value) in values {
        let (kind, bytes): (_, Vec<u8>) = match value {
            RegValue::Str(text) => (
                REG_SZ,
                text.encode_utf16()
                    .chain(std::iter::once(0))
                    .flat_map(u16::to_le_bytes)
                    .collect(),
            ),
            RegValue::Dword(number) => (REG_DWORD, number.to_le_bytes().to_vec()),
        };
        let status =
            unsafe { RegSetValueExW(key, &HSTRING::from(*name), None, kind, Some(&bytes)) };
        if status != ERROR_SUCCESS {
            outcome = Err(format!(
                "set registry value {name}: win32 error {}",
                status.0
            ));
            break;
        }
    }
    unsafe {
        let _ = RegCloseKey(key);
    }
    outcome
}

#[cfg(windows)]
fn create_shortcut(lnk: &Path, target: &Path, working_dir: &Path) -> Result<(), String> {
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize, IPersistFile,
    };
    use windows::Win32::UI::Shell::IShellLinkW;
    use windows::core::{GUID, HSTRING, Interface};

    // CLSID_ShellLink = {00021401-0000-0000-C000-000000000046}; the `windows`
    // crate does not export the constant, so it is declared here.
    const CLSID_SHELL_LINK: GUID = GUID::from_u128(0x0002_1401_0000_0000_c000_0000_0000_0046);

    // RPC_E_CHANGED_MODE: COM is already initialized with another model; keep
    // going without balancing CoUninitialize.
    const RPC_E_CHANGED_MODE: i32 = 0x8001_0106u32 as i32;
    let init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let should_uninit = init.is_ok();
    if init.is_err() && init.0 != RPC_E_CHANGED_MODE {
        return Err(format!("COM init failed: 0x{:08X}", init.0));
    }

    let result = (|| -> Result<(), String> {
        let link: IShellLinkW =
            unsafe { CoCreateInstance(&CLSID_SHELL_LINK, None, CLSCTX_INPROC_SERVER) }
                .map_err(|error| format!("create ShellLink: {error}"))?;
        let target = HSTRING::from(target.display().to_string());
        let working_dir = HSTRING::from(working_dir.display().to_string());
        unsafe {
            link.SetPath(&target)
                .map_err(|error| format!("SetPath: {error}"))?;
            link.SetWorkingDirectory(&working_dir)
                .map_err(|error| format!("SetWorkingDirectory: {error}"))?;
            link.SetDescription(&HSTRING::from(APP_DISPLAY_NAME))
                .map_err(|error| format!("SetDescription: {error}"))?;
        }
        let persist: IPersistFile = link
            .cast()
            .map_err(|error| format!("IPersistFile: {error}"))?;
        unsafe { persist.Save(&HSTRING::from(lnk.display().to_string()), true) }
            .map_err(|error| format!("save shortcut {}: {error}", lnk.display()))
    })();

    if should_uninit {
        unsafe { CoUninitialize() };
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uninstall_subkey_is_stable_and_app_scoped() {
        let subkey = uninstall_subkey();
        assert!(subkey.contains("CurrentVersion\\Uninstall"));
        assert!(subkey.ends_with(crate::APP_ID));
        assert_eq!(subkey, uninstall_subkey());
    }

    #[test]
    fn shortcut_targets_follow_the_user_profile() {
        let (desktop, start_menu) = shortcut_targets_from(Path::new(r"C:\Users\me"));
        assert_eq!(desktop, PathBuf::from(r"C:\Users\me\Desktop"));
        assert_eq!(
            start_menu,
            PathBuf::from(r"C:\Users\me\Start Menu\Programs\Heimdall")
        );
    }

    #[test]
    fn shortcut_removal_tolerates_missing_files() {
        // Missing shortcuts are not an error; uninstall stays idempotent.
        let profile = tempfile::tempdir().unwrap();
        assert!(remove_shortcuts_from(profile.path(), Path::new(r"C:\Apps\Heimdall")).is_ok());
    }

    #[test]
    fn shortcut_removal_deletes_created_link_files() {
        let profile = tempfile::tempdir().unwrap();
        let (desktop, start_menu) = shortcut_targets_from(profile.path());
        std::fs::create_dir_all(&desktop).unwrap();
        std::fs::create_dir_all(&start_menu).unwrap();
        std::fs::write(desktop.join("Heimdall.lnk"), b"lnk").unwrap();
        std::fs::write(start_menu.join("Heimdall.lnk"), b"lnk").unwrap();
        remove_shortcuts_from(profile.path(), Path::new(r"C:\Apps\Heimdall")).unwrap();
        assert!(!desktop.join("Heimdall.lnk").exists());
        assert!(!start_menu.join("Heimdall.lnk").exists());
    }
}
