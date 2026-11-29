//! PTT desktop application entrypoint (Tauri 2).
//!
//! The binary is a thin shell: the library crate (`ptt`) owns the
//! Tauri commands and the app setup.

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler!(ptt::commands::ping))
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
