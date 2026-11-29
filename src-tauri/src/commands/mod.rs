//! Tauri command handlers, organized by feature area.
//!
//! - `audio` — Phase 1: mic capture, playback, PTT gating.
//! - `hotkeys` — Phase 4: global PTT hotkey, WebHID button events.
//! - `buttons` — Phase 4: WebHID PTT button registration.
//!
//! Commands are registered with the app via `tauri::generate_handler!`
//! in `main.rs`; each handler is annotated with `#[tauri::command]`.

pub mod audio;
pub mod buttons;
pub mod hotkeys;

/// Example IPC command: prove the desktop IPC round-trip works.
///
/// The frontend calls this via `tauri::invoke('ping')` to verify the
/// desktop bridge during development.
#[tauri::command]
pub fn ping() -> String {
    "pong".to_string()
}
