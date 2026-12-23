//! macOS native helper backend using CoreGraphics / CoreFoundation FFI.
//!
//! Mirrors the Windows implementation's NDJSON contract:
//! - `hotkey.set`: polls `CGEventSourceFlagsState` for modifier-only combos
//!   and emits `hotkey.triggered` when all configured modifiers are released.
//! - `window.list`: enumerates on-screen windows via
//!   `CGWindowListCopyWindowInfo`.
//! - `window.focus`: activates the owning process via `osascript` (System
//!   Events), surfacing permission errors clearly when macOS blocks control.
//!
//! NOTE: macOS requires Accessibility / Input Monitoring permissions for window
//! titles from other apps and Automation permission for System Events focus.

use super::SharedOutput;
use heimdall_core::control::{NativeError, NativeEvent};
use serde_json::{Map, Value};
use std::ffi::{CStr, CString, c_char, c_void};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1;
const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 16;
const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const K_CF_NUMBER_SINT32_TYPE: isize = 3;
const K_CF_NUMBER_SINT64_TYPE: isize = 4;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceFlagsState(state_id: i32) -> u64;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFArrayGetCount(the_array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
    fn CFDictionaryGetValue(the_dict: *const c_void, key: *const c_void) -> *const c_void;
    fn CFStringCreateWithCString(
        alloc: *const c_void,
        c_str: *const c_char,
        encoding: u32,
    ) -> *const c_void;
    fn CFStringGetLength(the_string: *const c_void) -> isize;
    fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
    fn CFStringGetCString(
        the_string: *const c_void,
        buffer: *mut c_char,
        buffer_size: isize,
        encoding: u32,
    ) -> u8;
    fn CFNumberGetValue(number: *const c_void, the_type: isize, value_ptr: *mut c_void) -> u8;
    fn CFRelease(cf: *const c_void);
}

struct CfGuard(*const c_void);

impl Drop for CfGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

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

fn modifier_mask(modifier: &str) -> u64 {
    match modifier {
        "ctrl" => K_CG_EVENT_FLAG_MASK_CONTROL,
        "shift" => K_CG_EVENT_FLAG_MASK_SHIFT,
        "alt" | "option" => K_CG_EVENT_FLAG_MASK_ALTERNATE,
        "win" | "cmd" | "command" | "meta" => K_CG_EVENT_FLAG_MASK_COMMAND,
        _ => 0,
    }
}

fn current_modifier_flags() -> u64 {
    unsafe { CGEventSourceFlagsState(K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE) }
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
    let mut required_mask: u64 = 0;
    for modifier in &modifiers {
        required_mask |= modifier_mask(modifier);
    }
    if required_mask == 0 {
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
            let flags = current_modifier_flags();
            let all_down = (flags & required_mask) == required_mask;
            if all_down && !was_all_down {
                armed = true;
            }
            if was_all_down && !all_down && armed {
                armed = false;
                let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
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

struct WindowInfo {
    hwnd: u64,
    pid: u32,
    title: String,
    process_name: String,
    visible: bool,
    minimized: bool,
}

fn cf_string(text: &str) -> Option<CfGuard> {
    let cstr = CString::new(text).ok()?;
    let ptr = unsafe {
        CFStringCreateWithCString(std::ptr::null(), cstr.as_ptr(), K_CF_STRING_ENCODING_UTF8)
    };
    (!ptr.is_null()).then_some(CfGuard(ptr))
}

fn cf_string_to_rust(cf: *const c_void) -> String {
    if cf.is_null() {
        return String::new();
    }
    let len = unsafe { CFStringGetLength(cf) };
    if len <= 0 {
        return String::new();
    }
    let max_bytes =
        unsafe { CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) } + 1;
    if max_bytes <= 1 {
        return String::new();
    }
    let mut buffer = vec![0u8; max_bytes as usize];
    let ok = unsafe {
        CFStringGetCString(
            cf,
            buffer.as_mut_ptr() as *mut c_char,
            max_bytes,
            K_CF_STRING_ENCODING_UTF8,
        )
    };
    if ok == 0 {
        return String::new();
    }
    unsafe { CStr::from_ptr(buffer.as_ptr() as *const c_char) }
        .to_string_lossy()
        .into_owned()
}

fn cf_number_i64(cf: *const c_void) -> Option<i64> {
    if cf.is_null() {
        return None;
    }
    let mut value: i64 = 0;
    let ok =
        unsafe { CFNumberGetValue(cf, K_CF_NUMBER_SINT64_TYPE, (&mut value as *mut i64).cast()) };
    if ok != 0 {
        return Some(value);
    }
    let mut small: i32 = 0;
    let ok32 =
        unsafe { CFNumberGetValue(cf, K_CF_NUMBER_SINT32_TYPE, (&mut small as *mut i32).cast()) };
    (ok32 != 0).then_some(small as i64)
}

fn collect_windows() -> Vec<WindowInfo> {
    let options =
        K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS;
    let array = CfGuard(unsafe { CGWindowListCopyWindowInfo(options, 0) });
    if array.0.is_null() {
        return Vec::new();
    }

    let (Some(k_number), Some(k_pid), Some(k_owner), Some(k_name), Some(k_layer)) = (
        cf_string("kCGWindowNumber"),
        cf_string("kCGWindowOwnerPID"),
        cf_string("kCGWindowOwnerName"),
        cf_string("kCGWindowName"),
        cf_string("kCGWindowLayer"),
    ) else {
        return Vec::new();
    };

    let count = unsafe { CFArrayGetCount(array.0) };
    let mut windows = Vec::with_capacity(count.max(0) as usize);
    for idx in 0..count {
        let dict = unsafe { CFArrayGetValueAtIndex(array.0, idx) };
        if dict.is_null() {
            continue;
        }
        let layer = cf_number_i64(unsafe { CFDictionaryGetValue(dict, k_layer.0) }).unwrap_or(0);
        if layer != 0 {
            continue;
        }
        let hwnd = cf_number_i64(unsafe { CFDictionaryGetValue(dict, k_number.0) })
            .unwrap_or(0)
            .max(0) as u64;
        let pid = cf_number_i64(unsafe { CFDictionaryGetValue(dict, k_pid.0) })
            .unwrap_or(0)
            .max(0) as u32;
        if hwnd == 0 || pid == 0 {
            continue;
        }
        let process_name =
            cf_string_to_rust(unsafe { CFDictionaryGetValue(dict, k_owner.0) }).to_lowercase();
        let title = cf_string_to_rust(unsafe { CFDictionaryGetValue(dict, k_name.0) });
        windows.push(WindowInfo {
            hwnd,
            pid,
            title,
            process_name,
            visible: true,
            minimized: false,
        });
    }
    windows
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

fn focus_pid(pid: u32) -> Result<bool, NativeError> {
    let script = format!(
        "tell application \"System Events\" to set frontmost of first process whose unix id is {pid} to true"
    );
    let output = Command::new("osascript")
        .args(["-e", &script])
        .output()
        .map_err(|error| NativeError {
            code: "focus_failed".into(),
            message: format!("failed to run osascript: {error}"),
        })?;
    if output.status.success() {
        return Ok(true);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(NativeError {
        code: "focus_failed".into(),
        message: if stderr.is_empty() {
            "macOS denied focusing the target process (check Accessibility/Automation permissions)."
                .into()
        } else {
            format!("osascript focus failed: {stderr}")
        },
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
                if !has_filters && (window.process_name.is_empty() && window.title.is_empty()) {
                    continue;
                }
                let mut entry = Map::new();
                entry.insert("hwnd".into(), Value::Number(window.hwnd.into()));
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
            let target_hwnd = params
                .get("hwnd")
                .and_then(Value::as_u64)
                .filter(|value| *value != 0);
            let found = if let Some(hwnd) = target_hwnd {
                windows.iter().find(|w| w.hwnd == hwnd)
            } else {
                let (tokens, require_all, process_names) = parse_filters(params);
                if tokens.is_empty() && process_names.is_empty() {
                    return Err(NativeError {
                        code: "invalid_params".into(),
                        message: "window.focus requires hwnd or match filters.".into(),
                    });
                }
                windows
                    .iter()
                    .find(|window| matches_filters(window, &tokens, require_all, &process_names))
            };
            let Some(window) = found else {
                let mut out = Map::new();
                out.insert("focused".into(), Value::Bool(false));
                return Ok(Value::Object(out));
            };
            let focused = focus_pid(window.pid)?;
            let mut out = Map::new();
            out.insert("focused".into(), Value::Bool(focused));
            out.insert("hwnd".into(), Value::Number(window.hwnd.into()));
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

    #[test]
    fn modifier_masks_cover_common_aliases() {
        assert_eq!(modifier_mask("ctrl"), K_CG_EVENT_FLAG_MASK_CONTROL);
        assert_eq!(modifier_mask("shift"), K_CG_EVENT_FLAG_MASK_SHIFT);
        assert_eq!(modifier_mask("alt"), K_CG_EVENT_FLAG_MASK_ALTERNATE);
        assert_eq!(modifier_mask("option"), K_CG_EVENT_FLAG_MASK_ALTERNATE);
        assert_eq!(modifier_mask("cmd"), K_CG_EVENT_FLAG_MASK_COMMAND);
        assert_eq!(modifier_mask("win"), K_CG_EVENT_FLAG_MASK_COMMAND);
        assert_eq!(modifier_mask("unknown"), 0);
    }

    #[test]
    fn filter_matching_checks_tokens_and_process_names() {
        let win = WindowInfo {
            hwnd: 42,
            pid: 100,
            title: "Heimdall - Main".into(),
            process_name: "heimdall".into(),
            visible: true,
            minimized: false,
        };
        assert!(matches_filters(&win, &["heimdall".into()], true, &[]));
        assert!(matches_filters(&win, &[], false, &["heimdall".into()]));
        assert!(!matches_filters(&win, &["missing".into()], false, &[]));
    }
}
