use crate::exit_code;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    /// Interactive wizard (default).
    Interactive,
    /// `--silent`: no UI; installs/overwrites using existing or default dirs.
    Silent,
    /// `--update --silent`: in-place update of an existing install.
    Update,
    /// `--uninstall`: removal flow (may be silent).
    Uninstall,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    pub mode: Mode,
    pub silent: bool,
    pub delete_data: bool,
    pub no_launch: bool,
    pub no_restart: bool,
    pub install_dir: Option<String>,
    pub data_dir: Option<String>,
    /// Skip shell integration (uninstall entry + shortcuts); used by
    /// portable installs and integration tests.
    pub no_shell_integration: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            mode: Mode::Interactive,
            silent: false,
            delete_data: false,
            no_launch: false,
            no_restart: false,
            install_dir: None,
            data_dir: None,
            no_shell_integration: false,
        }
    }
}

impl Options {
    pub fn requires_webview(&self) -> bool {
        !self.silent && self.mode != Mode::Update
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
    pub options: Options,
    /// Non-fatal parse warning, e.g. unknown flag.
    pub warning: Option<String>,
}

/// Parses the CLI contract from the spec:
/// * `--silent`, `--update`, `--uninstall`, `--delete-data`
/// * `--no-launch`, `--no-restart`
/// * `--install-dir <path>` / `--install-dir=<path>`
/// * `--data-dir <path>` / `--data-dir=<path>`
///
/// Unknown `/XYZ`-style flags are ignored for compatibility with generic
/// silent conventions; unknown long flags produce warnings.
pub fn parse(args: &[String]) -> Result<Parsed, i32> {
    let mut options = Options::default();
    let mut warning: Option<String> = None;
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        let (flag, inline_value) = match arg.split_once('=') {
            Some((name, value)) => (name.to_owned(), Some(value.to_owned())),
            None => (arg.to_owned(), None),
        };
        let mut takes_value = |_name: &str| -> Result<Option<String>, i32> {
            if let Some(value) = inline_value.clone() {
                return Ok(Some(value));
            }
            i += 1;
            let next = args
                .get(i)
                .map(|value| value.trim().to_owned())
                .filter(|v| !v.is_empty());
            if next.is_none() {
                return Err(exit_code::INVALID_ARGUMENT);
            }
            Ok(next)
        };
        match flag.as_str() {
            "--silent" => {
                options.silent = true;
            }
            "--update" => {
                options.mode = Mode::Update;
                options.silent = true;
            }
            "--uninstall" => {
                options.mode = Mode::Uninstall;
            }
            "--delete-data" => {
                options.delete_data = true;
            }
            "--no-launch" => {
                options.no_launch = true;
            }
            "--no-restart" => {
                options.no_restart = true;
            }
            "--no-shell-integration" => {
                options.no_shell_integration = true;
            }
            "--install-dir" => {
                options.install_dir = takes_value("--install-dir")?;
            }
            "--data-dir" => {
                options.data_dir = takes_value("--data-dir")?;
            }
            // Test/debug override: payload lives in a directory instead of the
            // setup exe trailer. Never used by the shipped installer.
            "--payload-dir" => {
                takes_value("--payload-dir")?;
            }
            other => {
                if other.starts_with('/') {
                    // Legacy style switch (e.g. /VERYSILENT callers): ignore.
                } else if let Some(w) = warning.as_mut() {
                    w.push_str(&format!(" {other}"));
                } else {
                    warning = Some(format!("Unknown argument ignored: {other}"));
                }
            }
        }
        i += 1;
    }

    if options.mode == Mode::Update && !options.silent {
        // `--update` always implies silent; keep the contract strict.
        options.silent = true;
    }
    if options.delete_data && options.mode != Mode::Uninstall {
        return Err(exit_code::INVALID_ARGUMENT);
    }
    Ok(Parsed { options, warning })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn interactive_is_default() {
        let parsed = parse(&[]).unwrap();
        assert_eq!(parsed.options.mode, Mode::Interactive);
        assert!(!parsed.options.silent);
        assert!(parsed.options.requires_webview());
        assert_eq!(parsed.warning, None);
    }

    #[test]
    fn silent_and_update_modes() {
        let parsed = parse(&args(&["--silent"])).unwrap();
        assert!(parsed.options.silent);
        assert!(!parsed.options.requires_webview());

        let parsed = parse(&args(&["--update"])).unwrap();
        assert_eq!(parsed.options.mode, Mode::Update);
        assert!(parsed.options.silent);
        assert!(!parsed.options.requires_webview());
    }

    #[test]
    fn paths_support_inline_and_next_arg() {
        let parsed = parse(&args(&["--install-dir=D:\\A", "--data-dir", "D:\\B"])).unwrap();
        assert_eq!(parsed.options.install_dir.as_deref(), Some("D:\\A"));
        assert_eq!(parsed.options.data_dir.as_deref(), Some("D:\\B"));
    }

    #[test]
    fn delete_data_requires_uninstall() {
        assert_eq!(
            parse(&args(&["--delete-data"])).unwrap_err(),
            exit_code::INVALID_ARGUMENT
        );
        let parsed = parse(&args(&["--uninstall", "--delete-data"])).unwrap();
        assert!(parsed.options.delete_data);
    }

    #[test]
    fn missing_value_is_invalid() {
        assert_eq!(
            parse(&args(&["--install-dir"])).unwrap_err(),
            exit_code::INVALID_ARGUMENT
        );
        assert_eq!(
            parse(&args(&["--data-dir", "  "])).unwrap_err(),
            exit_code::INVALID_ARGUMENT
        );
    }

    #[test]
    fn legacy_slash_flags_are_ignored_and_unknown_flags_warn() {
        let parsed = parse(&args(&["/VERYSILENT", "/NORESTART"])).unwrap();
        assert_eq!(parsed.warning, None);
        let parsed = parse(&args(&["--bogus"])).unwrap();
        assert!(parsed.warning.unwrap().contains("--bogus"));
    }
}
