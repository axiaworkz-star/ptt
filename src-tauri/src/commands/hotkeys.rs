//! Global hotkey commands (Phase 4).
//!
//! Will expose:
//! - `set_ptt_hotkey(keys: Vec<String>)` — register the global PTT hotkey
//!   (e.g. `Ctrl+Shift+P`). The hotkey is held-down state, not press/release,
//!   so the frontend also tracks key-up via the same event path.
//! - `clear_ptt_hotkey()` — unregister.

/// A hotkey as a displayable string (e.g. `"Ctrl+Shift+P"`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Hotkey {
    pub keys: Vec<String>,
}
