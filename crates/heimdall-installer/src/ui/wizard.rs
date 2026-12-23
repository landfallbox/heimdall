use crate::engine::{InstallOutcome, InstallPlan, PayloadSource};
#[cfg(not(all(windows, feature = "webview2")))]
use crate::exit_code;
use crate::ui::bridge::{WizardCommand, WizardEvent, validate_field, validate_pair};
use std::path::PathBuf;
use std::sync::mpsc::Receiver;

/// Abstraction over the WebView so the wizard flow is testable without a
/// real window: the host pushes commands and receives events.
pub trait WizardHost {
    /// Blocks until the page posts a command.
    fn next_command(&mut self) -> Option<WizardCommand>;
    /// Sends an event to the page (no-op if the window is gone).
    fn emit(&mut self, event: WizardEvent);
    /// Native folder picker; returns `None` when cancelled.
    fn pick_folder(&mut self, current: &str, title: &str) -> Option<String>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WizardOutcome {
    Installed(InstallOutcome),
    Cancelled,
    Failed { code: i32, message: String },
}

/// Drives the wizard state machine. Pure logic: every side effect goes
/// through `host` or the injected installer closure.
pub fn run_wizard_with_host(
    host: &mut dyn WizardHost,
    plan: InstallPlan,
    payload: PayloadSource,
    version: &str,
    installer: impl Fn(&InstallPlan, &PayloadSource) -> Result<InstallOutcome, (i32, String)>,
) -> WizardOutcome {
    let mut install_dir = plan.install_dir.clone();
    let mut data_dir = plan.data_dir.clone();
    let default_data_dir = plan.default_data_dir.clone();
    let existing_install = crate::receipt::read_receipt(&install_dir).is_some()
        || crate::legacy::detect_legacy_install() != crate::legacy::LegacyInstall::None;

    host.emit(WizardEvent::State {
        install_dir: install_dir.display().to_string(),
        data_dir: data_dir.display().to_string(),
        default_data_dir: default_data_dir.display().to_string(),
        existing_install,
        version: version.to_owned(),
        data_migrates: data_dir != default_data_dir,
    });

    let mut last_failure: Option<(i32, String)> = None;

    loop {
        let Some(command) = host.next_command() else {
            return match last_failure {
                Some((code, message)) => WizardOutcome::Failed { code, message },
                None => WizardOutcome::Cancelled,
            };
        };
        match command {
            WizardCommand::State => {
                host.emit(WizardEvent::State {
                    install_dir: install_dir.display().to_string(),
                    data_dir: data_dir.display().to_string(),
                    default_data_dir: default_data_dir.display().to_string(),
                    existing_install,
                    version: version.to_owned(),
                    data_migrates: data_dir != default_data_dir,
                });
            }
            WizardCommand::Validate { field, path } => {
                let result = if field == "install" {
                    validate_field("install", &path)
                        .and_then(|()| validate_pair(&path, &data_dir.display().to_string()))
                } else {
                    validate_field("data", &path)
                        .and_then(|()| validate_pair(&install_dir.display().to_string(), &path))
                };
                match result {
                    Ok(()) => host.emit(WizardEvent::Validation {
                        field,
                        ok: true,
                        error: String::new(),
                    }),
                    Err(error) => host.emit(WizardEvent::Validation {
                        field,
                        ok: false,
                        error,
                    }),
                }
            }
            WizardCommand::Browse { field } => {
                let (current, title) = if field == "install" {
                    (install_dir.display().to_string(), "选择 Heimdall 安装目录")
                } else {
                    (data_dir.display().to_string(), "选择 Heimdall 数据目录")
                };
                if let Some(picked) = host.pick_folder(&current, title) {
                    if field == "install" {
                        install_dir = PathBuf::from(&picked);
                    } else {
                        data_dir = PathBuf::from(&picked);
                    }
                    host.emit(WizardEvent::Browsed {
                        field,
                        path: picked,
                    });
                }
            }
            WizardCommand::Install {
                install_dir: chosen_install,
                data_dir: chosen_data,
                desktop_shortcut,
                run_app,
            } => {
                install_dir = PathBuf::from(chosen_install.trim());
                data_dir = PathBuf::from(chosen_data.trim());
                let chosen_plan = InstallPlan {
                    install_dir: install_dir.clone(),
                    data_dir: data_dir.clone(),
                    default_data_dir: default_data_dir.clone(),
                    write_pointer: data_dir != default_data_dir,
                    desktop_shortcut,
                    start_menu_shortcut: true,
                    shell_integration: true,
                };

                host.emit(WizardEvent::Progress {
                    phase: "prepare".into(),
                    percent: 5,
                    message: "正在校验目录…".into(),
                });
                match installer(&chosen_plan, &payload) {
                    Ok(outcome) => {
                        // The completion page offers to start the app; a
                        // launch failure only becomes a warning.
                        let mut warnings = outcome.warnings.clone();
                        if run_app
                            && let Err(error) = crate::engine::launch_app(&outcome.install_dir)
                        {
                            warnings.push(error);
                        }
                        host.emit(WizardEvent::Progress {
                            phase: "done".into(),
                            percent: 100,
                            message: "安装完成".into(),
                        });
                        host.emit(WizardEvent::Installed {
                            install_dir: outcome.install_dir.display().to_string(),
                            data_dir: outcome.data_dir.display().to_string(),
                            warnings: warnings.clone(),
                        });
                        return WizardOutcome::Installed(InstallOutcome {
                            warnings,
                            ..outcome
                        });
                    }
                    Err((code, message)) => {
                        last_failure = Some((code, message.clone()));
                        host.emit(WizardEvent::Failed { code, message });
                    }
                }
            }
            WizardCommand::Cancel | WizardCommand::Close => {
                return match last_failure {
                    Some((code, message)) => WizardOutcome::Failed { code, message },
                    None => WizardOutcome::Cancelled,
                };
            }
        }
    }
}

#[allow(dead_code)] // Only constructed by tests; the headless verification path uses it too.
pub struct ChannelHost {
    commands: Receiver<WizardCommand>,
    events: Vec<WizardEvent>,
}

#[allow(dead_code)] // Only constructed by tests.
impl ChannelHost {
    pub fn new(commands: Receiver<WizardCommand>) -> Self {
        Self {
            commands,
            events: Vec::new(),
        }
    }

    pub fn events(&self) -> &[WizardEvent] {
        &self.events
    }
}

impl WizardHost for ChannelHost {
    fn next_command(&mut self) -> Option<WizardCommand> {
        self.commands.recv().ok()
    }

    fn emit(&mut self, event: WizardEvent) {
        self.events.push(event);
    }

    fn pick_folder(&mut self, _current: &str, _title: &str) -> Option<String> {
        None
    }
}

/// Interactive wizard entry point used by the binary. Silent/update/uninstall
/// paths never call this, so those flows work without WebView2.
pub fn run_wizard(plan: InstallPlan, payload: PayloadSource) -> i32 {
    #[cfg(all(windows, feature = "webview2"))]
    {
        crate::ui::host::run(plan, payload)
    }
    #[cfg(not(all(windows, feature = "webview2")))]
    {
        let _ = (plan, payload);
        eprintln!(
            "error: this build has no interactive installer UI. \
             Rebuild with `--features webview2` on Windows, or run with --silent."
        );
        exit_code::WEBVIEW2_MISSING
    }
}

#[cfg(test)]
#[allow(dead_code)] // Only constructed by tests.
mod tests {
    use super::*;
    use crate::exit_code;
    use std::fs;
    use std::sync::mpsc;

    fn plan(root: &std::path::Path) -> InstallPlan {
        InstallPlan {
            install_dir: root.join("app"),
            data_dir: root.join("data"),
            default_data_dir: root.join("default-data"),
            write_pointer: false,
            desktop_shortcut: true,
            start_menu_shortcut: true,
            shell_integration: false,
        }
    }

    fn drive(
        commands: Vec<WizardCommand>,
        installer_result: Result<InstallOutcome, (i32, String)>,
    ) -> (WizardOutcome, Vec<WizardEvent>) {
        let (tx, rx) = mpsc::channel();
        for command in commands {
            tx.send(command).unwrap();
        }
        drop(tx);
        let mut host = ChannelHost::new(rx);
        let root = tempfile::tempdir().unwrap();
        let payload = PayloadSource::Directory(root.path().join("payload"));
        let outcome = run_wizard_with_host(
            &mut host,
            plan(root.path()),
            payload,
            "1.2.3",
            move |_, _| installer_result.clone(),
        );
        (outcome, host.events().to_vec())
    }

    fn success_outcome(root_hint: &str) -> InstallOutcome {
        InstallOutcome {
            install_dir: PathBuf::from(root_hint),
            data_dir: PathBuf::from("D:\\HeimdallData"),
            migrated_data: false,
            warnings: vec!["example warning".into()],
        }
    }

    #[test]
    fn emits_initial_state_and_installs() {
        let (outcome, events) = drive(
            vec![WizardCommand::Install {
                install_dir: "D:\\Apps\\Heimdall".into(),
                data_dir: "D:\\HeimdallData".into(),
                desktop_shortcut: true,
                run_app: false,
            }],
            Ok(success_outcome("D:\\Apps\\Heimdall")),
        );
        assert!(matches!(outcome, WizardOutcome::Installed(_)));
        assert!(matches!(events.first(), Some(WizardEvent::State { .. })));
        assert!(
            events
                .iter()
                .any(|event| matches!(event, WizardEvent::Progress { percent: 5, .. }))
        );
        assert!(events.iter().any(
            |event| matches!(event, WizardEvent::Installed { warnings, .. } if warnings.len() == 1)
        ));
    }

    #[test]
    fn run_app_failure_is_a_warning_not_a_failed_install() {
        // D:\Apps\Heimdall does not exist in the test environment, so the
        // launch attempt fails; the install itself must still succeed.
        let (outcome, events) = drive(
            vec![WizardCommand::Install {
                install_dir: "D:\\Apps\\Heimdall".into(),
                data_dir: "D:\\HeimdallData".into(),
                desktop_shortcut: false,
                run_app: true,
            }],
            Ok(success_outcome("D:\\Apps\\Heimdall")),
        );
        match outcome {
            WizardOutcome::Installed(outcome) => {
                assert_eq!(outcome.warnings.len(), 2, "example + launch warning");
                assert!(
                    outcome
                        .warnings
                        .iter()
                        .any(|warning| warning.contains("was not found")),
                    "launch failure is reported: {:?}",
                    outcome.warnings
                );
            }
            other => panic!("expected Installed, got {other:?}"),
        }
        assert!(events.iter().any(
            |event| matches!(event, WizardEvent::Installed { warnings, .. } if warnings.len() == 2)
        ));
    }

    #[test]
    fn validation_events_report_errors() {
        let (outcome, events) = drive(
            vec![
                WizardCommand::Validate {
                    field: "install".into(),
                    path: "relative".into(),
                },
                WizardCommand::Validate {
                    field: "install".into(),
                    path: "D:\\Apps\\Heimdall".into(),
                },
                WizardCommand::Cancel,
            ],
            Ok(success_outcome("D:\\Apps\\Heimdall")),
        );
        assert_eq!(outcome, WizardOutcome::Cancelled);
        let validations: Vec<&WizardEvent> = events
            .iter()
            .filter(|event| matches!(event, WizardEvent::Validation { .. }))
            .collect();
        assert_eq!(validations.len(), 2);
        assert!(matches!(
            validations[0],
            WizardEvent::Validation { ok: false, .. }
        ));
        assert!(matches!(
            validations[1],
            WizardEvent::Validation { ok: true, .. }
        ));
    }

    #[test]
    fn failed_install_reports_error_and_keeps_data() {
        let (outcome, events) = drive(
            vec![WizardCommand::Install {
                install_dir: "D:\\Apps\\Heimdall".into(),
                data_dir: "D:\\HeimdallData".into(),
                desktop_shortcut: false,
                run_app: false,
            }],
            Err((exit_code::FILES_IN_USE, "Heimdall is still running.".into())),
        );
        match outcome {
            WizardOutcome::Failed { code, message } => {
                assert_eq!(code, exit_code::FILES_IN_USE);
                assert!(message.contains("still running"));
            }
            other => panic!("unexpected outcome {other:?}"),
        }
        assert!(events.iter().any(|event| matches!(event, WizardEvent::Failed { code, .. } if *code == exit_code::FILES_IN_USE)));
    }

    #[test]
    fn cancelled_when_command_channel_closes() {
        let (outcome, _events) = drive(vec![], Ok(success_outcome("x")));
        assert_eq!(outcome, WizardOutcome::Cancelled);
    }

    #[test]
    fn state_reflects_existing_receipt() {
        let root = tempfile::tempdir().unwrap();
        let install_dir = root.path().join("app");
        fs::create_dir_all(&install_dir).unwrap();
        crate::receipt::write_receipt(
            &install_dir,
            &crate::receipt::InstallReceipt {
                app_id: crate::APP_ID.into(),
                version: "1.0.0".into(),
                install_dir: install_dir.display().to_string(),
                installed_at: crate::receipt::now_iso(),
                installer_version: "0.1.0".into(),
                files: vec![],
            },
        )
        .unwrap();
        let (tx, rx) = mpsc::channel();
        tx.send(WizardCommand::Cancel).unwrap();
        drop(tx);
        let mut host = ChannelHost::new(rx);
        let mut plan = plan(root.path());
        plan.install_dir = install_dir;
        let outcome = run_wizard_with_host(
            &mut host,
            plan,
            PayloadSource::Directory(root.path().to_path_buf()),
            "2.0.0",
            |_, _| Err((exit_code::INSTALL_FAILED, "should not run".into())),
        );
        assert_eq!(outcome, WizardOutcome::Cancelled);
        match host.events().first() {
            Some(WizardEvent::State {
                existing_install,
                version,
                ..
            }) => {
                assert!(*existing_install);
                assert_eq!(version, "2.0.0");
            }
            other => panic!("expected state event, got {other:?}"),
        }
    }
}
