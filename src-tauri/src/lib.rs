//! PTT desktop backend — Tauri command handlers and public API.
//!
//! MVVM note: this crate is the "ViewModel" layer for the desktop.
//! The React frontend (`frontend/`) talks to it via `window.__TAURI__`
//! (Tauri IPC). Keep command handlers thin; put business logic in
//! pure, testable modules.

pub mod commands;
