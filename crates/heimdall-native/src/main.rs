mod platform;
mod protocol;

use heimdall_core::control::{NativeError, NativeEvent, NativeRequest, NativeResponse};
use platform::SharedOutput;
use protocol::dispatch;
use std::io::{self, BufRead};
use std::sync::{Arc, Mutex};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn write_line(output: &SharedOutput, line: &str) {
    if let Ok(mut stdout) = output.lock() {
        let _ = stdout.write_all(line.as_bytes());
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }
}

pub fn emit_event(output: &SharedOutput, event: NativeEvent) {
    if let Ok(line) = serde_json::to_string(&event) {
        write_line(output, &line);
    }
}

fn main() {
    let output: SharedOutput = Arc::new(Mutex::new(io::stdout()));
    let state = platform::create_state(output.clone());
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match NativeRequest::parse(trimmed) {
            Ok(request) => {
                let id = request.id.clone();
                match dispatch(&state, request) {
                    Ok(result) => NativeResponse::Result { id, result },
                    Err(error) => NativeResponse::Error { id, error },
                }
            }
            Err(error) => NativeResponse::Error {
                id: String::new(),
                error: NativeError {
                    code: "invalid_request".into(),
                    message: error.to_string(),
                },
            },
        };
        if let Ok(line) = serde_json::to_string(&response) {
            write_line(&output, &line);
        }
    }
    state.shutdown();
}
