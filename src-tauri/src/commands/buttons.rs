//! WebHID PTT button commands (Phase 4).
//!
//! Will expose:
//! - `listen_for_hid_button(device_name: String)` — poll the connected
//!   WebHID PTT button (e.g. a USB handheld radio button) and emit
//!   `ptt-pressed` / `ptt-released` events to the frontend.
//! - `unlisten_for_hid_button()` — stop polling.
