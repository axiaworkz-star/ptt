use std::str::FromStr;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Managed state for the currently registered PTT global shortcut.
#[derive(Debug, Default)]
pub struct PttHotkeyState {
    current: Mutex<Option<Shortcut>>,
}

pub fn parse_hotkey(hotkey: &str) -> Result<Shortcut, String> {
    Shortcut::from_str(hotkey).map_err(|err| format!("Invalid hotkey '{hotkey}': {err}"))
}

fn lock_state(
    state: &PttHotkeyState,
) -> Result<std::sync::MutexGuard<'_, Option<Shortcut>>, String> {
    state
        .current
        .lock()
        .map_err(|_| "PTT hotkey state lock poisoned".to_string())
}

#[tauri::command]
pub fn set_ptt_hotkey<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, PttHotkeyState>,
    hotkey: String,
) -> Result<(), String> {
    let shortcut = parse_hotkey(&hotkey)?;
    let mut guard = lock_state(&state)?;
    let manager = app.global_shortcut();

    if let Some(existing) = guard.as_ref() {
        manager
            .unregister(*existing)
            .map_err(|err| format!("Failed to unregister previous hotkey: {err}"))?;
    }

    let app_handle = app.clone();
    let shortcut_for_handler = shortcut;
    let register_result = manager.on_shortcut(shortcut, move |_app, triggered, event| {
        if triggered != &shortcut_for_handler {
            return;
        }
        let payload = match event.state {
            ShortcutState::Pressed => "pressed",
            ShortcutState::Released => "released",
        };
        let _ = app_handle.emit("ptt-hotkey", payload);
    });

    if let Err(err) = register_result {
        // Best-effort rollback to previous shortcut if replacement registration fails.
        if let Some(previous) = guard.as_ref() {
            let previous_shortcut = *previous;
            let rollback_app = app.clone();
            let _ = manager.on_shortcut(previous_shortcut, move |_app, triggered, event| {
                if triggered != &previous_shortcut {
                    return;
                }
                let payload = match event.state {
                    ShortcutState::Pressed => "pressed",
                    ShortcutState::Released => "released",
                };
                let _ = rollback_app.emit("ptt-hotkey", payload);
            });
        }
        return Err(format!("Failed to register hotkey '{hotkey}': {err}"));
    }

    *guard = Some(shortcut);
    Ok(())
}

#[tauri::command]
pub fn clear_ptt_hotkey<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, PttHotkeyState>,
) -> Result<(), String> {
    let mut guard = lock_state(&state)?;
    if let Some(existing) = guard.take() {
        app.global_shortcut()
            .unregister(existing)
            .map_err(|err| format!("Failed to unregister hotkey: {err}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse_hotkey;

    #[test]
    fn parse_hotkey_accepts_valid_shortcut() {
        let shortcut = parse_hotkey("CommandOrControl+Shift+P");
        assert!(shortcut.is_ok());
    }

    #[test]
    fn parse_hotkey_rejects_invalid_shortcut() {
        let err = parse_hotkey("Not+A+Real+Shortcut+Combo+++");
        assert!(err.is_err());
        let message = match err {
            Ok(_) => String::new(),
            Err(message) => message,
        };
        assert!(message.contains("Invalid hotkey"));
    }
}
