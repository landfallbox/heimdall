use super::SharedOutput;
use heimdall_core::control::{NativeError, NativeEvent};
use serde_json::{Map, Value};
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, TRUE};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, SW_RESTORE, SetForegroundWindow, ShowWindow,
};

struct HotkeyWatcher {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

struct HotkeyConfig {
    id: String,
    modifiers: Vec<String>,
}

impl HotkeyWatcher {
    fn stop(mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

pub struct State {
    output: SharedOutput,
    hotkey: Arc<Mutex<Option<HotkeyWatcher>>>,
}

pub fn create_state(output: SharedOutput) -> State {
    State {
        output,
        hotkey: Arc::new(Mutex::new(None)),
    }
}

impl State {
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.hotkey.lock()
            && let Some(watcher) = guard.take()
        {
            watcher.stop();
        }
    }
}

fn modifier_keys(modifier: &str) -> &'static [i32] {
    const VK_CONTROL: i32 = 0x11;
    const VK_SHIFT: i32 = 0x10;
    const VK_MENU: i32 = 0x12;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;
    match modifier {
        "ctrl" => &[VK_CONTROL],
        "shift" => &[VK_SHIFT],
        "alt" => &[VK_MENU],
        "win" => &[VK_LWIN, VK_RWIN],
        _ => &[],
    }
}

fn is_key_down(vk: i32) -> bool {
    unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
}

fn emit(output: &SharedOutput, event: NativeEvent) {
    if let Ok(line) = serde_json::to_string(&event)
        && let Ok(mut stdout) = output.lock()
    {
        let _ = stdout.write_all(line.as_bytes());
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }
}

pub fn update_hotkey(
    state: &State,
    id: String,
    enabled: bool,
    modifiers: Vec<String>,
    _trigger: String,
) -> Result<(), NativeError> {
    if let Ok(mut guard) = state.hotkey.lock()
        && let Some(watcher) = guard.take()
    {
        watcher.stop();
    }
    if !enabled {
        return Ok(());
    }
    let mut keys: Vec<i32> = Vec::new();
    for modifier in &modifiers {
        for key in modifier_keys(modifier) {
            if !keys.contains(key) {
                keys.push(*key);
            }
        }
    }
    if keys.is_empty() {
        return Err(NativeError {
            code: "invalid_params".into(),
            message: "No valid modifiers.".into(),
        });
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let output = state.output.clone();
    let config = HotkeyConfig { id, modifiers };
    let handle = thread::spawn(move || {
        let mut was_all_down = false;
        let mut armed = false;
        while !stop_thread.load(Ordering::Relaxed) {
            let all_down = keys.iter().all(|key| is_key_down(*key));
            if all_down && !was_all_down {
                armed = true;
            }
            if was_all_down && !all_down && armed {
                armed = false;
                let now = chrono_like_now();
                let mut data = Map::new();
                data.insert("id".into(), Value::String(config.id.clone()));
                data.insert("at".into(), Value::String(now));
                data.insert(
                    "modifiers".into(),
                    Value::Array(
                        config
                            .modifiers
                            .iter()
                            .cloned()
                            .map(Value::String)
                            .collect(),
                    ),
                );
                emit(
                    &output,
                    NativeEvent {
                        event: "hotkey.triggered".into(),
                        data: Value::Object(data),
                    },
                );
            }
            was_all_down = all_down;
            thread::sleep(Duration::from_millis(15));
        }
    });
    if let Ok(mut guard) = state.hotkey.lock() {
        *guard = Some(HotkeyWatcher {
            stop,
            handle: Some(handle),
        });
    }
    Ok(())
}

fn chrono_like_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn hwnd_value(hwnd: HWND) -> u64 {
    hwnd as usize as u64
}

struct WindowInfo {
    hwnd: HWND,
    pid: u32,
    title: String,
    process_name: String,
    visible: bool,
    minimized: bool,
}

unsafe extern "system" fn enum_window_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
    let windows = unsafe { &mut *(lparam as *mut Vec<HWND>) };
    windows.push(hwnd);
    TRUE
}

fn window_title(hwnd: HWND) -> String {
    let length = unsafe { GetWindowTextLengthW(hwnd) };
    if length <= 0 {
        return String::new();
    }
    let mut buffer = vec![0u16; length as usize + 1];
    let copied = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..copied as usize])
}

fn process_name_for_pid(pid: u32) -> String {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return String::new();
    }
    let mut buffer = vec![0u16; 1024];
    let mut size = buffer.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size) };
    let _ = unsafe { CloseHandle(handle) };
    if ok == 0 {
        return String::new();
    }
    let path = OsString::from_wide(&buffer[..size as usize])
        .to_string_lossy()
        .into_owned();
    path.rsplit(['\\', '/']).next().unwrap_or("").to_lowercase()
}

fn collect_windows() -> Vec<WindowInfo> {
    let mut handles: Vec<HWND> = Vec::new();
    unsafe {
        EnumWindows(
            Some(enum_window_proc),
            &mut handles as *mut Vec<HWND> as LPARAM,
        );
    }
    let mut result = Vec::with_capacity(handles.len());
    for hwnd in handles {
        if hwnd.is_null() {
            continue;
        }
        let title = window_title(hwnd);
        let visible = unsafe { IsWindowVisible(hwnd) } != 0;
        let minimized = unsafe { IsIconic(hwnd) } != 0;
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }
        let process_name = if pid != 0 {
            process_name_for_pid(pid)
        } else {
            String::new()
        };
        result.push(WindowInfo {
            hwnd,
            pid,
            title,
            process_name,
            visible,
            minimized,
        });
    }
    result
}

fn parse_filters(params: &Map<String, Value>) -> (Vec<String>, bool, Vec<String>) {
    let tokens = params
        .get("tokens")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|value| value.to_lowercase()))
                .filter(|value| !value.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let require_all = params.get("match").and_then(Value::as_str) == Some("all");
    let process_names = params
        .get("processNames")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|value| value.to_lowercase()))
                .filter(|value| !value.is_empty())
                .collect()
        })
        .unwrap_or_default();
    (tokens, require_all, process_names)
}

fn matches_filters(
    window: &WindowInfo,
    tokens: &[String],
    require_all: bool,
    process_names: &[String],
) -> bool {
    if !tokens.is_empty() {
        let title = window.title.to_lowercase();
        let title_matches = if require_all {
            tokens.iter().all(|token| title.contains(token))
        } else {
            tokens.iter().any(|token| title.contains(token))
        };
        if !title_matches {
            return false;
        }
    }
    if !process_names.is_empty()
        && !process_names
            .iter()
            .any(|name| window.process_name == *name || window.process_name.starts_with(name))
    {
        return false;
    }
    !tokens.is_empty() || !process_names.is_empty()
}

fn find_best_window<'a>(
    windows: &'a [WindowInfo],
    tokens: &[String],
    require_all: bool,
    process_names: &[String],
) -> Option<&'a WindowInfo> {
    // Prefer visible titled main windows over hidden utility/IME windows (e.g. "DDE Server Window").
    windows
        .iter()
        .find(|window| {
            window.visible
                && !window.title.is_empty()
                && matches_filters(window, tokens, require_all, process_names)
        })
        .or_else(|| {
            windows.iter().find(|window| {
                window.visible && matches_filters(window, tokens, require_all, process_names)
            })
        })
        .or_else(|| {
            windows
                .iter()
                .find(|window| matches_filters(window, tokens, require_all, process_names))
        })
}

pub fn dispatch_platform(
    _state: &State,
    method: &str,
    params: &Map<String, Value>,
) -> Result<Value, NativeError> {
    let windows = collect_windows();
    match method {
        "window.list" => {
            let (tokens, require_all, process_names) = parse_filters(params);
            let has_filters = !tokens.is_empty() || !process_names.is_empty();
            let mut entries = Vec::new();
            for window in &windows {
                if has_filters && !matches_filters(window, &tokens, require_all, &process_names) {
                    continue;
                }
                if !has_filters && (window.title.is_empty() || !window.visible) {
                    continue;
                }
                let mut entry = Map::new();
                entry.insert("hwnd".into(), Value::Number(hwnd_value(window.hwnd).into()));
                entry.insert("pid".into(), Value::Number(window.pid.into()));
                entry.insert(
                    "processName".into(),
                    Value::String(window.process_name.clone()),
                );
                entry.insert("title".into(), Value::String(window.title.clone()));
                entry.insert("visible".into(), Value::Bool(window.visible));
                entry.insert("minimized".into(), Value::Bool(window.minimized));
                entries.push(Value::Object(entry));
            }
            let mut out = Map::new();
            out.insert("windows".into(), Value::Array(entries));
            Ok(Value::Object(out))
        }
        "window.focus" => {
            let target = params
                .get("hwnd")
                .and_then(Value::as_u64)
                .filter(|value| *value != 0);
            let mut found: Option<HWND> = target.map(|value| value as usize as HWND);
            if found.is_none() {
                let (tokens, require_all, process_names) = parse_filters(params);
                if tokens.is_empty() && process_names.is_empty() {
                    return Err(NativeError {
                        code: "invalid_params".into(),
                        message: "window.focus requires hwnd or match filters.".into(),
                    });
                }
                found = find_best_window(&windows, &tokens, require_all, &process_names)
                    .map(|window| window.hwnd);
            }
            let Some(hwnd) = found else {
                let mut out = Map::new();
                out.insert("focused".into(), Value::Bool(false));
                return Ok(Value::Object(out));
            };
            if unsafe { IsIconic(hwnd) } != 0 {
                unsafe {
                    ShowWindow(hwnd, SW_RESTORE);
                }
            }
            let focused = unsafe { SetForegroundWindow(hwnd) } != 0;
            let mut out = Map::new();
            out.insert("focused".into(), Value::Bool(focused));
            out.insert("hwnd".into(), Value::Number(hwnd_value(hwnd).into()));
            Ok(Value::Object(out))
        }
        other => Err(NativeError {
            code: "method_not_found".into(),
            message: format!("Unknown method: {other}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_window(hwnd: usize, title: &str, process_name: &str, visible: bool) -> WindowInfo {
        WindowInfo {
            hwnd: hwnd as HWND,
            pid: hwnd as u32,
            title: title.to_owned(),
            process_name: process_name.to_owned(),
            visible,
            minimized: false,
        }
    }

    #[test]
    fn find_best_window_prefers_visible_titled_window_over_hidden_utility_windows() {
        let windows = vec![
            sample_window(1, "DDE Server Window", "antigravity.exe", false),
            sample_window(2, "", "antigravity.exe", true),
            sample_window(3, "Active Conversation", "antigravity.exe", true),
        ];
        let process_names = vec!["antigravity.exe".to_owned()];
        let picked = find_best_window(&windows, &[], false, &process_names).unwrap();
        assert_eq!(picked.pid, 3);
    }
}
