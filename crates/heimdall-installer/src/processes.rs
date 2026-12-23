//! Detects and closes running Heimdall processes holding files inside the
//! target install directory via Windows Restart Manager.
//!
//! Only executables located inside `install_dir` whose filenames match known
//! Heimdall binaries are ever targeted, and the installer's own PID is always
//! skipped.

use std::path::{Path, PathBuf};
use std::time::Duration;

/// Known executables that live inside a Heimdall install directory.
pub const TARGET_EXECUTABLES: &[&str] = &[
    "Heimdall.exe",
    "resources/bin/heimdall-router.exe",
    "resources/bin/heimdall-native.exe",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessCloseReport {
    pub detected_pids: Vec<u32>,
    pub shutdown_attempted: bool,
    pub forced_shutdown: bool,
    pub warnings: Vec<String>,
}

/// Returns existing known target executables inside `install_dir`.
pub fn collect_target_executables(install_dir: &Path) -> Vec<PathBuf> {
    TARGET_EXECUTABLES
        .iter()
        .map(|rel| install_dir.join(rel))
        .filter(|path| path.is_file())
        .collect()
}

/// True when `image_path` is one of the known Heimdall executables inside
/// `install_dir` (case-insensitive on Windows paths).
pub fn is_target_process_image(install_dir: &Path, image_path: &Path) -> bool {
    let normalize = |p: &Path| {
        p.to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    };
    let root = normalize(install_dir);
    let image = normalize(image_path);
    if !image.starts_with(&format!("{root}\\")) {
        return false;
    }
    let Some(file_name) = image_path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = file_name.to_lowercase();
    matches!(
        lower.as_str(),
        "heimdall.exe" | "heimdall-router.exe" | "heimdall-native.exe"
    )
}

/// Requests running Heimdall processes holding files in `install_dir` to exit
/// politely first (via Restart Manager), falling back to a forced shutdown if
/// they remain alive after a short wait.
pub fn request_close_and_wait(install_dir: &Path, timeout: Duration) -> ProcessCloseReport {
    let targets = collect_target_executables(install_dir);
    if targets.is_empty() {
        return ProcessCloseReport::default();
    }
    request_close_impl(install_dir, &targets, timeout)
}

#[cfg(not(windows))]
fn request_close_impl(
    _install_dir: &Path,
    _targets: &[PathBuf],
    _timeout: Duration,
) -> ProcessCloseReport {
    ProcessCloseReport::default()
}

#[cfg(windows)]
fn request_close_impl(
    install_dir: &Path,
    targets: &[PathBuf],
    timeout: Duration,
) -> ProcessCloseReport {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::thread;
    use windows::Win32::Foundation::{CloseHandle, ERROR_MORE_DATA, WIN32_ERROR};
    use windows::Win32::System::RestartManager::{
        CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RM_SHUTDOWN_TYPE, RM_UNIQUE_PROCESS, RmEndSession,
        RmForceShutdown, RmGetList, RmRegisterResources, RmShutdown, RmShutdownOnlyRegistered,
        RmStartSession,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    use windows::core::{PCWSTR, PWSTR};

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn query_process_image(pid: u32) -> Option<PathBuf> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buffer = vec![0u16; 1024];
            let mut size = buffer.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                windows::Win32::System::Threading::PROCESS_NAME_FORMAT(0),
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            );
            let _ = CloseHandle(handle);
            ok.ok()?;
            Some(PathBuf::from(String::from_utf16_lossy(
                &buffer[..size as usize],
            )))
        }
    }

    let mut report = ProcessCloseReport::default();
    let mut session: u32 = 0;
    let mut session_key = [0u16; CCH_RM_SESSION_KEY as usize + 1];

    let start_res =
        unsafe { RmStartSession(&mut session, Some(0), PWSTR(session_key.as_mut_ptr())) };
    if start_res != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager start failed: error {}",
            start_res.0
        ));
        return report;
    }

    struct SessionGuard(u32);
    impl Drop for SessionGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RmEndSession(self.0);
            }
        }
    }
    let _guard = SessionGuard(session);

    let wide_targets: Vec<Vec<u16>> = targets
        .iter()
        .map(|path| to_wide_null(path.as_os_str()))
        .collect();
    let target_ptrs: Vec<PCWSTR> = wide_targets
        .iter()
        .map(|buf| PCWSTR(buf.as_ptr()))
        .collect();

    let reg_res = unsafe { RmRegisterResources(session, Some(&target_ptrs), None, None) };
    if reg_res != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager register failed: error {}",
            reg_res.0
        ));
        return report;
    }

    let mut needed: u32 = 0;
    let mut count: u32 = 0;
    let mut reasons: u32 = 0;
    let mut list_res = unsafe { RmGetList(session, &mut needed, &mut count, None, &mut reasons) };
    let mut proc_infos: Vec<RM_PROCESS_INFO> = Vec::new();
    if list_res == ERROR_MORE_DATA && needed > 0 {
        proc_infos.resize(needed as usize, RM_PROCESS_INFO::default());
        count = needed;
        list_res = unsafe {
            RmGetList(
                session,
                &mut needed,
                &mut count,
                Some(proc_infos.as_mut_ptr()),
                &mut reasons,
            )
        };
    }
    if list_res != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager query failed: error {}",
            list_res.0
        ));
        return report;
    }

    proc_infos.truncate(count as usize);
    let self_pid = std::process::id();
    let matched_procs: Vec<RM_UNIQUE_PROCESS> = proc_infos
        .iter()
        .filter(|info| {
            let pid = info.Process.dwProcessId;
            pid != 0
                && pid != self_pid
                && query_process_image(pid)
                    .map(|image| is_target_process_image(install_dir, &image))
                    .unwrap_or(false)
        })
        .map(|info| info.Process)
        .collect();

    if matched_procs.is_empty() {
        return report;
    }

    let matched_pids: Vec<u32> = matched_procs.iter().map(|p| p.dwProcessId).collect();
    report.detected_pids = matched_pids.clone();
    report.shutdown_attempted = true;
    crate::log::event(
        "info",
        "processes.closing",
        serde_json::json!({
            "installDir": install_dir.display().to_string(),
            "pids": matched_pids,
        }),
    );

    // Open a dedicated shutdown session containing ONLY the verified Heimdall
    // PIDs so an unrelated process holding a handle on an exe can never be closed.
    let mut target_session: u32 = 0;
    let mut target_key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    let target_start =
        unsafe { RmStartSession(&mut target_session, Some(0), PWSTR(target_key.as_mut_ptr())) };
    if target_start != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager target session failed: error {}",
            target_start.0
        ));
        return report;
    }
    let _target_guard = SessionGuard(target_session);
    let target_reg =
        unsafe { RmRegisterResources(target_session, None, Some(&matched_procs), None) };
    if target_reg != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager target register failed: error {}",
            target_reg.0
        ));
        return report;
    }

    // Polite close first.
    let graceful = unsafe { RmShutdown(target_session, RmShutdownOnlyRegistered.0 as u32, None) };
    if graceful == WIN32_ERROR(0) {
        return report;
    }

    // Give exiting processes a brief grace period before escalating.
    let wait = timeout.min(Duration::from_secs(3));
    if !wait.is_zero() {
        thread::sleep(wait);
    }

    let forced_flags: RM_SHUTDOWN_TYPE =
        RM_SHUTDOWN_TYPE(RmForceShutdown.0 | RmShutdownOnlyRegistered.0);
    let forced = unsafe { RmShutdown(target_session, forced_flags.0 as u32, None) };
    report.forced_shutdown = true;
    if forced != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager could not stop all Heimdall processes (error {})",
            forced.0
        ));
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn collects_only_existing_target_executables() {
        let dir = tempfile::tempdir().unwrap();
        let install_dir = dir.path();
        assert!(collect_target_executables(install_dir).is_empty());

        fs::create_dir_all(install_dir.join("resources").join("bin")).unwrap();
        fs::write(install_dir.join("Heimdall.exe"), b"exe").unwrap();
        fs::write(
            install_dir
                .join("resources")
                .join("bin")
                .join("heimdall-router.exe"),
            b"router",
        )
        .unwrap();
        fs::write(install_dir.join("other.exe"), b"ignore").unwrap();

        let found = collect_target_executables(install_dir);
        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|p| p.ends_with("Heimdall.exe")));
        assert!(found.iter().any(|p| p.ends_with("heimdall-router.exe")));
    }

    #[test]
    fn matches_only_heimdall_images_inside_install_dir() {
        let install_dir = Path::new(r"D:\Apps\Heimdall");
        assert!(is_target_process_image(
            install_dir,
            Path::new(r"d:\apps\heimdall\Heimdall.exe")
        ));
        assert!(is_target_process_image(
            install_dir,
            Path::new(r"D:\Apps\Heimdall\resources\bin\heimdall-router.exe")
        ));
        assert!(is_target_process_image(
            install_dir,
            Path::new(r"D:\Apps\Heimdall\resources\bin\heimdall-native.exe")
        ));
        // Wrong directory or wrong binary must never match.
        assert!(!is_target_process_image(
            install_dir,
            Path::new(r"D:\Other\Heimdall.exe")
        ));
        assert!(!is_target_process_image(
            install_dir,
            Path::new(r"D:\Apps\Heimdall\notepad.exe")
        ));
        assert!(!is_target_process_image(
            install_dir,
            Path::new(r"D:\Apps\HeimdallExtra\Heimdall.exe")
        ));
    }

    #[test]
    fn request_close_on_idle_temp_dir_is_noop() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Heimdall.exe"), b"not running").unwrap();
        let report = request_close_and_wait(dir.path(), Duration::from_millis(500));
        assert!(report.detected_pids.is_empty());
        assert!(!report.shutdown_attempted);
    }
}
