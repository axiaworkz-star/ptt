/**
 * Persistent user settings (input gain/device, sound, theme, default channel).
 *
 * Pure data + storage helpers — no React. Storage falls back to an in-memory
 * map when `localStorage` is unavailable (Node tests, SSR, private mode) and
 * never throws on missing or quota-exceeded storage.
 */
import { z } from 'zod';

export const SETTINGS_STORAGE_KEY = 'ptt.settings.v1';

export const MIN_INPUT_GAIN = 0;
export const MAX_INPUT_GAIN = 2;

/**
 * Default global push-to-talk accelerator, in Tauri shortcut syntax.
 * `CommandOrControl` resolves to Cmd on macOS and Ctrl elsewhere.
 */
export const DEFAULT_PTT_HOTKEY = 'CommandOrControl+Shift+P';

export const ThemeSchema = z.enum(['dark', 'light', 'system']);
export type Theme = z.infer<typeof ThemeSchema>;

export const SettingsSchema = z.object({
  inputGain: z.number().min(MIN_INPUT_GAIN).max(MAX_INPUT_GAIN).default(1),
  inputDeviceId: z.string().nullable().default(null),
  soundEnabled: z.boolean().default(true),
  theme: ThemeSchema.default('dark'),
  defaultChannel: z.string().default('ch-1'),
  pttHotkey: z.string().default(DEFAULT_PTT_HOTKEY),
});

export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  inputGain: 1,
  inputDeviceId: null,
  soundEnabled: true,
  theme: 'dark',
  defaultChannel: 'ch-1',
  pttHotkey: DEFAULT_PTT_HOTKEY,
};

/** Clamp a raw gain into the allowed 0..2 range (non-finite -> default). */
export function clampInputGain(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_SETTINGS.inputGain;
  }
  return Math.min(MAX_INPUT_GAIN, Math.max(MIN_INPUT_GAIN, value));
}

/**
 * Trim a push-to-talk accelerator and fall back to the default when the
 * caller supplies nothing usable (empty or whitespace-only).
 */
export function normalizePttHotkey(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_PTT_HOTKEY;
}

export interface SettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Create an isolated in-memory storage, useful for tests and as a fallback. */
export function createMemoryStorage(): SettingsStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

const memoryFallback = createMemoryStorage();
let storageOverride: SettingsStorage | null = null;

/** Point load/save at an explicit storage (tests) or restore the default. */
export function configureSettingsStorage(storage: SettingsStorage | null): void {
  storageOverride = storage;
}

function resolveStorage(explicit?: SettingsStorage): SettingsStorage {
  if (explicit !== undefined) {
    return explicit;
  }
  if (storageOverride !== null) {
    return storageOverride;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // Access to localStorage can throw in hardened/private browsing modes.
  }
  return memoryFallback;
}

/** Safe-parse persisted data, falling back to defaults on any failure. */
export function parseSettings(raw: unknown): Settings {
  const result = SettingsSchema.safeParse(raw);
  return result.success ? result.data : { ...DEFAULT_SETTINGS };
}

/** Read settings from storage, returning defaults when absent or malformed. */
export function loadSettings(storage?: SettingsStorage): Settings {
  const resolved = resolveStorage(storage);
  let raw: string | null = null;
  try {
    raw = resolved.getItem(SETTINGS_STORAGE_KEY);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  if (raw === null) {
    return { ...DEFAULT_SETTINGS };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  return parseSettings(parsed);
}

/** Merge a patch onto the stored settings, validate, persist, and return it. */
export function saveSettings(
  patch: Partial<Settings>,
  storage?: SettingsStorage,
): Settings {
  const current = loadSettings(storage);
  const candidate: Settings = {
    ...current,
    ...patch,
    inputGain:
      patch.inputGain !== undefined
        ? clampInputGain(patch.inputGain)
        : current.inputGain,
    pttHotkey:
      patch.pttHotkey !== undefined
        ? normalizePttHotkey(patch.pttHotkey)
        : current.pttHotkey,
  };
  const parsed = SettingsSchema.safeParse(candidate);
  const next = parsed.success ? parsed.data : { ...DEFAULT_SETTINGS };
  try {
    resolveStorage(storage).setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Quota exceeded or storage unavailable — state still updates in callers.
  }
  return next;
}
