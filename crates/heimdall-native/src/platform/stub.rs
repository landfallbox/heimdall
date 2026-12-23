use super::SharedOutput;
use heimdall_core::control::NativeError;
use serde_json::{Map, Value};

pub struct State {
    #[allow(dead_code)]
    output: SharedOutput,
}

pub fn create_state(output: SharedOutput) -> State {
    State { output }
}

impl State {
    pub fn shutdown(&self) {}
}

fn unsupported() -> NativeError {
    NativeError {
        code: "unsupported_platform".into(),
        message: "This native capability is only available on Windows.".into(),
    }
}

pub fn update_hotkey(
    _state: &State,
    _id: String,
    _enabled: bool,
    _modifiers: Vec<String>,
    _trigger: String,
) -> Result<(), NativeError> {
    Err(unsupported())
}

pub fn dispatch_platform(
    _state: &State,
    _method: &str,
    _params: &Map<String, Value>,
) -> Result<Value, NativeError> {
    Err(unsupported())
}
