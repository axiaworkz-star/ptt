/**
 * Settings ViewModel (per AGENTS.md MVVM: ViewModel layer).
 *
 * Module-scoped Zustand store hydrated once from storage. Every setter writes
 * through to `lib/settings` and (for theme) applies the document class. No
 * browser API is touched at import time without a guard, so this is safe in
 * Node tests.
 */
import { create } from 'zustand';
import {
  DEFAULT_SETTINGS,
  clampInputGain,
  loadSettings,
  normalizePttHotkey,
  saveSettings,
} from '../lib/settings';
import type { Settings, Theme } from '../lib/settings';

export interface SettingsViewModel {
  readonly settings: Settings;
  setInputGain(value: number): void;
  setInputDeviceId(value: string | null): void;
  setSoundEnabled(value: boolean): void;
  setTheme(value: Theme): void;
  setDefaultChannel(value: string): void;
  setPttHotkey(value: string): void;
  reset(): void;
}

function prefersDark(): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return true;
}

function resolveDark(theme: Theme): boolean {
  if (theme === 'dark') {
    return true;
  }
  if (theme === 'light') {
    return false;
  }
  return prefersDark();
}

/** Toggle the document `dark` class; no-op where `document` is absent. */
export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') {
    return;
  }
  document.documentElement.classList.toggle('dark', resolveDark(theme));
}

export const useSettingsStore = create<SettingsViewModel>()((set) => ({
  settings: loadSettings(),
  setInputGain: (value) => {
    set({ settings: saveSettings({ inputGain: clampInputGain(value) }) });
  },
  setInputDeviceId: (value) => {
    set({ settings: saveSettings({ inputDeviceId: value }) });
  },
  setSoundEnabled: (value) => {
    set({ settings: saveSettings({ soundEnabled: value }) });
  },
  setTheme: (value) => {
    const next = saveSettings({ theme: value });
    applyTheme(next.theme);
    set({ settings: next });
  },
  setDefaultChannel: (value) => {
    set({ settings: saveSettings({ defaultChannel: value }) });
  },
  setPttHotkey: (value) => {
    set({ settings: saveSettings({ pttHotkey: normalizePttHotkey(value) }) });
  },
  reset: () => {
    const next = saveSettings({ ...DEFAULT_SETTINGS });
    applyTheme(next.theme);
    set({ settings: next });
  },
}));

function watchSystemTheme(): void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return;
  }
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  if (typeof query.addEventListener !== 'function') {
    return;
  }
  query.addEventListener('change', () => {
    if (useSettingsStore.getState().settings.theme === 'system') {
      applyTheme('system');
    }
  });
}

applyTheme(useSettingsStore.getState().settings.theme);
watchSystemTheme();

/** Public hook consumed by the View layer. */
export function useSettings(): SettingsViewModel {
  return useSettingsStore();
}
