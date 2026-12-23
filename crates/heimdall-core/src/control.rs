use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type")]
pub enum MainToRouter {
    #[serde(rename = "reload-config")]
    ReloadConfig {
        #[serde(rename = "requestId")]
        request_id: String,
    },
    #[serde(rename = "shutdown")]
    Shutdown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type")]
pub enum RouterToMain {
    #[serde(rename = "router_ready")]
    RouterReady,
    #[serde(rename = "config-reloaded")]
    ConfigReloaded {
        #[serde(rename = "requestId")]
        request_id: String,
        ok: bool,
        applied: bool,
        #[serde(rename = "configRevision")]
        config_revision: String,
        #[serde(rename = "restartRequired")]
        restart_required: bool,
        #[serde(rename = "restartFields")]
        restart_fields: Vec<String>,
    },
    #[serde(rename = "config-reload-failed")]
    ConfigReloadFailed {
        #[serde(rename = "requestId")]
        request_id: String,
        ok: bool,
        error: String,
    },
    #[serde(rename = "inbox-updated")]
    InboxUpdated,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NativeRequest {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NativeError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum NativeResponse {
    Result { id: String, result: Value },
    Error { id: String, error: NativeError },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NativeEvent {
    pub event: String,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HealthBody {
    pub ok: bool,
    #[serde(rename = "instanceId")]
    pub instance_id: String,
    #[serde(rename = "configRevision")]
    pub config_revision: String,
    #[serde(rename = "restartRequired")]
    pub restart_required: bool,
    #[serde(rename = "restartFields")]
    pub restart_fields: Vec<String>,
    #[serde(rename = "vendorCount")]
    pub vendor_count: u32,
    pub vendors: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RouterPid {
    pub pid: i64,
    #[serde(rename = "instanceId")]
    pub instance_id: String,
    #[serde(rename = "managementToken")]
    pub management_token: String,
    #[serde(rename = "configPath")]
    pub config_path: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
}

impl RouterToMain {
    pub fn parse(line: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(line)
    }

    pub fn to_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

impl MainToRouter {
    pub fn parse(line: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(line)
    }

    pub fn to_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}

impl NativeRequest {
    pub fn parse(line: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(line)
    }

    pub fn to_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }
}
