//! Native WebView2 host for the interactive wizard.
//!
//! Compiled only with the `webview2` feature on Windows. Silent installs,
//! updates and silent uninstalls never build or start this host.
//!
//! Architecture: the wizard state machine runs on a worker thread (it owns
//! nothing UI-related); the WebView window lives on the event-loop thread.
//! Commands flow IPC -> channel -> worker; events flow worker -> channel ->
//! evaluated script on the event-loop thread.

use crate::engine::{InstallOutcome, InstallPlan, PayloadSource};
use crate::exit_code;
use crate::ui::bridge::{WizardCommand, WizardEvent};
use crate::ui::wizard::{WizardOutcome, run_wizard_with_host};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

#[derive(Debug, Clone, Copy)]
enum WindowAction {
    Drag,
    Minimize,
    FlushEvents,
}

const WIZARD_HTML: &str = include_str!("wizard.html");
const WINDOW_TITLE: &str = "Heimdall Setup";

/// Native folder picker using the shell's `SHBrowseForFolderW`.
pub fn pick_folder(current: &str, title: &str) -> Option<String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::Shell::{
            BROWSEINFOW, SHBrowseForFolderW, SHGetPathFromIDListW,
        };

        const BIF_RETURNONLYFSDIRS: u32 = 0x0000_0001;
        const BIF_NEWDIALOGSTYLE: u32 = 0x0000_0040;
        const BFFM_INITIALIZED: u32 = 0x0400;
        const BFFM_SETSELECTIONW: u32 = 0x0467; // WM_USER + 103

        unsafe extern "system" fn browse_callback(
            hwnd: HWND,
            msg: u32,
            _wparam: isize,
            lparam: isize,
        ) -> i32 {
            if msg == BFFM_INITIALIZED && lparam != 0 {
                unsafe extern "system" {
                    fn SendMessageW(hWnd: HWND, Msg: u32, wParam: usize, lParam: isize) -> isize;
                }
                unsafe {
                    SendMessageW(hwnd, BFFM_SETSELECTIONW, 1, lparam);
                }
            }
            0
        }

        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let mut display = vec![0u16; 1024];
        let browse = BROWSEINFOW {
            hwndOwner: std::ptr::null_mut(),
            pidlRoot: std::ptr::null_mut(),
            pszDisplayName: display.as_mut_ptr(),
            lpszTitle: title_wide.as_ptr(),
            ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE,
            lpfn: Some(browse_callback),
            lParam: current.as_ptr() as isize,
            iImage: 0,
        };
        unsafe {
            let pidl = SHBrowseForFolderW(&browse);
            if pidl.is_null() {
                return None;
            }
            let mut path = [0u16; 1024];
            let ok = SHGetPathFromIDListW(pidl, path.as_mut_ptr());
            windows_sys::Win32::System::Com::CoTaskMemFree(pidl as *mut _);
            if ok == 0 {
                return None;
            }
            let end = path.iter().position(|ch| *ch == 0).unwrap_or(path.len());
            Some(String::from_utf16_lossy(&path[..end]))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (current, title);
        None
    }
}

/// Worker-side host: owns no UI objects, only channels.
struct WorkerHost {
    commands: Receiver<WizardCommand>,
    events: Sender<WizardEvent>,
    proxy: tao::event_loop::EventLoopProxy<WindowAction>,
}

impl crate::ui::wizard::WizardHost for WorkerHost {
    fn next_command(&mut self) -> Option<WizardCommand> {
        self.commands.recv().ok()
    }

    fn emit(&mut self, event: WizardEvent) {
        let _ = self.events.send(event);
        let _ = self.proxy.send_event(WindowAction::FlushEvents);
    }

    fn pick_folder(&mut self, current: &str, title: &str) -> Option<String> {
        pick_folder(current, title)
    }
}

/// Shows the wizard and returns the process exit code. Blocks until the
/// window closes.
pub fn run(plan: InstallPlan, payload: PayloadSource) -> i32 {
    if !webview2_available() {
        show_native_message(
            "Heimdall Setup",
            "Microsoft Edge WebView2 Runtime is required for the installer window.\n\
                 Download it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and run setup again.\n\
                 \n\
                 (Silent installs and automatic updates do not need WebView2.)",
        );
        return exit_code::WEBVIEW2_MISSING;
    }

    let event_loop = EventLoopBuilder::<WindowAction>::with_user_event().build();
    let ipc_proxy = event_loop.create_proxy();
    let worker_proxy = event_loop.create_proxy();

    let builder = WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(560.0, 520.0))
        .with_decorations(false)
        .with_resizable(false);
    #[cfg(windows)]
    let builder = {
        use tao::platform::windows::WindowBuilderExtWindows;
        builder.with_undecorated_shadow(true)
    };
    let window = match builder.build(&event_loop) {
        Ok(window) => window,
        Err(error) => {
            eprintln!("error: cannot create the installer window: {error}");
            return exit_code::INSTALL_FAILED;
        }
    };
    #[cfg(windows)]
    apply_windows_rounded_corners(&window);
    center_window(&window);

    let (command_tx, command_rx) = mpsc::channel::<WizardCommand>();
    let (event_tx, event_rx) = mpsc::channel::<WizardEvent>();
    let outcome: Arc<Mutex<Option<WizardOutcome>>> = Arc::new(Mutex::new(None));

    let webview = match WebViewBuilder::new()
        .with_html(WIZARD_HTML)
        .with_ipc_handler(move |request| {
            let body = request.body();
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
                match value.get("command").and_then(serde_json::Value::as_str) {
                    Some("drag") => {
                        let _ = ipc_proxy.send_event(WindowAction::Drag);
                        return;
                    }
                    Some("minimize") => {
                        let _ = ipc_proxy.send_event(WindowAction::Minimize);
                        return;
                    }
                    _ => {}
                }
            }
            if let Ok(command) = WizardCommand::parse(body) {
                let _ = command_tx.send(command);
            }
        })
        .build(&window)
    {
        Ok(webview) => webview,
        Err(error) => {
            eprintln!("error: cannot start the WebView2 wizard: {error}");
            return exit_code::INSTALL_FAILED;
        }
    };

    // Wizard state machine on a worker thread; the window stays on the
    // event-loop thread.
    let worker_outcome = outcome.clone();
    let worker_payload = payload;
    let worker_plan = plan.clone();
    let exe_path = std::env::current_exe().unwrap_or_default();
    let app_version = worker_payload
        .read_manifest(&exe_path)
        .map(|manifest| manifest.version)
        .unwrap_or_default();
    std::thread::spawn(move || {
        let mut host = WorkerHost {
            commands: command_rx,
            events: event_tx,
            proxy: worker_proxy,
        };
        let result = run_wizard_with_host(
            &mut host,
            worker_plan,
            worker_payload,
            &app_version,
            run_installer,
        );
        *worker_outcome.lock().expect("outcome lock") = Some(result);
    });

    let tick = std::time::Duration::from_millis(50);
    let webview = webview;
    let outcome_for_loop = outcome.clone();
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::WaitUntil(std::time::Instant::now() + tick);
        match event {
            Event::UserEvent(WindowAction::Drag) => {
                let _ = window.drag_window();
            }
            Event::UserEvent(WindowAction::Minimize) => {
                window.set_minimized(true);
            }
            Event::UserEvent(WindowAction::FlushEvents) => {}
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
        // Forward engine events to the page.
        while let Ok(event) = event_rx.try_recv() {
            let json = event.to_json().to_string();
            let script = format!("window.__heimdallEvent && window.__heimdallEvent({json});");
            let _ = webview.evaluate_script(&script);
            if matches!(event, WizardEvent::Installed { .. }) {
                *control_flow = ControlFlow::Exit;
            }
        }
        if outcome_for_loop.lock().expect("outcome lock").is_some() {
            *control_flow = ControlFlow::Exit;
            // tao's run() diverges, so the exit code is decided here.
            let code = match outcome_for_loop.lock().expect("outcome lock").take() {
                Some(WizardOutcome::Installed(_)) => exit_code::SUCCESS,
                Some(WizardOutcome::Cancelled) => exit_code::USER_CANCELLED,
                Some(WizardOutcome::Failed { code, .. }) => code,
                None => exit_code::USER_CANCELLED,
            };
            std::process::exit(code);
        }
    });
}

fn center_window(window: &tao::window::Window) {
    let Some(monitor) = window
        .current_monitor()
        .or_else(|| window.primary_monitor())
    else {
        return;
    };
    let screen = monitor.size();
    let origin = monitor.position();
    let size = window.outer_size();
    let x = origin.x + (screen.width as i32 - size.width as i32) / 2;
    let y = origin.y + (screen.height as i32 - size.height as i32) / 2;
    window.set_outer_position(tao::dpi::PhysicalPosition::new(x, y));
}

#[cfg(windows)]
fn apply_windows_rounded_corners(window: &tao::window::Window) {
    use tao::platform::windows::WindowExtWindows;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;
    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: isize,
            attribute: u32,
            value: *const std::ffi::c_void,
            value_size: u32,
        ) -> i32;
    }
    let hwnd = window.hwnd();
    let preference = DWMWCP_ROUND;
    unsafe {
        // Best-effort: ignored on Windows 10 where rounded corners are unsupported.
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&preference as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
    }
}

/// Installs synchronously from the worker thread. Detects an existing receipt
/// to distinguish a fresh install from an upgrade.
fn run_installer(
    plan: &InstallPlan,
    payload: &PayloadSource,
) -> Result<InstallOutcome, (i32, String)> {
    let exe_path = std::env::current_exe().unwrap_or_default();
    crate::engine::install(
        plan,
        &crate::engine::InstallContext {
            payload: payload.clone(),
            exe_path,
        },
        crate::receipt::read_receipt(&plan.install_dir).is_some(),
    )
}

/// True when the WebView2 Evergreen runtime is installed (per-user or
/// machine-wide registration).
pub fn webview2_available() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;

        const CLIENT_ID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

        unsafe extern "system" {
            fn RegGetValueW(
                hkey: isize,
                lpSubKey: *const u16,
                lpValue: *const u16,
                dwFlags: u32,
                pdwType: *mut u32,
                pvData: *mut std::ffi::c_void,
                pcbData: *mut u32,
            ) -> i32;
        }
        const HKEY_LOCAL_MACHINE: isize = 0x8000_0002u64 as isize;
        const HKEY_CURRENT_USER: isize = 0x8000_0001u64 as isize;
        const RRF_RT_REG_SZ: u32 = 0x0000_0002;

        fn read_runtime_version(root: isize, clients_key: &str) -> Option<String> {
            let sub_key: Vec<u16> = format!("SOFTWARE\\{clients_key}\\{CLIENT_ID}")
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let value_name: Vec<u16> = "pv".encode_utf16().chain(std::iter::once(0)).collect();
            let mut buffer = vec![0u16; 128];
            let mut size = (buffer.len() * 2) as u32;
            let status = unsafe {
                RegGetValueW(
                    root,
                    sub_key.as_ptr(),
                    value_name.as_ptr(),
                    RRF_RT_REG_SZ,
                    std::ptr::null_mut(),
                    buffer.as_mut_ptr() as *mut _,
                    &mut size,
                )
            };
            if status != 0 {
                return None;
            }
            let end = buffer
                .iter()
                .position(|ch| *ch == 0)
                .unwrap_or(buffer.len());
            let text = std::ffi::OsString::from_wide(&buffer[..end])
                .to_string_lossy()
                .into_owned();
            (!text.trim().is_empty()).then_some(text)
        }

        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            for clients_key in [
                "WOW6432Node\\Microsoft\\EdgeUpdate\\Clients",
                "Microsoft\\EdgeUpdate\\Clients",
            ] {
                if read_runtime_version(root, clients_key).is_some() {
                    return true;
                }
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn show_native_message(title: &str, message: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        unsafe extern "system" {
            fn MessageBoxW(
                hwnd: *mut std::ffi::c_void,
                text: *const u16,
                caption: *const u16,
                flags: u32,
            ) -> i32;
        }
        let to_wide = |text: &str| -> Vec<u16> {
            std::ffi::OsStr::new(text)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect()
        };
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                to_wide(message).as_ptr(),
                to_wide(title).as_ptr(),
                0x0000_0040, // MB_ICONINFORMATION
            );
        }
    }
    #[cfg(not(windows))]
    {
        eprintln!("{title}: {message}");
    }
}
