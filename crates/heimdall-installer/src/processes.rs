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

/// Additional non-executable resources mapped into running Heimdall processes
/// that should be registered with Restart Manager to detect all holders.
pub const RM_EXTRA_RESOURCES: &[&str] = &["resources/app.asar"];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessCloseReport {
    pub detected_pids: Vec<u32>,
    pub shutdown_attempted: bool,
    pub forced_shutdown: bool,
    pub remaining_pids: Vec<u32>,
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

/// Returns existing files to register with Restart Manager (target executables
/// plus mapped archives such as `resources/app.asar`).
pub fn collect_rm_resources(install_dir: &Path) -> Vec<PathBuf> {
    TARGET_EXECUTABLES
        .iter()
        .chain(RM_EXTRA_RESOURCES.iter())
        .map(|rel| install_dir.join(rel))
        .filter(|path| path.is_file())
        .collect()
}

/// Splits a total close budget into graceful wait, forced Restart Manager wait,
/// and final wait after direct `TerminateProcess`.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn compute_shutdown_waits(timeout: Duration) -> (Duration, Duration, Duration) {
    let grace = timeout.min(Duration::from_secs(3));
    let remaining = timeout.saturating_sub(grace);
    let force_rm = remaining.min(Duration::from_secs(2));
    let final_wait = remaining
        .saturating_sub(force_rm)
        .max(Duration::from_secs(2));
    (grace, force_rm, final_wait)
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
/// politely first (via Restart Manager), polling PID liveness regardless of
/// RM's return value, then escalating to `RmForceShutdown` and direct
/// `TerminateProcess` for any verified target processes still alive.
pub fn request_close_and_wait(install_dir: &Path, timeout: Duration) -> ProcessCloseReport {
    let resources = collect_rm_resources(install_dir);
    if resources.is_empty() {
        return ProcessCloseReport::default();
    }
    request_close_impl(install_dir, &resources, timeout)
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
    use std::collections::BTreeMap;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::thread;
    use std::time::Instant;
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_MORE_DATA, HANDLE, WAIT_TIMEOUT, WIN32_ERROR,
    };
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::RestartManager::{
        CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RM_SHUTDOWN_TYPE, RM_UNIQUE_PROCESS, RmEndSession,
        RmForceShutdown, RmGetList, RmRegisterResources, RmShutdown, RmShutdownOnlyRegistered,
        RmStartSession,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
    };
    use windows::core::{PCWSTR, PWSTR};

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn query_process_image_handle(handle: HANDLE) -> Option<PathBuf> {
        unsafe {
            let mut buffer = vec![0u16; 1024];
            let mut size = buffer.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_FORMAT(0),
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            );
            ok.ok()?;
            Some(PathBuf::from(String::from_utf16_lossy(
                &buffer[..size as usize],
            )))
        }
    }

    fn query_process_image(pid: u32) -> Option<PathBuf> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let image = query_process_image_handle(handle);
            let _ = CloseHandle(handle);
            image
        }
    }

    /// Returns `true` if `pid` is currently alive AND still belongs to one of
    /// Heimdall's executables inside `install_dir` (guarding against PID reuse).
    fn is_target_pid_alive(install_dir: &Path, pid: u32, self_pid: u32) -> (bool, Option<String>) {
        if pid == 0 || pid == self_pid {
            return (false, None);
        }
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
        };
        let handle = match handle {
            Ok(h) => h,
            Err(error) => {
                if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
                    return (true, Some(format!("access denied checking PID {pid}")));
                }
                return (false, None);
            }
        };
        let image = query_process_image_handle(handle);
        let alive = match image {
            Some(ref path) if is_target_process_image(install_dir, path) => unsafe {
                WaitForSingleObject(handle, 0) == WAIT_TIMEOUT
            },
            _ => false,
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        (alive, None)
    }

    fn filter_alive_pids(
        install_dir: &Path,
        pids: &[u32],
        self_pid: u32,
    ) -> (Vec<u32>, Vec<String>) {
        let mut alive = Vec::new();
        let mut warnings = Vec::new();
        for &pid in pids {
            let (is_alive, warn) = is_target_pid_alive(install_dir, pid, self_pid);
            if is_alive {
                alive.push(pid);
            }
            if let Some(msg) = warn {
                warnings.push(msg);
            }
        }
        (alive, warnings)
    }

    fn wait_for_pids_exit(
        install_dir: &Path,
        pids: &[u32],
        self_pid: u32,
        wait: Duration,
    ) -> (Vec<u32>, Vec<String>) {
        let deadline = Instant::now() + wait;
        let mut remaining = pids.to_vec();
        loop {
            let (alive, warnings) = filter_alive_pids(install_dir, &remaining, self_pid);
            if alive.is_empty() || Instant::now() >= deadline {
                return (alive, warnings);
            }
            remaining = alive;
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn discover_snapshot_pids(install_dir: &Path, self_pid: u32) -> Vec<u32> {
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return Vec::new();
        };
        let mut pids = Vec::new();
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                if pid != 0
                    && pid != self_pid
                    && query_process_image(pid)
                        .map(|image| is_target_process_image(install_dir, &image))
                        .unwrap_or(false)
                {
                    pids.push(pid);
                }
                if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        unsafe {
            let _ = CloseHandle(snapshot);
        }
        pids
    }

    fn force_terminate_pids(install_dir: &Path, pids: &[u32], self_pid: u32) -> Vec<String> {
        let mut warnings = Vec::new();
        for &pid in pids {
            if pid == 0 || pid == self_pid {
                continue;
            }
            let handle = unsafe {
                OpenProcess(
                    PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    false,
                    pid,
                )
            };
            let handle = match handle {
                Ok(h) => h,
                Err(error) => {
                    if error.code() == ERROR_ACCESS_DENIED.to_hresult() {
                        warnings.push(format!("access denied terminating PID {pid}"));
                    }
                    continue;
                }
            };
            // Re-verify the image path on the opened handle so PID reuse can
            // never terminate an unrelated process.
            let is_target = query_process_image_handle(handle)
                .map(|image| is_target_process_image(install_dir, &image))
                .unwrap_or(false);
            if is_target {
                let still_running = unsafe { WaitForSingleObject(handle, 0) == WAIT_TIMEOUT };
                if still_running && let Err(error) = unsafe { TerminateProcess(handle, 1) } {
                    warnings.push(format!("failed to terminate PID {pid}: {error}"));
                }
            }
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
        warnings
    }

    struct SessionGuard(u32);
    impl Drop for SessionGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RmEndSession(self.0);
            }
        }
    }

    let mut report = ProcessCloseReport::default();
    let self_pid = std::process::id();
    let mut rm_unique_by_pid: BTreeMap<u32, RM_UNIQUE_PROCESS> = BTreeMap::new();

    let mut session: u32 = 0;
    let mut session_key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    let start_res =
        unsafe { RmStartSession(&mut session, Some(0), PWSTR(session_key.as_mut_ptr())) };
    if start_res != WIN32_ERROR(0) {
        report.warnings.push(format!(
            "Restart Manager start failed: error {}",
            start_res.0
        ));
    } else {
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
        } else {
            let mut needed: u32 = 0;
            let mut count: u32 = 0;
            let mut reasons: u32 = 0;
            let mut list_res =
                unsafe { RmGetList(session, &mut needed, &mut count, None, &mut reasons) };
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
            } else {
                proc_infos.truncate(count as usize);
                for info in proc_infos {
                    let pid = info.Process.dwProcessId;
                    if pid != 0
                        && pid != self_pid
                        && query_process_image(pid)
                            .map(|image| is_target_process_image(install_dir, &image))
                            .unwrap_or(false)
                    {
                        rm_unique_by_pid.insert(pid, info.Process);
                    }
                }
            }
        }
    }

    // Supplement Restart Manager with a Toolhelp snapshot so Electron child
    // processes or binaries without open handles on the probed files are also
    // caught (and so shutdown still works if RM fails to start).
    let mut matched_pid_set: std::collections::BTreeSet<u32> =
        rm_unique_by_pid.keys().copied().collect();
    for pid in discover_snapshot_pids(install_dir, self_pid) {
        matched_pid_set.insert(pid);
    }

    if matched_pid_set.is_empty() {
        return report;
    }

    let matched_pids: Vec<u32> = matched_pid_set.into_iter().collect();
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

    let (grace_wait, force_rm_wait, final_wait) = compute_shutdown_waits(timeout);

    // Open a dedicated shutdown session containing ONLY the verified Heimdall
    // PIDs returned by RM so an unrelated process holding a handle on a file
    // can never be closed.
    let mut target_session: Option<SessionGuard> = None;
    let rm_targets: Vec<RM_UNIQUE_PROCESS> = rm_unique_by_pid.values().copied().collect();
    if !rm_targets.is_empty() {
        let mut handle: u32 = 0;
        let mut target_key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
        let target_start =
            unsafe { RmStartSession(&mut handle, Some(0), PWSTR(target_key.as_mut_ptr())) };
        if target_start != WIN32_ERROR(0) {
            report.warnings.push(format!(
                "Restart Manager target session failed: error {}",
                target_start.0
            ));
        } else {
            let guard = SessionGuard(handle);
            let target_reg = unsafe { RmRegisterResources(guard.0, None, Some(&rm_targets), None) };
            if target_reg != WIN32_ERROR(0) {
                report.warnings.push(format!(
                    "Restart Manager target register failed: error {}",
                    target_reg.0
                ));
            } else {
                // Polite close first. Do not trust RM's return value alone:
                // tray-mode Electron apps swallow WM_CLOSE and hide instead of
                // exiting, while RM may still return ERROR_SUCCESS (0).
                let graceful =
                    unsafe { RmShutdown(guard.0, RmShutdownOnlyRegistered.0 as u32, None) };
                if graceful != WIN32_ERROR(0) {
                    crate::log::event(
                        "warn",
                        "processes.graceful_nonzero",
                        serde_json::json!({ "error": graceful.0 }),
                    );
                }
                target_session = Some(guard);
            }
        }
    }

    // Always poll PID liveness after the graceful close attempt.
    let (mut alive, grace_warnings) =
        wait_for_pids_exit(install_dir, &matched_pids, self_pid, grace_wait);
    report.warnings.extend(grace_warnings);
    if alive.is_empty() {
        crate::log::event(
            "info",
            "processes.closed",
            serde_json::json!({
                "installDir": install_dir.display().to_string(),
                "forced": false,
                "pids": matched_pids,
            }),
        );
        return report;
    }

    // Escalate to forced shutdown for surviving processes.
    report.forced_shutdown = true;
    crate::log::event(
        "warn",
        "processes.forcing",
        serde_json::json!({
            "installDir": install_dir.display().to_string(),
            "pids": alive,
        }),
    );

    if let Some(guard) = target_session.as_ref() {
        let forced_flags: RM_SHUTDOWN_TYPE =
            RM_SHUTDOWN_TYPE(RmForceShutdown.0 | RmShutdownOnlyRegistered.0);
        let forced = unsafe { RmShutdown(guard.0, forced_flags.0 as u32, None) };
        if forced != WIN32_ERROR(0) {
            report.warnings.push(format!(
                "Restart Manager forced shutdown returned error {}",
                forced.0
            ));
        }
        let (still_alive, rm_warnings) =
            wait_for_pids_exit(install_dir, &alive, self_pid, force_rm_wait);
        report.warnings.extend(rm_warnings);
        alive = still_alive;
    }

    // Final safety net: directly terminate any verified target PIDs still alive
    // (including snapshot-discovered PIDs not registered in RM, or processes
    // that survived RmForceShutdown).
    if !alive.is_empty() {
        let term_warnings = force_terminate_pids(install_dir, &alive, self_pid);
        report.warnings.extend(term_warnings);
        let (still_alive, final_warnings) =
            wait_for_pids_exit(install_dir, &alive, self_pid, final_wait);
        report.warnings.extend(final_warnings);
        alive = still_alive;
    }

    // Re-scan once for any newly spawned child processes from install_dir.
    if alive.is_empty() {
        let stragglers = discover_snapshot_pids(install_dir, self_pid);
        if !stragglers.is_empty() {
            let term_warnings = force_terminate_pids(install_dir, &stragglers, self_pid);
            report.warnings.extend(term_warnings);
            let (still_alive, straggler_warnings) =
                wait_for_pids_exit(install_dir, &stragglers, self_pid, final_wait);
            report.warnings.extend(straggler_warnings);
            alive = still_alive;
        }
    }

    if !alive.is_empty() {
        let list = alive
            .iter()
            .map(|pid| pid.to_string())
            .collect::<Vec<_>>()
            .join(", ");
        report.warnings.push(format!(
            "Could not stop all Heimdall processes (remaining PIDs: {list})"
        ));
        crate::log::event(
            "error",
            "processes.remaining",
            serde_json::json!({
                "installDir": install_dir.display().to_string(),
                "pids": alive,
            }),
        );
    } else {
        crate::log::event(
            "info",
            "processes.closed",
            serde_json::json!({
                "installDir": install_dir.display().to_string(),
                "forced": true,
                "pids": matched_pids,
            }),
        );
    }
    report.remaining_pids = alive;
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
        assert!(report.remaining_pids.is_empty());
    }

    #[test]
    fn collects_rm_resources_including_app_asar() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("resources")).unwrap();
        fs::write(dir.path().join("Heimdall.exe"), b"exe").unwrap();
        fs::write(dir.path().join("resources").join("app.asar"), b"asar").unwrap();

        let resources = collect_rm_resources(dir.path());
        assert_eq!(resources.len(), 2);
        assert!(resources.iter().any(|p| p.ends_with("Heimdall.exe")));
        assert!(resources.iter().any(|p| p.ends_with("app.asar")));
    }

    #[test]
    fn computes_bounded_shutdown_waits() {
        let (grace, force_rm, final_wait) = compute_shutdown_waits(Duration::from_secs(10));
        assert_eq!(grace, Duration::from_secs(3));
        assert_eq!(force_rm, Duration::from_secs(2));
        assert_eq!(final_wait, Duration::from_secs(5));

        let (grace, force_rm, final_wait) = compute_shutdown_waits(Duration::from_secs(1));
        assert_eq!(grace, Duration::from_secs(1));
        assert_eq!(force_rm, Duration::ZERO);
        assert_eq!(final_wait, Duration::from_secs(2));
    }
}
