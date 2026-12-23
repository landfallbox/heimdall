#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;

#[cfg(all(not(windows), not(target_os = "macos")))]
mod stub;
#[cfg(all(not(windows), not(target_os = "macos")))]
pub use stub::*;

pub type SharedOutput = std::sync::Arc<std::sync::Mutex<dyn std::io::Write + Send>>;
