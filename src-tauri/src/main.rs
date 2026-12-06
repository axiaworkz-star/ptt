//! PTT desktop application entrypoint (Tauri 2).
//!
//! The binary is a thin shell: the library crate (`ptt`) owns the
//! Tauri commands and the app setup.

fn main() {
    if let Err(err) = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(ptt::commands::hotkeys::PttHotkeyState::default())
        .invoke_handler(tauri::generate_handler![
            ptt::commands::ping,
            ptt::commands::hotkeys::set_ptt_hotkey,
            ptt::commands::hotkeys::clear_ptt_hotkey
        ])
        .run(tauri::generate_context!())
    {
        eprintln!("error while running tauri application: {err}");
    }
}
