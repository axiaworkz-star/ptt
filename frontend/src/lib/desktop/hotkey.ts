/**
 * Desktop global push-to-talk hotkey bridge.
 *
 * Thin wrapper over the Tauri commands `set_ptt_hotkey` / `clear_ptt_hotkey`
 * and the `ptt-hotkey` event. No-ops outside Tauri so the shared web build and
 * Node tests stay inert.
 */
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export { DEFAULT_PTT_HOTKEY } from '../settings';

export const PTT_HOTKEY_EVENT = 'ptt-hotkey';

export type PttHotkeyEvent = 'pressed' | 'released';
export type PttHotkeyHandler = (event: PttHotkeyEvent) => void;
export type PttHotkeyCleanup = () => Promise<void>;

const NOOP_CLEANUP: PttHotkeyCleanup = async () => {};

/**
 * Tracks the most recent registration so a superseded (stale) cleanup cannot
 * clear the backend hotkey that a newer registration now owns.
 */
let latestGeneration = 0;

function isPttHotkeyEvent(value: unknown): value is PttHotkeyEvent {
  return value === 'pressed' || value === 'released';
}

async function clearHotkey(): Promise<void> {
  await invoke('clear_ptt_hotkey');
}

/**
 * Register a global push-to-talk hotkey and subscribe to its press/release
 * events. Returns an idempotent async cleanup that unlistens and clears the
 * backend hotkey. Registration failures reject rather than being swallowed.
 */
export async function registerPttHotkey(
  hotkey: string,
  onEvent: PttHotkeyHandler,
): Promise<PttHotkeyCleanup> {
  if (!isTauri()) {
    return NOOP_CLEANUP;
  }

  const accelerator = hotkey.trim();
  const generation = ++latestGeneration;

  if (accelerator.length === 0) {
    await clearHotkey();
    return NOOP_CLEANUP;
  }

  const unlisten = await listen<unknown>(PTT_HOTKEY_EVENT, (event) => {
    if (isPttHotkeyEvent(event.payload)) {
      onEvent(event.payload);
    }
  });

  try {
    await invoke('set_ptt_hotkey', { hotkey: accelerator });
  } catch (cause) {
    unlisten();
    throw cause;
  }

  let disposed = false;
  return async () => {
    if (disposed) {
      return;
    }
    disposed = true;
    unlisten();
    if (generation === latestGeneration) {
      await clearHotkey();
    }
  };
}
