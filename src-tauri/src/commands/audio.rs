//! Audio commands (Phase 1).
//!
//! Will expose:
//! - `start_capture` / `stop_capture` — mic → Opus encode.
//! - `start_playback` / `stop_playback` — RTP → Opus decode → speaker.
//! - `set_ptt(transmitting: bool)` — PTT gate (mute/unmute < 50 ms).

/// PTT gate state, mirrored to the frontend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PttState {
    pub transmitting: bool,
    pub timestamp_ms: u128,
}
