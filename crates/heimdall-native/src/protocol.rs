use crate::platform::{self, SharedOutput};
use heimdall_core::control::{NativeError, NativeRequest};
use serde_json::{Map, Value};

pub fn dispatch(state: &platform::State, request: NativeRequest) -> Result<Value, NativeError> {
    match request.method.as_str() {
        "ping" => {
            let mut out = Map::new();
            out.insert("version".into(), Value::String(crate::VERSION.into()));
            out.insert(
                "platform".into(),
                Value::String(std::env::consts::OS.into()),
            );
            Ok(Value::Object(out))
        }
        "hotkey.set" => {
            let params = request.params.as_object().ok_or_else(|| NativeError {
                code: "invalid_params".into(),
                message: "hotkey.set requires an object params".into(),
            })?;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| NativeError {
                    code: "invalid_params".into(),
                    message: "hotkey.set requires a non-empty id".into(),
                })?
                .to_owned();
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let trigger = params
                .get("trigger")
                .and_then(Value::as_str)
                .unwrap_or("release")
                .to_owned();
            let modifiers: Vec<String> = params
                .get("modifiers")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(|value| value.to_lowercase()))
                        .collect()
                })
                .unwrap_or_default();
            if enabled {
                if trigger != "release" {
                    return Err(NativeError {
                        code: "unsupported_trigger".into(),
                        message: "Only trigger=release is supported.".into(),
                    });
                }
                if modifiers.len() < 2 || modifiers.len() > 4 {
                    return Err(NativeError {
                        code: "invalid_params".into(),
                        message: "hotkey.set requires 2 to 4 pure modifier keys.".into(),
                    });
                }
                for modifier in &modifiers {
                    if !matches!(modifier.as_str(), "ctrl" | "alt" | "shift" | "win") {
                        return Err(NativeError {
                            code: "invalid_params".into(),
                            message: format!("Unsupported modifier: {modifier}"),
                        });
                    }
                }
            }
            platform::update_hotkey(state, id, enabled, modifiers, trigger)?;
            let mut out = Map::new();
            out.insert("ok".into(), Value::Bool(true));
            Ok(Value::Object(out))
        }
        "window.list" | "window.focus" => {
            let params = request.params.as_object().cloned().unwrap_or_default();
            platform::dispatch_platform(state, &request.method, &params)
        }
        other => Err(NativeError {
            code: "method_not_found".into(),
            message: format!("Unknown method: {other}"),
        }),
    }
}

#[allow(dead_code)]
pub fn emit_event(output: &SharedOutput, event_name: &str, data: Value) {
    let event = heimdall_core::control::NativeEvent {
        event: event_name.to_owned(),
        data,
    };
    if let Ok(line) = serde_json::to_string(&event)
        && let Ok(mut stdout) = output.lock()
    {
        let _ = stdout.write_all(line.as_bytes());
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }
}
