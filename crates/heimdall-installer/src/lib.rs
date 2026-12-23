pub mod cli;
pub mod engine;
pub mod legacy;
pub mod log;
pub mod manifest;
pub mod payload;
pub mod pointer;
pub mod processes;
pub mod receipt;
pub mod safety;
pub mod shortcuts;
pub mod skip_entries;
pub mod transaction;
pub mod ui;
pub mod workspace;

pub const APP_ID: &str = "DE9625C4-291A-4F4F-BCD6-229A655A370E";
pub const DATA_MARKER_FILE: &str = ".heimdall-data.json";
pub const INSTALL_RECEIPT_FILE: &str = "install-receipt.json";

/// Exit codes documented in the spec (§6.6) and mirrored by tests.
pub mod exit_code {
    pub const SUCCESS: i32 = 0;
    pub const INVALID_ARGUMENT: i32 = 2;
    pub const USER_CANCELLED: i32 = 3;
    pub const FILES_IN_USE: i32 = 10;
    pub const NO_WRITE_PERMISSION: i32 = 11;
    pub const DIRECTORY_UNAVAILABLE: i32 = 12;
    pub const PAYLOAD_INVALID: i32 = 20;
    pub const INSTALL_FAILED: i32 = 21;
    pub const UPDATE_FAILED: i32 = 22;
    pub const LEGACY_MIGRATION_PARTIAL: i32 = 30;
    pub const WEBVIEW2_MISSING: i32 = 40;
}
