use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

fn default_true() -> bool {
    true
}

/// Commands the wizard page sends to the engine.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "command", rename_all = "camelCase")]
pub enum WizardCommand {
    /// Initial state: directories, detected legacy install, versions.
    State,
    /// Validate one directory field without committing.
    Validate { field: String, path: String },
    /// Open the native folder picker.
    Browse { field: String },
    /// Run the install with the chosen directories.
    Install {
        #[serde(rename = "installDir")]
        install_dir: String,
        #[serde(rename = "dataDir")]
        data_dir: String,
        #[serde(default)]
        #[serde(rename = "desktopShortcut")]
        desktop_shortcut: bool,
        /// Launch the app once installation succeeds (default: yes).
        #[serde(default = "default_true")]
        #[serde(rename = "runApp")]
        run_app: bool,
    },
    /// Abort the wizard.
    Cancel,
    /// Nothing left to do; the host may exit.
    Close,
}

/// Events the engine pushes to the wizard page.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum WizardEvent {
    State {
        #[serde(rename = "installDir")]
        install_dir: String,
        #[serde(rename = "dataDir")]
        data_dir: String,
        #[serde(rename = "defaultDataDir")]
        default_data_dir: String,
        #[serde(rename = "existingInstall")]
        existing_install: bool,
        version: String,
        #[serde(rename = "dataMigrates")]
        data_migrates: bool,
    },
    Validation {
        field: String,
        ok: bool,
        error: String,
    },
    Browsed {
        field: String,
        path: String,
    },
    Progress {
        phase: String,
        percent: u32,
        message: String,
    },
    Installed {
        #[serde(rename = "installDir")]
        install_dir: String,
        #[serde(rename = "dataDir")]
        data_dir: String,
        warnings: Vec<String>,
    },
    Failed {
        code: i32,
        message: String,
    },
}

impl WizardEvent {
    pub fn to_json(&self) -> Value {
        serde_json::to_value(self)
            .unwrap_or_else(|_| json!({"event": "failed", "code": 21, "message": "internal error"}))
    }
}

impl WizardCommand {
    pub fn parse(line: &str) -> Result<Self, String> {
        serde_json::from_str::<WizardCommand>(line).map_err(|error| error.to_string())
    }
}

/// Validation shared by the wizard and the CLI: absolute, non-root, existing
/// or creatable, writable, and (for the pair) not nested.
pub fn validate_field(field: &str, path: &str) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(format!("{field} directory must not be empty"));
    }
    let path = std::path::Path::new(trimmed);
    crate::workspace::validate_absolute_path(path, field).map_err(|(_, message)| message)?;
    Ok(())
}

pub fn validate_pair(install_dir: &str, data_dir: &str) -> Result<(), String> {
    validate_field("install", install_dir)?;
    validate_field("data", data_dir)?;
    crate::workspace::ensure_not_nested(
        std::path::Path::new(install_dir.trim()),
        std::path::Path::new(data_dir.trim()),
        "install/data",
    )
    .map_err(|(_, message)| message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_install_command() {
        let line = r#"{"command":"install","installDir":"D:\\Apps\\Heimdall","dataDir":"D:\\HeimdallData","desktopShortcut":true}"#;
        let command = WizardCommand::parse(line).unwrap();
        match command {
            WizardCommand::Install {
                install_dir,
                data_dir,
                desktop_shortcut,
                run_app,
            } => {
                assert_eq!(install_dir, "D:\\Apps\\Heimdall");
                assert_eq!(data_dir, "D:\\HeimdallData");
                assert!(desktop_shortcut);
                assert!(run_app, "runApp defaults to true when omitted");
            }
            other => panic!("unexpected command {other:?}"),
        }
    }

    #[test]
    fn parses_simple_commands() {
        assert_eq!(
            WizardCommand::parse(r#"{"command":"state"}"#).unwrap(),
            WizardCommand::State
        );
        assert_eq!(
            WizardCommand::parse(r#"{"command":"cancel"}"#).unwrap(),
            WizardCommand::Cancel
        );
        assert!(WizardCommand::parse("not json").is_err());
    }

    #[test]
    fn events_serialize_with_expected_keys() {
        let value = WizardEvent::Progress {
            phase: "extract".into(),
            percent: 42,
            message: "Copying files".into(),
        }
        .to_json();
        assert_eq!(value["event"], json!("progress"));
        assert_eq!(value["phase"], json!("extract"));
        assert_eq!(value["percent"], json!(42));

        let value = WizardEvent::State {
            install_dir: "D:\\Apps\\Heimdall".into(),
            data_dir: "C:\\Users\\me\\AppData\\Roaming\\Heimdall".into(),
            default_data_dir: "C:\\Users\\me\\AppData\\Roaming\\Heimdall".into(),
            existing_install: false,
            version: "1.0.0".into(),
            data_migrates: false,
        }
        .to_json();
        assert_eq!(value["event"], json!("state"));
        assert_eq!(value["installDir"], json!("D:\\Apps\\Heimdall"));
        assert_eq!(
            value["defaultDataDir"],
            json!("C:\\Users\\me\\AppData\\Roaming\\Heimdall")
        );
        assert_eq!(value["existingInstall"], json!(false));
    }

    #[test]
    fn validation_rejects_bad_paths() {
        assert!(validate_field("install", "").is_err());
        assert!(validate_field("install", "relative\\path").is_err());
        assert!(validate_field("install", "C:\\").is_err());
        assert!(validate_field("install", "D:\\Apps\\Heimdall").is_ok());
        assert!(validate_pair("D:\\Apps\\Heimdall", "D:\\Apps\\Heimdall\\data").is_err());
        assert!(validate_pair("D:\\Apps\\Heimdall", "D:\\HeimdallData").is_ok());
    }
}
